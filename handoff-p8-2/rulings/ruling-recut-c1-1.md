EMBER-recut-c1-1 (received 2026-12-12 ~07:30 UTC). Add after active item.
MF-RECUT-P8: carry 21 Rust TS adapters missing on part 8, from donor vorflux/part8-backup-914f9cfd1b src/core/rust-engine/store-members/ (~135 lines).
Test-first per member: 3-engine parity case, red on Rust / green / revert-red. cherry-pick -x from donor where code matches. Byte-identical. No loosened tests.
Members: getCodeTraversalCache, putCodeTraversalCache, clearCodeTraversalCache, beginSnapshotRead, listSlugAliases, clearQueryCache, readSourcePurgeEpoch, readChunkKeepState, clearUnkeptChunkVectors, setProjectionChunkerVersion, hasDrainableProjectionJob, queuePageProjectionJob, readChunkRowsFingerprint, deleteUnkeptChunks, listStaleChunkVectors, clearChunkVectors, countPendingTextChunks, readProjectionHead, isDeferredReplacementHeld, renewDeferredReplacementClaim, releaseDeferredReplacementClaim.
Audit: https://github.com/garrytan/gbrain/blob/bd18c3036049374e1bac294264465dc7a3a90692/RECUT_MEMBER_AUDIT.md (json on vorflux/recut-member-audit).
Push the import slice (6 members) BEFORE these 21 — C1 lane vorflux/c1-carry depends on it via my checkpoints. Do not take other C1 adapters.
False hit (no caller on part 8): list with file:line evidence instead. Report result in READY.
