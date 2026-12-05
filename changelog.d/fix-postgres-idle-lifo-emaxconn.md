**Idle Postgres pools now drain unused connections through LIFO reuse, and Supavisor `EMAXCONN` refusals are retried and classified as pool exhaustion.**

### Fixed
- Switched the vendored Postgres driver (`vendor/postgres`, `patches/postgres@3.4.9.patch`) to hand idle connections out newest first via `Queue.pop` for both statements and `reserve()`. Under stock FIFO order, periodic background checks rotated across every idle socket and prevented connections from reaching their 20-second `idle_timeout`, allowing multiple resident `gbrain serve` processes on one host to saturate a connection pooler's client cap.
- Classified Supavisor transaction-mode `EMAXCONN` (`max client connections reached`) refusals as transient `pool_exhausted` errors across the retry matcher, access classifier, MCP error envelopes, and persistence contention handling instead of falling through to `config_error`.
- Added bounded jittered backoff for `connectWithRetry`, surfaced pool-sizing guidance naming `GBRAIN_POOL_SIZE` and `GBRAIN_DIRECT_POOL_SIZE` when connect fails due to pool exhaustion, and immediately closed failed connect pools in both module and worker-instance paths so side connections do not hold slots until idle timeout.
- Contributed by @kozkozkoz (Supersedes #11033).

<!-- behavior-change: pooler_client_cap_idle_drain -->
