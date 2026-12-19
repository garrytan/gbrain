**Added disabled-by-default bounded pre-action behavioral check hook and standalone pre-action adapter for scoped rules (GST-7076).**

### Added
- **Bounded pre-action check hook and standalone adapter (GST-7076)** — Added `src/core/memory-moment/pre-action-check.ts` behind `memory_moment.pre_action_check` (default off), exposing Lane B's `PreActionCheckHook` seam and standalone `preActionCheckAdapter` with cross-vocabulary behavioral matching, fail-closed prompt-injection and secret sanitization, `[UNTRUSTED_DATA]` framing for non-owner candidates, observable metadata-contradiction handling, and zero send authority.

### For contributors
- Added synthetic contract and mechanics verification suites across PGLite and Postgres 16 covering wired vs standalone parity, five metadata degradation regimes, silent negative controls, and historical withdrawal enforcement.
