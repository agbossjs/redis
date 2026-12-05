---
section: Added
issue: 1465
---

**The child queue claims a child by build** (agbossjs/agboss#1465, decision 44): a queued child keeps `buildId`, `snapshotHash`, `buildSequence` and `entryKey`, and the three claim calls (`claimFirstByStatusQueuedOrderByDepthDesc`, `findQueuedIsolatedWorkerChildren`, `claimIsolatedWorkerByTenantIdAndExecutionId`) take the claimer's `eligibility` into their one Lua script: a child is taken only when its `(snapshotHash, entryKey)` is among the allowed pairs and its rank is not above the claimer's, so during a rolling deployment an instance never takes a child it cannot continue and the child stays queued for one that can. A row that names no snapshot is claimed as before; one that names a snapshot and no rank or no launch point is never claimed. A requeue writes the four fields of the build that queues it again.
