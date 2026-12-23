---
bump: patch
important: data-loss
---

**A Postgres brain stays on the same database until GBrain stops (#13736).**

### Fixed
- A brain's Postgres address can leave out its host, port, database or user name, and GBrain then reads them from `PGHOST`, `PGPORT`, `PGDATABASE` and `PGUSER`. If one of these changed while GBrain was running, a brain that was closed and opened again could save pages to another database. Now the first connection to an address decides, and every later one in the same process goes to the same host, port, database and user. That includes the direct connection, which opens later than the main one.
- A first connection that fails or is closed before it's open decides nothing, so you can correct the variable and try again. The same goes for a direct connection that GBrain refuses because it leads to another database.
- A new `PGPASSWORD` still counts for the next connection.
- To move to another database, change the variable or the address and restart GBrain. Pages that already went to another database stay there.
- If you use GBrain as a library and change `PGDATABASE` to pick a brain, name the database in each brain's address instead. Two brains opened with the same address now share the database the first one reached.
- In a library program, an engine object now belongs to the first database it connects to. Connecting the same object to another one is refused with `database_url_mismatch`, because work still running on it could reach the wrong database. Create a new engine for each brain. A first connection that failed doesn't count.
- With managed writes on, `gbrain import` counted files whose save was accepted but not finished as `unchanged`, and exited 0. It now counts them separately (`pending` in `--json`, with `status: partial`) and exits 10. Run the same import again to confirm them. A plain folder source in the same state now reports a partial sync instead of a finished one.

<!-- behavior-change: postgres_address_stays_13736 -->
<!-- behavior-change: import_pending_exit_13736 -->
