---
important: security
---
**Fixed four community-reported bugs across trust relowering, Postgres extraction-lag JIT timeouts, `facts relink` on reasoning endpoints, and plain-directory `unindexed_files` skips.**

### Fixed
- Included `managed_sync_import` child rows (`facts`, `takes`, and `timeline_entries`) without an `owner_decision` in `gbrain trust claim-sources --relower` candidate scans, propagation passes, and update guards so imported rows cannot remain above a lowered page and bypass `min_trust` floors (#11217, supersedes #11219; reported by @calebhicks, contributed by @Masashi-Ono0611).
- Passed `jitOff: true` on both diagnostic census reads in `src/core/extraction-lag.ts` (`readLagRow` and `heldExtractionReport`) so Postgres does not spend over half of the statement timeout in LLVM JIT compilation on large brains (#11243, supersedes #11245; reported by @BurnsedTrucking, contributed by @Masashi-Ono0611).
- Added safe reasoning output headroom and a single length-truncation retry in `gbrain facts relink`, tolerated fenced JSON, brace-bearing preambles, `<think>` blocks, and truncated arrays during subject parsing, and surfaced actionable secret-redacted batch diagnostics without leaking private fact text (#11241; reported by @bakaschwarz).
- Skipped plain-directory sources with `sync_not_applicable` in the nightly `unindexed_files` maintenance phase instead of recording an error and marking the phase `warn` on every run (supersedes #11210; contributed by @babyspectrum).
