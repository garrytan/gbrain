**Add a fail-closed CI workflow_dispatch deduplication controller for identical trees.**

### Added
- Added `scripts/ci-dispatch-dedup.ts` to reuse or join verified `workflow_dispatch` runs such as `rust-engine.yml` on the exact git tree when all required jobs, `tree.json` evidence, default inputs, OS coverage, and freshness checks pass with no newer failure or cancellation.
- Added authoritative cross-machine coordination via Git remote atomic ref CAS (`refs/gbrain-dedup-leases/<workflow>/<tree>` using `--force-with-lease` create-only, TTL-expired stale-owner takeover, and conditional release), bounded in-flight join waiting with post-completion revalidation, strict `reuse` vs `join` metric accounting with zero avoided compute on failed joins or reruns, exact-head workflow protection, and an instant `GBRAIN_DISPATCH_DEDUP=0` kill switch.
- Added `test/scripts/ci-dispatch-dedup.test.ts` covering the positive replay, cross-machine Git remote CAS simultaneous-discovery race, stale-owner recovery, post-completion revalidation, negative controls, push-origin refusal, and rollback behavior.
