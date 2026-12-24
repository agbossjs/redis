/**
 * agbossjs/agboss#928 — the command timeout: the driver's `timeouts.commandTimeout` (whole ms,
 * 100..30 000, default 10 000; 0, a negative or a fractional number is a `RedisSettingsError`) is
 * the client's per-command timeout, a command already sent included; a command that times out is
 * `StoreError.CallTimeout` (`store.call-timeout`, source `Command`, the driver's error the cause),
 * for every command the stores send, a read as a write; any other error passes as it is.
 */
import { StoreError, StoreOutcomeSource } from "@agboss/core/stores";
import { SimpleError, TimeoutError, TimeoutReadError } from "@redis/client";
import { describe, expect, it } from "vitest";
import { clientOf } from "../../src/connection/redis-connection.js";
import type { RedisClient } from "../../src/connection/redis-client.js";
import { DeadSocketWatch } from "../../src/connection/dead-socket.js";
import { timedClientOf as timedOn } from "../../src/connection/timed-client.js";
import {
  DEFAULT_COMMAND_TIMEOUT,
  MAX_COMMAND_TIMEOUT,
  MIN_COMMAND_TIMEOUT,
  RedisConnection,
  RedisSettingsError,
} from "../../src/index.js";
import { revealing } from "../support/application-context.js";

const URL = "redis://app:secret@cache:6379/0";
const TIMEOUT = 2500;

/** `client` under a watch of a connection that is never up: nothing is replaced (`dead-socket.test.ts` has the rest). */
const timedClientOf = (client: RedisClient, timeout: number): RedisClient =>
  timedOn(client, timeout, new DeadSocketWatch(clientOf(URL)));

/** A client whose every command rejects with `error`. */
const failing = (error: unknown): RedisClient => {
  const fail = (): Promise<never> => Promise.reject(error as Error);
  return {
    evalSha: fail,
    eval: fail,
    ping: fail,
    exists: fail,
    get: fail,
    hGetAll: fail,
    zRem: fail,
    del: fail,
  };
};

/** Every command of the interface, as the stores call it. */
const COMMANDS: readonly (readonly [string, (client: RedisClient) => Promise<unknown>])[] = [
  ["EVALSHA", (client) => client.evalSha("sha", { keys: [], arguments: [] })],
  ["EVAL", (client) => client.eval("return 1", { keys: [], arguments: [] })],
  ["PING", (client) => client.ping()],
  ["EXISTS", (client) => client.exists("k")],
  ["GET", (client) => client.get("k")],
  ["HGETALL", (client) => client.hGetAll("k")],
  ["ZREM", (client) => client.zRem("k", "m")],
  ["DEL", (client) => client.del(["k"])],
];

describe("agbossjs/agboss#928: a command that times out is StoreError.CallTimeout", () => {
  it.each(COMMANDS)(
    "%s: a TimeoutError (not sent) is the call timeout of a command",
    async (operation, run) => {
      const cause = new TimeoutError("Command timed out after 2500ms waiting to be sent");
      const error = await run(timedClientOf(failing(cause), TIMEOUT)).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(StoreError.CallTimeout);
      expect(error).toMatchObject({
        code: "store.call-timeout",
        store: "RedisConnection",
        operation,
        timeout: TIMEOUT,
        source: StoreOutcomeSource.Command,
        cause,
      });
    },
  );

  it("a TimeoutReadError (sent, no reply: the server may have run it) is the same", async () => {
    const cause = new TimeoutReadError(TIMEOUT);
    const error = await timedClientOf(failing(cause), TIMEOUT)
      .evalSha("sha", { keys: [], arguments: [] })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StoreError.CallTimeout);
    expect(error).toMatchObject({ source: StoreOutcomeSource.Command, cause });
  });

  it("any other error passes as it is: the server's reply, a lost socket", async () => {
    const reply = new SimpleError("ERR boom");
    const lost = new Error("socket closed");

    await expect(timedClientOf(failing(reply), TIMEOUT).ping()).rejects.toBe(reply);
    await expect(timedClientOf(failing(lost), TIMEOUT).get("k")).rejects.toBe(lost);
  });

  it("an answer passes as it is", async () => {
    const client = timedClientOf(
      { ...failing(new Error("x")), get: () => Promise.resolve("v") },
      TIMEOUT,
    );

    await expect(client.get("k")).resolves.toBe("v");
  });
});

describe("agbossjs/agboss#928: the command timeout of a connection", () => {
  const resolved = (commandTimeout: number) => ({
    kind: "redis",
    url: revealing(URL),
    commandTimeout,
  });

  it("the range and the default", () => {
    expect([MIN_COMMAND_TIMEOUT, DEFAULT_COMMAND_TIMEOUT, MAX_COMMAND_TIMEOUT]).toEqual([
      100, 10_000, 30_000,
    ]);
  });

  it.each([MIN_COMMAND_TIMEOUT, TIMEOUT, MAX_COMMAND_TIMEOUT])(
    "{ %s } ms is accepted, on the settings object and on the driver's path",
    async (value) => {
      for (const connection of [
        new RedisConnection({ url: URL, commandTimeout: value }),
        new RedisConnection(resolved(value)),
      ]) {
        expect(connection.commandTimeout).toBe(value);
        await connection.onDestroy();
      }
    },
  );

  it("none set: the default", async () => {
    const connection = new RedisConnection({ url: URL });

    expect(connection.commandTimeout).toBe(DEFAULT_COMMAND_TIMEOUT);
    await connection.onDestroy();
  });

  it.each([0, -1, 99, 30_001, 2.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER])(
    "{ %s } is a RedisSettingsError naming commandTimeout, on both paths",
    (value) => {
      for (const make of [
        () => new RedisConnection({ url: URL, commandTimeout: value }),
        () => new RedisConnection(resolved(value)),
      ]) {
        expect(make).toThrow(RedisSettingsError);
        expect(make).toThrow(/commandTimeout must be a whole number of milliseconds/);
      }
    },
  );
});

describe("agbossjs/agboss#928: the client's own timeouts", () => {
  it("a command timeout reaches the client: every command, a sent one too, and the connect", () => {
    const client = clientOf(URL, undefined, TIMEOUT);

    expect(client.options.commandOptions).toEqual({ timeout: TIMEOUT, rejectInFlight: true });
    expect(client.options.socket).toMatchObject({ connectTimeout: TIMEOUT });
  });

  it("a subscriber's client has none: its watch's liveness bounds it", () => {
    const client = clientOf(URL);

    expect(client.options.commandOptions).toBeUndefined();
  });
});
