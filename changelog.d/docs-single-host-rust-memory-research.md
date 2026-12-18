**Added a public research note evaluating single-host Rust memory architecture hypotheses and the planned matched PostgreSQL 16 comparator while keeping PostgreSQL and PGLite as supported defaults.**

### Documentation
- Added `docs/research/2026-12-18-single-host-rust-memory.md` anchored to `#12087` (`501927be95`), separating publicly reproducible code and small-fixture ledger checks from unpublished exploratory synthetic probes, stating explicit caveats on batching, compaction duration vs write stalls, socket admission limits, and 10k-page mixed contention, and specifying the planned matched PostgreSQL 16 + `pgvector` comparator contract.
- Added the new research entry to `docs/research/README.md` without modifying production defaults, runtime code, or the shelved PostgreSQL Rust accelerator decision.
