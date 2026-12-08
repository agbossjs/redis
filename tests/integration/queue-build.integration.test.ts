/**
 * agbossjs/agboss#1465 (ADR-0043) on the real server, beyond the core's cases
 * (`child-execution-queue-build*.cases.ts`, run by `storeConformance`): the claim's eligibility is read
 * inside its script, so a row written by hand, a hash that looks like a delimiter, a long allowlist, a
 * queue full of rows the claimer may not take and two builds claiming at once all end as the rule
 * says — and a requeue writes the four fields of the build that queues it, none of the old row's.
 */
import {
  ChildPlacement,
  ExecutionRecordStatus,
  type ChildClaimEligibility,
  type QueuedChildExecution,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { RedisChildExecutionQueueRepository } from "../../src/index.js";
import { keyOf } from "../../src/connection/scripts.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { TestApplicationContext } from "../support/application-context.js";
import { connectionOf, testKeySpace } from "../support/redis-store.js";
import { DURABLE_URL } from "../support/server.js";

const ENTRY = "flow:flow:launch";
const clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));

const child = (id: string, extra: Partial<QueuedChildExecution> = {}): QueuedChildExecution => ({
  ...{ tenantId: "default", executionId: id, rootExecutionId: "root-1" },
  ...{ parentExecutionId: "root-1", rootWorkflow: "flow", workflow: "child", depth: 2, run: "{}" },
  ...{ status: ExecutionRecordStatus.Queued, queuedAt: new Date(0) },
  ...{ buildId: "v1", snapshotHash: "h1", buildSequence: 1, entryKey: ENTRY },
  ...extra,
});

const allow = (
  buildSequence: number,
  ...entries: readonly (readonly [string, string])[]
): ChildClaimEligibility => ({
  buildSequence,
  entries: entries.map(([snapshotHash, entryKey]) => ({ snapshotHash, entryKey })),
});

describe.skipIf(DURABLE_URL === "")("the child queue's claim by build on the real server", () => {
  const space = testKeySpace("queue-build");
  // every case starts on an empty queue: a row an earlier case left queued is claimable by the next
  beforeEach(async () => {
    await space.reset();
  });
  afterAll(async () => {
    await space.close();
  });

  const queueOf = async (instanceId = "instance-1") => {
    const connection = await connectionOf(space);
    space.idle.push(connection);
    const queue = new RedisChildExecutionQueueRepository(
      connection,
      clock,
      new TestApplicationContext(instanceId),
      new RecordingLogger(),
    );
    return { connection, queue };
  };
  const rowKey = (id: string) => keyOf(space.prefix, "child", "default", id);

  it("a row the claimer may take is claimed with its build fields intact; one it may not stays queued", async () => {
    const { queue } = await queueOf();
    await queue.saveIfAbsent(child("old", { buildSequence: 1 }));
    await queue.saveIfAbsent(child("new", { buildId: "v2", buildSequence: 2, depth: 5 }));

    const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY]));

    expect(claimed).toMatchObject({ executionId: "old", snapshotHash: "h1", buildSequence: 1 });
    expect(await queue.findByTenantIdAndExecutionId("default", "new")).toMatchObject({
      status: ExecutionRecordStatus.Queued,
    });
  });

  it("a hash or a launch point that holds a delimiter, a space, a newline or non-ASCII text is matched as the text it is", async () => {
    const { queue } = await queueOf();
    const hash = 'sha:1 "x"\né中,|';
    const entry = "a:b:c\td";
    await queue.saveIfAbsent(child("odd", { snapshotHash: hash, entryKey: entry }));

    expect(
      await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, [hash.slice(0, -1), entry])),
    ).toBeUndefined();
    expect(
      await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, [hash, `${entry} `])),
    ).toBeUndefined();
    expect(
      (await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, [entry, hash], [hash, entry])))
        ?.executionId,
    ).toBe("odd");
  });

  it("an empty snapshot hash is a snapshot: it needs a pair like any other", async () => {
    const { queue } = await queueOf();
    await queue.saveIfAbsent(child("empty", { snapshotHash: "" }));

    expect(await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1))).toBeUndefined();
    expect(
      (await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["", ENTRY])))?.executionId,
    ).toBe("empty");
  });

  it("rows written by hand that cannot be read as a rank are not claimed (fail closed), whatever the claimer's rank", async () => {
    const { connection, queue } = await queueOf();
    await queue.saveIfAbsent(child("bad-rank"));
    await queue.saveIfAbsent(child("no-rank"));
    await connection.native.hSet(rowKey("bad-rank"), "buildSequence", "x1");
    await connection.native.hDel(rowKey("no-rank"), "buildSequence");

    expect(
      await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1_000_000, ["h1", ENTRY])),
    ).toBeUndefined();
    expect(await connection.native.hGet(rowKey("bad-rank"), "status")).toBe("queued");
    expect(await connection.native.hGet(rowKey("no-rank"), "status")).toBe("queued");
  });

  it("a row with no snapshot hash is claimed whatever its other build fields say", async () => {
    const { connection, queue } = await queueOf();
    await queue.saveIfAbsent(child("legacy"));
    await connection.native.hDel(rowKey("legacy"), ["snapshotHash"]);

    expect((await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(0)))?.executionId).toBe(
      "legacy",
    );
  });

  it("an allowlist of a thousand pairs finds the one pair at its end, and a miss costs no claim", async () => {
    const { queue } = await queueOf();
    await queue.saveIfAbsent(child("c-1", { snapshotHash: "h-999", entryKey: "k-999" }));
    const pairs = Array.from({ length: 1_000 }, (_, at): [string, string] => [
      `h-${String(at)}`,
      `k-${String(at)}`,
    ]);

    expect(
      await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ...pairs.slice(0, 999))),
    ).toBeUndefined();
    expect(
      (await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ...pairs)))?.executionId,
    ).toBe("c-1");
  });

  it("two hundred rows the claimer may not take ahead of the one it may do not hide it", async () => {
    const { queue } = await queueOf();
    for (let at = 0; at < 200; at += 1)
      await queue.saveIfAbsent(child(`new-${String(at)}`, { buildSequence: 2, depth: 9 }));
    await queue.saveIfAbsent(child("mine", { buildSequence: 1, depth: 2 }));

    const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY]));

    expect(claimed?.executionId).toBe("mine");
    expect((await queue.countByStatus()).queued).toBe(200);
  });

  it("a build with no eligibility (an instance with no build) claims any row, the filter is off", async () => {
    const { queue } = await queueOf();
    await queue.saveIfAbsent(child("c-1", { buildSequence: 99, snapshotHash: "unknown" }));

    expect((await queue.claimFirstByStatusQueuedOrderByDepthDesc())?.executionId).toBe("c-1");
  });

  it("two builds claiming at once: the one that may gets the child, once, over many rounds", async () => {
    const { queue: older } = await queueOf("older");
    const { queue: newer } = await queueOf("newer");
    for (let round = 0; round < 25; round += 1) {
      const id = `race-${String(round)}`;
      await newer.saveIfAbsent(
        child(id, { buildId: "v2", snapshotHash: "h2", buildSequence: 2, rootExecutionId: id }),
      );

      const claims = await Promise.all([
        older.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY])),
        newer.claimFirstByStatusQueuedOrderByDepthDesc(allow(2, ["h1", ENTRY], ["h2", ENTRY])),
        older.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY])),
      ]);

      expect(
        claims.filter((found) => found !== undefined).map((found) => found.instanceId),
      ).toEqual(["newer"]);
    }
  });

  it("the isolated listing and the targeted claim keep to the same rule", async () => {
    const { queue } = await queueOf();
    const isolated = { placement: ChildPlacement.IsolatedWorker } as const;
    await queue.saveIfAbsent(child("ok", { ...isolated, depth: 2 }));
    await queue.saveIfAbsent(child("newer", { ...isolated, depth: 3, buildSequence: 2 }));
    await queue.saveIfAbsent(child("other", { ...isolated, depth: 4, snapshotHash: "h9" }));
    const mine = allow(1, ["h1", ENTRY]);

    expect(
      (await queue.findQueuedIsolatedWorkerChildren(10, mine)).map((one) => one.executionId),
    ).toEqual(["ok"]);
    expect(
      (await queue.findQueuedIsolatedWorkerChildren(10)).map((one) => one.executionId),
    ).toEqual(["other", "newer", "ok"]);
    expect(
      await queue.claimIsolatedWorkerByTenantIdAndExecutionId("default", "newer", mine),
    ).toBeUndefined();
    expect(
      await queue.claimIsolatedWorkerByTenantIdAndExecutionId("default", "other", mine),
    ).toBeUndefined();
    expect(
      (await queue.claimIsolatedWorkerByTenantIdAndExecutionId("default", "ok", mine))?.status,
    ).toBe(ExecutionRecordStatus.Running);
  });

  it("the listing's limit counts the rows the claimer may take, not the ones it skipped", async () => {
    const { queue } = await queueOf();
    const isolated = { placement: ChildPlacement.IsolatedWorker } as const;
    for (let at = 0; at < 5; at += 1)
      await queue.saveIfAbsent(
        child(`skip-${String(at)}`, { ...isolated, depth: 9, buildSequence: 2 }),
      );
    await queue.saveIfAbsent(child("a", { ...isolated, depth: 3 }));
    await queue.saveIfAbsent(child("b", { ...isolated, depth: 2 }));

    const listed = await queue.findQueuedIsolatedWorkerChildren(2, allow(1, ["h1", ENTRY]));

    expect(listed.map((one) => one.executionId)).toEqual(["a", "b"]);
  });

  it("a requeue writes the four fields of the build that queues it, and none of the old row's", async () => {
    const { connection, queue } = await queueOf();
    await queue.saveIfAbsent(child("c-1"));
    const claimed = await queue.claimFirstByStatusQueuedOrderByDepthDesc(allow(1, ["h1", ENTRY]));
    await queue.completeByTenantIdAndExecutionId("default", "c-1", {
      status: ExecutionRecordStatus.Paused,
    });

    // answered by a build with no identity of its own: the row it writes names none
    expect(claimed?.executionId).toBe("c-1");
    expect(
      await queue.saveIfAbsent(
        child("c-1", {
          buildId: undefined,
          snapshotHash: undefined,
          buildSequence: undefined,
          entryKey: undefined,
        }),
      ),
    ).toBe(true);
    expect(await connection.native.hKeys(rowKey("c-1"))).not.toEqual(
      expect.arrayContaining(["snapshotHash"]),
    );

    // and by build v2: its identity replaces the old one entirely
    await queue.claimFirstByStatusQueuedOrderByDepthDesc();
    await queue.completeByTenantIdAndExecutionId("default", "c-1", {
      status: ExecutionRecordStatus.Paused,
    });
    await queue.saveIfAbsent(
      child("c-1", { buildId: "v2", snapshotHash: "h2", buildSequence: 2, entryKey: "x:x:y" }),
    );
    expect(await queue.findByTenantIdAndExecutionId("default", "c-1")).toMatchObject({
      ...{ buildId: "v2", snapshotHash: "h2", buildSequence: 2, entryKey: "x:x:y" },
    });
  });
});
