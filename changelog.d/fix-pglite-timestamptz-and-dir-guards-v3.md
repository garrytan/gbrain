**Bind PGLite bare-date timestamptz parameters in UTC and harden PGLite directory guards for mount roots, symlinks, and lock-wait races.**

<!-- behavior-change: pglite_bare_date_timestamptz_utc_12819 -->

### Fixed
- Bind exact `YYYY-MM-DD` strings passed to `timestamptz` (and `timestamptz[]`) parameters in PGLite as UTC midnight (`YYYY-MM-DDT00:00:00.000Z`) across unnamed and prepared queries so bare ISO dates match PostgreSQL across all host timezones instead of shifting in non-UTC sessions (#12819).
- Allow filesystem mount-root `lost+found` directories in `assertSafePgliteDir` while still refusing regular files or symlinks named `lost+found`, and inspect symlinked paths via `lstatSync` and `realpathSync` so dangling symlinks (with or without trailing slashes) fail closed with `invalid_path`.
- Re-check PGLite directory safety, repair-failed markers (including legacy trailing-slash markers), and canonical locked-directory identity after `acquireLock` returns in `PGLiteEngine._connectInternal`, failing closed on leaf symlinks or ancestor-symlink swaps while preserving idempotent `connect()` and `reconnect()` behavior on symlinked ancestors.
- Add three-timezone (`UTC`, `America/Los_Angeles`, `Asia/Tokyo`) dual-engine PGLite and PostgreSQL regression tests for bare-date `timestamptz` binding and zero-mock tests for `lost+found`, dangling symlinks, legacy repair markers, and lock-wait TOCTOU races.
