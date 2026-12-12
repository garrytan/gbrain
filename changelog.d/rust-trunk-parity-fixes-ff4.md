**The optional Rust store engine now matches PGLite and Postgres in more places, and `gbrain doctor` stops over-counting pages marked for re-derivation. The Rust engine stays off by default.**

### Fixed
- `gbrain doctor`'s hidden-by-search-policy audit no longer counts pages that a purge has marked for re-derivation, on every engine.
- A Rust brain now refuses a source name another source already holds, on add and on upsert, and refuses a taken incarnation on insert, as Postgres does. A topology write on a missing source is a no-op, and the uuid is checked before the id, in Postgres's order.
- A CLI save whose brain owner exits before the save is sent now goes to the next owner instead of failing.
- Doctor's reader-page read on a Rust brain refuses a day count that is not finite or reaches before 4713 BC with `invalid_argument` (a huge negative count used to panic). A resolved-at time such as `23:59:60.5` is now out of range, as PostgreSQL says. The decide-store accepts window ends up to the store's last timestamp.
- On Postgres, the page-twin reads refuse a cancelled request before each statement.
- Nothing else changes for a brain on PGLite or Postgres.
