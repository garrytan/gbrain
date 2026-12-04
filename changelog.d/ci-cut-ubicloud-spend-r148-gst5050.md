**Cut CI runner costs across workflow routing, soak cadence, full-suite reuse, and VM defaults.**

### Changed
- Move low-concurrency GitHub Actions workflows and helper jobs to standard `ubuntu-latest` runners while preserving all required checks and dedicated heavy test shards.
- Run the production soak daily on the newest unsoaked release tag on `ubicloud-standard-8-ubuntu-2404` and trigger immediate release soaks only when a release includes an important fix.
- Guard `full-ci` and `scripts/ship-remote-tests.sh` against draft pull requests, failed cheap-tier runs, and duplicate active or passed full-suite dispatches.
- Default `scripts/ubicloud/ubi-runner.sh` to `standard-4` VMs and a 4-hour stale-VM sweep that spares VMs with an unexpired TTL.

### Fixed
- Retry mid-body network resets and transient artifact download failures in `scripts/lib/gh-issue.ts`, accept carried-over `full-suite` artifacts across rerun attempts, and widen parallel fallback head lookup in `scripts/ci-reuse.ts`.
- Fix `scripts/ci-cost-ledger.ts` sampling so high-volume weeks never silently report `$0.00/week` when the request budget is tight, and track `workflow_dispatch` medians for Test and E2E Tests.
