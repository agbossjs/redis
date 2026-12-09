import { DataKey, DataKind, ErasureAction } from "@agboss/core";
import { ClusterExecutionLeaseRepository, dataMapOf, dataMapProblemOf } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import {
  REDIS_COORDINATION_STORES,
  RedisChildExecutionQueueRepository,
  RedisExecutionLeaseRepository,
  RedisRateLimitRepository,
} from "../../src/index.js";

/**
 * #1470 (ADR-0037) on Redis: each store class declares what its keys hold of a person — the kinds of
 * key as collections, their fields as columns — so that assembly accepts it and an erasure knows
 * where the content is. That the declaration is the keys' truth, 1 to 1, is the integration test's
 * (`erasure.integration.test.ts`, a sweep of the keys a real server holds).
 */
const payloadsOf = (found: { columns: Record<string, DataKind> }): string[] =>
  Object.entries(found.columns)
    .filter(([, kind]) => kind === DataKind.Payload)
    .map(([column]) => column);

const payloadColumnsOf = (store: object): Record<string, string[]> =>
  Object.fromEntries(
    Object.entries(dataMapOf(store)?.collections ?? {})
      .map(([name, found]) => [name, payloadsOf(found)] as const)
      .filter(([, columns]) => columns.length > 0),
  );

describe("the data maps of the Redis stores (#1470)", () => {
  it.each([
    RedisExecutionLeaseRepository,
    RedisChildExecutionQueueRepository,
    RedisRateLimitRepository,
  ])("$name declares a valid data map of its own", (store) => {
    const declared = dataMapOf(store);

    expect(declared).toBeDefined();
    expect(dataMapProblemOf(declared)).toBeUndefined();
    expect(Object.keys(declared?.collections ?? {}).length).toBeGreaterThan(0);
  });

  it("every store the package lists declares one", () => {
    for (const store of REDIS_COORDINATION_STORES) expect(dataMapOf(store)).toBeDefined();
  });

  it("the lease store's map is Redis's keys, not the database rows of the cluster lease store it extends", () => {
    const inherited = Object.keys(ClusterExecutionLeaseRepository.dataMap.collections);

    expect(Object.keys(dataMapOf(RedisExecutionLeaseRepository)?.collections ?? {})).toEqual([
      "lease",
      "lease-marks",
    ]);
    expect(inherited).toContain("agboss_tree_fences");
    expect(inherited).not.toContain("lease-marks");
  });

  it("content lies in two places only: the pause reason of the cached marks and a child's row", () => {
    expect(payloadColumnsOf(RedisExecutionLeaseRepository)).toEqual({ "lease-marks": ["r"] });
    expect(payloadColumnsOf(RedisChildExecutionQueueRepository)).toEqual({
      child: ["run", "failure"],
    });
    expect(payloadColumnsOf(RedisRateLimitRepository)).toEqual({});
  });

  it("the cached marks are cleared by tenant and root, a child's rows deleted by them; the lease key stays", () => {
    const leases = dataMapOf(RedisExecutionLeaseRepository)?.collections ?? {};
    const queue = dataMapOf(RedisChildExecutionQueueRepository)?.collections ?? {};
    const erasures = [
      ...[leases["lease-marks"], leases.lease, queue.child, queue["children-of"]],
    ].map((found) => found?.erasure);

    expect(erasures).toEqual([
      ...[ErasureAction.ClearField, ErasureAction.Keep],
      ...[ErasureAction.Delete, ErasureAction.Delete],
    ]);
    for (const found of [leases["lease-marks"], queue.child, queue["children-of"]])
      expect(Object.keys(found?.keys ?? {}).sort()).toEqual([DataKey.Root, DataKey.Tenant]);
  });

  it("the rate limits keep everything: no content, nothing an erasure selects", () => {
    for (const found of Object.values(dataMapOf(RedisRateLimitRepository)?.collections ?? {})) {
      expect(found.erasure).toBe(ErasureAction.Keep);
      expect(found.keys).toEqual({});
    }
  });

  it("the build's four fields are declared on a child's row, none of them content", () => {
    const columns = dataMapOf(RedisChildExecutionQueueRepository)?.collections.child?.columns;

    for (const name of ["buildId", "snapshotHash", "buildSequence", "entryKey"])
      expect(columns?.[name]).toBe(DataKind.None);
  });

  it("the hold's cached fields are declared on the marks, none of them content", () => {
    const columns = dataMapOf(RedisExecutionLeaseRepository)?.collections["lease-marks"]?.columns;

    for (const name of ["ho", "hr", "hb", "ha", "hl", "e"])
      expect(columns?.[name]).toBe(DataKind.None);
  });

  it("every collection lists its columns whole: no more, no fewer, each of its kind", () => {
    const { None, Payload, Amount } = DataKind;
    const columnsOf = (store: object): Record<string, Record<string, DataKind>> =>
      Object.fromEntries(
        Object.entries(dataMapOf(store)?.collections ?? {}).map(([name, found]) => [
          name,
          found.columns,
        ]),
      );
    const none = (names: string): Record<string, DataKind> =>
      Object.fromEntries(names.split(" ").map((name) => [name, None]));

    expect(columnsOf(RedisExecutionLeaseRepository)).toStrictEqual({
      lease: none("tenant_id root_execution_id h e x s y"),
      "lease-marks": {
        r: Payload,
        ...none("tenant_id root_execution_id c s p f e ho hr hb ha hl"),
      },
    });
    expect(columnsOf(RedisChildExecutionQueueRepository)).toStrictEqual({
      child: {
        run: Payload,
        failure: Payload,
        ...none(
          "tenantId executionId rootExecutionId parentExecutionId rootWorkflow workflow depth status queuedAt instanceId claimedAt endedAt placement excludeInstanceId member buildId snapshotHash buildSequence entryKey",
        ),
      },
      "children-of": none("tenant_id root_execution_id member"),
      "children-queued": none("member score"),
      "children-queued-isolated": none("member score"),
      "children-queued-by-time": none("member score"),
      "children-running": none("member"),
    });
    expect(columnsOf(RedisRateLimitRepository)).toStrictEqual({
      "rate-limit-slots": none("member score"),
      "rate-limit-window": none("member score"),
      "rate-limit-window-amounts": { member: None, value: Amount },
      "rate-limit-pause": none("value"),
    });
  });
});
