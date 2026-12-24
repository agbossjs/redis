import {
  AllowInProcessState,
  Clock,
  Injectable,
  type OnDestroy,
  type OnInit,
  type StoreDescriptor,
} from "@agboss/core";
import { CLUSTER_SETTINGS, type OnAbandon, type ResolvedSettings } from "@agboss/core/stores";
import { createClient } from "@redis/client";
import type { NodeRedisClient, RedisClient } from "./redis-client.js";
import { connectBounded } from "./connect-bounded.js";
import { DeadSocketWatch } from "./dead-socket.js";
import { timedClientOf } from "./timed-client.js";
import { closeBounded, destroyed } from "./close-bounded.js";
import { RedisConnectionClosedError, RedisSettingsError } from "../errors.js";
import {
  durabilityOf,
  durabilityProblemsOfServer,
  requireDurable,
  type RedisDurability,
  type RedisDurabilityOptOut,
} from "./durability.js";
import { requireOnePrimary, topologyOfServer, type RedisTopology } from "./deployment.js";
import { settingsOfResolved } from "./driver-settings.js";
import {
  checkedCommandTimeoutOf,
  checkedWatchLivenessOf,
  DEFAULT_COMMAND_TIMEOUT,
  DEFAULT_KEY_PREFIX,
  DEFAULT_WATCH_LIVENESS_SECONDS,
  type RedisConnectionSettings,
} from "./settings.js";

/** How many times the first connection is retried before `onInit` fails (about 1.5 s in all). */
export const START_CONNECT_RETRIES = 5;

/** The wait before reconnect attempt `retries` (from 1): 100 ms more each time, at most 1 s. */
export const reconnectDelayOf = (retries: number): number => Math.min(retries * 100, 1000);

/**
 * The reconnect strategy: before the client was first ready, `START_CONNECT_RETRIES` attempts, then
 * `onInit` rejects with the connection's error — a start never hangs on a server that is down;
 * once it was ready, a dropped connection is retried for as long as it takes.
 */
export function reconnectStrategyOf(
  wasReady: () => boolean,
): (retries: number, cause: Error) => number | Error {
  return (retries, cause) =>
    !wasReady() && retries >= START_CONNECT_RETRIES ? cause : reconnectDelayOf(retries + 1);
}

/**
 * The subscriber's wait unit before a reconnect (agbossjs/agboss#777), doubled each time. node-redis
 * ignores the wait for a dropped connection's first attempt (it reconnects at once, ~5 ms), so the
 * first wait that counts is the second one, 2 s.
 */
export const SUBSCRIBER_RECONNECT_FIRST_MS = 1000;
/** The subscriber's longest wait before a reconnect: 30 s, the core's sweep. */
export const SUBSCRIBER_RECONNECT_MAX_MS = 30_000;

/**
 * The subscriber's wait before reconnect attempt `retries` (from 0): 1 s, 2 s, 4 s, … at most 30 s —
 * the strategy's answer for attempt 0 is not waited (node-redis reconnects at once), the rest are.
 */
export const subscriberReconnectDelayOf = (retries: number): number =>
  Math.min(SUBSCRIBER_RECONNECT_FIRST_MS * 2 ** Math.min(retries, 5), SUBSCRIBER_RECONNECT_MAX_MS);

/**
 * The subscriber's reconnect strategy: before it was first ready, none — its first connect
 * rejects at once (the core opens the watch again at its next sweep); once it was ready, a dropped
 * connection is retried for as long as it takes, `subscriberReconnectDelayOf` apart.
 */
export function subscriberReconnectStrategyOf(
  wasReady: () => boolean,
): (retries: number, cause: Error) => number | Error {
  return (retries, cause) => (wasReady() ? subscriberReconnectDelayOf(retries) : cause);
}

type ReconnectStrategy = (retries: number, cause: Error) => number | Error;

/**
 * A client of `url`: parsed here, connected by its owner; its reconnect strategy knows whether it
 * was ever ready. With a `commandTimeout` every command it sends — one already sent included
 * (`rejectInFlight`) — rejects after that many ms, a command waiting for a reconnect too, and the TCP
 * connect is bounded by it (agbossjs/agboss#928); the child queue's subscribers have none: their
 * `PING` and subscribe are bounded by the watch's liveness. Not part of the package's API.
 *
 * @internal
 */
export function clientOf(
  url: string,
  strategyOf: (wasReady: () => boolean) => ReconnectStrategy = reconnectStrategyOf,
  commandTimeout?: number,
): NodeRedisClient {
  let wasReady = false;
  let client: NodeRedisClient;
  try {
    client = createClient({
      url,
      socket: {
        reconnectStrategy: strategyOf(() => wasReady),
        ...(commandTimeout === undefined ? {} : { connectTimeout: commandTimeout }),
      },
      ...(commandTimeout === undefined
        ? {}
        : { commandOptions: { timeout: commandTimeout, rejectInFlight: true } }),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new RedisSettingsError({
      message: `redisUrl is not a usable Redis URL: ${reason}`,
      cause: error,
    });
  }
  client.on("ready", () => {
    wasReady = true;
  });
  // a dropped connection reconnects by itself; an operation in flight rejects with its own error —
  // nothing to do here but not crash the process on the client's `error` event
  client.on("error", () => undefined);
  return client;
}

/**
 * The settings of a connection: the resolved settings of the application's `@ClusterStorage` of
 * `RedisDriver` (agbossjs/agboss#1321), else the settings object a script or a test gave. An
 * application with no Redis storage and no object is `RedisSettingsError`: the environment is no
 * source of the connection any more (agbossjs/agboss#1324).
 */
function settingsOf(
  source: RedisConnectionSettings | ResolvedSettings | undefined,
): RedisConnectionSettings {
  if (source === undefined)
    throw new RedisSettingsError({
      message:
        "the Redis stores need the application's @ClusterStorage({ driver: RedisDriver({ url: secret(…) }) }) — the server they open",
    });
  if ("kind" in source) return settingsOfResolved(source);
  return source;
}

/**
 * The Redis server of one application instance: one node-redis client on the `url` of the
 * application's `@ClusterStorage({ driver: RedisDriver({ url }) })`, shared by every Redis store the
 * application lists. At `onInit` it connects and
 * checks the server keeps an acknowledged write across a crash (`appendonly yes`,
 * `appendfsync always`): otherwise it fails with `RedisDurabilityError` and closes the client,
 * unless the driver's `durabilityOptOut` names the lost guarantee. At `onDestroy`, after its stores, it
 * closes the client. Created by the container (`deps: [CLUSTER_SETTINGS, Clock]`) or by a script or a
 * test (`new RedisConnection({ url })`). Only coordination stores live here (leases, rate limits,
 * the child queue); fenced effects and outbound calls stay on a durable store (agbossjs/agboss#526).
 */
@AllowInProcessState({
  reason:
    "a subscription registry is per-process by nature: it holds no execution state and is rebuilt on connect",
})
@Injectable({ deps: [CLUSTER_SETTINGS, Clock], effect: "writes-db" })
export class RedisConnection implements OnInit, OnDestroy, OnAbandon {
  /**
   * Its own backend: the connection a `@ClusterStorage` of `RedisDriver` makes, reading the cluster's
   * settings (`CLUSTER_SETTINGS`); a fault set's pod puts it, with the Redis stores, on that storage.
   */
  static readonly store: StoreDescriptor = { backend: "redis" };

  /** The instance's client, as the package's interface: every store's commands and scripts. */
  readonly client: RedisClient;
  /**
   * The node-redis client behind `client`: the package's own checks and its tests use it for the
   * commands the interface leaves out (`CONFIG`, `INFO`, `SCAN`, `FLUSHDB`, …).
   *
   * @internal
   */
  readonly native: NodeRedisClient;
  /** What every key of the stores starts with (the driver's `keyPrefix`, default `agboss:`). */
  readonly keyPrefix: string;
  /**
   * The clock that bounds the close at the stop (agbossjs/agboss#923); none: the close is in order only.
   *
   * @internal
   */
  readonly clock: Clock | undefined;
  /**
   * How long the child queue's watch may go without noticing a silently dead connection, in seconds
   * (the driver's `timeouts.watchLiveness`, agbossjs/agboss#789).
   *
   * @internal
   */
  readonly watchLivenessSeconds: number;
  /** How long a command may wait for its answer, in ms (the driver's `timeouts.commandTimeout`, agbossjs/agboss#928). */
  readonly commandTimeout: number;
  readonly #optOut: RedisDurabilityOptOut | undefined;
  readonly #url: string;
  /** The subscribers handed out and not ended yet: a stop that gave their owner up destroys them. */
  readonly #subscribers = new Set<NodeRedisClient>();
  /** Aborted when `onDestroy` starts: no subscriber is handed out any more (#954). */
  readonly #closed = new AbortController();

  /**
   * @param clock bounds the close at the stop (agbossjs/agboss#923); a connection built without
   *   one closes in order only.
   */
  constructor(source?: RedisConnectionSettings | ResolvedSettings, clock?: Clock) {
    this.clock = clock;
    const settings = settingsOf(source);
    this.#optOut = settings.durabilityOptOut;
    this.keyPrefix = settings.keyPrefix ?? DEFAULT_KEY_PREFIX;
    this.#url = settings.url;
    this.watchLivenessSeconds =
      checkedWatchLivenessOf(settings.watchLivenessSeconds) ?? DEFAULT_WATCH_LIVENESS_SECONDS;
    this.commandTimeout =
      checkedCommandTimeoutOf(settings.commandTimeout) ?? DEFAULT_COMMAND_TIMEOUT;
    this.native = clientOf(settings.url, reconnectStrategyOf, this.commandTimeout);
    this.client = timedClientOf(this.native, this.commandTimeout, new DeadSocketWatch(this.native));
  }

  /**
   * A new client on the same server for pub/sub (`SUBSCRIBE` takes a connection over), not
   * connected: its owner connects and closes it. Its first connect rejects at once when the server
   * does not answer; once ready, a dropped connection reconnects at once (node-redis skips the first
   * wait, ~5 ms), then, while the server stays down, 2 s, 4 s, … at most 30 s apart, and
   * subscribes again before it is ready (agbossjs/agboss#777). The child queue's watch only — not
   * part of the package's API (agbossjs/agboss#891). Throws `RedisConnectionClosedError` once
   * `onDestroy` has started (agbossjs/agboss#954).
   *
   * @internal
   */
  subscriber(): NodeRedisClient {
    if (this.#closed.signal.aborted) throw new RedisConnectionClosedError();
    const client = clientOf(this.#url, subscriberReconnectStrategyOf);
    // the watch's owner closes it; one the stop gave up on is destroyed with the connection (#954)
    this.#subscribers.add(client);
    client.once("end", () => this.#subscribers.delete(client));
    return client;
  }

  /**
   * The server's durability now (`CONFIG GET appendonly`, `appendfsync`, …), a report: each
   * setting found short and the opt-out given, if any. Never rejects for a short server
   * (agbossjs/agboss#891: `requireDurability()` does).
   */
  async durability(): Promise<RedisDurability> {
    const problems = await durabilityProblemsOfServer((parameter) =>
      this.native.configGet(parameter),
    );
    return durabilityOf(problems, this.#optOut);
  }

  /**
   * Rejects with `RedisDurabilityError` when the server can lose an acknowledged write and no
   * opt-out accepts that; else resolves with the report (`durability()`).
   */
  async requireDurability(): Promise<RedisDurability> {
    const durability = await this.durability();
    requireDurable(durability);
    return durability;
  }

  /**
   * The server's deployment now (`INFO replication` / `cluster`), a report: its role, cluster
   * mode and each way it falls short of one primary. Never rejects for an unsupported server
   * (agbossjs/agboss#891: `requireSupportedTopology()` does).
   */
  topology(): Promise<RedisTopology> {
    return topologyOfServer((section) => this.native.info(section));
  }

  /**
   * Rejects with `RedisDeploymentError` for a replica, a cluster, or an `INFO` it may not read —
   * no opt-out; else resolves with the report (`topology()`).
   */
  async requireSupportedTopology(): Promise<RedisTopology> {
    const topology = await this.topology();
    requireOnePrimary(topology);
    return topology;
  }

  /** One `PING`: every Redis store's `ping()`. Rejects when the server does not answer. */
  async ping(): Promise<void> {
    await this.client.ping();
  }

  /**
   * Connects, then the start checks: a server that is not one primary, or that can lose an
   * acknowledged write, is refused.
   */
  async onInit(): Promise<void> {
    await connectBounded(this.native, this.commandTimeout, this.clock);
    try {
      await this.requireSupportedTopology();
      await this.requireDurability();
    } catch (error) {
      await this.onDestroy();
      throw error;
    }
  }

  /**
   * Closes the client when the instance stops (its stores are destroyed first: they depend on it);
   * a subscriber still up — its watch's owner was given up on by the stop — is destroyed, none
   * is left with an open socket (agbossjs/agboss#954).
   */
  async onDestroy(): Promise<void> {
    this.#closed.abort();
    for (const subscriber of [...this.#subscribers]) destroyed(subscriber);
    await closeBounded(this.native, this.clock);
  }

  /**
   * The stop's last resort (agbossjs/agboss#954, #1432): its end passed with `onDestroy` still
   * running — a quiet server never answered the `QUIT` — and the stop gave that hook up and returns.
   * Called once, synchronously: no subscriber is handed out any more, every socket this connection
   * opened (the subscribers, the main client's) is destroyed now, so none is open when the stop
   * returns. Never throws (the core drops a throw anyway); a socket already closed is left as it is.
   */
  onAbandon(): void {
    this.#closed.abort();
    for (const subscriber of [...this.#subscribers]) destroyed(subscriber);
    destroyed(this.native);
  }
}
