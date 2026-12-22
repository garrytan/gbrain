**The read-only guard and the engine capability refusal no longer live inside the experimental Rust engine's folders.**

### Changed
- Moved three modules that every engine uses, with no change in behavior: `src/core/engine-write-map.ts` (which engine members write), `src/core/sql-writes.ts` (which raw SQL statements write) and `src/core/engine-capability-errors.ts` (`engine_capability_missing`). `gbrain serve --access read-only`, `--dry-run` and `--preview` block the same members and statements as before.
