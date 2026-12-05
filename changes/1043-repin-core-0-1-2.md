---
section: Breaking
issue: 1043
---

**The package declares the core it was built for exactly** (agbossjs/agboss#1043): `"@agboss/core": "0.1.2"` in place of `^0.1.1`, because a release of the 0.1 series may change a store contract and the number does not say so. A store of 0.1.1 beside a 0.1.2 core is refused at assembly, as it declares no data map. The keys of 0.1.2 are not migrated from 0.1.1: a child row of 0.1.1 names no build and is claimed as before, a lease key keeps its token, and the cache of the marks is rewritten by the next push.
