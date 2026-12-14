### Changed

- Sharded the required Rust addon CI check across four parallel runners with a shared addon prepare step and exact disjoint lane verification so pull requests finish much faster while running every addon and parity test.
- Switched the keyless harness check to sparse-check out only the dependency install helper and cache only public upstream Docker base images under an exact content-hash key.
