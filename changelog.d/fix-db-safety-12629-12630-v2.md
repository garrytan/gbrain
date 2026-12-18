---
important: data-loss
---
**Refuse bare DATABASE_URL on foreign Postgres databases and require positive migration proof before offering PGLite leftover deletion.**

### Fixed
- Stop `gbrain doctor` from offering `rm -rf` on a bare `brain.pglite` store when `config.json` points at Postgres without proof that the pages were migrated (#12630). Deletion advice now requires either a graduation retained copy backed by a matching regular-file tombstone or a fresh, non-symlink legacy migration receipt written after PGLite disconnects, and reopening a PGLite store clears stale receipts automatically.
- Refuse silent schema creation or extension installation when a bare `DATABASE_URL` environment variable points at a Postgres database containing non-gbrain user tables (#12629). Applies across CLI connect, `serve`, `db-repair`, `apply-migrations`, `init`, `init --prefer-postgres`, `post-upgrade`, `migrate`, and the skills bridge while leaving empty schemas, existing gbrain databases, `GBRAIN_DATABASE_URL`, `config.json`, and `gbrain init --url` unaffected.
