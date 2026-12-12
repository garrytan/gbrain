**Joining a brain, syncing its shared skills and leaving it now read and write their member rows through typed engine members, so the Rust engine serves them like PGLite and Postgres.**

### Changed
- The shared-skill follow sources, catalog heads, member rows, delivery batches (issue, read, acknowledge) and migration rows, the stored revision `get_skill` reads, the local-writer and OAuth-client grant reads of `join_brain` and `sync_brain_skills`, and the OAuth expiry of a restore run through typed engine members on every engine. PGLite and Postgres send the same statements as before; their answers and error codes are unchanged.
- A malformed local-writer id read for a membership grant fails with the same invalid-uuid error on a Rust brain as on PGLite and Postgres.

### Not changed
- `join_brain`, `sync_brain_skills`, `leave_brain` and `put_skill` still authorize through the shared-skill policy and publication code, which reads its own rows with raw SQL, so a Rust brain still refuses them at that step. The members they call are served and proven on all three engines.
