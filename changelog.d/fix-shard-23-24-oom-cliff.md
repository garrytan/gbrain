**Stop closed PGLite engines from leaking across private-visibility policy sets and spread memory-heavy unit tests across CI runner pairs.**

### Fixed
- Evict non-embedded engines from private-visibility policy registries on disconnect, normalize transaction clones and wrappers through `engineKey`, and release the underlying PGLite transaction handle in `composablePgliteTransaction` when the top-level scope closes so closed WASM instances can be garbage-collected (GBRA-1592).
- Expand `MEMORY_HEAVY_UNIT_FILES` to cover the remaining multi-GB suites and spread all `test/large-pages*` suites across paired CI runners via two-tier constrained LPT in `scripts/sharding.ts`, keeping exact shard file conservation and zero wallclock regression.
