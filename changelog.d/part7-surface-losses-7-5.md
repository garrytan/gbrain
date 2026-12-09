## Slice 7.5: Rust surface losses

Each method below rejects with `engine_capability_missing`, capability `raw_sql`, outcome `none`, written `nothing`. The shared pre-dispatch path runs before store admission or argument inspection. PGLite and Postgres retain their implementations. No empty or guessed Rust answer is returned. Tests: `test/rust-part7-surface-refusals.test.ts`, all 45 method cases.

- `countUnfilledAttribution`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `deriveAccessReaders`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listAcceptedTakeRemovals`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listAccessReaderDrift`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listFailedWriteRequests`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listPageTruths`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listProvenAttributionTargets`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listTakePointers`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listTakeSupersedeReceipts`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listTakeSupersessionCandidates`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readArchivedVersionBody`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readContentReceiptBinding`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readTakeRowTier`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `setTakeSupersededBy`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.

## Refused-method user entry points

The ten first-day methods now use native Rust bindings, with populated three-engine parity tests. The 45 remaining refusals are listed below. No direct init/search/query/get/recall call to these 45 methods was found in the current caller trace; this is static inspection, not end-to-end proof.

| Refused method | Slice | User command or MCP tool | First-day | Evidence |
|---|---|---|---|---|
| `countUnfilledAttribution` | 7.5 | gbrain repair attribution-backfill | No | `src/core/repair/attribution-backfill.ts` |
| `deriveAccessReaders` | 7.5 | gbrain repair access | No | `src/core/repair/access.ts` |
| `listAcceptedTakeRemovals` | 7.5 | gbrain repair accepted-takes | No | `src/core/repair/accepted-takes.ts` |
| `listAccessReaderDrift` | 7.5 | gbrain repair access | No | `src/core/repair/access.ts` |
| `listFailedWriteRequests` | 7.5 | gbrain repair failed-writes | No | `src/core/repair/failed-writes.ts` |
| `listPageTruths` | 7.5 | gbrain repair atom-fence-rows | No | `src/core/repair/atom-fence-rows.ts` |
| `listProvenAttributionTargets` | 7.5 | gbrain repair attribution-backfill | No | `src/core/repair/attribution-backfill.ts` |
| `listTakePointers` | 7.5 | gbrain repair take-supersession | No | `src/core/repair/take-supersession.ts` |
| `listTakeSupersedeReceipts` | 7.5 | gbrain repair take-supersession | No | `src/core/repair/take-supersession.ts` |
| `listTakeSupersessionCandidates` | 7.5 | gbrain repair take-supersession | No | `src/core/repair/take-supersession.ts` |
| `readArchivedVersionBody` | 7.5 | gbrain repair accepted-takes | No | `src/core/repair/accepted-takes.ts` |
| `readContentReceiptBinding` | 7.5 | content receipt root repair helper | No | `src/core/repair/content-receipt-root.ts` |
| `readTakeRowTier` | 7.5 | gbrain repair accepted-takes | No | `src/core/repair/accepted-takes.ts` |
| `setTakeSupersededBy` | 7.5 | gbrain repair take-supersession | No | `src/core/repair/take-supersession.ts` |

## Capability-floor cut disposition

Remove `test/rust-engine-capability-classes.test.ts` from this cut: its capability floor depends on unfinished part 6 members, outside part 7.
