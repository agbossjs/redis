import type { ErasureTarget, StoreErasure } from "@agboss/core";
import { runScript, type ScriptClient } from "../../connection/scripts.js";
import { z } from "zod";
import { DELETE_TREE } from "./queue-scripts.js";
import type { QueueKeys } from "./queue-rows.js";

/** What a tree's end and an erasure do to the child queue's keys (#1471, ADR-0037). */

const Removed = z.number().int().nonnegative();

/** One tree's rows removed, with their queue entries, by one script over the tree's own set: how many rows there were. */
export async function deletedTree(
  client: ScriptClient,
  keys: QueueKeys,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<number> {
  const removed = await runScript(
    client,
    DELETE_TREE,
    [...[keys.tree(tree), keys.queue(false)], ...[keys.byTime, keys.running, keys.queue(true)]],
    [keys.rowPrefix],
  );
  return Removed.parse(removed);
}

/**
 * The rows of every root the scope reaches removed, one tree at a time and in the scope's tenant only; the report is by
 * collection of the data map. A tree that fails stops the erasure, which is not reported: the retry deletes the rest.
 */
export async function erasedRows(
  client: ScriptClient,
  keys: QueueKeys,
  target: ErasureTarget,
): Promise<StoreErasure> {
  const { roots } = await target.keys();
  let rows = 0;
  for (const rootExecutionId of roots)
    rows += await deletedTree(client, keys, { tenantId: target.scope.tenantId, rootExecutionId });
  return { erased: { child: rows }, tombstoned: {}, cleared: {}, notSelected: [] };
}
