# @agboss/redis

Redis coordination stores for [AGBoss](https://github.com/agbossjs/agboss) — HarnessDSL, a typed
language for agent harnesses, embedded in TypeScript and compiled to LangGraph: execution leases, the
child queue and provider rate limits shared by several application instances on one durable Redis.

**Version 0.1.3 · Released 2026-12-17 · Maintained by [Pavel Ravvich](https://github.com/PavelRavvich)** · [What changed in 0.1.3](https://github.com/agbossjs/redis/blob/main/CHANGELOG.md)

## What does @agboss/redis do?

`@agboss/redis` gives an AGBoss application the fast, short-lived coordination state its instances
share: who holds a tree's execution lease and until when, which queued child execution an instance
claims next, and how many calls a provider's rate limit still allows. It is not a whole storage:
threads, checkpoints, fenced effects, outbound calls, pauses, records, the audit log, the kept
execution ids and the A2A tasks stay in PostgreSQL (`@agboss/postgres`) or MongoDB
(`@agboss/mongodb`), the application's database storage (agbossjs/agboss#527, #693, #824).

## Which stores does @agboss/redis provide?

`@agboss/redis` 0.1.3 implements three of the core's infrastructure store contracts and never changes
them. Every atomic operation of a store is one Lua script, run on the server to its end;
`REDIS_COORDINATION_STORES` lists the three, in this order: `RedisExecutionLeaseRepository`,
`RedisChildExecutionQueueRepository` and `RedisRateLimitRepository`:

| Contract                        | Store                                | How it maps to Redis                                                                                                                                                                                                                                                |
| ------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ExecutionLeaseRepository`      | `RedisExecutionLeaseRepository`      | the core's `ClusterExecutionLeaseRepository` over `RedisClusterCoordinator`: one hash per tree, expiry by the server's `TIME`, a counter that only grows; the database's lease row is the authority (below)                                                         |
| `ChildExecutionQueueRepository` | `RedisChildExecutionQueueRepository` | a hash per child; one sorted set of the queued (deepest first, then longest waiting) and one of the isolated workers' children; a claim checks the claimer's build inside its script; the save publishes on `<prefix>child-queued` so other instances claim at once |
| `RateLimitRepository`           | `RedisRateLimitRepository`           | slots a sorted set (slot → its end), windows a sorted set and a hash, pauses a string; each key expires an hour after the last thing in it matters                                                                                                                  |

## Why does @agboss/redis never hold fenced effects or outbound calls?

A fenced write must refuse a holder whose lease was just taken over, even when that zombie reaches the
write first (Guarantees P1, ADR-0026). Only a database that reads the lease row in the business
write's own transaction can do that, and a Redis key is never in that transaction. So
`@agboss/redis` has no fenced-effect, outbound-call or audit-log store, by design. The audit log and
the A2A tasks are records and stay with the durable rows: a lost A2A task would let a resent
`messageId` start a second execution. An application that serves A2A (`@A2AEndpoint`) on Redis leases
keeps its tasks in the `@DatabaseStorage` driver's `PostgresA2ATaskRepository` or
`MongoA2ATaskRepository`; an A2A task store its instances do not share, such as the in-memory
default, is refused at assembly (`[a2a.task-store-not-shared]`).

## How do Redis leases stay safe beside PostgreSQL or MongoDB?

`@agboss/redis` splits a lease between two stores (D6, agbossjs/agboss#1321, part e), so Redis leases beside
a PostgreSQL, MongoDB or SQLite database are a supported layout, not a mismatch
([`tests/layout/store-layout.test.ts`](https://github.com/agbossjs/redis/blob/main/tests/layout/store-layout.test.ts)
assembles one and expects no `[application.store-backend-mismatch]`):

- **Redis decides liveness** — who holds a tree's lease and until when — by the server's own `TIME`,
  one Lua script per take, renewal, release, retire, yield and reclaim.
- **The database's lease row decides the rest** — the token, the stop mark, the external pause and its
  fence. It is the store under `EXECUTION_ID_STORE`, and the fencing stores check it in their own
  transaction.

### In what order are the database row and Redis written?

`@agboss/redis` writes the database row first and lets Redis acknowledge after, so a Redis that is
flushed, restored from an old snapshot or failed over loses no mark and hands out no token the row
has not seen:

- a take (`acquire`, `reclaim`) is mirrored into the row before it is handed out;
- a release or a retire is written to the row before the key changes;
- a mark (cancel, stop, pause, unpause) is written to the row with its status-history row, then pushed
  to a cache key `<prefix>lease-marks:[tenant, root]` and a message on `<prefix>lease-marks`; every
  read of a mark is the row's, never Redis's;
- a mark whose push fails rejects the call after the mark is durable; repeating the command pushes
  again.

The package passes the core's `executionLeaseClusterContract`
([`tests/contracts/cluster-lease.test.ts`](https://github.com/agbossjs/redis/blob/main/tests/contracts/cluster-lease.test.ts)).

### What happens when Redis falls behind the database?

A flush, a restore from an old snapshot or a failover to a stale replica restarts a tree's counter.
With `@agboss/redis` such a Redis never hands out a stale token: the database row refuses the take, the
take is given back, the `RAISE_EPOCH` script lifts the counter to at least the row's token (never
lowering it) and the take is asked again — at most three takes in all (`CATCH_UP_ATTEMPTS` in the core). A Redis that
stays behind fails the call closed with `StoreError.ClusterLeaseBehind`
(`store.cluster-lease-behind`), and nothing is handed out.

## How do I configure @agboss/redis in an application?

`RedisDriver` is the driver of the application's `@ClusterStorage`: it provides `RedisConnection` and
the three coordination stores on the backend `redis`. The `@DatabaseStorage` driver (PostgreSQL's or
MongoDB's) provides the durable and fencing stores, and its lease store is bound under
`EXECUTION_ID_STORE` by the container. A store class listed in `@Application({ providers })` beside a
`storage` is `[storage.providers-conflict]`: choose stores through the drivers.

```ts no-check: @agboss/postgres is no dependency of this package
import { ClusterStorage, DatabaseStorage, secret } from "@agboss/core";
import { PostgresDriver } from "@agboss/postgres";
import { RedisDriver } from "@agboss/redis";

// @Application({ …, storage: { database: Database, cluster: Cluster } })
@DatabaseStorage({ driver: PostgresDriver({ url: secret("POSTGRES_URL") }) })
export class Database {}

@ClusterStorage({ driver: RedisDriver({ url: secret("REDIS_URL"), keyPrefix: "orders:" }) })
export class Cluster {}
```

### Which options does RedisDriver take?

`RedisDriver` from `@agboss/redis` takes four options, and the driver is the connection's only source
of settings — it reads no environment field (agbossjs/agboss#1324). A script or a test builds a
connection from a settings object instead: `new RedisConnection({ url, … })`.

```ts
import { secret } from "@agboss/core";
import { sec } from "@agboss/core/units";
import { RedisDriver, RedisDurabilityOptOut } from "@agboss/redis";

export const driver = RedisDriver({
  url: secret("REDIS_URL"), // redis://user:password@host:6379/0, read once at start, never printed
  keyPrefix: "orders:", // default "agboss:"; or env("REDIS_KEY_PREFIX"), read once at start
  durabilityOptOut: RedisDurabilityOptOut.AcknowledgedWritesMayBeLost, // only this value, or none
  timeouts: { watchLiveness: sec(10), commandTimeout: sec(10) }, // the watch: 10 s by default, 2 s to 3600 s; a command: 10 s by default, 100 ms to 30 s
});
```

| Option             | Default                                     | Rule                                                                                                                                                                                                                                        |
| ------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`              | —                                           | a `secret(…)`; an empty value is `RedisSettingsError`                                                                                                                                                                                       |
| `keyPrefix`        | `"agboss:"`                                 | `DEFAULT_KEY_PREFIX`; an empty prefix is `RedisSettingsError`                                                                                                                                                                               |
| `durabilityOptOut` | none                                        | only `RedisDurabilityOptOut.AcknowledgedWritesMayBeLost` (`"acknowledged-writes-may-be-lost"`)                                                                                                                                              |
| `timeouts`         | `watchLiveness` 10 s, `commandTimeout` 10 s | `DEFAULT_WATCH_LIVENESS_SECONDS`; whole seconds, 2 to 3600 (`MAX_WATCH_LIVENESS_SECONDS`), in `Milliseconds`; `DEFAULT_COMMAND_TIMEOUT`, a whole number of ms from `MIN_COMMAND_TIMEOUT` (100) to `MAX_COMMAND_TIMEOUT` (30 000), 0 refused |

### Why does each database need its own key prefix?

`@agboss/redis` never deletes or expires a lease key, and a retired lease is never taken again. The
execution ids come from the durable store under `EXECUTION_ID_STORE`, so a database emptied or
replaced under a Redis that was not — or two applications with their own databases under one prefix
on one Redis — hands out an id whose lease key already exists. Its claim fails with
`RedisLeaseKeyConflictError` (`redis.lease-key-conflict`, naming the tenant and execution id only, never the key's content). Give each database its
own `keyPrefix`, or empty the keys of the discarded one.

## Which Redis server settings does @agboss/redis require?

`RedisConnection` from `@agboss/redis` checks the server at start (`onInit`) and refuses to start,
naming every setting found short. The four durability settings keep every acknowledged write across a
crash; the deployment checks keep one primary:

| Setting                       | Required     | Why                                                                                   | Error                  |
| ----------------------------- | ------------ | ------------------------------------------------------------------------------------- | ---------------------- |
| `appendonly`                  | `yes`        | without the append-only file a crash loses every write since the last snapshot        | `RedisDurabilityError` |
| `appendfsync`                 | `always`     | a write acknowledged before its fsync is lost in a crash                              | `RedisDurabilityError` |
| `no-appendfsync-on-rewrite`   | `no`         | `yes` acknowledges writes without an fsync while an AOF rewrite runs                  | `RedisDurabilityError` |
| `maxmemory-policy`            | `noeviction` | any eviction may drop a lease key: its epoch starts again at 1, a token granted twice | `RedisDurabilityError` |
| `CONFIG GET`, `INFO`          | allowed      | a server whose settings cannot be read is not verified, so it is refused              | both                   |
| role                          | `master`     | the leases are written on the primary only                                            | `RedisDeploymentError` |
| cluster mode                  | off          | a cluster fails over automatically to an asynchronous replica                         | `RedisDeploymentError` |
| automatic failover (Sentinel) | **none**     | not visible from the client — the operator's part, see below                          | —                      |

```sh
redis-server --appendonly yes --appendfsync always --no-appendfsync-on-rewrite no --maxmemory-policy noeviction
```

The checks are also queries: `topology()` and `durability()` report without throwing;
`requireSupportedTopology()` rejects with `RedisDeploymentError` (`redis.deployment-unsupported`) and
`requireDurability()` with `RedisDurabilityError` (`redis.durability-insufficient`) — what the start
runs. Size `maxmemory` for lease keys that are kept forever, one per tree.

### What does the durability opt-out give up?

The opt-out of `@agboss/redis` names the guarantee it gives up and accepts no other value:
`durabilityOptOut: RedisDurabilityOptOut.AcknowledgedWritesMayBeLost`. With it a server short on the
four durability settings starts, and `connection.durability()` reports `{ problems, optOut }`. A crash
can then lose an acknowledged epoch, and the next take grants it again: two holders of one fencing
token, as
[`tests/crash/durability-crash.test.ts`](https://github.com/agbossjs/redis/blob/main/tests/crash/durability-crash.test.ts)
shows. A replica or a cluster has no opt-out.

### Why does @agboss/redis forbid automatic failover?

Redis replicates asynchronously: an epoch the primary acknowledged may be missing on the replica a
failover promotes (Sentinel, a cluster failover, `REPLICAOF NO ONE`). The promoted server hands it out
again — two live holders with one token. `WAIT` does not close the gap, because a write whose `WAIT`
timed out is still applied on the primary. So `@agboss/redis` requires one durable primary and no
automatic failover. After a manual failover treat every lease as lost: stop the instances, promote,
then start them again.

## What happens when a Redis write's answer is lost?

A script runs to its end on the server, and is never rolled back, even when the connection dies while
it runs. So in `@agboss/redis` every write that fails after it was sent rejects with
`StoreError.OutcomeUnknown` (`store.outcome-unknown`, `source: Transport`, the driver's error as
`cause`), and the framework hands the tree over for the next holder to reconcile
(agbossjs/agboss#1017). A read keeps the driver's own error. The rule is a whitelist: an error is
**known** only when it proves the command never ran
([`src/connection/outcome.ts`](https://github.com/agbossjs/redis/blob/main/src/connection/outcome.ts)).

| Error                                                                                                                                                                                                | Reading                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `ClientOfflineError`, `ClientClosedError`, `The queue is full`, `ConnectionTimeoutError` (the connect timeout), `ReconnectStrategyError`, `RootNodesUnavailableError`, `MaxCommandRedirectionsError` | known: never sent                                          |
| `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN` of a `connect` / `getaddrinfo`                                                                                                                              | known: no connection was made                              |
| `ErrorReply` of `NOSCRIPT`, `BUSY`, `LOADING`, `READONLY`, `MASTERDOWN`, `NOAUTH`, `NOPERM`, `CLUSTERDOWN`, `NOREPLICAS` before the script ran                                                       | known: refused                                             |
| the same words from inside a script (the reply ends `script: <sha>, on @user_script:<line>.`), `OOM`, `WRONGTYPE`, any other `ERR`                                                                   | unknown: an earlier command of the script may have written |
| a closed socket, `ECONNRESET`, `EPIPE`, `ETIMEDOUT`, a socket timeout, any other Node system, TLS or stream error, any other error class, a value that is no `Error`                                 | unknown                                                    |

## What happens when Redis never answers a command?

Every command and script of the stores rejects after the command timeout
(`timeouts.commandTimeout`, a whole number of ms from 100 to 30 000, 10 000 by default; 0, a negative
or a fractional number is a `RedisSettingsError` at start, agbossjs/agboss#928) — a command still
waiting for a reconnect and one already sent to a frozen server alike. It rejects with
`StoreError.CallTimeout` (`store.call-timeout`, `source: Command`, the driver's error as `cause`),
a read as a write: the outcome is unknown, so a step under a lease hands the tree over and the next
holder reconciles. When nothing at all was answered since the timed-out command was issued, the connection is taken for
dead and replaced: the client's other waiting commands reject, and the next ones run on the new connection. `connect()` is bounded by the same time: a server that accepts the connection and
never finishes the handshake rejects with `RedisConnectTimeoutError` (`redis.connect-timeout`) and the
client is destroyed. node-redis's per-command timeout reaches a command already sent only with
`rejectInFlight`, an `@experimental` option of `@redis/client` 6.4, so the dependency is pinned to
`~6.4.0`; a bump is a reviewed change that re-runs `tests/connection/command-timeout.test.ts`.

## How does @agboss/redis handle time?

A lease's expiry in `@agboss/redis` is the server's own `TIME`, read inside each script
(agbossjs/agboss#533), so every instance agrees on the instant of expiry whatever its own clock says;
every take and renewal answers `remaining` on that clock. A test's clock is used instead only when
`StoreClock.source` is not `StoreTimeSource.Database` (the contract suites). The rate limits and the
child queue use the framework's `Clock`, as their contracts say: rate-limit slots are not money
(Guarantees A10).

## How does @agboss/redis connect and reconnect?

In `@agboss/redis`, `RedisConnection` holds one [node-redis](https://github.com/redis/node-redis)
client (`@redis/client`) per application instance and decides how a lost connection is retried, at
start and after: a server that is down fails the start quickly, and a connection lost later is
retried until it returns
([`src/connection/redis-connection.ts`](https://github.com/agbossjs/redis/blob/main/src/connection/redis-connection.ts)):

- **At start** it connects and runs the checks; a server that is down fails the start after
  `START_CONNECT_RETRIES` (5) quick retries instead of hanging.
- **Once connected**, a dropped connection is retried indefinitely; an operation in flight rejects as
  of unknown outcome, and a command issued while the connection is down waits in the client's offline
  queue.
- **The child queue's watch** subscribes on a connection of its own; a dropped subscription
  reconnects at once, then 2 s, 4 s, … apart, at most 30 s (the core's sweep), subscribes again and
  wakes the claimers once.

### How is a silently dead subscription noticed?

A half-open TCP connection behind a NAT or a load balancer sends no FIN and no RST: the child queue's
wake-ups just stop (agbossjs/agboss#789). `@agboss/redis` notices it within `timeouts.watchLiveness`
(10 s by default, 2 s to 3600 s: a longer bound overflows a Node timer and is a `RedisSettingsError`): the subscriber runs a `PING` every half of the bound and expects the
answer within the other half. A connection that does not answer is destroyed,
`child-queue.watch-connection-lost` is logged at `warn`, and a new subscriber subscribes after 1 s and
wakes the claimers once, so a child queued during the gap waits for neither the sweep nor the next
message.

## How does @agboss/redis claim a child during a rolling deployment?

During a rolling deployment two builds of one application claim from one queue
(agbossjs/agboss#1465). In `@agboss/redis` a queued child keeps `buildId`, `snapshotHash`,
`buildSequence` and `entryKey`, and every claim carries the claimer's `eligibility` (its rank and the
`(snapshotHash, entryKey)` pairs it can continue) into its one Lua script. A child of another snapshot
or launch point, or of a higher rank, stays queued for a build that can take it. A row that names no
snapshot is claimed as before; one that names a snapshot but no rank or launch point is never claimed.

## What personal data does @agboss/redis keep, and how is it erased?

Each `@agboss/redis` store declares what its keys hold of a person (`static dataMap`,
agbossjs/agboss#1470). Content lies in two places only: a child's row (`run`, `failure`) and the
free-text reason of a tree's pause in the cached marks. Erasure (agbossjs/agboss#1471) commits the
database's `erased_at` first, then:

- the core's `markErased` sets the permanent flag `e` in the tree's cached marks and drops the cached
  reason and framework hold; the child queue's save then refuses a late child, and a push of the marks
  caches neither a reason nor a hold;
- `RedisChildExecutionQueueRepository.eraseData` deletes the trees' child rows, one script per tree —
  no `SCAN`, no `KEYS`;
- lease keys stay (ids and tokens only), and rate-limit keys expire on their own.

[`tests/integration/erasure.integration.test.ts`](https://github.com/agbossjs/redis/blob/main/tests/integration/erasure.integration.test.ts)
reads every key a test wrote and holds the declaration to it.

## Which @agboss/core version does @agboss/redis need?

`@agboss/redis` has the same version as `@agboss/core` and is released right after it, built and tested
against the core on npm: version 0.1.3 takes `@agboss/core` `^0.1.3` as a peer dependency, depends on
`@redis/client` `^6.3.0` and `zod`, and runs on Node.js 22.16 or newer, as its
[`package.json`](https://github.com/agbossjs/redis/blob/main/package.json) declares. Before 1.0 a minor
release may break the API; the exact public surface is
[`api/redis.api.md`](https://github.com/agbossjs/redis/blob/main/api/redis.api.md).

## How do I run the @agboss/redis tests?

The `@agboss/redis` gate needs three Redis servers: a durable one (`AGBOSS_REDIS_TEST_URL`), one with
the defaults (`AGBOSS_REDIS_WEAK_TEST_URL`) and a replica (`AGBOSS_REDIS_REPLICA_TEST_URL`); the crash
test also needs the durable server's container name (`AGBOSS_REDIS_CRASH_CONTAINER`). Locally, without
them, the integration tests are skipped with a notice; in CI they never skip.

```sh
npm ci && npm run pack:framework && npm run install:packed   # the core the pin names
npm run check                                                # the gate CI runs
npm run test:faults                                          # the core's fault suite
npm run test:crash                                           # kills the test server
```

### What do the test suites prove?

Each `@agboss/redis` suite below runs against a real Redis in CI. Together they show that the three
stores pass the core's contracts and interleaving explorer, that those suites catch a broken store,
that the stores survive the core's fault scenarios and a killed server with the required settings,
and that the Redis-plus-database layout assembles.

| Suite                                                                                                                                | What it proves                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [`tests/contracts/store-conformance.test.ts`](https://github.com/agbossjs/redis/blob/main/tests/contracts/store-conformance.test.ts) | the core's `storeConformance` on the three stores, with the interleaving explorer on the leases (`depth: 8`, `walks: 200`)                   |
| [`tests/contracts/sabotage.test.ts`](https://github.com/agbossjs/redis/blob/main/tests/contracts/sabotage.test.ts)                   | the suites bite: leases on the caller's clock, or a take made of a read and a write, fail them                                               |
| [`tests/faults/`](https://github.com/agbossjs/redis/tree/main/tests/faults)                                                          | the core's fault suite with the Redis queue and rate limits beside the core's SQLite fencing set                                             |
| [`tests/crash/`](https://github.com/agbossjs/redis/tree/main/tests/crash)                                                            | `docker kill -s KILL` on the server: with the required settings every epoch survives; opted out, an epoch is granted twice                   |
| [`tests/layout/`](https://github.com/agbossjs/redis/tree/main/tests/layout)                                                          | Redis's cluster storage beside a SQLite database assembles; the ids are kept under `EXECUTION_ID_STORE` in a real application's DI container |

## Which licence covers @agboss/redis?

`@agboss/redis` is licensed under the Apache License 2.0, like the rest of AGBoss. The full terms are
in [`LICENSE`](https://github.com/agbossjs/redis/blob/main/LICENSE) and the attribution notices in
[`NOTICE`](https://github.com/agbossjs/redis/blob/main/NOTICE), both shipped in the npm package.
