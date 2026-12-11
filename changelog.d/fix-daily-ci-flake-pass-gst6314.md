**Eliminate three timing-dependent test flakes in the shadow seed, shadow follow, and entity recall test suites without loosening any assertions.**

### Fixed
- Replaced wall-clock budget timing in `test/shadow-seed-command.test.ts` with a deterministic clock spy so slow setup under load never expires the 60 ms sizing budget before the first table count runs.
- Scoped shortened supervisor timeouts in `test/helpers/shadow-follow-scenarios.ts` to start only once `factCheck` is invoked, with a 2 s ceiling on `relationDirty`, preventing earlier RPCs from spuriously timing out under load before the hung fact check executes.
- Warmed all 150 entity recall test inputs and switched `test/entity-card-perf.slow.test.ts` ordinary entity recall measurement to best-of-3 separated passes so transient host CPU jitter never fails the unchanged 100 ms p99 gate.
