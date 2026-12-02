**A Rust brain can now show its managed-sync checkpoints in doctor and can preview and remove an Apple Contacts source, as Postgres and PGLite do.**

### Fixed
- `gbrain doctor` on a Rust brain used to report nine managed-sync checkpoint reads as empty (purge parks, unfinished sync cursors, pass stops, backlog headers, pass rows, live passes, checkpoint-blocked sources, open identity downgrades and held atoms), even when the sync had written them. The Rust store now answers each read from the checkpoint rows it already keeps. No new record kind or file format is added.
- Previewing or removing an Apple Contacts source on a Rust brain used to stop with a raw-SQL refusal. The person-fact holders, connector-fact counts and groups, owned connector facts and their expiry are now typed reads and writes that every engine answers.
- Removing an Apple Contacts source no longer fails when a fact id is above 2147483647. The owned-fact reads and the expiry bound fact ids as 32-bit integers on Postgres and PGLite; they now take 64-bit ids, as the facts table stores them.
- The Apple Contacts removal preview on a Rust brain now reads facts source by source and keeps only the counts and ids it needs, so a brain with many embedded facts does not have to hold them all in memory.
- The connector-fact groups and the held managed-sync atoms now sort by byte order (`COLLATE "C"`) on Postgres, so the order is the same on every database collation and on every engine.

### Known limits
- `listCredentialResealHoldRows` still returns no rows on a Rust brain, so doctor does not list credential reseal holds there.
- The new write `expireConnectorFacts`, and the person-fact holders save that now goes through `writeOpCheckpointRecord`, are writes the shadow comparison does not map (`UNMAPPED_WRITE_MEMBERS`). Each Apple Contacts sync therefore marks the shadow mirror unverified until the next reconciliation.
- On every engine, doctor's held-atom read can miss a held extraction run when an earlier run of the same content completed, and its checkpoint-blocked read can count a checkpoint cursor left by an earlier incarnation of the source. Both behave as they did before; TODOS.md rows `doctor-held-atoms-earlier-completion` and `doctor-checkpoint-blocked-incarnation` track the fixes.
- On a Rust brain, a clean managed sync whose end stamp can fold into the import admits one more checkpoint request than on Postgres or PGLite and reads its confirm round whole, because the Rust store cannot yet prove that the confirm round may reuse the first round's page table. The final state is the same on every engine. TODOS.md row `rust-managed-sync-confirm-proof` tracks the fix.
