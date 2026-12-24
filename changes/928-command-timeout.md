---
section: Added
issue: 928
---

**A Redis command that never answers fails within the command timeout** (agbossjs/agboss#928) — `RedisDriver({ timeouts: { commandTimeout } })` (whole ms, 100 to 30 000, default `DEFAULT_COMMAND_TIMEOUT` = 10 000; 0, a negative or a fractional number is a `RedisSettingsError`) bounds every command and script of the stores, one already sent to a frozen server included (`rejectInFlight`, so `@redis/client` is pinned to `~6.4.0`). A timeout is `StoreError.CallTimeout` (`store.call-timeout`, `source: Command`), whose outcome is unknown. `connect()` is bounded by the same time and rejects `RedisConnectTimeoutError` (`redis.connect-timeout`), destroying the client; before, a server that accepted and never answered the handshake held it for ever.
