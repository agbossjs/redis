---
section: Added
issue: 1471
---

**The data map of the three stores and Redis's part of an erasure** (agbossjs/agboss#1470, agbossjs/agboss#1471, decisions 25 & 46): `RedisExecutionLeaseRepository`, `RedisChildExecutionQueueRepository` and `RedisRateLimitRepository` declare what their keys hold of a person (`static dataMap`: the free-text reason of a tree's pause in the cached marks, and a child's first state and failure; nothing else is content). The queue erases the rows of the trees a scope reaches (`eraseData`, one `DELETE_TREE` per tree, no `SCAN` and no `KEYS`). After the database commits `erased_at`, `markErased` sets the permanent flag `e` in the tree's cached marks and drops the cached reason; the flag makes the child queue's `SAVE` refuse a late child and the marks' push never write the reason again, so a worker thawed after the erasure cannot bring it back. Lease keys stay with their tokens; rate-limit keys expire on their own. The flag relies on the durable, no-eviction Redis the start checks require.
