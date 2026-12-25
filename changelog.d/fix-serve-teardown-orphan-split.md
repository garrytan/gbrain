**The GST-6295 orphaned-serve test runs each orphan case as its own test.**

### Fixed
- `test/serve-teardown-archive-race-gst6295.test.ts` ran three orphan cases in one test with a single 90 s limit; it took 55 s on a quiet runner and timed out on a busy one. Each case is now a test with the same assertions and its own limit.
