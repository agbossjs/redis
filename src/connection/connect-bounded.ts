import type { Clock } from "@agboss/core";
import type { Milliseconds } from "@agboss/core/units";
import { RedisConnectTimeoutError } from "../errors.js";

/** The part of a node-redis client a bounded connect needs. */
export interface Connectable {
  connect(): Promise<unknown>;
  destroy(): void;
}

/**
 * `client.connect()`, bounded by `timeout` ms on `clock` (agbossjs/agboss#928): node-redis's own
 * connect timeout covers the TCP connect only, and its handshake (`CLIENT SETINFO`) waits for a reply
 * with no bound, so a peer that accepts and never answers holds `connect()` for ever. When the
 * timeout passes first the client is destroyed — no socket is left — and the call rejects with
 * `RedisConnectTimeoutError`. A connect is no command: the outcome is known, an ordinary error.
 * Without a `clock` (a connection a script builds; the container always gives one) the connect is
 * node-redis's own, as the close is in order only (agbossjs/agboss#923).
 */
export async function connectBounded(
  client: Connectable,
  timeout: number,
  clock: Clock | undefined,
): Promise<void> {
  if (clock === undefined) {
    await client.connect();
    return;
  }
  const waiting = new AbortController();
  const timedOut = Symbol("timed out");
  const connecting = client.connect().then(() => undefined);
  const expiry = clock.sleep(timeout as Milliseconds, waiting.signal).then(() => timedOut);
  try {
    if ((await Promise.race([connecting, expiry])) !== timedOut) return;
    client.destroy();
    throw new RedisConnectTimeoutError({ timeout });
  } finally {
    waiting.abort();
    // the destroyed client's connect rejects later: nothing is left unhandled
    connecting.catch(() => undefined);
  }
}
