**Add shadow-default pull-request deduplication for Rust engine CI against verified workflow-dispatch runs.**

### Added
- Added `evaluatePrScopeDedup` and `--pr-scope-check` to `scripts/ci-dispatch-dedup.ts` to match trusted same-repository pull requests against verified `workflow_dispatch` runs on identical checkout tree, workflow definition blob, compiler cache setting, and `ubuntu-latest` runner image revision.
- Added a `reuse-join` job and `rust-engine-reused` receipt job to `.github/workflows/rust-engine.yml`, defaulting `GBRAIN_PR_RUST_DEDUP_MODE` to `shadow` (zero skipped jobs, bounded 120s check timeout) with instant rollback via `GBRAIN_PR_RUST_DEDUP_MODE=off` or `GBRAIN_DISPATCH_DEDUP=0`.
- Recorded `workflow_blob_sha`, `sccache`, `linux_image_version`, and `macos_image_version` provenance fields in `rust-engine-tree`, kept `darwin-arm64` running fresh unless an explicit `--macos-image-version` matches strictly, and logged `failed_join_latency_penalty_ms` on join fallbacks.
