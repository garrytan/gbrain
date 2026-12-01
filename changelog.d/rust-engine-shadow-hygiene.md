**`gbrain engine shadow stop --delete` now removes the writer evidence rows it left in the brain database, and a Rust brain reports why each page version was saved.**

<!-- behavior-change: shadow_delete_clears_writer_evidence -->

### Fixed
- On a Postgres brain, `gbrain engine shadow stop --delete` now deletes the rows of `engine_writer_observations`, `engine_writer_sessions` and `engine_writer_coverage_gaps`. Before, they stayed forever. The tables are shared by the whole database, so the delete removes the evidence of every shadow on that database.
- The same delete leaves one small `evidence_deleted` row. Every other shadow on that database whose evidence epoch began before it now fails the swap check (`writer_coverage_unknown`, detail `evidence_deleted`) until it opens a new epoch with `stop --delete` and `start`. Before, a second shadow could keep a passing check on evidence that was gone. A later delete keeps the earlier `evidence_deleted` rows.
- When the database cannot be reached, or the shadow folder or hooks are still there, `stop --delete` warns `writer_evidence_left`, names the rows that stay and still completes the teardown.
- A plain `stop` still deletes no rows. The rows grow while shadow mode runs (one per writing process, one per writing connection, one per failed note; about 1-2 MB a day on a busy brain). This is a known limit, and `docs/guides/engine-swap.md` names it.
- On the Rust engine, `getVersions` now returns the saved change reason in `replaced_because` (it was always null), and returns `content_hash` only for a version stored by reference, as PGLite and Postgres do.
- The adapter digest changes, so a running shadow opens a new evidence epoch after the upgrade.
