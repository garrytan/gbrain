**Selected E2E shards start from the suite's 1536-d schema again.**

### Fixed
- The diff-relevant E2E lane pins the shared Postgres database to the test suite's 1536-d schema before any file runs, as the coverage E2E lane already did. A child process without the bunfig test preload could otherwise create the empty database at the production 1024-d default, failing every 1536-d fixture that ran after it with "expected 1024 dimensions, not 1536".
