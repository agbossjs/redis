import {
  ApplicationContext,
  ChildExecutionQueueRepository,
  ChildPlacement,
  Clock,
  Injectable,
  Logger,
  type ChildClaimEligibility,
  type ChildExecutionEnd,
  type ChildExecutionQueueCounts,
  type ChildExecutionQueueWatch,
  type DataMap,
  type ErasureTarget,
  type QueuedChildExecution,
  type StoreDescriptor,
  type StoreErasure,
} from "@agboss/core";
import { RedisConnection } from "../connection/redis-connection.js";
import { runScript } from "../connection/scripts.js";
import {
  CLAIM,
  CLAIM_ISOLATED,
  COMPLETE,
  DEPTH,
  QUEUED_ISOLATED,
  SAVE,
  WITHDRAW,
} from "./queue/queue-scripts.js";
import {
  childOf,
  countsOf,
  fieldsOf,
  queueKeysOf,
  rowsOf,
  savedFieldsOf,
  savedTimesOf,
  type QueueKeys,
} from "./queue/queue-rows.js";
import { ERASED, eligibilityArgumentsOf, erasedWriteOf } from "./queue/queue-eligibility.js";
import { LivenessWatch } from "./queue/queue-watch-liveness.js";
import { deletedTree, erasedRows } from "./queue/queue-erasure.js";
import { REDIS_CHILD_QUEUE_DATA_MAP } from "./redis-data-maps.js";

/**
 * `ChildExecutionQueueRepository` on Redis (agbossjs/agboss#693): a child is one hash, the queued
 * ones one sorted set (the deepest first, then the longest waiting), a tree's children one set.
 * Every operation that decides is one Lua script (`queue/queue-scripts.ts`): a save or a requeue
 * compares the stored status (and claim) and writes, a claim takes the first member off the queue
 * and marks its row running — so of two instances exactly one claims a child — and a completion
 * matches this instance's running row. Times are the framework `Clock`'s. The depth (agbossjs/agboss#485) is one script over two more keys the others
 * keep: the queued members by time alone and the running rows. The watch (agbossjs/agboss#777) is a
 * subscription to the channel every save publishes on, one connection of its own per watch.
 */
@Injectable({ deps: [RedisConnection, Clock, ApplicationContext, Logger], effect: "writes-db" })
export class RedisChildExecutionQueueRepository extends ChildExecutionQueueRepository {
  /** Its own backend: the store a `@ClusterStorage` of `RedisDriver` is made of (agbossjs/agboss#1321, #1324). */
  static readonly store: StoreDescriptor = { backend: "redis" };

  /** What the keys keep of a person (#1470, ADR-0037): a child's first state and failure, under its tenant and root. */
  static readonly dataMap: DataMap = REDIS_CHILD_QUEUE_DATA_MAP;

  constructor(
    private readonly connection: RedisConnection,
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
    private readonly logger: Logger,
  ) {
    super();
    this.#keys = queueKeysOf(connection.keyPrefix);
  }

  readonly #keys: QueueKeys;

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async saveIfAbsent(child: QueuedChildExecution): Promise<boolean> {
    const id = JSON.stringify([child.tenantId, child.executionId]);
    const { queuedAt, member, claimedAt } = savedTimesOf(child);
    const fields = savedFieldsOf(child, queuedAt);
    const isIsolated = child.placement === ChildPlacement.IsolatedWorker;
    const saved = await runScript(
      this.connection.client,
      SAVE,
      [
        ...[this.#keys.row(child.tenantId, child.executionId), this.#keys.queue(isIsolated)],
        ...[this.#keys.tree(child), this.#keys.byTime, this.#keys.running],
        ...[this.#keys.queue(!isIsolated), this.#keys.marks(child)],
      ],
      [
        ...[id, `${member}${id}`, String(-child.depth), claimedAt],
        this.#keys.channel,
        ...Object.entries(fields).flat(),
      ],
    );
    if (saved === ERASED) throw erasedWriteOf(child);
    return saved === 1;
  }

  async findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedChildExecution | undefined> {
    const fields = await this.connection.client.hGetAll(this.#keys.row(tenantId, executionId));
    return Object.keys(fields).length === 0 ? undefined : childOf(fields);
  }

  async claimFirstByStatusQueuedOrderByDepthDesc(
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined> {
    const reply = await runScript(
      this.connection.client,
      CLAIM,
      [this.#keys.queue(false), this.#keys.byTime, this.#keys.running],
      [
        this.#keys.rowPrefix,
        this.applicationContext.instanceId,
        String(this.clock.now().getTime()),
        ...eligibilityArgumentsOf(eligibility),
      ],
    );
    return reply === null ? undefined : childOf(fieldsOf(reply));
  }

  async findQueuedIsolatedWorkerChildren(
    limit: number,
    eligibility?: ChildClaimEligibility,
  ): Promise<readonly QueuedChildExecution[]> {
    const reply = await runScript(
      this.connection.client,
      QUEUED_ISOLATED,
      [this.#keys.queue(true)],
      [
        ...[this.#keys.rowPrefix, String(Math.max(0, Math.floor(limit)))],
        ...eligibilityArgumentsOf(eligibility),
      ],
    );
    return rowsOf(reply);
  }

  async claimIsolatedWorkerByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    eligibility?: ChildClaimEligibility,
  ): Promise<QueuedChildExecution | undefined> {
    const reply = await runScript(
      this.connection.client,
      CLAIM_ISOLATED,
      [
        ...[this.#keys.row(tenantId, executionId), this.#keys.queue(true)],
        ...[this.#keys.byTime, this.#keys.running],
      ],
      [
        ...[this.applicationContext.instanceId, String(this.clock.now().getTime())],
        ...eligibilityArgumentsOf(eligibility),
      ],
    );
    return reply === null ? undefined : childOf(fieldsOf(reply));
  }

  async withdrawByTenantIdAndExecutionIdIfQueued(
    tenantId: string,
    executionId: string,
  ): Promise<boolean> {
    const stored = await this.findByTenantIdAndExecutionId(tenantId, executionId);
    if (stored === undefined) return false;
    const withdrawn = await runScript(
      this.connection.client,
      WITHDRAW,
      [
        ...[this.#keys.row(tenantId, executionId), this.#keys.queue(false), this.#keys.queue(true)],
        ...[this.#keys.byTime, this.#keys.tree(stored)],
      ],
      [JSON.stringify([tenantId, executionId])],
    );
    return withdrawn === 1;
  }

  async completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    end: ChildExecutionEnd,
  ): Promise<boolean> {
    const completed = await runScript(
      this.connection.client,
      COMPLETE,
      [this.#keys.row(tenantId, executionId), this.#keys.running],
      [
        ...[this.applicationContext.instanceId, end.status],
        ...[String(this.clock.now().getTime()), end.failure ?? ""],
      ],
    );
    return completed === 1;
  }

  async deleteAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<void> {
    await deletedTree(this.connection.client, this.#keys, { tenantId, rootExecutionId });
  }

  /**
   * Erases the rows of the trees the scope reaches (#1471, ADR-0037): the roots the lease store's fence rows name
   * (`target.keys()`, already marked erased in the database and in Redis), each by `DELETE_TREE` over the tree's own set of
   * rows — no `SCAN`, no `KEYS`, a number of steps bounded by the tree's children.
   */
  eraseData(target: ErasureTarget): Promise<StoreErasure> {
    return erasedRows(this.connection.client, this.#keys, target);
  }

  async countByStatus(): Promise<ChildExecutionQueueCounts> {
    const reply = await runScript(
      this.connection.client,
      DEPTH,
      [this.#keys.byTime, this.#keys.running],
      // Stryker disable next-line ArrayDeclaration: the depth script reads no ARGV
      [],
    );
    return countsOf(reply);
  }

  /**
   * Wakes `onQueued` whenever any instance queues a child — new, or queued again — on this key
   * prefix (agbossjs/agboss#777): a subscription on a connection of its own to the channel the save
   * script publishes on. Idle on an empty queue: the server pushes, nothing is polled. A dropped
   * connection reconnects (at once, ~5 ms; while the server stays down 2 s, doubling, at most 30 s
   * apart), subscribes again and wakes `onQueued` once when back — a message sent while it was down is lost (pub/sub keeps nothing),
   * so that wake-up stands for it, and the core's sweep stays the floor. A connection that dies
   * silently is noticed within the driver's `timeouts.watchLiveness` (agbossjs/agboss#789): a warning
   * (`child-queue.watch-connection-lost`), a new subscription and one wake-up. Rejects when the
   * server does not answer: the core opens it again at its next sweep.
   */
  override watchQueued(onQueued: () => void): Promise<ChildExecutionQueueWatch> {
    return LivenessWatch.open({
      subscriber: () => this.connection.subscriber(),
      channel: this.#keys.channel,
      onQueued,
      clock: this.clock,
      livenessSeconds: this.connection.watchLivenessSeconds,
      logger: this.logger,
    });
  }
}
