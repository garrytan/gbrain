---
bump: patch
---

**Speed up cold CLI `gbrain stats` and `gbrain list` startup via audited one-shot read gating and thin operation modules.**

### Changed
- Gate `oneShotRead` CLI connection sizing and `capacity-shared-cache.ts` loading through an explicit per-op allowlist in `src/cli/one-shot-read.ts` covering 16 audited read-only non-`read`-scope operations (including `get_stats`) while keeping authorization scope (`op.scope`), `diagnosticScope` source-grant confinement, and all 11 excluded non-read operations untouched.
- Split `get_stats` into `src/core/ops/stats.ts` (lazy-loading `stats-by.ts` only for grouped queries) and `list_pages` into `src/core/ops/list-pages.ts` (lazy-loading `transcript-quote.ts` only when quoting remote transcript rows), lowering the `src/core/ops/pages.ts` module-size ceiling from 756 to 575 lines.
