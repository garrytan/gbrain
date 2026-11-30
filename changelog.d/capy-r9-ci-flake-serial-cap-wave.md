**CI no longer runs two test files past its 5-minute per-file limit or hangs on the macOS typecheck, and three tests that failed now and then on slow machines now pass reliably.**

### Fixed
- The personal-sources access tests and the keyless agent journey tests are split into smaller files that each finish in under a minute, so a busy CI runner no longer stops them at the 5-minute per-file limit.
- Three tests that sometimes failed on slow machines now wait for the work they check instead of a fixed timer. They are the shadow follow fingerprint test, the persistence sync failure test and the shadow WAL retry scenario.
- The macOS typecheck stops at its time limit and prints the runner's memory state, instead of hanging until the job is cancelled 45 minutes later. A manual macOS run skips both macOS jobs when the change cannot affect macOS.
- Windows on ARM CI installs Bun a second time without its cache when the cached install leaves no `bun.exe`.
