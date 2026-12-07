**Remove verified duplicate test cases, collapse purely static migration metadata suites, and fold tiny single-issue unit test files into their domain owners.**

### Changed
- Removed 29 verified duplicate and tautological unit test cases across 18 suites while preserving 100% of unique assertions and keeping all parity, security, lock, durability, doctor golden, and Swift fuzzing tests untouched.
- Collapsed 8 purely static migration metadata and DDL suites into `test/migrations-static-metadata-registry.test.ts` without modifying any behavioral database upgrade or rollback tests, and retired 1 grandfathered source-read smell entry (`migrations-v0_13_0.test.ts`, budget 4) in `test/test-reads-source-smell.test.ts`.
- Folded 19 tiny standalone unit test files into their domain owner suites (eliminating 2 redundant PGLite schema boots) and added `test/test-sprawl-ratchet-registry.test.ts` to guard against exact duplicate test files, standalone static migration metadata stubs, and duplicate `KNOBS_HASH_VERSION` pins.
