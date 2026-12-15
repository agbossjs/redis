import type { ChildClaimEligibility, QueuedChildExecution } from "@agboss/core";
import { erasedWriteOf, StoreError } from "@agboss/core/stores";

/** What a claim of the child queue sends the server of the claimer's build, and what a save writes of the child's (#1465, ADR-0043). */

/**
 * The claimer's eligibility as the claim scripts' arguments: `0` for none (an instance with no build), else `1`, its rank, then
 * the allowed `(snapshotHash, entryKey)` pairs flat. A rank that is no whole number is refused before anything is sent
 * (`StoreError.UnreadableRecord`): an `NaN` would be compared with nothing and let every child through.
 */
export function eligibilityArgumentsOf(eligibility: ChildClaimEligibility | undefined): string[] {
  if (eligibility === undefined) return ["0"];
  assertRank(eligibility.buildSequence, "claim eligibility");
  return [
    ...["1", String(eligibility.buildSequence)],
    ...eligibility.entries.flatMap((entry) => [entry.snapshotHash, entry.entryKey]),
  ];
}

/** The build's four fields of a child as the row's: only the ones it has; a rank that is no whole number is refused. */
export function buildFieldsOf(child: QueuedChildExecution): Record<string, string> {
  if (child.buildSequence !== undefined) assertRank(child.buildSequence, "queued child");
  return {
    ...(child.buildId === undefined ? {} : { buildId: child.buildId }),
    ...(child.snapshotHash === undefined ? {} : { snapshotHash: child.snapshotHash }),
    ...(child.buildSequence === undefined ? {} : { buildSequence: String(child.buildSequence) }),
    ...(child.entryKey === undefined ? {} : { entryKey: child.entryKey }),
  };
}

function assertRank(rank: number, record: string): void {
  if (!Number.isSafeInteger(rank) || rank < 0)
    throw new StoreError.UnreadableRecord({ record, fields: "buildSequence" });
}

/** What `SAVE` answers for a child of an erased tree: never `0`, which a caller reads as "already there" (#1471, decision 25). */
export const ERASED = -1;

/**
 * What `SAVE` answered, as `saveIfAbsent` returns it: `1` saved (`true`), `0` a child already there (`false`), {@link ERASED}
 * the refusal of a save into an erased tree — `ExecutionError.Erased` of the writer `saveQueuedChild`, as the core's queues give it.
 */
export function savedOf(saved: unknown, child: QueuedChildExecution): boolean {
  if (saved === ERASED) throw erasedWriteOf(child, "saveQueuedChild");
  return saved === 1;
}
