**Add persistent `redb 5.0.1` storage and a deterministic crash-simulation harness under `rust-next/`.**

### Added
- Added `gbrain-next-storage` under `rust-next/crates/gbrain-next-storage` with split `PAGE_META` and section-compressed `PAGE_BODIES` (`lz4_flex`), deduplicated `POLICY_SETS` enforcing fail-closed `CallerAccess` and fact privacy gates, atomic same-transaction `IDEMPOTENCY_KEYS` and `INDEX_LOG`, `W32` byte-ordered slugs, `W186` Unicode alias collision detection, two-axis completeness tracking (`W34` and extraction ledger), format-v1 fences, exclusive `flock` locking, open-time durability probing, reopen verification barriers, and library-safe handle poisoning.
- Added `gbrain-next-sim` under `rust-next/crates/gbrain-next-sim` with seeded `SimDisk` power-loss (`DropUnsynced`, `TearLast`, `Subset`) and `fsyncgate` shared page-cache fault injection, mandatory negative controls, and real Linux `SIGKILL` recovery tests.

### Fixed
- Enforced Unix `0700` permissions on newly created store directories and `0600` handle-level permissions on `.store.redb.init`, `store.redb`, and auxiliary lock/marker files in both `FullSync` and `Barrier` modes.
- Routed mid-init crash recovery sync in `open_with_backend` through the configured durability policy and gated init reset on `!had_dirty` so `Barrier` backends returning `Unsupported`/`ENOTSUP` and `verify_integrity_on_open: true` reopens recover cleanly.
- Prevented `evict_idempotency_keys` from self-evicting the current transaction or prematurely pruning records when `idempotency_min_retention_us <= 0`, and hardened overlay raw-byte prechecks and negative ACL / malformed `folder_coverage` coverage.
