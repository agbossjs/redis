import {
  ChildPlacement,
  ExecutionRecordStatus,
  type ChildExecutionQueueCounts,
  type QueuedChildExecution,
} from "@agboss/core";
import { assertValidInstant } from "@agboss/core/stores";
import { z } from "zod";
import { keyOf } from "../../connection/scripts.js";
import { buildFieldsOf } from "./queue-eligibility.js";
import { marksKeyOf } from "../leases/lease-keys.js";
import { QUEUED_AT_DIGITS } from "./queue-scripts.js";

/** How the queue's rows and members are written and read back (agbossjs/agboss#693, #1286). */

/** A time as the row keeps it: ms as text. */
const Time = z
  .string()
  .regex(/^-?\d+$/u)
  .transform((text) => new Date(Number(text)));

const Row = z.object({
  tenantId: z.string(),
  executionId: z.string(),
  rootExecutionId: z.string(),
  parentExecutionId: z.string(),
  rootWorkflow: z.string(),
  workflow: z.string(),
  depth: z.string().transform(Number).pipe(z.number().int()),
  status: z.enum(ExecutionRecordStatus),
  run: z.string(),
  queuedAt: Time,
  instanceId: z.string().optional(),
  claimedAt: Time.optional(),
  endedAt: Time.optional(),
  failure: z.string().optional(),
  placement: z.enum(ChildPlacement).optional(),
  excludeInstanceId: z.string().optional(),
  // the build that queued it (#1465): its identity, its rank and where it was launched from; all four or none
  buildId: z.string().optional(),
  snapshotHash: z.string().optional(),
  buildSequence: z.string().transform(Number).pipe(z.number().int().nonnegative()).optional(),
  entryKey: z.string().optional(),
});

/** A row as the contract gives it back. */
export const childOf = (
  fields: Readonly<Record<string, string | undefined>>,
): QueuedChildExecution => {
  const row = Row.parse(fields);
  return {
    ...row,
    instanceId: row.instanceId,
    claimedAt: row.claimedAt,
    endedAt: row.endedAt,
    failure: row.failure,
  };
};

/** The fields a save writes: the row's own, the placement and the build's four (#1465) when the child has them. */
export const savedFieldsOf = (
  child: QueuedChildExecution,
  queuedAt: string,
): Record<string, string> => ({
  ...{ tenantId: child.tenantId, executionId: child.executionId },
  ...{ rootExecutionId: child.rootExecutionId, parentExecutionId: child.parentExecutionId },
  ...{ rootWorkflow: child.rootWorkflow, workflow: child.workflow },
  ...{ depth: String(child.depth), status: ExecutionRecordStatus.Queued, run: child.run },
  queuedAt,
  ...(child.placement === undefined ? {} : { placement: child.placement }),
  ...(child.excludeInstanceId === undefined ? {} : { excludeInstanceId: child.excludeInstanceId }),
  ...buildFieldsOf(child),
});

/** A flat `HGETALL` reply (name, value, …) as fields: each name at an even place, its value after it. */
export const fieldsOf = (reply: unknown): Record<string, string | undefined> => {
  const flat = z.array(z.string()).parse(reply);
  return Object.fromEntries(
    flat.flatMap((name, at) => (at % 2 === 0 ? [[name, flat[at + 1]]] : [])),
  );
};

/** A list of rows, each a flat `HGETALL` reply: the children as the contract gives them back. */
export const rowsOf = (reply: unknown): QueuedChildExecution[] =>
  z
    .array(z.array(z.string()))
    .parse(reply)
    .map((row) => childOf(fieldsOf(row)));

/** The queue member's time part: `queuedAt` shifted to be positive, 17 digits — sorts by time. */
export const queuedAtText = (queuedAt: Date): string =>
  String(queuedAt.getTime() + 8.64e15).padStart(QUEUED_AT_DIGITS, "0");

/** A queue member's `queuedAt`: its time part shifted back. */
export const queuedAtOf = (member: string): Date =>
  new Date(Number(member.slice(0, QUEUED_AT_DIGITS)) - 8.64e15);

/** The depth script's reply: the queued count, the running count, the oldest queued member or nil. */
export const DepthReply = z.tuple([z.number().int(), z.number().int(), z.string().nullable()]);

/** The depth script's reply as the contract's counts. */
export const countsOf = (reply: unknown): ChildExecutionQueueCounts => {
  const [queued, running, oldest] = DepthReply.parse(reply);
  return { queued, running, oldestQueuedAt: oldest === null ? undefined : queuedAtOf(oldest) };
};

/** The keys of the queue under a connection's prefix. */
export interface QueueKeys {
  /** A child's row: one hash. */
  row(tenantId: string, executionId: string): string;
  /** The rows' common prefix: a queue member's id is appended to it. */
  readonly rowPrefix: string;
  /** The general queue, or the isolated workers' (#1286b): a child is on exactly one. */
  queue(isIsolated: boolean): string;
  /** Every queued member by time alone: the depth's count and its oldest. */
  readonly byTime: string;
  /** The running rows. */
  readonly running: string;
  /** A tree's children: one set of row ids. */
  tree(tree: Pick<QueuedChildExecution, "tenantId" | "rootExecutionId">): string;
  /** What every save publishes on. */
  readonly channel: string;
  /** The cached marks of the tree a child belongs to: its permanent erasure flag `e` refuses a save (#1471). */
  marks(tree: Pick<QueuedChildExecution, "tenantId" | "rootExecutionId">): string;
}

/** The keys of the queue under `prefix`. */
export const queueKeysOf = (prefix: string): QueueKeys => ({
  row: (tenantId, executionId) => keyOf(prefix, "child", tenantId, executionId),
  rowPrefix: `${prefix}child:`,
  queue: (isIsolated) => `${prefix}${isIsolated ? "children-queued-isolated" : "children-queued"}`,
  byTime: `${prefix}children-queued-by-time`,
  running: `${prefix}children-running`,
  tree: (tree) => keyOf(prefix, "children-of", tree.tenantId, tree.rootExecutionId),
  channel: `${prefix}child-queued`,
  marks: (tree) => marksKeyOf(prefix, tree),
});

/**
 * The times a save writes, as texts: the row's `queuedAt` (ms), the queue member's time part and the
 * claim (ms, or none). An Invalid Date would be "NaN" in all three, so it is refused
 * (`StoreError.UnreadableRecord`) before anything is sent.
 */
export const savedTimesOf = (
  child: Pick<QueuedChildExecution, "queuedAt" | "claimedAt">,
): { readonly queuedAt: string; readonly member: string; readonly claimedAt: string } => {
  assertValidInstant(child.queuedAt, "queuedAt", "queued child");
  assertValidInstant(child.claimedAt, "claimedAt", "queued child");
  return {
    queuedAt: String(child.queuedAt.getTime()),
    member: queuedAtText(child.queuedAt),
    // Stryker disable next-line StringLiteral: a stored claim is a number; any other text is none
    claimedAt: child.claimedAt === undefined ? "" : String(child.claimedAt.getTime()),
  };
};
