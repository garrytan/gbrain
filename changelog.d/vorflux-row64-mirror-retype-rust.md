**On a Rust brain in managed mode, `gbrain engine swap --to rust --plan` no longer names the read-only mirror check as a managed-mode loss.**

### Fixed
- The checks a managed write makes for a read-only mirror page, an unbound-source page and an origin-twin page read the page's database-only marker through the typed `readPageDatabaseOnlyReason` member, which now keeps the write preparation's deadline and cancellation on Postgres.
- `gbrain engine swap --to rust --plan` on a managed brain no longer names this loss in `managed_known_losses` or as a "known loss" line.
