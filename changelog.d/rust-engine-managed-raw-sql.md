**A Rust brain can now show its managed-sync checkpoints in doctor and can preview and remove an Apple Contacts source, as Postgres and PGLite do.**

### Fixed
- `gbrain doctor` on a Rust brain used to report nine managed-sync checkpoint reads as empty (purge parks, unfinished sync cursors, pass stops, backlog headers, pass rows, live passes, checkpoint-blocked sources, open identity downgrades and held atoms), even when the sync had written them. The Rust store now answers each read from the checkpoint rows it already keeps. No new record kind or file format is added.
- Previewing or removing an Apple Contacts source on a Rust brain used to stop with a raw-SQL refusal. The person-fact holders, connector-fact counts and groups, owned connector facts and their expiry are now typed reads and writes that every engine answers.
- The connector-fact groups and the held managed-sync atoms now sort by byte order (`COLLATE "C"`) on Postgres, so the order is the same on every database collation and on every engine.

### Known limits
- `listCredentialResealHoldRows` still returns no rows on a Rust brain, so doctor does not list credential reseal holds there.
- The new write `expireConnectorFacts` is listed as a write the shadow comparison does not compare (`UNMAPPED_WRITE_MEMBERS`), so a shadow run does not check its result against the other engine.
- On a Rust brain, a clean managed sync whose end stamp can fold into the import admits one more checkpoint request than on Postgres or PGLite and reads its confirm round whole, because the Rust store cannot yet prove that the confirm round may reuse the first round's page table. The final state is the same on every engine. TODOS.md row `rust-managed-sync-confirm-proof` tracks the fix.
