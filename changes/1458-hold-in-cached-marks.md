---
section: Added
issue: 1458
---

**A tree's framework hold is cached with its marks** (agbossjs/agboss#1458, decision 45): after the database row is written, the push of the marks carries the hold (`ho` epoch, `hr` reason, `hb` build, `ha` raised at, `hl` lift latched at). An older epoch is ignored, a push that names no hold clears it; every read of a hold stays the database row's.
