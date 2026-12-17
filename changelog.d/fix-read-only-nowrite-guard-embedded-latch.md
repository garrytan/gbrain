**Fixed a test-ordering flake in the read-only guard test suite when an embedded-engine test runs earlier in the same Bun process.**

### Fixed
- Updated the `needsEngineScope` assertions in `test/read-only-nowrite-guard.test.ts` to match the process-lifetime `processHasEmbeddedEngines()` latch when unscoped or targeting a different engine, while strictly asserting false when already scoped to the same engine or a sibling read-only wrapper and true when read-only polarity flips.
