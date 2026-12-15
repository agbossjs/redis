import {
  ErasureKind,
  ExecutionError,
  ExecutionRecordStatus,
  type ErasureScope,
  type QueuedChildExecution,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { RedisChildExecutionQueueRepository } from "../../src/index.js";
import {
  CLAIM,
  CLAIM_ISOLATED,
  DELETE_TREE,
  QUEUED_ISOLATED,
  SAVE,
} from "../../src/stores/queue/queue-scripts.js";
import { TestApplicationContext } from "../support/application-context.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { scriptedConnection, type ScriptRun } from "../support/scripted-connection.js";

/**
 * #1465 (ADR-0043) and #1471 (decisions 25 & 46) on Redis, what the queue sends the server: the
 * four build fields of a child and the tree's marks key with a save, the claimer's eligibility with
 * each of the three claims, and one `DELETE_TREE` per root of an erasure. A scripted client: the
 * scripts' behaviour on a server is the integration tests'.
 */
const PREFIX = "t:";
const QUEUED_AT = new Date("2026-01-05T09:00:00.000Z");
const ENTRY = "flow:flow:launch";
const ALLOW = {
  buildSequence: 2,
  entries: [{ snapshotHash: "h1", entryKey: ENTRY }],
} as const;
const ALLOW_ARGS = ["1", "2", "h1", ENTRY];

function scripted(reply: (run: ScriptRun) => unknown) {
  const { connection, runs } = scriptedConnection(reply, { keyPrefix: PREFIX });
  const store = new RedisChildExecutionQueueRepository(
    connection,
    new VirtualClock(new Date(5_000)),
    new TestApplicationContext("instance-1"),
    new RecordingLogger(),
  );
  return { store, calls: runs };
}

const childOf = (extra: Partial<QueuedChildExecution> = {}): QueuedChildExecution => ({
  ...{ tenantId: "default", executionId: "child-1", rootExecutionId: "root-1" },
  ...{ parentExecutionId: "root-1", rootWorkflow: "flow", workflow: "child", depth: 2 },
  ...{ status: ExecutionRecordStatus.Queued, run: "{}", queuedAt: QUEUED_AT },
  ...extra,
});

const ROW = [
  ...["tenantId", "default", "executionId", "child-1", "rootExecutionId", "root-1"],
  ...["parentExecutionId", "root-1", "rootWorkflow", "flow", "workflow", "child", "depth", "2"],
  ...["status", "running", "run", "{}", "queuedAt", String(QUEUED_AT.getTime())],
];

const tenantScope = (tenantId: string): ErasureScope => ({ kind: ErasureKind.Tenant, tenantId });
const target = (roots: readonly string[], scope = tenantScope("default")) => ({
  scope,
  keys: () => Promise.resolve({ roots, threads: [] }),
});

describe("the build of a queued child on Redis (#1465)", () => {
  it("a save writes the four fields of the child's build into its row, a requeue's too", async () => {
    const { store, calls } = scripted(() => 1);
    const built = {
      ...{ buildId: "v2", snapshotHash: "h2", buildSequence: 2, entryKey: ENTRY },
    } as const;

    await store.saveIfAbsent(childOf(built));

    const fields = calls[0]?.args.slice(5) ?? [];
    expect(fields).toEqual(
      expect.arrayContaining(["buildId", "v2", "snapshotHash", "h2", "buildSequence", "2"]),
    );
    expect(fields).toEqual(expect.arrayContaining(["entryKey", ENTRY]));
  });

  it("a child that names no build writes none of the four", async () => {
    const { store, calls } = scripted(() => 1);

    await store.saveIfAbsent(childOf());

    const names = (calls[0]?.args.slice(5) ?? []).filter((_, at) => at % 2 === 0);
    for (const name of ["buildId", "snapshotHash", "buildSequence", "entryKey"])
      expect(names).not.toContain(name);
  });

  it("a rank that is no whole number is refused before the save is sent", async () => {
    const { store, calls } = scripted(() => 1);

    await expect(
      store.saveIfAbsent(childOf({ snapshotHash: "h1", buildSequence: Number.NaN })),
    ).rejects.toThrow();

    expect(calls).toEqual([]);
  });

  it("the claim sends no filter without an eligibility, and the claimer's rank and pairs with one", async () => {
    const { store, calls } = scripted(() => null);

    await store.claimFirstByStatusQueuedOrderByDepthDesc();
    await store.claimFirstByStatusQueuedOrderByDepthDesc(ALLOW);

    expect(calls.map((call) => call.script)).toEqual([CLAIM.sha, CLAIM.sha]);
    expect(calls[0]?.args).toEqual([`${PREFIX}child:`, "instance-1", "5000", "0"]);
    expect(calls[1]?.args).toEqual([`${PREFIX}child:`, "instance-1", "5000", ...ALLOW_ARGS]);
  });

  it("the isolated listing sends the eligibility after the prefix and the limit", async () => {
    const { store, calls } = scripted(() => []);

    await store.findQueuedIsolatedWorkerChildren(7, ALLOW);
    await store.findQueuedIsolatedWorkerChildren(7);

    expect(calls.map((call) => call.script)).toEqual([QUEUED_ISOLATED.sha, QUEUED_ISOLATED.sha]);
    expect(calls[0]?.args).toEqual([`${PREFIX}child:`, "7", ...ALLOW_ARGS]);
    expect(calls[1]?.args).toEqual([`${PREFIX}child:`, "7", "0"]);
  });

  it("the targeted claim sends the eligibility after the instance and the time", async () => {
    const { store, calls } = scripted(() => null);

    await store.claimIsolatedWorkerByTenantIdAndExecutionId("default", "child-1", ALLOW);
    await store.claimIsolatedWorkerByTenantIdAndExecutionId("default", "child-1");

    expect(calls.map((call) => call.script)).toEqual([CLAIM_ISOLATED.sha, CLAIM_ISOLATED.sha]);
    expect(calls[0]?.args).toEqual(["instance-1", "5000", ...ALLOW_ARGS]);
    expect(calls[1]?.args).toEqual(["instance-1", "5000", "0"]);
  });

  it("a claim refuses a rank that is no whole number before anything is sent, on each of the three", async () => {
    const { store, calls } = scripted(() => null);
    const bad = { buildSequence: Number.NaN, entries: [] };

    await expect(store.claimFirstByStatusQueuedOrderByDepthDesc(bad)).rejects.toThrow();
    await expect(store.findQueuedIsolatedWorkerChildren(1, bad)).rejects.toThrow();
    await expect(
      store.claimIsolatedWorkerByTenantIdAndExecutionId("default", "child-1", bad),
    ).rejects.toThrow();

    expect(calls).toEqual([]);
  });

  it("reads the four fields back, the rank as a number", async () => {
    const built = ["buildId", "v2", "snapshotHash", "h2", "buildSequence", "12", "entryKey", ENTRY];
    const { store } = scripted(() => [...ROW, ...built]);

    expect(await store.claimFirstByStatusQueuedOrderByDepthDesc()).toMatchObject({
      ...{ buildId: "v2", snapshotHash: "h2", buildSequence: 12, entryKey: ENTRY },
    });
  });

  it("a row with no build reads back with none of the four", async () => {
    const { store } = scripted(() => ROW);

    const claimed = await store.claimFirstByStatusQueuedOrderByDepthDesc();

    expect(claimed?.snapshotHash).toBeUndefined();
    expect(claimed?.buildSequence).toBeUndefined();
  });

  it("a stored rank that is no whole number is unreadable, never a rank", async () => {
    const { store } = scripted(() => [...ROW, "snapshotHash", "h2", "buildSequence", "x1"]);

    await expect(store.claimFirstByStatusQueuedOrderByDepthDesc()).rejects.toThrow();
  });
});

describe("the erasure of a tenant's, an owner's or a thread's queue rows on Redis (#1471)", () => {
  it("a save names the tree's marks key last: the key whose flag `e` refuses it", async () => {
    const { store, calls } = scripted(() => 1);

    await store.saveIfAbsent(childOf({ tenantId: "t-9", rootExecutionId: "root-9" }));

    expect(calls[0]?.script).toBe(SAVE.sha);
    expect(calls[0]?.keys[6]).toBe(`${PREFIX}lease-marks:["t-9","root-9"]`);
  });

  it("a save into an erased tree throws ExecutionError.Erased, never false (false is a child already there)", async () => {
    const { store } = scripted(() => -1);

    await expect(store.saveIfAbsent(childOf())).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(
      store.saveIfAbsent(childOf({ tenantId: "t-9", rootExecutionId: "root-9" })),
    ).rejects.toMatchObject({
      code: "execution.erased",
      scopeKey: "write",
      tenantId: "t-9",
      leaseExecutionId: "root-9",
      rootExecutionId: "root-9",
      token: 0,
      effect: "saveQueuedChild",
    });
  });

  it("a fresh child is saved: true", async () => {
    const { store } = scripted(() => 1);

    expect(await store.saveIfAbsent(childOf())).toBe(true);
  });

  it("a child that is already there is false, not an error", async () => {
    const { store } = scripted(() => 0);

    expect(await store.saveIfAbsent(childOf())).toBe(false);
  });

  it("deletes each root's rows with one DELETE_TREE on that tree's own set, and adds up the rows", async () => {
    const counts = new Map([
      ["root-1", 3],
      ["root-2", 0],
      ["root-3", 5],
    ]);
    // each tree's set is named by its tenant and root
    const { store, calls } = scripted((run) => {
      const root = /"(root-\d)"/u.exec(run.keys[0] ?? "")?.[1] ?? "";
      return counts.get(root) ?? -1;
    });

    const report = await store.eraseData(target(["root-1", "root-2", "root-3"]));

    expect(calls.map((call) => call.script)).toEqual([
      DELETE_TREE.sha,
      DELETE_TREE.sha,
      DELETE_TREE.sha,
    ]);
    expect(calls.map((call) => call.keys[0])).toEqual([
      `${PREFIX}children-of:["default","root-1"]`,
      `${PREFIX}children-of:["default","root-2"]`,
      `${PREFIX}children-of:["default","root-3"]`,
    ]);
    expect(report).toEqual({
      erased: { child: 8 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
  });

  it("takes the tenant from the scope, so an owner's roots are deleted under the owner's tenant only", async () => {
    const { store, calls } = scripted(() => 1);
    const scope = { kind: ErasureKind.Owner, tenantId: "t-2", ownerId: "o-1" } as const;

    await store.eraseData(target(["root-1"], scope));

    expect(calls[0]?.keys[0]).toBe(`${PREFIX}children-of:["t-2","root-1"]`);
  });

  it("a scope that reaches no tree sends nothing", async () => {
    const { store, calls } = scripted(() => 1);

    expect(await store.eraseData(target([]))).toEqual({
      erased: { child: 0 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(calls).toEqual([]);
  });

  it("an answer that is no count of rows is refused, never reported as erased", async () => {
    const { store } = scripted(() => "done");

    await expect(store.eraseData(target(["root-1"]))).rejects.toThrow();
  });

  it("stops at the first tree that fails: the erasure is not reported, the roots left are deleted by the retry", async () => {
    let seen = 0;
    const { store, calls } = scripted(() => {
      seen += 1;
      if (seen === 2) throw new Error("Redis is down");
      return 1;
    });

    await expect(store.eraseData(target(["root-1", "root-2", "root-3"]))).rejects.toThrow();

    expect(calls).toHaveLength(2);
  });
});
