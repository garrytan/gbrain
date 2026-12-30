**`gbrain doctor` no longer calls a working maintenance job stalled, a refused chat sync reports a failure, and `gbrain embed --stale` stops when the provider doesn't answer.**

### Fixed
- `gbrain doctor` lists a job that has run for over an hour as stalled only when its worker stopped renewing it or its own deadline has passed. Before, it advised cancelling maintenance that was working. Contributed by @ydobon88 (#14737).
- Preparing pages before `gbrain embed --stale`, or before the background job, counts as progress. A large import is no longer stopped with `stall_timeout` before anything is embedded. Contributed by @ydobon88 (#14738).
- `gbrain embed` stops after two requests in a row get no answer, as import and sync do, instead of waiting out every retry for every page. The rest stays queued (#14823).
- `gbrain connectors sync` exits 1 when the provider refused the run or its conversation list failed, and names the reason; `gbrain doctor` warns until a list completes. A run that stopped at its own limit still exits 0. Contributed by @DaCal90 (#13596).
- Two `gbrain doctor` checks for image search said "ok" when their query failed; they now warn that the result is unknown. A failed frontmatter scan is reported for both of its checks. Contributed by @Masashi-Ono0611 and @viditjain25 (#14967, #14968).
