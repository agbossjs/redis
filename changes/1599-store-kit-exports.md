---
section: Changed
issue: 1599
---

**A save into an erased tree throws the core's `erasedWriteOf`** (agbossjs/agboss#1599): the child queue's refusal
(`ExecutionError.Erased`, writer `saveQueuedChild`) comes from `@agboss/core/stores` instead of a copy restated here. No
behaviour change, no migration.
