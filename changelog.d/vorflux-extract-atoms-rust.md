**A Rust brain refuses the atom extraction step of `gbrain dream` by name before any model call, so it never spends model calls it cannot record.**

### Fixed
- On a Rust brain the extract_atoms phase used to refuse at its first statement. The "already extracted" and tombstone checks, the atom-title lookup and the release of partial dispositions now use typed members that the Rust store answers. Page discovery has a typed member too, but on Rust it refuses by name (`engine_capability_missing`, member `listExtractablePages`) before the first model call. It does not call the model and then fail to record the result. Postgres and PGLite send the same statements as before and are not affected.

### Known gap
- This build does not serve extract_atoms page discovery on a Rust brain yet, so the Rust brain refuses the phase by name (`engine_capability_missing`, member `listExtractablePages`) before any model call. The ledger and store work described above is in place but is not reached until that discovery is served. Postgres and PGLite are not affected.
