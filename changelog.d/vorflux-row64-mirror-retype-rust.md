**On a Rust brain in managed mode, `gbrain engine swap --to rust --plan` names no managed-mode loss.**

### Fixed
- The checks a managed write makes for a read-only mirror page, an unbound-source page and an origin-twin page read the page's database-only marker through the typed `readPageDatabaseOnlyReason` member, which now keeps the write preparation's deadline and cancellation on Postgres.
- `gbrain engine swap --to rust --plan` on a managed brain now shows an empty `managed_known_losses` list and no "known loss" line.
