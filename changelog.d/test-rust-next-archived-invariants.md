**The opt-in Rust write-ahead log no longer reports a write as saved after a reopen until that write is on disk.**

### Fixed

- `gbrain-wal`: opening a store writes the last recovered frame again and syncs it before reporting it. Before this, a write whose flush had failed could be reported as committed after a reopen and then disappear at the next power loss. A read-only open still writes nothing.
- `gbrain-contract`: a store with a different segment manifest version, or with WAL segment header flags this version does not know, is refused instead of opened.

### Added

- Tests in `gbrain-wal` for 21 crash, privacy, format and concurrency invariants of the retired first Rust engine (`archived_invariants.rs`, `archived_state_invariants.rs`). They run in the existing `rust-next` workflow.
