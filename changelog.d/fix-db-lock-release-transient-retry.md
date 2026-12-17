**Database lock release now retries across transient connection drops and server restarts instead of stranding the lock until its TTL expires.**

### Fixed
- Retry the token-fenced `DELETE` in `tryAcquireDbLock` (`src/core/db-lock.ts`) for up to 15 seconds with bounded exponential backoff when lock release hits a transient connection drop, restart, or pooler exhaustion error, keeping exit cleanup registered until release settles while failing immediately on locally closed pools and permanent database errors (#12121).
