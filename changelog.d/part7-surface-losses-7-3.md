## Slice 7.3: Rust surface losses

Each method below rejects with `engine_capability_missing`, capability `raw_sql`, outcome `none`, written `nothing`. The shared pre-dispatch path runs before store admission or argument inspection. PGLite and Postgres retain their implementations. No empty or guessed Rust answer is returned. Tests: `test/rust-part7-surface-refusals.test.ts`, all 45 method cases.

- `countPurgedPageFacts`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listPurgedPageFactCandidates`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readPurgeReplaySchema`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readSourceDeleteImpact`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `replayPagePurges`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `setPurgeEffectData`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `writeReasonPurgeTombstones`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.

## Refused-method user entry points

The ten first-day methods now use native Rust bindings, with populated three-engine parity tests. The 45 remaining refusals are listed below. No direct init/search/query/get/recall call to these 45 methods was found in the current caller trace; this is static inspection, not end-to-end proof.

| Refused method | Slice | User command or MCP tool | First-day | Evidence |
|---|---|---|---|---|
| `countPurgedPageFacts` | 7.3 | gbrain repair purged-page-facts | No | `src/core/repair/purged-page-facts.ts` |
| `listPurgedPageFactCandidates` | 7.3 | gbrain repair purged-page-facts | No | `src/core/repair/purged-page-facts.ts` |
| `readPurgeReplaySchema` | 7.3 | No production command caller in current WIP (typed API exposed) | No current entry point | `Only engine interface/delegates/adapters found; direct engine API refuses` |
| `readSourceDeleteImpact` | 7.3 | gbrain source remove / destructive-source preflight | No | `src/core/destructive-guard.ts:157` |
| `replayPagePurges` | 7.3 | No production command caller in current WIP (typed API exposed) | No current entry point | `Only engine interface/delegates/adapters found; direct engine API refuses` |
| `setPurgeEffectData` | 7.3 | gbrain purge reason scrub / purge apply | No | `src/core/facts/purge-reasons.ts:63,94,128` |
| `writeReasonPurgeTombstones` | 7.3 | gbrain purge reason scrub / purge apply | No | `src/core/facts/purge-reasons.ts:63,94,128` |

## Capability-floor cut disposition

Remove `test/rust-engine-capability-classes.test.ts` from this cut: its capability floor depends on unfinished part 6 members, outside part 7.
