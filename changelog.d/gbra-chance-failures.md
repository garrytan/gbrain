**A read that runs out of time before it reaches a running `gbrain serve` now says it timed out, and three other chance failures have their causes fixed.**

### Fixed
- A read with `--timeout` whose deadline passed before its connection to `gbrain serve` opened could report that the owner was unavailable and exit 1. It now reports the timeout and exits 124.
- `gbrain migrate --force` run twice within one second refused the second run instead of naming its kept copy apart. The second copy now gets a `-2` suffix.
- Tests only: the sync convergence harness no longer stops `serve` before the next client has had a serve to find, and the check that sync yields between slowed Git reads no longer measures wall-clock time.
