**Capped-attempt tests now restore the shared embedding baseline during teardown so later tests in the same shard do not fail.**

### Fixed
- Restored the shared embedding gateway baseline inside `afterEach` in `test/gst6693-capped-attempts-and-accounting.test.ts` so subsequent test files in the same shard keep the expected embedding dimensions instead of inheriting a 1024-dimension default.
