**The optional Rust engine now answers the remaining fact, repair, purge and write-journal requests the way PGLite does, and the way Postgres does except for one date case.**

### Added
- Rust engine (off by default): more storage requests now run on the Rust engine with the same answers as PGLite. The new ones cover conversation fact reads, held and fenced fact reads, fact trust tiers and fact text, the page and timeline scans behind `gbrain repair`, the purge reads, the repair previews and their restore and fence-hold writes, the generation ledger reads, take horizons, and the forecast and dream-cycle journal reads.
- Rust engine (off by default): Postgres gives the same answers too, except for one case. A take horizon date that does not exist, such as 2026-02-30, is stored on Postgres as the next real day (2026-03-02), as before. PGLite and the Rust engine refuse it with a date error (22008) and store nothing.
- Rust engine (off by default): restoring a retired fact reads the recorded fact ids and row number from their text the way Postgres casts them. A spelling Postgres refuses fails with the same error code and message on every engine and changes nothing.

### Changed
- Fact, repair, purge and write-journal code in the core library now calls typed engine methods instead of raw SQL. PGLite and Postgres give the same answers as before, and the Rust engine answers the same methods from its own store.
- Repair previews, the repair scope and the stale relationship sweep now report an engine that refuses a needed capability as a refusal, instead of quietly using a default value.
- Remember on a keyless managed brain still refuses on the Rust engine, with the same typed refusal as before.
- The `gbrain engine swap` report now names the attribution fill as a page write it does not compare. Each phase of the fill still counts on the same line as before. The page writes and page version writes count on the other line, and the fact writes count on the facts line.
