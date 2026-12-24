/**
 * agbossjs/agboss#1029: `watchLivenessSeconds` of a settings object (a script's, a `useValue`
 * provider's) is checked as the driver's `timeouts.watchLiveness` is — a whole number of seconds, at least 2 — and a
 * value the watch cannot run on is a `RedisSettingsError` naming the field, not a watch that fails later.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_WATCH_LIVENESS_SECONDS,
  RedisConnection,
  RedisSettingsError,
} from "../../src/index.js";
import { revealing } from "../support/application-context.js";

const URL = "redis://app:secret@cache:6379/0";
const REFUSED = [
  0,
  1,
  -1,
  2.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  MAX_WATCH_LIVENESS_SECONDS + 1,
  2_147_484,
  Number.MAX_SAFE_INTEGER,
];

describe("agbossjs/agboss#1029: the watch's liveness bound in a settings object", () => {
  it.each(REFUSED)(
    "AC1: watchLivenessSeconds { %s } is a RedisSettingsError naming the field",
    (value) => {
      expect(() => new RedisConnection({ url: URL, watchLivenessSeconds: value })).toThrow(
        RedisSettingsError,
      );
      expect(() => new RedisConnection({ url: URL, watchLivenessSeconds: value })).toThrow(
        /watchLivenessSeconds must be a whole number of at least 2 and at most 3600/,
      );
    },
  );

  it.each([2, 10, MAX_WATCH_LIVENESS_SECONDS])(
    "AC1: watchLivenessSeconds { %s } is accepted",
    async (value) => {
      const connection = new RedisConnection({ url: URL, watchLivenessSeconds: value });
      expect(connection).toBeInstanceOf(RedisConnection);
      await connection.onDestroy();
    },
  );

  it("AC1: no bound set is accepted (the default)", async () => {
    const connection = new RedisConnection({ url: URL });
    expect(connection).toBeInstanceOf(RedisConnection);
    await connection.onDestroy();
  });

  it("AC2: the driver path is checked the same: its liveness (ms) in whole seconds, at least 2", () => {
    const resolved = (watchLiveness: number) => ({
      kind: "redis",
      url: revealing(URL),
      watchLiveness,
    });
    expect(() => new RedisConnection(resolved(1000))).toThrow(
      /watchLivenessSeconds must be a whole number of at least 2/,
    );
    expect(() => new RedisConnection(resolved(2500))).toThrow(
      /watchLivenessSeconds must be a whole number of at least 2/,
    );
    expect(() => new RedisConnection(resolved(3_601_000))).toThrow(/at most 3600, got 3601/);
    expect(() => new RedisConnection(resolved(2_147_484_000))).toThrow(RedisSettingsError);
  });

  it("AC1: the documented maximum is accepted on the driver path", async () => {
    const connection = new RedisConnection({
      kind: "redis",
      url: revealing(URL),
      watchLiveness: 3_600_000,
    });
    expect(connection.watchLivenessSeconds).toBe(3600);
    await connection.onDestroy();
  });
});
