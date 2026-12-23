/**
 * agbossjs/agboss#928 — `connectBounded`: node-redis's `connect()` waits for the handshake's reply
 * with no bound, so a server that accepts and never answers holds it for ever. The bound is on the
 * `Clock`: past it the client is destroyed and the call rejects `RedisConnectTimeoutError`; a connect
 * that ends first is left as it is, and no wait outlives the call.
 */
import { seconds } from "@agboss/core/units";
import { describe, expect, it, vi } from "vitest";
import { connectBounded } from "../../src/connection/connect-bounded.js";
import { RedisConnectTimeoutError } from "../../src/index.js";
import { RecordingClock } from "../support/recording-clock.js";

const BOUND = 10_000;

/** A client whose `connect` is `connect`; `destroy` is spied. */
const clientOf = (connect: () => Promise<unknown>) => ({ connect, destroy: vi.fn() });

describe("connectBounded", () => {
  it("a silent server: rejects RedisConnectTimeoutError at the bound and destroys the client", async () => {
    const clock = new RecordingClock();
    const client = clientOf(() => new Promise(() => undefined));
    const settled = connectBounded(client, BOUND, clock).then(
      () => "connected",
      (error: unknown) => error,
    );

    await clock.advance(seconds(9.9));
    expect(client.destroy).not.toHaveBeenCalled();
    await clock.advance(seconds(0.1));

    const error = await settled;
    expect(error).toBeInstanceOf(RedisConnectTimeoutError);
    expect(error).toMatchObject({ code: "redis.connect-timeout", timeout: BOUND });
    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it("a connect that ends first: resolves, nothing destroyed, no wait left behind", async () => {
    const clock = new RecordingClock();
    const client = clientOf(() => Promise.resolve("connected"));

    await expect(connectBounded(client, BOUND, clock)).resolves.toBeUndefined();

    expect(client.destroy).not.toHaveBeenCalled();
    expect(clock.pending()).toEqual([]);
  });

  it("a connect that fails first: its own error, the client not destroyed here", async () => {
    const clock = new RecordingClock();
    const refused = new Error("connect ECONNREFUSED");
    const client = clientOf(() => Promise.reject(refused));

    await expect(connectBounded(client, BOUND, clock)).rejects.toBe(refused);

    expect(client.destroy).not.toHaveBeenCalled();
    expect(clock.pending()).toEqual([]);
  });

  it("the connect a timeout destroyed rejects later: nothing is left unhandled", async () => {
    const clock = new RecordingClock();
    let fail: (error: Error) => void = () => undefined;
    const client = clientOf(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const settled = connectBounded(client, BOUND, clock).catch((error: unknown) => error);
    await clock.advance(seconds(10));
    await settled;

    fail(new Error("Socket closed unexpectedly"));
    await Promise.resolve();

    expect(client.destroy).toHaveBeenCalledTimes(1);
  });

  it("without a clock (a script's connection): node-redis's own connect, unbounded", async () => {
    const client = clientOf(() => Promise.resolve("connected"));

    await expect(connectBounded(client, BOUND, undefined)).resolves.toBeUndefined();

    expect(client.destroy).not.toHaveBeenCalled();
  });
});
