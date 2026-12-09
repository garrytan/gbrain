---
kind: fix
---
Idle Postgres pools in gbrain serve, autopilot, and jobs workers now drain unused connections after the 20-second idle timeout because the vendored driver reuses the most recently idle connection first instead of rotating through every socket. Supavisor transaction-mode pool refusals ("(EMAXCONN) max client connections reached") are now classified as pool exhaustion rather than config_error, retried with jittered backoff, and reported with GBRAIN_POOL_SIZE and GBRAIN_DIRECT_POOL_SIZE guidance while closing failed connect pools immediately. A drained process opens fresh connections on its next burst. Default pool sizes are unchanged.
