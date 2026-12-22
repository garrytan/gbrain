**Add the opt-in pure-safe `gbrain-meta-graph` storage crate for demand-paged page metadata, Roaring/ACL indexes, packed CSR link graphs, fact storage, and the compile-time schema registry.**

### Added

- Add `rust-next/stage1-integrated/crates/gbrain-meta-graph` (`#![forbid(unsafe_code)]`, strictly opt-in and excluded from the default engine):
  - `DemandMetaStore`: demand-paged 64-byte `FixedPageMeta`, versioned open-addressed slug hash tables, bounded LZ4 body storage, atomic generation swap, and serialized physical purge compaction.
  - `DemandRoaringIndex` and `Policy5AclCache`: demand-paged Roaring bitmaps with fail-closed `acl_ref` demotion clamping, normalized principal revocation/grant handling, and WAL-tail snapshot enforcement.
  - `PackedCsrGraph`: 5-byte forward/reverse packed CSR graph with orthogonal 2D link provenance ref-counting, `Supersedes` acyclicity checks, reused-slot post-purge edge preservation, and crash-safe generation compaction.
  - `FactStore`: normalized fact fingerprinting, member-isolated withdrawal/purge tombstones, and fail-closed regular-file opens.
  - `schema_registry`: compile-time exhaustive page-dependent and system table descriptors.
- Add `roaring` and pure-safe `lz4_flex` (`safe-encode`/`safe-decode`) workspace dependencies to `rust-next/stage1-integrated/Cargo.toml` and `Cargo.lock`.
