---
section: Fixed
issue: 1043
---

**A save of a child into an erased tree throws `ExecutionError.Erased`** (agbossjs/agboss#1043, agbossjs/redis#32, decision 25): the child queue's `SAVE` answered an erased tree with the same `0` as a child that is already there, so `saveIfAbsent` returned `false` and the caller read the refusal as a duplicate. The script now answers `-1` and the store throws the core's `ExecutionError.Erased` (writer `saveQueuedChild`), as the core's queues do.
