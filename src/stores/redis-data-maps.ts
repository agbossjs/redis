import {
  DataKey,
  DataKind,
  ErasureAction,
  type DataMap,
  type DataMapCollection,
} from "@agboss/core";

/**
 * The data maps of the three Redis stores (agbossjs/agboss#1470, ADR-0037): what their keys hold of a person and by which
 * key an erasure finds it. A collection is a **kind of key** (the text between the prefix and the first `:`), its columns
 * the fields of its hash, or `member` / `score` / `value` for a set, a sorted set and a string; the parts of a key's name
 * that carry a tenant or a root (`tenant_id`, `root_execution_id`) are columns too, so that the keys of a collection can
 * name them. `tests/integration/erasure.integration.test.ts` reads every key a test wrote and holds the declaration to it,
 * 1 to 1. Only two places hold content a person wrote: the child queue's row (`run`, `failure`) and the free-text reason of
 * a tree's pause in the cached marks (`r`); everything else is an id, a token, a count or a time.
 */

const { Payload, None, Amount } = DataKind;
const { Tenant, Root } = DataKey;
const { Delete, ClearField, Keep } = ErasureAction;

/** One collection, its columns listed by kind (`"a, b"`). */
const collection = (
  erasure: ErasureAction,
  keys: DataMapCollection["keys"],
  byKind: Readonly<Partial<Record<DataKind, string>>>,
): DataMapCollection => ({
  erasure,
  keys,
  columns: Object.fromEntries(
    Object.values(DataKind).flatMap((kind) =>
      (byKind[kind] ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name !== "")
        .map((name) => [name, kind]),
    ),
  ),
});

/** The keys of a tree: both parts of the key's name. */
const TREE_KEYS = { [Tenant]: "tenant_id", [Root]: "root_execution_id" } as const;

/**
 * The lease store's keys: the lease hash of a tree (holder, token, expiry, state — never deleted, opaque) and the cache of its
 * marks, whose pause reason `r` is free text: an erasure clears it and sets `e`, after which it is never written again.
 */
export const REDIS_LEASE_DATA_MAP: DataMap = {
  collections: {
    lease: collection(Keep, TREE_KEYS, {
      [None]: "tenant_id, root_execution_id, h, e, x, s, y",
    }),
    "lease-marks": collection(ClearField, TREE_KEYS, {
      [Payload]: "r",
      [None]: "tenant_id, root_execution_id, c, s, p, f, e, ho, hr, hb, ha, hl",
    }),
  },
};

/**
 * The child queue's keys: a child's row (its first state and its failure are content, deleted with the row), the set of a tree's
 * rows (deleted with the tree) and the queues' indexes, which hold row ids only and lose a row's member when it goes.
 */
export const REDIS_CHILD_QUEUE_DATA_MAP: DataMap = {
  collections: {
    child: collection(
      Delete,
      { [Tenant]: "tenantId", [Root]: "rootExecutionId" },
      {
        [Payload]: "run, failure",
        [None]:
          "tenantId, executionId, rootExecutionId, parentExecutionId, rootWorkflow, workflow, depth, status, queuedAt, instanceId, claimedAt, endedAt, placement, excludeInstanceId, member, buildId, snapshotHash, buildSequence, entryKey",
      },
    ),
    "children-of": collection(Delete, TREE_KEYS, {
      [None]: "tenant_id, root_execution_id, member",
    }),
    "children-queued": collection(Keep, {}, { [None]: "member, score" }),
    "children-queued-isolated": collection(Keep, {}, { [None]: "member, score" }),
    "children-queued-by-time": collection(Keep, {}, { [None]: "member, score" }),
    "children-running": collection(Keep, {}, { [None]: "member" }),
  },
};

/** The rate limits' keys: slots, windows and pauses of a key text — ids, counts, amounts and times; no payload. */
export const REDIS_RATE_LIMIT_DATA_MAP: DataMap = {
  collections: {
    "rate-limit-slots": collection(Keep, {}, { [None]: "member, score" }),
    "rate-limit-window": collection(Keep, {}, { [None]: "member, score" }),
    "rate-limit-window-amounts": collection(Keep, {}, { [None]: "member", [Amount]: "value" }),
    "rate-limit-pause": collection(Keep, {}, { [None]: "value" }),
  },
};
