import { RedisSettingsError } from "../errors.js";
import type { RedisDurabilityOptOut } from "./durability.js";

/** What one application instance's connection is made of. */
export interface RedisConnectionSettings {
  /** The server: `redis://user:password@host:6379/0` (or `rediss://` for TLS). */
  readonly url: string;
  /** Start on a server that can lose an acknowledged write — the opt-out names that loss. */
  readonly durabilityOptOut?: RedisDurabilityOptOut;
  /**
   * What every key of the stores starts with (default `agboss:`): several applications, or the
   * tests' files, share one server without seeing each other's keys.
   */
  readonly keyPrefix?: string;
  /**
   * The longest a silently dead connection of the child queue's watch (a half-open TCP connection:
   * no FIN, no RST) goes unnoticed, in seconds (agbossjs/agboss#789; default
   * `DEFAULT_WATCH_LIVENESS_SECONDS`, 10, at least 2, at most `MAX_WATCH_LIVENESS_SECONDS`, 3600): the watch pings its connection every half of
   * it and gives the answer the other half, then warns, subscribes on a new connection and wakes
   * once.
   * Another value (0, 1, a negative or a fractional number, or one above 3600) is a `RedisSettingsError` at construction
   * (agbossjs/agboss#1029), as in the driver.
   */
  readonly watchLivenessSeconds?: number;
  /**
   * How long one command, a script included, may wait for its answer, in whole milliseconds
   * (agbossjs/agboss#928; default `DEFAULT_COMMAND_TIMEOUT`, 10 000; `MIN_COMMAND_TIMEOUT` to
   * `MAX_COMMAND_TIMEOUT`): a command past it fails as `StoreError.CallTimeout` (`store.call-timeout`,
   * source `Command`) — its outcome is unknown. It also bounds the first connect (`RedisConnectTimeoutError`).
   * Another value (0, a negative or a fractional number) is a `RedisSettingsError` at construction,
   * as in the driver.
   */
  readonly commandTimeout?: number;
}

/** The prefix of every key when the settings name none. */
export const DEFAULT_KEY_PREFIX = "agboss:";

/** The watch's liveness bound when the settings name none (agbossjs/agboss#789). */
export const DEFAULT_WATCH_LIVENESS_SECONDS = 10;

/**
 * The longest liveness bound the watch accepts, in seconds (agbossjs/agboss#1129): an hour, far
 * under the 2^31-1 ms (about 24.8 days) a Node timer holds — beyond it the timer fires at once, the
 * watch fails and the instance silently falls back to the sweep. A timer bound, not a limit of any
 * model or server.
 */
export const MAX_WATCH_LIVENESS_SECONDS = 3600;

/**
 * `seconds` when the child queue's watch can run on it — a whole number from 2 to
 * `MAX_WATCH_LIVENESS_SECONDS`, as the driver's option is checked —, else `RedisSettingsError` naming `watchLivenessSeconds`
 * (agbossjs/agboss#1029): a settings object a script or a provider builds is trusted no more than
 * the driver's options.
 */
export function checkedWatchLivenessOf(seconds: number | undefined): number | undefined {
  if (
    seconds === undefined ||
    (Number.isInteger(seconds) && seconds >= 2 && seconds <= MAX_WATCH_LIVENESS_SECONDS)
  )
    return seconds;
  throw new RedisSettingsError({
    message: `watchLivenessSeconds must be a whole number of at least 2 and at most ${String(MAX_WATCH_LIVENESS_SECONDS)}, got ${String(seconds)}`,
  });
}

/**
 * How long a command may wait for its answer when the driver gives no `commandTimeout`
 * (agbossjs/agboss#928): a quiet server fails the call within it instead of holding the step.
 */
export const DEFAULT_COMMAND_TIMEOUT = 10_000;

/** The range of a command timeout, in ms: below it nothing could finish, above it the framework's bound fires first. */
export const MIN_COMMAND_TIMEOUT = 100;
export const MAX_COMMAND_TIMEOUT = 30_000;

/**
 * `value` when it is a whole number of ms from `MIN_COMMAND_TIMEOUT` to `MAX_COMMAND_TIMEOUT`, else
 * `RedisSettingsError` naming `commandTimeout` (agbossjs/agboss#928): 0 would wait forever, and the
 * stores never do.
 */
export function checkedCommandTimeoutOf(value: number | undefined): number | undefined {
  if (
    value === undefined ||
    (Number.isInteger(value) && value >= MIN_COMMAND_TIMEOUT && value <= MAX_COMMAND_TIMEOUT)
  )
    return value;
  throw new RedisSettingsError({
    message: `commandTimeout must be a whole number of milliseconds from ${String(MIN_COMMAND_TIMEOUT)} to ${String(MAX_COMMAND_TIMEOUT)}, got ${String(value)}`,
  });
}
