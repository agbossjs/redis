/**
 * agbossjs/agboss#928 — a Redis that accepts and never answers (a TCP proxy that drops every byte:
 * no FIN, no RST). A command sent after the handshake rejects `StoreError.CallTimeout` within the
 * command timeout, though the reply is awaited on a socket that stays open; `connect()` against a
 * server that never finishes the handshake rejects `RedisConnectTimeoutError` and leaves no socket.
 */
import { StoreError, StoreOutcomeSource } from "@agboss/core/stores";
import { afterEach, describe, expect, it } from "vitest";
import { RedisConnection, RedisConnectTimeoutError } from "../../src/index.js";
import { BlackholeProxy } from "../support/blackhole-proxy.js";
import { RealClock } from "../support/pause.js";
import { DURABLE_URL } from "../support/server.js";

const COMMAND_TIMEOUT = 200;
const cleanups: (() => Promise<void> | void)[] = [];

describe.skipIf(DURABLE_URL === "")("agbossjs/agboss#928: a server that never answers", () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** A connection whose server is reached through a proxy that can go silent. */
  async function throughProxy() {
    const server = new URL(DURABLE_URL);
    const proxy = await BlackholeProxy.start({
      host: server.hostname,
      port: Number(server.port),
    });
    const through = new URL(DURABLE_URL);
    through.hostname = "127.0.0.1";
    through.port = String(proxy.port);
    const connection = new RedisConnection(
      { url: through.toString(), commandTimeout: COMMAND_TIMEOUT },
      new RealClock(),
    );
    // a silent server never answers the orderly close: the sockets are destroyed
    cleanups.push(async () => {
      connection.native.destroy();
      await proxy.close();
    });
    return { proxy, connection };
  }

  it("a command sent after the handshake rejects StoreError.CallTimeout, the socket still open", async () => {
    const { proxy, connection } = await throughProxy();
    await connection.onInit();

    proxy.cut();
    const error = await connection.client.ping().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StoreError.CallTimeout);
    expect(error).toMatchObject({
      code: "store.call-timeout",
      operation: "PING",
      source: StoreOutcomeSource.Command,
      timeout: COMMAND_TIMEOUT,
    });
  });

  it("a script rejects the same: its outcome is unknown, never taken as done", async () => {
    const { proxy, connection } = await throughProxy();
    await connection.onInit();

    proxy.cut();
    const error = await connection.client
      .eval("return 1", { keys: [], arguments: [] })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StoreError.CallTimeout);
  });

  it("onInit against a server that never finishes the handshake rejects RedisConnectTimeoutError and destroys the client", async () => {
    const { proxy, connection } = await throughProxy();
    proxy.swallowNew(true);

    const error = await connection.onInit().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RedisConnectTimeoutError);
    expect(error).toMatchObject({ code: "redis.connect-timeout", timeout: COMMAND_TIMEOUT });
    expect(connection.native.isOpen).toBe(false);
  });
});
