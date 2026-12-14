/**
 * agbossjs/agboss#1471, #1472 (decisions 25 & 46) on the real server: the data map and the Redis
 * part of an erasure, proven by reading the raw keys — never through a store. A canary sits in every
 * field of every key the package writes (a child's first state and failure, a pause's reason in the
 * cached marks), for two tenants and for two trees of one tenant; after an erasure the keys of the
 * erased tree hold none of it and everything of the others stays. The flag `e` of a tree's marks is
 * permanent: set after the database's `erased_at`, it refuses a late child save and keeps a push already
 * in flight from bringing the reason or the hold back (#1604: the database refuses a late command itself);
 * the lease keys, with their tokens, stay.
 */
import {
  ChildPlacement,
  ErasureKind,
  ExecutionError,
  ExecutionRecordStatus,
  HoldReason,
  InterruptMode,
  StoreClock,
  StoreTimeSource,
  type ErasureScope,
  type QueuedChildExecution,
} from "@agboss/core";
import { dataMapOf } from "@agboss/core/stores";
import { seconds } from "@agboss/core/units";
import { VirtualClock } from "@agboss/core/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  RedisChildExecutionQueueRepository,
  RedisExecutionLeaseRepository,
  RedisRateLimitRepository,
} from "../../src/index.js";
import { keyOf } from "../../src/connection/scripts.js";
import { marksKeyOf } from "../../src/stores/leases/lease-keys.js";
import { RedisClusterCoordinator } from "../../src/stores/leases/redis-cluster-coordinator.js";
import { TestApplicationContext } from "../support/application-context.js";
import { sweepKeys } from "../support/key-sweep.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { connectionOf, testKeySpace } from "../support/redis-store.js";
import { DURABLE_URL } from "../support/server.js";

const clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));
const LEASE = seconds(30);

const tenant = (tenantId: string): ErasureScope => ({ kind: ErasureKind.Tenant, tenantId });
const treeOf = (tenantId: string, rootExecutionId: string) => ({ tenantId, rootExecutionId });

describe.skipIf(DURABLE_URL === "")("the data map and the erasure on the real server", () => {
  const space = testKeySpace("erasure");
  // every case starts on an empty key space: a child an earlier case left queued is the next one's first claim
  beforeEach(async () => {
    await space.reset();
  });
  afterAll(async () => {
    await space.close();
  });

  const stores = async (instanceId = "instance-1") => {
    const connection = await connectionOf(space);
    space.idle.push(connection);
    const application = new TestApplicationContext(instanceId);
    const storeClock = new StoreClock(StoreTimeSource.Test, clock);
    return {
      connection,
      leases: new RedisExecutionLeaseRepository(connection, storeClock, application, space.keptIds),
      queue: new RedisChildExecutionQueueRepository(
        connection,
        clock,
        application,
        new RecordingLogger(),
      ),
      limits: new RedisRateLimitRepository(connection, clock, application),
    };
  };

  /** The id of a tree's child: unique in its tenant, as an execution id is (the row's key is the tenant and the id). */
  const idOf = (root: string, id: string): string => `${root}-${id}`;

  const child = (tenantId: string, root: string, id: string): QueuedChildExecution => ({
    ...{ tenantId, executionId: idOf(root, id), rootExecutionId: root, parentExecutionId: root },
    ...{ rootWorkflow: "flow", workflow: "child", depth: 2 },
    ...{ run: `{"canary":"run-${tenantId}-${root}-${id}"}`, queuedAt: new Date(0) },
    ...{ status: ExecutionRecordStatus.Queued },
  });

  /** Executes the erasure the core's engine runs: the database first (`markErased` of each tree), then the queue's rows. */
  const erase = async (
    s: Awaited<ReturnType<typeof stores>>,
    scope: ErasureScope,
    roots: readonly string[],
  ) => {
    for (const root of roots) await s.leases.markErased(treeOf(scope.tenantId, root));
    return s.queue.eraseData({ scope, keys: () => Promise.resolve({ roots, threads: [] }) });
  };

  it("an erasure leaves nothing of the erased tree's children and everything of the other tenant's and the other tree's", async () => {
    const s = await stores();
    // a canary in every field: the child's first state (run), its failure, the pause reason of its tree's marks
    for (const [tenantId, root] of [
      ["t-a", "root-1"],
      ["t-a", "root-2"],
      ["t-b", "root-1"],
    ] as const) {
      await s.queue.saveIfAbsent(child(tenantId, root, "c-1"));
      await s.queue.saveIfAbsent(child(tenantId, root, "c-2"));
      await s.leases.acquire(tenantId, root, LEASE);
      await s.leases.requestPause(treeOf(tenantId, root), {
        mode: InterruptMode.AfterStep,
        reason: `reason-${tenantId}-${root}`,
      });
    }
    await s.queue.claimFirstByStatusQueuedOrderByDepthDesc();
    const before = await sweepKeys(s.connection);
    expect(before.some((key) => key.text.includes("run-t-a-root-1-c-1"))).toBe(true);

    const report = await erase(s, tenant("t-a"), ["root-1"]);

    const after = (await sweepKeys(s.connection)).map((key) => key.text).join("\n");
    expect(report.erased).toEqual({ child: 2 });
    expect(after).not.toContain("run-t-a-root-1");
    expect(after).not.toContain("reason-t-a-root-1");
    for (const kept of ["run-t-a-root-2-c-1", "run-t-a-root-2-c-2", "run-t-b-root-1-c-1"])
      expect(after).toContain(kept);
    expect(after).toContain("reason-t-a-root-2");
    expect(after).toContain("reason-t-b-root-1");
  });

  it("a child's failure, a payload, goes with its row", async () => {
    const s = await stores();
    await s.queue.saveIfAbsent(child("t-f", "root-1", "c-1"));
    await s.queue.claimFirstByStatusQueuedOrderByDepthDesc();
    await s.queue.completeByTenantIdAndExecutionId("t-f", idOf("root-1", "c-1"), {
      status: ExecutionRecordStatus.Failed,
      failure: '{"canary":"failure-t-f"}',
    });
    expect((await sweepKeys(s.connection)).some((key) => key.text.includes("failure-t-f"))).toBe(
      true,
    );

    await erase(s, tenant("t-f"), ["root-1"]);

    expect((await sweepKeys(s.connection)).some((key) => key.text.includes("failure-t-f"))).toBe(
      false,
    );
  });

  it("the lease keys stay with their tokens, the flag `e` is set and no reason is left", async () => {
    const s = await stores();
    const lease = await s.leases.acquire("t-l", "root-1", LEASE);
    await s.leases.requestPause(treeOf("t-l", "root-1"), {
      mode: InterruptMode.Immediate,
      reason: "reason-t-l",
    });
    expect(
      await s.connection.native.hGet(marksKeyOf(space.prefix, treeOf("t-l", "root-1")), "r"),
    ).toBe("reason-t-l");

    await erase(s, tenant("t-l"), ["root-1"]);

    const marks = marksKeyOf(space.prefix, treeOf("t-l", "root-1"));
    expect(await s.connection.native.hGet(marks, "e")).toBe("1");
    expect(await s.connection.native.hGet(marks, "r")).toBeNull();
    const leaseKey = keyOf(space.prefix, "lease", "t-l", "root-1");
    expect(await s.connection.native.hGet(leaseKey, "e")).toBe(String(lease?.token));
    expect(await s.connection.native.pTTL(leaseKey)).toBe(-1);
  });

  it("a child saved late into an erased tree is refused, one of another tree is not", async () => {
    const s = await stores();
    await erase(s, tenant("t-s"), ["root-1"]);

    await expect(s.queue.saveIfAbsent(child("t-s", "root-1", "late"))).rejects.toMatchObject({
      code: "execution.erased",
    });
    expect(
      await s.queue.findByTenantIdAndExecutionId("t-s", idOf("root-1", "late")),
    ).toBeUndefined();
    expect(await s.queue.saveIfAbsent(child("t-s", "root-2", "other-tree"))).toBe(true);
    expect(await s.queue.saveIfAbsent(child("t-s2", "root-1", "other-tenant"))).toBe(true);
    expect((await s.queue.countByStatus()).queued).toBeGreaterThanOrEqual(2);
  });

  it("a requeue into an erased tree is refused too: the row that was there is gone", async () => {
    const s = await stores();
    await s.queue.saveIfAbsent(child("t-r", "root-1", "c-1"));
    await s.queue.claimFirstByStatusQueuedOrderByDepthDesc();
    await s.queue.completeByTenantIdAndExecutionId("t-r", idOf("root-1", "c-1"), {
      status: ExecutionRecordStatus.Paused,
    });
    await erase(s, tenant("t-r"), ["root-1"]);

    await expect(s.queue.saveIfAbsent(child("t-r", "root-1", "c-1"))).rejects.toMatchObject({
      code: "execution.erased",
    });
  });

  /** The cluster's side alone: what a push already in flight when the erasure ran writes into the cache. */
  const pusherOf = (s: Awaited<ReturnType<typeof stores>>) =>
    new RedisClusterCoordinator(
      s.connection,
      new StoreClock(StoreTimeSource.Test, clock),
      new TestApplicationContext(),
    );
  const CLEARED: readonly string[] = ["r", "ho", "hr", "hb", "ha", "hl"];
  const HELD = { reason: HoldReason.CheckpointUnreadable, heldAt: 1_000, holdEpoch: 3 } as const;

  it("#1604: a late command on an erased tree is refused by the database and pushes nothing; a push already in flight brings back neither the reason nor the hold", async () => {
    const s = await stores();
    const tree = treeOf("t-p", "root-1");
    await s.leases.acquire("t-p", "root-1", LEASE);
    await s.leases.raiseFrameworkHold(tree, { reason: HoldReason.NoCompatibleBuild });
    await s.leases.requestPause(tree, { mode: InterruptMode.AfterStep, reason: "before" });
    const marks = marksKeyOf(space.prefix, tree);
    expect(await s.connection.native.hGet(marks, "ho")).toBe("1");
    await erase(s, tenant("t-p"), ["root-1"]);
    const erased = await s.connection.native.hGetAll(marks);

    await expect(
      s.leases.requestPause(tree, {
        mode: InterruptMode.Immediate,
        reason: "reason-after-erasure",
      }),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
    expect(await s.connection.native.hGetAll(marks)).toEqual(erased);
    await pusherOf(s).publishMarks(tree, {
      isCancelRequested: false,
      pause: { mode: InterruptMode.Immediate, reason: "reason-after-erasure" },
      hold: { ...HELD, liftAt: null, heldByBuildId: "b-late" },
    });

    // the erasure itself dropped the reason and the whole hold from the cache, in one script
    expect(erased).toMatchObject({ e: "1", p: "after-step" });
    expect(Object.keys(erased).filter((field) => CLEARED.includes(field))).toEqual([]);
    for (const field of CLEARED) expect(await s.connection.native.hExists(marks, field)).toBe(0);
    expect(await s.connection.native.hGet(marks, "p")).toBe("immediate");
    expect(await s.connection.native.hGet(marks, "e")).toBe("1");
    const keys = await sweepKeys(s.connection);
    expect(keys.some((key) => /reason-after-erasure|b-late|before/u.test(key.text))).toBe(false);
  });

  it("the flag is permanent: a later push of marks, one that names no pause, and a second erasure leave it set", async () => {
    const s = await stores();
    const tree = treeOf("t-e", "root-1");
    await erase(s, tenant("t-e"), ["root-1"]);
    const marks = marksKeyOf(space.prefix, tree);

    await expect(s.leases.requestCancel(tree)).rejects.toBeInstanceOf(ExecutionError.Erased);
    await pusherOf(s).publishMarks(tree, { isCancelRequested: true });
    await pusherOf(s).publishMarks(tree, {
      isCancelRequested: false,
      hold: { ...HELD, liftAt: 9 },
    });
    await erase(s, tenant("t-e"), ["root-1"]);

    expect(await s.connection.native.hGetAll(marks)).toEqual({ e: "1", c: "1" });
    expect(await s.connection.native.pTTL(marks)).toBe(-1);
  });

  it("runs no SCAN and no KEYS: removing a tree's rows is one script per tree", async () => {
    const s = await stores();
    for (let at = 0; at < 20; at += 1)
      await s.queue.saveIfAbsent(child("t-n", "root-1", `c-${String(at)}`));
    const seen: string[] = [];
    const watched = new Proxy(s.connection.native, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          seen.push(String(property));
          return Reflect.apply(value, target, args) as unknown;
        };
      },
    });
    Object.defineProperty(s.connection, "client", { value: watched });

    await s.queue.eraseData({
      scope: tenant("t-n"),
      keys: () => Promise.resolve({ roots: ["root-1"], threads: [] }),
    });

    expect(seen.filter((name) => /scan|keys/iu.test(name))).toEqual([]);
    expect(seen.filter((name) => /^eval/iu.test(name)).length).toBe(1);
  });

  it("hold: cached by epoch, an older push ignored, one that names none clears it (#1458)", async () => {
    const s = await stores();
    const tree = treeOf("t-h", "root-1");
    const marks = marksKeyOf(space.prefix, tree);
    const coordinator = (await import("../../src/stores/leases/redis-cluster-coordinator.js"))
      .RedisClusterCoordinator;
    const pusher = new coordinator(
      s.connection,
      new StoreClock(StoreTimeSource.Test, clock),
      new TestApplicationContext(),
    );
    const hold = (epoch: number, extra: object = {}) => ({
      ...{ reason: HoldReason.CheckpointUnreadable, heldAt: 1_000 * epoch, holdEpoch: epoch },
      ...{ liftAt: null, ...extra },
    });

    await pusher.publishMarks(tree, {
      isCancelRequested: false,
      hold: hold(2, { heldByBuildId: "b-2" }),
    });
    await pusher.publishMarks(tree, {
      isCancelRequested: false,
      hold: hold(1, { heldByBuildId: "b-1" }),
    });

    expect(await s.connection.native.hGetAll(marks)).toMatchObject({
      ...{ ho: "2", hr: "checkpoint-unreadable", hb: "b-2", ha: "2000" },
    });
    await pusher.publishMarks(tree, { isCancelRequested: false, hold: hold(2, { liftAt: 5_000 }) });
    expect(await s.connection.native.hGet(marks, "hl")).toBe("5000");
    expect(await s.connection.native.hGet(marks, "hb")).toBeNull();
    await pusher.publishMarks(tree, { isCancelRequested: false });
    expect(await s.connection.native.hKeys(marks)).not.toEqual(expect.arrayContaining(["ho"]));
  });

  it("the data map is the keys' truth, 1 to 1: every key kind a store writes is declared, with exactly its fields", async () => {
    const s = await stores();
    const tree = treeOf("t-m", "root-1");
    await s.leases.acquire("t-m", "root-1", LEASE);
    await s.leases.requestPause(tree, { mode: InterruptMode.Immediate, reason: "r" });
    await s.queue.saveIfAbsent(child("t-m", "root-1", "queued"));
    await s.queue.saveIfAbsent({
      ...child("t-m", "root-1", "isolated"),
      placement: ChildPlacement.IsolatedWorker,
    });
    await s.queue.saveIfAbsent(child("t-m", "root-1", "running"));
    await s.queue.claimFirstByStatusQueuedOrderByDepthDesc();
    await s.limits.acquire("limit-key", 2, seconds(10));
    await s.limits.addToWindow("limit-key", 3, seconds(60));
    await s.limits.pauseUntil("limit-key", new Date(Date.now() + 5_000));
    await s.leases.markErased(tree);
    const declared = new Map(
      [
        RedisExecutionLeaseRepository,
        RedisChildExecutionQueueRepository,
        RedisRateLimitRepository,
      ].flatMap((store) => Object.entries(dataMapOf(store)?.collections ?? {})),
    );

    const swept = await sweepKeys(s.connection);

    const kinds = new Set(swept.map((key) => key.kind));
    expect([...kinds].filter((kind) => !declared.has(kind))).toEqual([]);
    expect([...declared.keys()].filter((kind) => !kinds.has(kind))).toEqual([]);
    for (const key of swept.filter((one) => one.type === "hash")) {
      const columns = Object.keys(declared.get(key.kind)?.columns ?? {});
      // the amounts of a window are a hash from each entry (its member) to the amount: the fields are members, whatever their names
      const fields = key.kind === "rate-limit-window-amounts" ? ["member"] : key.fields;
      expect(
        fields.filter((field) => !columns.includes(field)),
        key.key,
      ).toEqual([]);
    }
  });
});
