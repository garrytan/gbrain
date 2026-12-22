**The read-only guard and the engine capability refusal no longer live inside the experimental Rust engine's folders.**

### Changed
- Moved three modules that every engine uses, with no change in behavior: `src/core/engine-write-map.ts` (which engine members write), `src/core/sql-writes.ts` (which raw SQL statements write) and `src/core/engine-capability-errors.ts` (`engine_capability_missing`). `gbrain serve --access read-only`, `--dry-run` and `--preview` block the same members and statements as before. The old paths re-export them for the Rust engine's own code.
- Moved the check that tells link reads "this transaction is aborted, do not treat the error as a missing page" to `src/core/engine-errors.ts`, so link reads no longer import the Rust engine.
