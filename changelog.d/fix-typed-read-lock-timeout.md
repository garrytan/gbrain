**Typed preparation reads now report `preparation_deadline` instead of a raw Postgres 55P03 when a short session `lock_timeout` fires.**

### Fixed
- On Postgres, a write preparation read that waited on a locked table and hit a session `lock_timeout` shorter than its budget failed with the raw error `canceling statement due to lock timeout` (SQLSTATE 55P03). It now ends as the write's `preparation_deadline`, the same as a raw preparation statement already did, so the write is retried and counted against its preparation limit instead of failing with a storage error. A statement timeout (57014) that ends a read before its budget is unchanged. (#11727)
