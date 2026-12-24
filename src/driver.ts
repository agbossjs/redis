import type { EnvRef, SecretRef } from "@agboss/core";
import {
  defineStorageDriver,
  StorageRole,
  type ClusterDriver,
  type DriverTimeouts,
} from "@agboss/core/stores";
import { RedisConnection } from "./connection/redis-connection.js";
import { timeoutSettingsOf } from "./connection/driver-settings.js";
import type { RedisDurabilityOptOut } from "./connection/durability.js";
import { REDIS_COORDINATION_STORES } from "./stores/coordination-stores.js";

/** The time options of `RedisDriver`: the child queue's watch and the command timeout (Redis has no transaction). */
export type RedisDriverTimeouts = Pick<DriverTimeouts, "watchLiveness" | "commandTimeout">;

/** `RedisDriver({ url })` options (agbossjs/agboss#1321). */
export interface RedisDriverOptions {
  /** The server: `secret("REDIS_URL")`, read once when the application starts, never printed. */
  readonly url: SecretRef;
  /**
   * What every key starts with (default `agboss:`): two applications on one server, each under its
   * own. A prefix, or `env("REDIS_KEY_PREFIX")` read once when the application starts, as the url is.
   */
  readonly keyPrefix?: string | EnvRef<string>;
  /** Start on a server that can lose an acknowledged write — the opt-out names that loss. */
  readonly durabilityOptOut?: RedisDurabilityOptOut;
  /** How long the child queue's watch may stay silent before it is re-opened (default `DEFAULT_WATCH_LIVENESS`, at least 2 s); `commandTimeout`: how long a command may wait for its answer (default `DEFAULT_COMMAND_TIMEOUT`, 10 s, 100 ms to 30 s). */
  readonly timeouts?: RedisDriverTimeouts;
}

/** What the driver tells of itself: a prefix named in the code adds nothing, one read from the environment names its variable. */
function describedOf(keyPrefix: string | EnvRef<string> | undefined): string {
  return typeof keyPrefix === "object" ? `redis (key prefix from ${keyPrefix.variable})` : "redis";
}

/**
 * The cluster on Redis (`@ClusterStorage({ driver: RedisDriver({ url: secret("REDIS_URL") }) })`):
 * the coordination stores — the lease store, the child queue and the rate limits — on the one
 * durable primary of the instance's connection. The cluster decides who holds a tree's lease; the
 * database's lease row under `EXECUTION_ID_STORE` (the `@DatabaseStorage` driver's lease store) is
 * the authority for its token, its stop mark, its external pause and the fence (D6), written
 * before Redis acknowledges. Every other store stays on the database.
 */
export function RedisDriver(options: RedisDriverOptions): ClusterDriver {
  const { url, keyPrefix, durabilityOptOut, timeouts } = options;
  return defineStorageDriver({
    role: StorageRole.Cluster,
    backend: "redis",
    describes: describedOf(keyPrefix),
    settings: {
      kind: "redis",
      url,
      ...(keyPrefix === undefined ? {} : { keyPrefix }),
      ...(durabilityOptOut === undefined ? {} : { durabilityOptOut }),
      ...timeoutSettingsOf(timeouts),
    },
    providers: [RedisConnection, ...REDIS_COORDINATION_STORES],
  });
}
