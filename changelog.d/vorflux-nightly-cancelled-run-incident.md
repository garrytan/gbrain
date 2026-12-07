**Nightly watch now opens an incident when a cancelled scheduled run had failed or timed-out jobs.**

### Fixed
- `scripts/nightly-issue.ts` no longer reports a cancelled scheduled run as green before it reads the run's jobs. A run that GitHub marks cancelled because one job hit its time limit (for example a race-hunt shard) now opens or updates its `nightly-red` incident for every job that failed or timed out. A cancelled run where no job failed still changes nothing.
