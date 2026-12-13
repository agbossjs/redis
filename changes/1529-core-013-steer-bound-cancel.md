---
section: Changed
issue: 1529
---

**On core 0.1.3: a pending steer and a cancel bound to a hold stay the database's** (agbossjs/agboss#1529,
agbossjs/agboss#1552, agbossjs/redis#59): `@agboss/core` peer `^0.1.3`. An operator's pending directive
(`recordSteer`, `pendingSteerOf`, `claimSteer`, `clearSteer`) is the fence row of the store under
`EXECUTION_ID_STORE` only — no key, field or message in Redis, its free text never cached. A cancel bound to a
hold's epoch (`requestCancel(tree, transition, { expectedHoldEpoch })`) answers the database's boolean, and only a
granted mark is pushed to the cached marks and signalled on `{prefix}lease-marks`. No migration.
