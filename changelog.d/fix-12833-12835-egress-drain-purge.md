---
important: regression
---

**Stop 9x Postgres egress blowups after fact withdrawals, end infinite deleted-page corpus drain starvation, and eliminate retention purge stalls.**

### Fixed
- Carry source-wide `fact_withdrawals` (`subject = '*'`) on `PageSnapshot` as a compact `globalWithdrawals` marker and skip body and timeline fingerprint hashing when no facts fence marker is present, keeping full withdrawal redaction across SQL snapshots, segmented bodies, OpenClaw direct-Postgres reads, and exports (#12833).
- Converge soft-deleted pages without prior `derived_generations` in one pass during `extract_facts` by reading segmented deleted fences and recording revision-keyed `no_proof` holds for fenceless pages, prioritize explicit target slugs ahead of a millisecond-bounded deleted-page expiry pass in maintenance sweeps, and propagate `AbortSignal` through `submitDatabaseMaintenanceIntent` into `waitForWrite` without poisoning live-page publish waits (#12833, #12840).
- Batch-prefetch lightweight concept page metadata in `synthesize_concepts` before calling `readPageSnapshot` so unchanged and human-owned concepts skip full snapshot reads while still restoring missing provenance links (#12833).
- Skip the cross-page `persistence_requests` claim scan during 72-hour retention purges while still redacting the page's own slug-indexed journal entries (matching unmanaged retention expiry, while explicit `--purge` keeps full cross-page claim redaction), and pipeline consented and owed purge waves up to 32 pages with companion receipt reconciliation in `DreamWriteDeferralPass` so the shared journal sweep fires (#12835).
