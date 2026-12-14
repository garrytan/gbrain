**Joining a brain, syncing its shared skills and leaving it now read and write their member rows through typed engine members, so the Rust engine serves them like PGLite and Postgres.**

### Changed
- The shared-skill follow sources, catalog heads, member rows, delivery batches (issue, read, acknowledge) and migration rows, the stored revision `get_skill` reads, the local-writer and OAuth-client grant reads of `join_brain` and `sync_brain_skills`, and the OAuth expiry of a restore run through typed engine members on every engine. PGLite and Postgres send the same statements as before; their answers and error codes are unchanged.
- A malformed local-writer id read for a membership grant fails with the same invalid-uuid error on a Rust brain as on PGLite and Postgres.
- `gbrain init --rust` exits 0 again on a new brain. The 0.14.0 and 0.28.0 schema steps report the same result as PGLite and Postgres. Setup steps the Rust store cannot run yet are recorded as skipped with a named reason. The shared-skills migration (0.53.0) is deferred: init and `gbrain apply-migrations` leave it pending with a notice and no ledger row, so it never goes partial or wedged, and the first `gbrain upgrade` to a release whose Rust store can run it runs it. Any other failing setup migration still makes init exit 1. PGLite and Postgres init is unchanged.

### Not changed
- `join_brain`, `sync_brain_skills`, `leave_brain` and `put_skill` still authorize through the shared-skill policy and publication code, which reads its own rows with raw SQL, so a Rust brain still refuses them at that step. The members they call are served and proven on all three engines.
- On a new Rust brain the job-queue smoke test is skipped and not re-run, because Minion workers do not run on the Rust engine yet, and the shared-skills inventory is not recorded until the Rust store runs that step.
