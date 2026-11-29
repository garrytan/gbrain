**A managed write on a Rust brain to a source no writer has claimed yet now claims the source and commits, as on PGLite. `gbrain engine swap --to rust --plan` names no managed-mode loss.**

### Fixed
- On a Rust brain in managed mode, a write to a rooted source that no writer had claimed (for example a `revert_version`) stopped before it claimed the source, because the checks for a read-only mirror page and an unbound-source page used raw SQL the Rust engine refuses. Both checks now read the page's database-only marker through the typed `readPageDatabaseOnlyReason` member on every engine. Postgres and PGLite send the same statement as before, and on Postgres the read keeps the write preparation's deadline and cancellation.
- `gbrain engine swap --to rust --plan` on a managed brain now shows an empty `managed_known_losses` list and no "known loss" line.
