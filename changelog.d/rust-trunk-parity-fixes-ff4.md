**The optional Rust store engine now matches PGLite and Postgres in more places, and `gbrain doctor` stops over-counting pages marked for re-derivation. The Rust engine stays off by default.**

### Fixed
- `gbrain doctor`'s hidden-by-search-policy audit no longer counts pages that a purge has marked for re-derivation, on every engine.
- `gbrain doctor` lists the owner-identity sources in byte order on every engine, so the same brain prints the same list on PGLite, Postgres and Rust.
- A Rust brain now refuses a source name another source already holds, on add and on upsert, and refuses a taken incarnation on insert, as Postgres does. A topology write on a missing source is a no-op, and the uuid is checked before the id, in Postgres's order.
- A Rust brain spends a page id for every write that reaches the page insert, and lists a timeline entry's keys in the order a current PGLite or Postgres brain does, so ids and timeline output match across engines.
- A CLI save whose brain owner exits before the save is sent now goes to the next owner instead of failing.
- Doctor's reader-page read on a Rust brain refuses a day count that is not finite or reaches before 4713 BC with `invalid_argument` (a huge negative count used to panic). A resolved-at time such as `23:59:60.5` is now out of range, as PostgreSQL says. The decide-store accepts window ends up to the store's last timestamp.
- On Postgres, the page-twin reads refuse a cancelled request before each statement.
- `gbrain engine shadow seed` now stops with the reason `null_array_element` when a Chronicle ledger row holds an array with a NULL element, which Postgres allows but no gbrain writer makes. The message names the row by its key and says how to fix that one row (an SQL line for a flat array, a hand edit otherwise), where it used to stop with a generic store error.
- The troubleshooting guide's topology-recovery link points at the engine internals reference.
- Nothing else changes for a brain on PGLite or Postgres.
