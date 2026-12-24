---
section: Fixed
issue: 1129
---

**`watchLivenessSeconds` has an upper limit** (agbossjs/agboss#1129) — a value above 3600 s (`MAX_WATCH_LIVENESS_SECONDS`) is refused with a `RedisSettingsError` naming the field, on the settings object and on the driver's `timeouts.watchLiveness`; before, a value of 2147484 s or more overflowed Node's timer (2^31-1 ms) and the timer fired at once.
