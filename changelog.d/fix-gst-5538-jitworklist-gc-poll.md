**Poll JavaScriptCore's JIT worklist before retrying WeakRef garbage-collection checks so shard 54 passes reliably.**

### Fixed
- Extract a shared `collected()` test helper in `test/helpers/gc-collect.ts` that triggers a fresh JavaScriptCore tier-up poll on retry passes so ready background DFG/FTL plans finalize before `Bun.gc(true)`, fixing deterministic CI shard 54 failures in `test/hardened-git-held-chunk-gbra133.test.ts` and preventing the same flake in `test/sync-tree-reuse-gbra133.test.ts` without weakening any leak assertion (GST-5538).
