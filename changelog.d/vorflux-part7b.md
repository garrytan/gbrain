**The optional Rust engine now answers the remaining fact, repair, purge and write-journal requests the same way PGLite and Postgres do.**

### Added
- Rust engine (off by default): more storage requests now run on the Rust engine with the same answers as PGLite and Postgres. The new ones cover conversation fact reads, held and fenced fact reads, fact trust tiers and fact text, the page and timeline scans behind `gbrain repair`, the purge reads, the repair previews and their restore and fence-hold writes, the generation ledger reads, take horizons, and the forecast and dream-cycle journal reads.
- Rust engine (off by default): restoring a retired fact reads the recorded fact ids and row number from their text the way Postgres casts them. A spelling Postgres refuses fails with the same error code and message on every engine and changes nothing.

### Changed
- Fact, repair, purge and write-journal code in the core library now calls typed engine methods instead of raw SQL, so all three engines run the same statements.
- Repair previews, the repair scope and the stale relationship sweep now report an engine that refuses a needed capability as a refusal, instead of quietly using a default value.
- Remember on a keyless managed brain still refuses on the Rust engine, with the same typed refusal as before.
- The `gbrain engine-swap` report now names the attribution fill as a page write it does not compare. Each phase of the fill still counts on the same line as before: page writes on the other line, fact writes on the facts line, and page version writes on the other line.
