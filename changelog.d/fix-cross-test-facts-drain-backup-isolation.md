**Prevent cross-test notice and home-directory leaks between sharded test files.**

### Fixed
- Clear process-wide facts-drain notices after running managed cycle phases so later stdio MCP tests in the same test shard do not receive a stale first-run notice block (GST-5314).
- Parse the primary MCP tool result block directly and isolate per-file test homes and notice latches in the solo-brain and correction test suites so additive notices cannot break JSON parsing.
- Isolate `GBRAIN_HOME` in CLI sync working-tree and repo-routing tests so post-sync backup status checks do not write into the shared test home directory.
