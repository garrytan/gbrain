---
bump: patch
important: regression
---

**Prevent multi-source commit-notifier head-of-line starvation, clear externally reconciled due states, and report stalled running syncs truthfully.**

### Fixed

- Added cooperative fair-slice preemption (`abortSync` / `yieldSignal`) in the single-slot commit notifier so a solo-started source yields at `sliceSeconds` when another source becomes due, preserving `maxConcurrent: 1`, `lastStartAt` fairness, and committed cursor progress.
- Passed `deadlineAtMs` and `yieldSignal` through `startVerifiedDelegatedSync`, switched background notifier syncs off `followDrainLease` so external drain holders fail fast as `drain_lease_held` instead of trapping the notifier slot, and preserved interactive delegated sync behavior.
- Reconciled stale `running`, `due`, and `retry` notifier rows to `idle` when another run or takeover already satisfied `last_commit` without discarding independent `full`/`pull` markers or newer commits.
- Updated `readNotifierBlock` to inspect live drain-lease holder progress and durable notifier progress on `state='running'` rows so genuinely stalled runs report `stalled: true` with a fix while healthy long-running jobs and sources waiting for capacity stay non-stalled.
