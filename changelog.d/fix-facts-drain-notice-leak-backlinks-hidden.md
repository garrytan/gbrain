**Fixed a shard-ordering test flake where a leaked facts-drain first-run notice broke byte-identical MCP backlinks assertions in later test files.**

### Fixed
- Reset the process-wide facts-drain notice state in `test/facts-absorb-destination-doctor-6991.test.ts` after `runFactsDrain` runs, matching every other `runFactsDrain` test file, and cleared it before each arm in `test/engine-parity/backlinks-hidden-target.test.ts` so prior tests in the same Bun shard cannot attach a one-shot `facts_drain_first_run` notice to the first `dispatchToolCall` response.
