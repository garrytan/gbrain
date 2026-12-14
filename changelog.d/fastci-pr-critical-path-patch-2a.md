**Shard `rust-addon-required` 4 ways with a shared addon build and harden `harness-check` checkout and base-image caching.**

### Changed
- Split `rust-addon-required` into a shared `rust-addon-prepare` job, four parallel LPT-balanced shard jobs, and a fail-closed `rust-addon-required` aggregator that verifies exact 100% disjoint lane coverage and SHA-256 addon integrity before caching.
- Update `harness-check` to non-cone sparse-check out only `scripts/ci-bun-install.ts` and `scripts/ci-bounded-run.ts` and cache only public upstream Docker Hub base images under an exact image-ref hash key without caching any private files or PGLite brains.
