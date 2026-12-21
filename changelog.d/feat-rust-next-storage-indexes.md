### Added

- Add the opt-in pure-safe Rust storage index crates (`gbrain-meta-graph`, `gbrain-bm25`, and `gbrain-vector`) under `rust-next/stage1-integrated/`, excluded from `rust-next/Cargo.toml` so default PGLite and PostgreSQL builds are unaffected.
- Add orthogonal 2D link identity and delete selectors (`LinkTypeFilter`, `LinkSourceFilter`, `LinkDeleteSelector`, `LinkIdentity`) with crash-atomic CSR provenance reference counting, and compile-time exhaustive page-dependent schema registry macros (`define_page_dependent_table!`, `define_system_table!`, `DependentFamily`) covering all 31 page-dependent table families.
- Add `GBBM2504` BM25 segment format with public-world document frequency fields and bitmap bounds validation, snapshot-scoped immutable IDF accumulator caching, and Tier-1 compaction generation-order preservation.
- Harden `gbrain-wal` preallocated segment truncation, brand-new segment-1 recovery, zero-copy tail snapshots, durable idempotency receipt retention, delete/purge delta cleanup, bounded LRU file-descriptor caching, and shared single/grouped transaction replay equivalence.
- Harden `gbrain-meta-graph` principal normalization and atomic slug-hash generation swaps, and harden `gbrain-vector` disk-slot shadowing across L0 upserts and IVF-PQ header/partition bounds validation.
