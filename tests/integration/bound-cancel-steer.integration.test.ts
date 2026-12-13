/**
 * agbossjs/redis#59 at the server — what the core 0.1.3 lease methods leave in Redis.
 *
 * - #1552: a cancel bound to a hold's epoch (`requestCancel(tree, transition, { expectedHoldEpoch })`) is decided by
 *   the database's row alone; the Redis store answers the database's boolean, and only a granted mark is pushed to the
 *   cached marks and signalled on `{prefix}lease-marks`. A refused one changes no key and publishes nothing — a cache that
 *   said `c = 1` for a tree the database never cancelled would wake every watcher for nothing.
 * - #1529, `redis#32`: an operator's pending directive (`recordSteer`, `pendingSteerOf`, `claimSteer`, `clearSteer`) is a
 *   row of the database's fence only: no key, no field, no message in Redis — its instruction is free text a person
 *   wrote — and a Redis emptied under it loses nothing.
 *
 * The absence of a message is proved by order, never by a wait: a sentinel published on the same channel after the call
 * is received, and a channel delivers in order, so whatever the call published came before it.
 */
import { HoldReason, StoreClock, StoreTimeSource } from "@agboss/core";
import type { SteerRecording } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { RedisConnection } from "../../src/index.js";
import { RedisExecutionLeaseRepository } from "../../src/index.js";
import { leaseKeyOf, marksChannelOf, marksKeyOf } from "../../src/stores/leases/lease-keys.js";
import { TestApplicationContext } from "../support/application-context.js";
import { connectionOf, testKeySpace } from "../support/redis-store.js";
import { DURABLE_URL } from "../support/server.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;
const CLOCK = new StoreClock(StoreTimeSource.Database, { now: () => new Date() });
const SENTINEL = "sentinel";
const INSTRUCTION = "steer-canary-7f3a: answer in bullet points";

const recordingOf = (steerId: string): SteerRecording => ({
  steer: { steerId, maskedInstruction: INSTRUCTION, createdAt: "2026-12-13T10:00:00.000Z" },
  ownerId: "owner-1",
  transition: { tenantId: TREE.tenantId, threadId: "thread-1", actor: "ops", reason: steerId },
});

describe.skipIf(DURABLE_URL === "")("redis#59: bound cancels and steers on a server", () => {
  const space = testKeySpace("bound-cancel-steer");
  let connection: RedisConnection;
  const storeOf = (instanceId: string) =>
    new RedisExecutionLeaseRepository(
      connection,
      CLOCK,
      new TestApplicationContext(instanceId),
      space.keptIds,
    );
  const marksKey = () => marksKeyOf(space.prefix, TREE);

  /** Every key of the space and every field and value of it, as one sorted dump. */
  const dump = async (): Promise<string[]> => {
    const lines: string[] = [];
    for await (const keys of connection.native.scanIterator({ MATCH: `${space.prefix}*` }))
      for (const key of keys)
        for (const [field, value] of Object.entries(await connection.native.hGetAll(key)))
          lines.push(`${key} ${field}=${value}`);
    return lines.sort();
  };

  /** The messages `act` published on the marks' channel: those received before a sentinel published after it. */
  const messagesOf = async (act: () => Promise<void>): Promise<string[]> => {
    const channel = marksChannelOf(space.prefix);
    const subscriber = connection.subscriber();
    await subscriber.connect();
    const messages: string[] = [];
    let sentinelSeen: () => void = () => undefined;
    const sentinel = new Promise<void>((resolve) => (sentinelSeen = resolve));
    await subscriber.subscribe(channel, (message) => {
      if (message === SENTINEL) sentinelSeen();
      else messages.push(message);
    });
    try {
      await act();
      await connection.native.publish(channel, SENTINEL);
      await sentinel;
    } finally {
      await subscriber.close();
    }
    return messages;
  };

  beforeEach(async () => {
    await space.reset();
    connection = await connectionOf(space);
    space.idle.push(connection);
  });
  afterAll(async () => {
    await space.close();
  });

  it("#1552: a bound cancel the database refuses answers false, writes no Redis field and publishes nothing", async () => {
    const store = storeOf("a");
    const held = await store.raiseFrameworkHold(TREE, { reason: HoldReason.NoCompatibleBuild });
    const before = await dump();

    const messages = await messagesOf(async () => {
      expect(
        await store.requestCancel(TREE, undefined, { expectedHoldEpoch: held.holdEpoch + 1 }),
      ).toBe(false);
      expect(await dump()).toEqual(before);
    });

    expect(messages).toEqual([]);
    expect(await connection.native.hGet(marksKey(), "c")).toBeNull();
    expect(await storeOf("b").isCancelRequested(TREE)).toBe(false);
  });

  it("#1552: a bound cancel the database grants answers true, caches c = 1 and is signalled once", async () => {
    const store = storeOf("a");
    const held = await store.raiseFrameworkHold(TREE, { reason: HoldReason.NoCompatibleBuild });

    const messages = await messagesOf(async () => {
      expect(
        await store.requestCancel(TREE, undefined, { expectedHoldEpoch: held.holdEpoch }),
      ).toBe(true);
    });

    const leaseKey = leaseKeyOf(space.prefix, TREE.tenantId, TREE.rootExecutionId);
    expect(messages).toEqual([leaseKey]);
    expect(await connection.native.hGet(marksKey(), "c")).toBe("1");
    expect(await storeOf("b").isCancelRequested(TREE)).toBe(true);
  });

  it("#1529: recording, reading, claiming and clearing a steer leave Redis exactly as it was and publish nothing", async () => {
    const store = storeOf("a");
    await store.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30));
    const before = await dump();

    const messages = await messagesOf(async () => {
      await store.recordSteer(TREE, recordingOf("s-1"));
      expect((await store.claimSteer(TREE, "s-1", "call-a"))?.isFirst).toBe(true);
      await store.recordSteer(TREE, recordingOf("s-2"));
      expect((await storeOf("b").pendingSteerOf(TREE))?.steerId).toBe("s-2");
      expect(await dump()).toEqual(before);
    });

    expect(messages).toEqual([]);
    expect((await dump()).join("\n")).not.toContain("steer-canary-7f3a");
    await store.clearSteer(TREE, "s-2");
    expect(await store.pendingSteerOf(TREE)).toBeUndefined();
  });

  it("#1529: a steer is kept by the database: a Redis emptied under it still reads the pending directive", async () => {
    await storeOf("a").recordSteer(TREE, recordingOf("s-1"));

    // every key of this file's space removed (not FLUSHDB: other files share the server)
    for await (const keys of connection.native.scanIterator({ MATCH: `${space.prefix}*` }))
      if (keys.length > 0) await connection.native.unlink(keys);
    expect(await dump()).toEqual([]);

    expect(await storeOf("b").pendingSteerOf(TREE)).toMatchObject({
      steerId: "s-1",
      maskedInstruction: INSTRUCTION,
    });
  });
});
