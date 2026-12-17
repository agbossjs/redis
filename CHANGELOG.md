# Changelog

All notable changes to `@agboss/redis`, one section per release, in the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) form. The package is versioned with
`@agboss/core` and released right after it, as one train (agbossjs/agboss `RELEASE_CHECKLIST.md`):
`@agboss/redis@X.Y.Z` declares the peer dependency `@agboss/core` `^X.Y.Z` and is built and
tested against the `@agboss/core@X.Y.Z` on npm. Before 1.0 a minor release may break the API; the
exact public surface is `api/redis.api.md`. Issue numbers are agbossjs/agboss's, pull requests
this repository's.

## [0.1.3] — 2026-12-17

### Changed

- **On core 0.1.3: a pending steer and a cancel bound to a hold stay the database's** (agbossjs/agboss#1529,
  agbossjs/agboss#1552, agbossjs/redis#59): `@agboss/core` peer `^0.1.3`. An operator's pending directive
  (`recordSteer`, `pendingSteerOf`, `claimSteer`, `clearSteer`) is the fence row of the store under
  `EXECUTION_ID_STORE` only — no key, field or message in Redis, its free text never cached. A cancel bound to a
  hold's epoch (`requestCancel(tree, transition, { expectedHoldEpoch })`) answers the database's boolean, and only a
  granted mark is pushed to the cached marks and signalled on `{prefix}lease-marks`. No migration.
- **A save into an erased tree throws the core's `erasedWriteOf`** (agbossjs/agboss#1599): the child queue's refusal
  (`ExecutionError.Erased`, writer `saveQueuedChild`) comes from `@agboss/core/stores` instead of a copy restated here. No
  behaviour change, no migration.

### Fixed

- **An erased tree's cached marks lose the hold too** (agbossjs/agboss#1604, agbossjs/agboss#1601, agbossjs/redis#59):
  `ERASE_MARKS` drops the cached framework hold (`ho`, `hr`, `hb`, `ha`, `hl`) with the pause reason, and
  `PUBLISH_MARKS` on an erased tree caches neither a reason nor a hold. The erasure's Redis step is now the
  core's (`ClusterExecutionLeaseRepository.markErased` calls the coordinator after the database), so it runs
  once. No migration.

## [0.1.2] — 2026-12-10

### Changed — breaking

- **The package declares the core it was built for exactly** (agbossjs/agboss#1043): `"@agboss/core": "0.1.2"` in place of `^0.1.1`, because a release of the 0.1 series may change a store contract and the number does not say so. A store of 0.1.1 beside a 0.1.2 core is refused at assembly, as it declares no data map. The keys of 0.1.2 are not migrated from 0.1.1: a child row of 0.1.1 names no build and is claimed as before, a lease key keeps its token, and the cache of the marks is rewritten by the next push.

### Added

- **A tree's framework hold is cached with its marks** (agbossjs/agboss#1458, decision 45): after the database row is written, the push of the marks carries the hold (`ho` epoch, `hr` reason, `hb` build, `ha` raised at, `hl` lift latched at). An older epoch is ignored, a push that names no hold clears it; every read of a hold stays the database row's.
- **The child queue claims a child by build** (agbossjs/agboss#1465, decision 44): a queued child keeps `buildId`, `snapshotHash`, `buildSequence` and `entryKey`, and the three claim calls (`claimFirstByStatusQueuedOrderByDepthDesc`, `findQueuedIsolatedWorkerChildren`, `claimIsolatedWorkerByTenantIdAndExecutionId`) take the claimer's `eligibility` into their one Lua script: a child is taken only when its `(snapshotHash, entryKey)` is among the allowed pairs and its rank is not above the claimer's, so during a rolling deployment an instance never takes a child it cannot continue and the child stays queued for one that can. A row that names no snapshot is claimed as before; one that names a snapshot and no rank or no launch point is never claimed. A requeue writes the four fields of the build that queues it again.
- **The data map of the three stores and Redis's part of an erasure** (agbossjs/agboss#1470, agbossjs/agboss#1471, decisions 25 & 46): `RedisExecutionLeaseRepository`, `RedisChildExecutionQueueRepository` and `RedisRateLimitRepository` declare what their keys hold of a person (`static dataMap`: the free-text reason of a tree's pause in the cached marks, and a child's first state and failure; nothing else is content). The queue erases the rows of the trees a scope reaches (`eraseData`, one `DELETE_TREE` per tree, no `SCAN` and no `KEYS`). After the database commits `erased_at`, `markErased` sets the permanent flag `e` in the tree's cached marks and drops the cached reason; the flag makes the child queue's `SAVE` refuse a late child and the marks' push never write the reason again, so a worker thawed after the erasure cannot bring it back. Lease keys stay with their tokens; rate-limit keys expire on their own. The flag relies on the durable, no-eviction Redis the start checks require.

### Fixed

- **A save of a child into an erased tree throws `ExecutionError.Erased`** (agbossjs/agboss#1043, agbossjs/redis#32, decision 25): the child queue's `SAVE` answered an erased tree with the same `0` as a child that is already there, so `saveIfAbsent` returned `false` and the caller read the refusal as a duplicate. The script now answers `-1` and the store throws the core's `ExecutionError.Erased` (writer `saveQueuedChild`), as the core's queues do.

## [0.1.1] — 2026-12-03

The first published version. Redis holds the **coordination stores only** — the execution leases,
the child queue and the rate limits — beside a durable store (`@agboss/postgres` or
`@agboss/mongodb`) that keeps everything a payment depends on: the fenced effects, the outbound
calls, the records, the A2A tasks. `0.1.0` in `package.json` was never published; every entry below
is against the pre-release builds, so only a store or a test written against `main` of this
repository changes.

### Changed — breaking

- **The child queue keeps a child's placement** (agbossjs/agboss#1321, #1286): `RedisChildExecutionQueueRepository` stores `placement` and `excludeInstanceId` in the row, keeps the isolated workers' children on a queue of their own (`<prefix>children-queued-isolated`, never taken by the general claim), skips an `OtherWorker` child for the instance that queued it, and adds `findQueuedIsolatedWorkerChildren`, `claimIsolatedWorkerByTenantIdAndExecutionId` and `withdrawByTenantIdAndExecutionIdIfQueued` (one script each, atomic with the claim). The depth counts every queued child, the isolated workers' included.
- **The Redis lease store is the core's cluster lease store: the database's lease row is the authority** (agbossjs/agboss#1321e, D6): `RedisExecutionLeaseRepository` now extends `ClusterExecutionLeaseRepository` with `RedisClusterCoordinator` (the Lua scripts of the lease's liveness) beside the store under `EXECUTION_ID_STORE`. A take is mirrored into the row before it is handed out, a release or retire is written to the row before the key changes, a mark (cancel, stop, pause, unpause) is written to the row and then pushed to Redis (a cache hash `<prefix>lease-marks:…` and a message on `<prefix>lease-marks` that only escalate: the cancel, the stop mode and the fence never go down). New script `RAISE_EPOCH` lifts a counter that fell behind the row (a flush, a restore, a failover) to at least the row's token and never lowers it; a Redis that stays behind after three catch-ups fails closed with `StoreError.ClusterLeaseBehind`. No lease key gets an expiry. No compatibility with 0.1.0 (D3/D4/D5): the stores' ids and marks are read from the database only.
- **The connection is the storage's, not the environment's** (agbossjs/agboss#1324): `RedisConnection`
  reads its settings from the application's `@ClusterStorage({ driver: RedisDriver({ url }) })` (or a
  settings object a script or a test gives); the `redis…` environment fields, `environmentFields` and the
  assembly check on them are gone — `RedisDriver`'s `keyPrefix`, `durabilityOptOut` and
  `timeouts.watchLiveness` are where they went. An application with no Redis storage and no settings
  fails with `RedisSettingsError`. The connection and the two coordination stores declare
  `static store = { backend: "redis" }`, which is what puts them on a `@ClusterStorage` in the core's
  fault suite (`FaultStoreSet.storage` with `cluster`: the SQLite fencing stores on the database, these
  on Redis). A store class listed in `providers` beside a `storage` is `[storage.providers-conflict]`.
- **The store errors are the core's `StoreError` variants** (agbossjs/agboss#1325): a command whose answer was lost is `StoreError.OutcomeUnknown` (`store`, `operation`, `source`); an error that already is a store call of unknown outcome passes through, `StoreError.CallTimeout` too (a variant of its own now, no longer a subclass of `StoreError.OutcomeUnknown` — test both with `isStoreOutcomeUnknown(error)` from `@agboss/core/stores`). The `StoreOutcomeUnknownError` and `StoreCallTimeoutError` classes are gone from the core. No migration.

### Added

- **The Redis coordination stores** (#693, #527; #1, #2) — on one `@redis/client` (node-redis) per
  instance, backend `"redis"`:
  - `RedisExecutionLeaseRepository`: one Lua script per operation; a lease's expiry is decided by
    the server's `TIME`, and tokens only grow. The execution ids it hands out are kept by the
    application's durable lease store, given with
    `provide(EXECUTION_ID_STORE, PostgresExecutionLeaseRepository)` (or
    `MongoExecutionLeaseRepository`): the container creates it under the token only, so there is
    no second lease store.
  - `RedisChildExecutionQueueRepository`: one script per decision, and `countByStatus()` (#485) —
    the queued and running children and the longest-waiting queued one in one script, feeding
    `agboss.cluster.children.queued` / `.running` / `.oldest_queued_seconds`. `watchQueued` (#777):
    the save script publishes on `<prefix>child-queued` after it writes, so a message goes out only
    for a saved child; each watch subscribes on a connection of its own and is idle on an empty
    queue. A dropped connection reconnects 1 s, 2 s, … at most 30 s apart and wakes the claimers
    once when back, standing in for the messages lost while down; a server that does not answer
    rejects the watch, and the core opens it again at its next sweep. The core's 30 s sweep stays
    the floor. Declared as `StoreCapability.WatchQueued`.
  - `RedisRateLimitRepository`: slots, windows and pauses, one script per decision.
  - `REDIS_COORDINATION_STORES` is the three of them, `as const`, to spread into `providers`.
- **A connection that refuses a server that may lose a write** (#527, #693; #1, #2, #15) —
  `RedisConnection` (environment fields `redisUrl: Secret`, `redisDurabilityOptOut`, optional
  `redisKeyPrefix`, default `agboss:`) checks at start that the server is one durable primary:
  `appendonly yes`, `appendfsync always`, `no-appendfsync-on-rewrite no` and
  `maxmemory-policy noeviction`; a replica or a cluster is refused. A server that refuses
  `CONFIG GET` (some managed Redis) cannot be verified and counts as a problem, never a pass.
  `RedisDurabilityError` (`redis.durability-insufficient`) and `RedisDeploymentError`
  (`redis.deployment-unsupported`) name each problem. The only opt-out is
  `redisDurabilityOptOut: "acknowledged-writes-may-be-lost"`; any other value is a
  `RedisSettingsError`, so there is no vague `true`. `topology()` and `durability()` are reports that
  never throw (`RedisDurability { problems, optOut? }`); `requireSupportedTopology()` and
  `requireDurability()` throw, and the start runs them. A first connect never hangs: it retries five
  times (about 1.5 s) and then rejects; after it is ready, reconnects are unlimited. Failover cannot
  be checked from the client: run one primary with no automatic failover (the README says so).
- **One prefix per database** (#923; #16) — when the execution-id store hands out an id as new and
  a lease key of that id already exists in Redis, `claimExecutionId` fails with
  `RedisLeaseKeyConflictError` (`redis.lease-key-conflict`; the message names the id and the fix,
  never the key's content). Before, every take of such an execution was refused for ever (a retired
  lease is never taken again) and the caller retried without end. Use one `redisKeyPrefix` per
  database.
- **One backend for the fencing stores** (#526) — the lease store declares
  `static store = { backend: "redis" }` (#825); a layout that puts the fenced effects or the outbound
  calls on Redis, or beside leases of another backend, fails assembly. Redis keeps no A2A tasks
  either (#824; #6): a task and the messages accepted for it are what a resent `messageId` is
  deduplicated against, and a lost or evicted key would accept the message again. An application
  that serves A2A on Redis leases lists `PostgresA2ATaskRepository` or `MongoA2ATaskRepository`,
  or the core refuses it at assembly (`[a2a.task-store-not-shared]`).
- **The server's clock decides a lease's expiry** (#533, #847; #11) — a lease script reads the
  server's `TIME` when the store's clock is `StoreTimeSource.Database` (the core's `StoreClock.source`);
  `yield` answers the milliseconds the lease has left, or `undefined` once the lease is not the
  caller's.
- **Proved against real servers** — the core's `storeConformance` with the interleaving explorer on
  the lease store alone (#694), the fault suite (its sabotages too, #831) with Redis beside SQLite
  fencing, and a crash test that SIGKILLs the server (with the AOF off an epoch is granted twice),
  on a durable, a default-configured and a replica server.
- **The release workflow** (#691; #3) — a pushed tag `redis-vX.Y.Z` publishes to npm with
  provenance, only when the tag is the package's version, the commit is on `main`, the pin takes
  `@agboss/core` from the registry at a published version the peer range names
  (`.agboss-version.json` `source: "registry"`, `node scripts/pin-framework.mjs --registry X.Y.Z`)
  and `ci.yml` passed on that commit; a dry run on every pull request that touches it.
- **`RedisDriver`, and `RedisClient` as the package's own interface** (agbossjs/agboss#1321f): `@ClusterStorage({ driver: RedisDriver({ url: secret("REDIS_URL"), keyPrefix, durabilityOptOut, timeouts: { watchLiveness } }) })` brings the connection and the three coordination stores; the watch's liveness is a `Milliseconds` of `DriverTimeouts` (the environment's `redis…` fields stay for an application with no storage component). `RedisClient` is an exported interface of the commands the package and its users need (`evalSha`, `eval`, `ping`, `exists`, `get`, `hGetAll`, `zRem`, `del`), no longer node-redis's type; `RedisConnection.native` (internal) is the full client.
- **`RedisDriver({ keyPrefix })` takes `string | EnvRef<string>`** (agbossjs/agboss#1324): `keyPrefix: env("REDIS_KEY_PREFIX")` is read once when the application starts, as the url's `secret(…)` is (a per-run or per-environment prefix needs no code change), the core resolves it before the connection reads its settings, and every key (leases, the child queue, rate limits, the lease marks' channel) is built from the resolved prefix. The driver's description names the variable (`redis (key prefix from REDIS_KEY_PREFIX)`). An empty prefix is still refused. No migration.

### Changed

- **One options object for every error, `Turn` to the end** (agbossjs/agboss#906; #17, #19) — every
  error of the package is made from one options object whose keys are its own properties, with a
  `cause` and a literal instance `code` (message only: `{ message, cause }`); the store contract's
  `lastTerns` is `lastTurns`, a summary's `fromTernId` / `toTernId` are `fromTurnId` / `toTurnId`
  (no `Tern` stays in the API report). Redis has no record or paused-run store, so nothing stored
  changes.
- **The core's #891, API review G11** (#15) — the lease store is a concrete `@Injectable` over
  `[RedisConnection, StoreClock, ApplicationContext, EXECUTION_ID_STORE]`; `KeptExecutionIds` is gone.
  `deployment()` is split into `topology()` / `requireSupportedTopology()`, and `optedOut: boolean`
  is `RedisDurability.optOut`; the two errors take an options bag (`new RedisDeploymentError({
problems })`); `RedisConnection.subscriber()` is `@internal`.
- **The core's #890 (G8), #889 (G6), #847 (G7), #834 (G2), #825** — each error's static `code` is its
  literal; the conformance set leaves out `stores.executionAuditLog` (Redis keeps no audit log);
  `leaseEpoch` is `token`, `finish` is `retire`, `saveExecutionIdIfAbsent` is `claimExecutionId`,
  the parameter `lease` is `duration`, `findQueueDepth` is `countByStatus` (`ChildExecutionQueueCounts`);
  the stored hash fields are unchanged; the connection's environment fields are made by
  `EnvironmentField`'s helpers.
- **Every Stryker disable hides exactly one mutant, and every module is in a mutation shard or named as not** (agbossjs/redis#50, written agbossjs/agboss#50 as the fragment check wants it; agbossjs/agboss#1353): `check:suppressions` (so `npm run check`) runs `scripts/stryker-disables.mjs`, the core's, on the `@stryker-mutator/instrumenter` Stryker itself uses: only `// Stryker disable next-line <Mutator>: <reason>` (no `disable all`, no range), exactly one mutant ignored on the line below, a file's ignored mutants are its disables; no allowlist. `tests/scripts/mutation-shards-complete.test.ts` fails for a `src/` module that no shard's `mutate` covers and `NON_SHARDED_SRC` (`scripts/mutation-shards.mjs`) does not name with its reason. Today that is `index.ts` and `errors.ts`; every money or liveness module is in a shard already. No change to the stores' behaviour.
- **`RedisExecutionLeaseRepository` implements `requestCancel(tree)`** (agbossjs/agboss#909): the core's
  lease contract gained the method for the cancel fence. Redis keeps no fenced-effect or outbound-call
  stores (those are the application's other stores), so the method resolves and writes nothing; the
  fence is the fencing stores' (PostgreSQL, MongoDB, SQLite). Nothing to migrate.
- **Changelog entries are fragments** (agbossjs/agboss#981): a PR adds `changes/<issue>-<slug>.md`
  instead of editing `CHANGELOG.md`, and `scripts/changelog-assemble.mjs` folds them into the release
  section (`changes/README.md`). CI fails a PR that edits `CHANGELOG.md` unless its branch is
  `release/*`. Nothing for an application using the package.
- **The invariant behind the unknown-outcome whitelist is enforced** (agbossjs/agboss#1017, agbossjs/redis#44): a refusal word (`BUSY`, `READONLY`, …) without the server's `@user_script` suffix is read as "refused before the script ran", so no script of the stores may return an error reply of its own that starts with one. The rule is written at `RedisScript`, and a guard test scans the sources of `src/stores` and fails on such a reply, or on one whose text is not a literal. No change to the stores' behaviour.
- **Pinned on the core of agbossjs/agboss#941, #942, #1099, #1115, #1117 and #1131**
  (agbossjs/agboss#1064): the whole conformance suite and the fault scenarios pass on the Redis stores.
  Redis keeps no pause store and no fencing store, so the pause contract (the deadline compare-and-set,
  the keyset scans, `renewNotice`) has nothing to change here. The tree's cancel mark goes to the durable
  store under `EXECUTION_ID_STORE` (see agbossjs/agboss#1152). No migration.
- **`RedisExecutionLeaseRepository.requestCancel` and `isCancelRequested` go to the durable lease store
  under `EXECUTION_ID_STORE`** (agbossjs/agboss#1152, #1117, #909): the tree's cancel mark is permanent
  and lives on its lease row there (PostgreSQL, MongoDB), as the kept execution ids do — nothing of it
  is kept in Redis as an authority (the cluster lease store of #1321e pushes a cache of the marks after the row), so a flushed, restored or failed-over Redis loses no cancel, and the sweep reads
  the mark from the store that holds it. The constructor refuses a store under `EXECUTION_ID_STORE` that
  keeps ids only (it names the missing method). Replaces the no-op `requestCancel` of #909. No
  migration.
- **The constructor of `RedisExecutionLeaseRepository` no longer checks at assembly that the store under `EXECUTION_ID_STORE` has `requestCancel` and `isCancelRequested`** (agbossjs/agboss#1198): the core's `ExecutionIdStore` now carries both, so a store without them does not compile. Pinned to a core that has the change. No migration.
- **The package meets the core's quality bar** (agbossjs/agboss#1213): the money-path modules — the lease and its scripts, the child queue and its watch, the rate limits, the start checks — are mutation-tested with Stryker at 100 % killed or justified (`MUTATION_SHARD=<shard> npm run test:mutation`; CI runs each shard incrementally, a nightly run cold); `npm run check:static` is the cheap half of the gate (the root allowlist, knip, the docs' ts blocks compiled against the build, lint, types, the API report); the lint forbids `@agboss/core/internal`, the core's testing entries in `src/`, a faked interrupt and a synchronous child process in a test; the vendored `check-real-time` and `check-installs` are the core's current ones. No change to the stores' behaviour.
- **`engines.node` is `>=22.16.0`** (agbossjs/agboss#1226), as `@agboss/core`'s is: `node:sqlite` of Node 22.13 to 22.15 has no FTS5, which the core's `SqliteFtsConnector` needs.
- **Pinned on core `main` 3c1a88f9d (P6b, `Date`s in the pause store contract)** (agbossjs/agboss#1307): Redis keeps no pause store, no pause record, no notice and no answer log — only leases, the child queue and rate limits — so there is nothing to port of the pause contract. The times the stores take are checked as the P6b rule says: `RedisRateLimitRepository.pauseUntil` (the end of a provider pause) and `RedisChildExecutionQueueRepository.saveIfAbsent` (`queuedAt`, `claimedAt`) refuse an Invalid Date with `StoreError.UnreadableRecord` naming the field, before anything is sent (it would reach a script as `NaN` and be kept as a row nobody can read). `pausedUntil` reads a stored value that is no whole number of milliseconds as `StoreError.UnreadableRecord` (field `until`, never the value) instead of "not paused" (a payment chain would have gone on past a pause it could not read); a missing key is still not paused. Times stay millisecond numbers in the keys and rows, never text, so no `toISOString` spelling is involved. No migration.
- **A Stryker Timeout of the clock that is not listed is run again alone before it fails a mutation job** (agbossjs/agboss#1367, agbossjs/mongodb#103): which static mutants end as Timeouts moves from run to run on a loaded CI runner, so a list only hides it. `scripts/stryker-timeouts.mjs --rerun` (wired into `ci.yml` and `mutation-nightly.yml` for every shard) runs each such mutant again in a fresh Stryker process (`--concurrency 1 --force --mutate <file>:<lines>`, the shard's own config and servers, a 10 min `timeoutMS`, its own report, incremental file and temp dir): Killed is told and passes; Survived, a second Timeout of the clock, an error or a mutant the rerun does not find fails, unless the mutant is listed. A listed mutant is not rerun and keeps its rules (a Survived one, a stale entry, fails); more than 10 unlisted Timeouts of the clock is no flake and fails without a rerun. The script and its helper `scripts/stryker-rerun.mjs` are the core's, byte for byte. Test-only and CI changes; no product behaviour changes; no migration.
- **A Stryker Timeout in a mutation shard is a hang, not a hidden survivor** (agbossjs/agboss#1367, agbossjs/mongodb#103): Stryker's limit for one mutant is 1.5 x the net time of the tests that cover it + `timeoutMS` (20 s), and the net time leaves out hooks and setup, so a mutant no test kills could not finish within it, read as a Timeout, and counted as killed. Each shard of `scripts/mutation-shards.mjs` now has its own `timeoutMS` (120 s at least) beside a `timeoutFactor` of 3, so the limit is 3 x the shard's whole run, and `scripts/stryker-timeouts.mjs` (the core's, as it is) fails a shard's job in `ci.yml` and `mutation-nightly.yml` on any Timeout the time limit ended, and on any RuntimeError or CompileError, that is not in `scripts/stryker-proven-hangs.json` (shard, file, mutator, replacement, an anchor, kind, reason), or on an entry that matches no mutant of its shard; a Timeout of Stryker's hit limit (a loop that does not end) is counted, not listed. The `queue-and-limits` shard no longer sets `testNamePattern`, which vitest keeps as an override of the pattern Stryker sets for each mutant, so every mutant ran every test of the shard: `tests/contracts/mutation-contracts.ts` leaves the lease contract and the explorer out by the shard. The heartbeat reads its abort signal through `hasEnded(signal)` in the loop, so Stryker counts the hits of a mutant of it (a closure made before the loop was evaluated once and the loop spun until the clock's limit). Test-only and CI changes; no behaviour changes; no migration.

### Fixed

- **A close at an instance's stop does not wait for a quiet server** (#923; #18) —
  `RedisConnection`'s `onDestroy` closes in order and destroys the socket after a 1 s grace on the
  `Clock` (a command in flight rejects, nothing rejects unhandled later); so does the queue watch's
  subscriber.
- **The child queue's subscription notices a connection that dies silently** (agbossjs/agboss#789)
  — a half-open TCP connection (a NAT or a load balancer that lost its state: no FIN, no RST) no
  longer stops the wake-ups of #777 with no sign. The watch pings its subscriber (`PING`, plus the
  TCP keepalive node-redis keeps) and, when the answer does not come within
  `redisWatchLivenessSeconds` (default 10 s, at least 2:
  `RedisConnectionSettings.watchLivenessSeconds`), logs `child-queue.watch-connection-lost` at
  `warn`, subscribes on a new connection and wakes the claimers once. Every timer is on the
  `Clock`. `RedisChildExecutionQueueRepository` takes the `Logger` as its fourth dependency.
- **`RedisConnection` implements the core's `OnAbandon`** (agbossjs/agboss#954, #1432): when the stop's end passes with the connection's `onDestroy` still running (a quiet server never answered the `QUIT` and the sweep or workers used up the shutdown timeout), the core gives that hook up and calls `onAbandon()` once, synchronously: it hands out no more subscribers and destroys the main client's socket and every subscriber's at once, so `close()` returns with no socket open. It never throws. Pinned on core `main` bd7f59689. No migration.
- **An instance's stop against a quiet Redis leaves no socket open** (agbossjs/agboss#954) — the child queue's subscriber, still connecting or owned by a worker the stop gave up on, kept its socket: `RedisConnection.onDestroy` now destroys every subscriber it handed out, a client is destroyed whatever its `isOpen`, and once the stop began no new subscriber is handed out (a late resubscribe of an abandoned watch opens nothing).
- **The tests' Redis URLs are pinned to the address that answers** (agbossjs/agboss#989): with
  `localhost:<port>` and a server published on `127.0.0.1` only, a client's attempt on `::1` could be
  given that port as its own source and connect to itself (on PostgreSQL that hung a gate for 17
  minutes). Test setup only; the package is unchanged.
- **A Redis write whose answer was lost is of unknown outcome** (agbossjs/agboss#1017): a write that fails after it was sent — a script, or the rate limits' direct `ZREM` and `DEL` — now rejects with `StoreOutcomeUnknownError` (`source: Transport`, the driver's error as `cause`) instead of an ordinary store error, so a leased tree is handed over and the next holder reconciles instead of failing the step and undoing an order whose write was applied. The rule is a whitelist: only an error that proves the command never ran (the client's never-sent classes, a connect error, a refusal before the script ran) is rethrown as it is; a socket, TLS, stream or timeout error, `OOM` and any error raised inside a script are unknown. A read keeps the driver's error. The table is in the README.
- **A settings object's `watchLivenessSeconds` is checked** (agbossjs/agboss#1029) — `new RedisConnection({ url, watchLivenessSeconds: 0 | 1 | -1 | 2.5 | NaN })` is refused with a `RedisSettingsError` naming the field (a whole number of at least 2), as `redisWatchLivenessSeconds` is in the environment; before, `0` made the watch fail later with a misleading message and `1` pinged every 0.5 s.
- **The release changelog fold handles a BOM, lone-CR line endings and a failed run** (agbossjs/agboss#1118): a UTF-8 BOM before the version heading or CR-only line endings made `changelog-assemble` miss the section and write a second one (even for a released version); the file is now parsed as LF and written back in its own form, the written file is verified before it replaces CHANGELOG.md (a failed run leaves it byte-identical and keeps the fragments), a bullet with trailing spaces is not written twice, and the release checklist's static chain check also sees `a&&b` and `a &&\` and each block's first line.
