---
section: Fixed
issue: 1604
---

**An erased tree's cached marks lose the hold too** (agbossjs/agboss#1604, agbossjs/agboss#1601, agbossjs/redis#59):
`ERASE_MARKS` drops the cached framework hold (`ho`, `hr`, `hb`, `ha`, `hl`) with the pause reason, and
`PUBLISH_MARKS` on an erased tree caches neither a reason nor a hold. The erasure's Redis step is now the
core's (`ClusterExecutionLeaseRepository.markErased` calls the coordinator after the database), so it runs
once. No migration.
