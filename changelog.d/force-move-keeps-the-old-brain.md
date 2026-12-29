---
important: data-loss
---
**`gbrain migrate --force` keeps a copy of the brain it replaces, and says so before it starts.**

### Fixed
- `gbrain migrate --to postgres --force` deleted the pages and facts already in the target database. It now copies every table that holds rows into a schema of its own there first, and names that schema when it is done and in `gbrain migrate --status`. The guide has the SQL that brings it back.
- The preview and the question say that the database already holds a brain, which tables and how many rows.
- A target that also has another program's tables made the move stop after it had emptied gbrain's own. The preview now names those tables and the move doesn't start.
- The older copier (Postgres to PGLite, and Windows) keeps a copy too: of the PGLite folder beside it, or of the Postgres tables.

Contributed by @DaCal90. Fixes #14075.
