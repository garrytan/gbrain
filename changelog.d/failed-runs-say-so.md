**Work that keeps failing says so: a nightly cycle that fails at the same step every night, an extraction that stopped, and a computer that no longer reaches the brain.**

### Fixed
- `gbrain doctor` warns when a source's last three cycles failed at the same step, and names the step, the job that shows the error and the command that runs only that step. Before, it reported that source as up to date or only as late.
- `gbrain extract --stale` and `gbrain extract all` end with exit code 1 when a source was stopped because of errors, and `extract all` names the pages that failed. Before, both ended with 0. One failed page alone still ends with 0.
- `gbrain integrity auto` ends with exit code 1 when lookups or saves failed, and tries those pages again in the next run. On a brain where a write owner is active it can't save its repairs, so it now says that before it pays for any lookup, and doctor no longer suggests it there.
- The background job that fills in missing embeddings stops after two requests that got no answer from the provider and is marked as failed, instead of going on for minutes and paying for retries. The next run does the rest.
- A Claude account with more than 10 organizations is read in full (up to 100).
- A computer that was reported lost (`gbrain sources writer release --lost-owner`) and comes back now says so in `gbrain sync` and `gbrain doctor`: files changed in its old folder do not reach the brain until the folder is connected again.

Reported by @DaCal90 (#13596).

<!-- behavior-change: failed_runs_exit_1_13596 -->
