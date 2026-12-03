**GitHub Actions workflows for fix-wave PR closeout and Rust engine notifications now trigger on same-repo pull requests instead of pull_request_target so they keep running under GitHub's default workflow policy.**

### Changed
- Migrated `.github/workflows/vorflux-notify.yml` from `pull_request_target` to `pull_request` on `closed` events while keeping the same-repository guard, read-only permissions, and zero-checkout behavior, and added reconciliation in the 30-minute digest for closed or merged Rust engine PRs whose immediate notification did not run.
- Migrated `.github/workflows/fix-wave-closeout.yml` from `pull_request_target` to `pull_request` on `closed` events for merged same-repository PRs and pinned both sparse checkout steps explicitly to `ref: master` so `scripts/fix-wave-closeout.ts` always comes from the default branch.
- Updated workflow unit tests and release documentation while leaving the fork-facing `.github/workflows/fix-wave-gate.yml` workflow unchanged.
