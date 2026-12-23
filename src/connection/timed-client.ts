import { StoreError, StoreOutcomeSource } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { TimeoutError, TimeoutReadError } from "@redis/client";
import type { RedisClient } from "./redis-client.js";

/** What the errors are attributed to: the one connection every store shares. */
const STORE = "RedisConnection";

/**
 * The errors of node-redis's per-command timeout (`commandOptions.timeout`, agbossjs/agboss#928):
 * `TimeoutError` (still waiting to be sent) and `TimeoutReadError` (sent, no reply: the server may
 * have run it, `rejectInFlight`), with their maintenance-window subclasses. Every one is read as
 * unknown: a timed-out write is never taken as done and never as not done.
 */
const isCommandTimeout = (error: unknown): boolean =>
  error instanceof TimeoutError || error instanceof TimeoutReadError;

/**
 * `run`'s answer, or `StoreError.CallTimeout` (`store.call-timeout`, source `Command`, the driver's
 * error the `cause`) when the command timed out; any other error as it is — a write's other
 * failures are read by `outcome.ts`.
 */
export async function mappingTimeout<T>(
  operation: string,
  timeout: number,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isCommandTimeout(error)) throw error;
    throw new StoreError.CallTimeout({
      store: STORE,
      operation,
      timeout: timeout as Milliseconds,
      source: StoreOutcomeSource.Command,
      cause: error,
    });
  }
}

/**
 * `client` as the stores' interface, every command's timeout mapped (`mappingTimeout`): the one seam
 * the three stores' commands and scripts go through. `timeout` is the one the client was created with.
 */
export function timedClientOf(client: RedisClient, timeout: number): RedisClient {
  const timed = <T>(operation: string, run: () => Promise<T>): Promise<T> =>
    mappingTimeout(operation, timeout, run);
  return {
    evalSha: (sha, options) => timed("EVALSHA", () => client.evalSha(sha, options)),
    eval: (source, options) => timed("EVAL", () => client.eval(source, options)),
    ping: () => timed("PING", () => client.ping()),
    exists: (key) => timed("EXISTS", () => client.exists(key)),
    get: (key) => timed("GET", () => client.get(key)),
    hGetAll: (key) => timed("HGETALL", () => client.hGetAll(key)),
    zRem: (key, member) => timed("ZREM", () => client.zRem(key, member)),
    del: (keys) => timed("DEL", () => client.del(keys)),
  };
}
