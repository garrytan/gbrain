**Harden the opt-in pure-safe `gbrain-contract` and `gbrain-wal` crates with orthogonal 2D link selectors, compile-time schema-registry enforcement, and crash/recovery durability guards.**

### Added

- Add orthogonal 2D link identity and delete selectors (`LinkTypeFilter`, `LinkSourceFilter`, `LinkDeleteSelector`, `LinkIdentity`) and compile-time exhaustive page-dependent schema registry macros (`define_page_dependent_table!`, `define_system_table!`, `DependentFamily`) in `gbrain-contract` (kept strictly opt-in under `rust-next/stage1-integrated/`).
- Add `UpdatePolicy`, `WithdrawFact`, and `PurgeFact` WAL operation variants plus fail-closed `acl_ref` policy override clamping across checkpoint reclamation and recovery.

### Fixed

- Harden `gbrain-wal` recovery and durability for preallocated segment truncation, interrupted brand-new segment-1 initialization, zero-copy tail snapshots, bounded idempotency receipt retention, delete/purge delta cleanup, bounded LRU file-descriptor caching, and shared single/grouped transaction replay equivalence.
