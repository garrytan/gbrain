**Isolate per-shard `GBRAIN_HOME` directories and disable monthly backup notices in the `get_backlinks` hidden-target parity test so concurrent test runs never race on `backup-status.json`.**

### Fixed
- Isolated `GBRAIN_HOME` per shard in `scripts/test-shard.sh` with `EXIT` cleanup while leaving `HOME` intact for Bun and Cargo caches.
- Disabled `GBRAIN_BACKUP_CHECK` and isolated `GBRAIN_HOME` in `test/engine-parity/backlinks-hidden-target.test.ts` and disabled `GBRAIN_BACKUP_CHECK` in `test/facts-block-retractions-gbra574.test.ts` so one-shot `backup_coverage` notices cannot break byte-identical hidden-vs-missing MCP assertions.
