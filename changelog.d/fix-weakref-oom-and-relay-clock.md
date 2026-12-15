**Stop closed PGLite engines from leaking memory in privacy registries, spread heavy unit tests across CI runners, and fix the relay v1.1 wall-clock test expiry.**

### Fixed
- Replace the four strong engine `Set` registries in `src/core/search/private-visibility.ts` with a `WeakObjectSet` backed by `WeakRef`, `WeakMap`, and `FinalizationRegistry`, normalize lookups through `engineKey` (adding `ENGINE_ROOT` parity to `RustEngine`), and release the underlying PGLite transaction handle in `composablePgliteTransaction` on scope close so unreferenced engines can be garbage-collected without disconnect-hook fail-open leaks (OOM-280503, GBRA-1623).
- Expand `MEMORY_HEAVY_UNIT_FILES` and spread `test/large-pages*` suites across paired CI runners via two-tier constrained LPT in `scripts/sharding.ts`.
- Pass explicit simulated timestamps matching `reconcileOnce` to `store.getMessageForChild` in `test/relay-v1-1.test.ts` so the test no longer fails after the 7-day fixture TTL rolls over against live wall-clock time (FIX-280776).
