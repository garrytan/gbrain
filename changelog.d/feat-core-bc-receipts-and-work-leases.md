<!-- public-surface: no-behavior-change: adds new get_revision_receipt and replay_revision_effects operations without changing or removing existing commands or tools -->
**Add engine-neutral revision delivery receipts, monotonic work leases, and idempotent effect replay.**

### Added
- Added the engine-neutral revision delivery receipt contract (gbrain.revision_receipt.v1, contract revision 1.2) and public CLI and MCP operations get_revision_receipt and replay_revision_effects (dry-run by default) with per-path index and embedding content-hash evidence, six-view deletion clearance proofs including raw_data, chronology validation, and fail-closed unauthorized zero-oracle responses. Page ids and generation clocks are compared exactly at any size, every page, hold and purge residue in the source is accounted for, all evidence comes from one database snapshot, and an indexed status proves the text index only, never embeddings.
- Added MonotonicLease fencing epochs and JobEffectCheckpoint crash-safe effect journals backed by gbrain_cycle_locks and op_checkpoints with seven-day purge exemptions for durable lease and effect checkpoint rows.
- Hardened MinionQueue lifecycle transitions with optional claim_generation fencing and deduplicated child_done inbox delivery keyed by parent job, child job, and child claim generation.
