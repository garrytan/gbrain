---
important: data-loss
---
**Prevent silent fact expiration on multi-fence pages and batch withdrawal discovery for facts fences larger than 16,384 rows.**

<!-- behavior-change: split_fence_chunked_withdrawal_and_single_fence_guard_11003 -->

### Fixed
- Guarded inline and segmented facts-fence readers, `extract_facts`, `readFenceBlocks`, `publishFenceGeneration`, unmanaged fence writes, unfenced adoption, duplicate-fact repair, and single-section fence editors against repeated facts-fence markers outside code so a stored second facts fence never causes silent fact expiration or uncaught rewrite failures, bumped `SEGMENT_PIPELINE_VERSIONS.fences` to version 3 to re-derive marker counts across runs, and fixed body-plus-timeline splits whose timeline begin marker shares its line with prose so timeline facts hold under `FACTS_FENCE_BELOW_SENTINEL` instead of expiring.
- Updated remote hidden-row preservation (`hiddenFenceRows`, `mergeHiddenFactRows`, streamed upload checks) and `reconcile-prepare` private-fact preservation to read across legacy multi-fence blocks with cross-section row-number allocation or refuse unambiguously rather than dropping or downgrading private rows from a second fence.
- Replaced the contradictory `split_fence_rows` refusal in `discoverWithdrawalTargets` (and batched `withdrawalDates`, `ambiguousFenceMatchesWithdrawal`, and `purgedFenceRows`) with bounded `WITHDRAWAL_LIMITS.matchRows` (16,384 rows) and exact UTF-8 JSON `WITHDRAWAL_LIMITS.matchBytes` (8 MiB) batches, let `prepareCanonicalProjections` read already-materialized segmented bodies directly so 8 to 24 MiB single fences stay editable, and updated `fenceTooLargeError`, `blockTooLargeError`, and `docs/guides/concurrent-writes.md` to advise moving older facts onto a separate page rather than splitting fences on the same page.
