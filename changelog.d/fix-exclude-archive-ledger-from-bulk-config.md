**Bulk config reads now skip conversation archive ledger rows in SQL, eliminating megabytes of repeated Postgres egress per CLI start, hook, and write preparation.**

### Fixed
- `getAllConfig()` on Postgres, PGLite, and the optional Rust engine, along with write-preparation snapshots (`preparationConfigView`) and backup-restore quarantine scans, now filter out `transcripts.archive.ledger.*` rows on the database side before returning settings. Previously, personal brains with conversation archiving enabled downloaded every 35–47 KB archive ledger row on each CLI start, hook turn, MCP request, and write preparation, causing hundreds of gigabytes of hosted Postgres egress over two weeks (reported by @mje-xyz in #10881).
- Request and write-preparation config snapshot wrappers now fall through to live single-key lookups whenever a caller asks for a `transcripts.archive.ledger.*` key, preventing false `null` reads while keeping bulk reads small.
- Archive reads (`readArchiveLedger`), single-key lookups (`getConfig`, `getConfigValues`), prefix key listings (`listConfigKeys`), and engine migrations (`copyMigrationConfig`) continue to read and preserve every archive ledger row intact.
