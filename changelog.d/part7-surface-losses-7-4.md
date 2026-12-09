## Slice 7.4: Rust surface losses

Each method below rejects with `engine_capability_missing`, capability `raw_sql`, outcome `none`, written `nothing`. The shared pre-dispatch path runs before store admission or argument inspection. PGLite and Postgres retain their implementations. No empty or guessed Rust answer is returned. Tests: `test/rust-part7-surface-refusals.test.ts`, all 45 method cases.

- `countLabelFacts`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `insertImpactLogRow`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listAgentSessionTakeCandidates`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listCommittedRestorePages`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listInactiveTakeIds`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listLabelFactCandidates`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listRestorableGenerationRows`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listSegmentedLabelPages`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listUnmatchedGenerationRows`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listUnwithdrawnFacts`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readGenerationItemsByIds`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readHeldGenerationProposal`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readLivePageByPath`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readReindexSpendInputs`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `restoreExtractorFact`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `retireSessionTakes`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.

## Inherited Rust defect fixed

`listFactRowsByIds` used the public fact projection instead of the SQL row projection. Rust omitted fence and ontology columns. Part 7 restores those fields without changing the public fact serializer. Fail-first regression: `test/engine-parity/repair-surface-classification.test.ts` returned row `NaN` on Rust versus `3` on PGLite before the fix; all three engines pass after the fix. Native regression: `rust/crates/gbrain-store/tests/facts_rows_by_ids_shape.rs`.

## Refused-method user entry points

The ten first-day methods now use native Rust bindings, with populated three-engine parity tests. The 45 remaining refusals are listed below. No direct init/search/query/get/recall call to these 45 methods was found in the current caller trace; this is static inspection, not end-to-end proof.

| Refused method | Slice | User command or MCP tool | First-day | Evidence |
|---|---|---|---|---|
| `countLabelFacts` | 7.4 | gbrain repair conversation-labels | No | `src/core/repair/conversation-labels.ts` |
| `insertImpactLogRow` | 7.4 | No production command caller in current WIP (typed API exposed) | No current entry point | `Only engine interface/delegates/adapters found; direct engine API refuses` |
| `listAgentSessionTakeCandidates` | 7.4 | gbrain repair agent-session-facts | No | `src/core/repair/agent-session-facts.ts` |
| `listCommittedRestorePages` | 7.4 | gbrain repair extractor-facts | No | `src/core/repair/extractor-facts.ts` |
| `listInactiveTakeIds` | 7.4 | gbrain repair agent-session-facts | No | `src/core/repair/agent-session-facts.ts` |
| `listLabelFactCandidates` | 7.4 | gbrain repair conversation-labels | No | `src/core/repair/conversation-labels.ts` |
| `listRestorableGenerationRows` | 7.4 | gbrain repair generations (preview/apply) | No | `src/core/generations/repair.ts` |
| `listSegmentedLabelPages` | 7.4 | gbrain repair conversation-labels | No | `src/core/repair/conversation-labels.ts` |
| `listUnmatchedGenerationRows` | 7.4 | gbrain repair generations (preview/apply) | No | `src/core/generations/repair.ts` |
| `listUnwithdrawnFacts` | 7.4 | gbrain repair unwithdrawn-facts | No | `src/core/repair/unwithdrawn-facts.ts` |
| `readGenerationItemsByIds` | 7.4 | gbrain repair generations (preview/apply) | No | `src/core/generations/repair.ts` |
| `readHeldGenerationProposal` | 7.4 | gbrain repair generations (preview/apply) | No | `src/core/generations/repair.ts` |
| `readLivePageByPath` | 7.4 | gbrain repair url-clone-fences | No | `src/core/repair/url-clone-fences.ts` |
| `readReindexSpendInputs` | 7.4 | No production command caller in current WIP (typed API exposed) | No current entry point | `Only engine interface/delegates/adapters found; direct engine API refuses` |
| `restoreExtractorFact` | 7.4 | gbrain repair extractor-facts | No | `src/core/repair/extractor-facts.ts` |
| `retireSessionTakes` | 7.4 | gbrain repair agent-session-facts | No | `src/core/repair/agent-session-facts.ts` |

## Capability-floor cut disposition

Remove `test/rust-engine-capability-classes.test.ts` from this cut: its capability floor depends on unfinished part 6 members, outside part 7.
