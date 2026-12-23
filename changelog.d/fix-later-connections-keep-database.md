---
bump: patch
important: data-loss
---

**A Postgres brain stays on the same database until GBrain stops (#13736).**

### Fixed
- A brain's Postgres address can leave out its host, port, database or user name, and GBrain then reads them from `PGHOST`, `PGPORT`, `PGDATABASE` and `PGUSER`. If one of these changed while GBrain was running, a brain that was closed and opened again could save pages to another database. Now the first connection to an address decides, and every later one in the same process goes to the same host, port, database and user. That includes the direct connection, which opens later than the main one.
- A first connection that fails decides nothing, so you can correct the variable and try again.
- A new `PGPASSWORD` still counts for the next connection.
- To move to another database, change the variable or the address and restart GBrain. Pages that already went to another database stay there.
