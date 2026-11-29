**The Rust store now keeps the atom extraction ledgers (store format 17); `gbrain dream` still refuses atom extraction on a Rust brain until page discovery is served.**

### Added
- The Rust store keeps the extract_atoms page and transcript records: completed, failed, tombstoned and cut items, with three failures of the same transcript tombstoning it and a deleted or restored page offered again, as on Postgres. Nothing writes these records yet, because the phase refuses at page discovery (see Known gap).
- The `extract_atoms_backlog` doctor check on a Rust brain no longer counts a page that these records show as settled.

### Changed
- A Rust brain opened by this build moves to store format 17. Older builds refuse it with `format_unknown` and change nothing; upgrade gbrain to open it again. Postgres and PGLite send the same statements as before and are not affected.

### Known gap
- This build does not serve extract_atoms page discovery on a Rust brain yet, so the Rust brain refuses the phase by name (`engine_capability_missing`, member `listExtractablePages`) before any model call. The ledger and store work described above is in place but is not reached until that discovery is served. Postgres and PGLite are not affected.
