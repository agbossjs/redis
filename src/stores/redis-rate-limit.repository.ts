import { randomUUID } from "node:crypto";
import {
  ApplicationContext,
  Clock,
  Injectable,
  RateLimitRepository,
  type DataMap,
  type RateLimitLease,
  type StoreDescriptor,
} from "@agboss/core";
import { assertValidInstant, StoreError } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { z } from "zod";
import { RedisConnection } from "../connection/redis-connection.js";
import { writing } from "../connection/outcome.js";
import { keyOf, runScript, type RedisScript } from "../connection/scripts.js";
import { REDIS_RATE_LIMIT_DATA_MAP } from "./redis-data-maps.js";
import { ADD_TO_WINDOW, PAUSE, RENEW_SLOT, TAKE_SLOT } from "./rate-limits/rate-limit-scripts.js";

/** How long a key outlives the last thing in it that can matter (a slot's or a pause's end). */
const KEPT_PAST_END: Milliseconds = 3_600_000 as Milliseconds;

const Total = z.string().transform(Number).pipe(z.number());

/**
 * `RateLimitRepository` on Redis (agbossjs/agboss#693): the slots of a key one sorted set (slot →
 * its end), a window its entries and amounts, a pause one string — every atomic operation one Lua
 * script (`rate-limits/rate-limit-scripts.ts`), so of two instances at the last free slot exactly
 * one takes it and a window's limit is never passed by two counts at once. Times are the framework
 * `Clock`'s (the contract; the core's A10: slots are not money). Each key expires an hour after
 * the last thing in it can matter. On any backend beside the leases (#526).
 */
@Injectable({ deps: [RedisConnection, Clock, ApplicationContext], effect: "writes-db" })
export class RedisRateLimitRepository extends RateLimitRepository {
  /** Its own backend: the store a `@ClusterStorage` of `RedisDriver` is made of (agbossjs/agboss#1321, #1324). */
  static readonly store: StoreDescriptor = { backend: "redis" };

  /** What the keys keep of a person (#1470, ADR-0037): ids, counts, amounts and times; no content, nothing to erase. */
  static readonly dataMap: DataMap = REDIS_RATE_LIMIT_DATA_MAP;

  constructor(
    private readonly connection: RedisConnection,
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async acquire(
    key: string,
    maxSlots: number,
    lease: Milliseconds,
  ): Promise<RateLimitLease | undefined> {
    const now = this.clock.now().getTime();
    const slotId = randomUUID();
    const expiresAt = new Date(now + lease);
    const taken = await this.#run(
      TAKE_SLOT,
      [this.#key("slots", key)],
      [
        ...[slotId, String(maxSlots), String(expiresAt.getTime()), String(now)],
        String(lease + KEPT_PAST_END),
      ],
    );
    if (taken !== 1) return undefined;
    return { key, slotId, holderInstanceId: this.applicationContext.instanceId, expiresAt };
  }

  async renew(rateLimitLease: RateLimitLease, lease: Milliseconds): Promise<boolean> {
    const now = this.clock.now().getTime();
    const renewed = await this.#run(
      RENEW_SLOT,
      [this.#key("slots", rateLimitLease.key)],
      [...[rateLimitLease.slotId, String(now + lease), String(now)], String(lease + KEPT_PAST_END)],
    );
    return renewed === 1;
  }

  async release(rateLimitLease: RateLimitLease): Promise<void> {
    await writing("ZREM", () =>
      this.connection.client.zRem(this.#key("slots", rateLimitLease.key), rateLimitLease.slotId),
    );
  }

  async addToWindow(
    key: string,
    amount: number,
    window: Milliseconds,
    limit?: number,
  ): Promise<number | undefined> {
    const now = this.clock.now().getTime();
    const total = await this.#run(
      ADD_TO_WINDOW,
      [this.#key("window", key), this.#key("window-amounts", key)],
      [
        ...[String(now), String(window), String(amount), limit === undefined ? "" : String(limit)],
        ...[randomUUID(), String(window + KEPT_PAST_END)],
      ],
    );
    return total === null ? undefined : Total.parse(total);
  }

  async clearWindow(key: string): Promise<void> {
    await writing("DEL", () =>
      this.connection.client.del([this.#key("window", key), this.#key("window-amounts", key)]),
    );
  }

  async pauseUntil(key: string, until: Date): Promise<void> {
    // an Invalid Date is NaN in the script's arguments: refused before anything is sent
    assertValidInstant(until, "until", "rate-limit pause");
    const left = Math.max(0, until.getTime() - this.clock.now().getTime());
    await this.#run(
      PAUSE,
      [this.#key("pause", key)],
      [String(until.getTime()), String(left + KEPT_PAST_END)],
    );
  }

  async pausedUntil(key: string): Promise<Date | undefined> {
    const stored = await this.connection.client.get(this.#key("pause", key));
    // no pause key: not paused. A value that is no whole number of ms is not "not paused" (a payment
    // chain would go on past a pause it cannot read): loud, the field named, the value never
    if (stored === null) return undefined;
    if (!/^-?\d+$/u.test(stored))
      throw new StoreError.UnreadableRecord({ record: "rate-limit pause", fields: "until" });
    const until = Number(stored);
    return until > this.clock.now().getTime() ? new Date(until) : undefined;
  }

  #key(kind: string, key: string): string {
    return keyOf(this.connection.keyPrefix, `rate-limit-${kind}`, key);
  }

  #run(script: RedisScript, keys: readonly string[], args: readonly string[]): Promise<unknown> {
    return runScript(this.connection.client, script, keys, args);
  }
}
