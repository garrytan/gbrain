## Slice 7.3: Rust surface losses

Each method below rejects with `engine_capability_missing`, capability `raw_sql`, outcome `none`, written `nothing`. The shared pre-dispatch path runs before store admission or argument inspection. PGLite and Postgres retain their implementations. No empty or guessed Rust answer is returned. Tests: `test/rust-part7-surface-refusals.test.ts`, all 55 method cases.

- `countPurgedPageFacts`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listPurgedPageFactCandidates`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readPurgeReplaySchema`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readSourceDeleteImpact`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `replayPagePurges`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `setPurgeEffectData`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `writeReasonPurgeTombstones`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.

## Refused-method user entry points

YES marks a first-day command reachability edge, not a successful fresh-init run. A conditional edge still blocks that fresh-init path. No direct init/search/query/get/recall call to these55 methods was found in the current caller trace; this is static inspection, not end-to-end proof.

| Refused method | Slice | User command or MCP tool | First-day | Evidence |
|---|---|---|---|---|
| `countPurgedPageFacts` | 7.3 | gbrain repair purged-page-facts | No | `src/core/repair/purged-page-facts.ts` |
| `listPurgedPageFactCandidates` | 7.3 | gbrain repair purged-page-facts | No | `src/core/repair/purged-page-facts.ts` |
| `readPurgeReplaySchema` | 7.3 | No production command caller in current WIP (typed API exposed) | No current entry point | `Only engine interface/delegates/adapters found; direct engine API refuses` |
| `readSourceDeleteImpact` | 7.3 | gbrain source remove / destructive-source preflight | No | `src/core/destructive-guard.ts:157` |
| `replayPagePurges` | 7.3 | No production command caller in current WIP (typed API exposed) | No current entry point | `Only engine interface/delegates/adapters found; direct engine API refuses` |
| `setPurgeEffectData` | 7.3 | gbrain purge reason scrub / purge apply | No | `src/core/facts/purge-reasons.ts:63,94,128` |
| `writeReasonPurgeTombstones` | 7.3 | gbrain purge reason scrub / purge apply | No | `src/core/facts/purge-reasons.ts:63,94,128` |

## Inherited capability-floor failures: not fixed in part 7

Comparison master: `6c9ae4e73b8f837d23c9174debff5f76a1d48d4f`. The exact test file is absent on master and part 5 `56656f9fe9d573bb03cec94bd4e4f6a2c9faf747`; it first arrives through part 6 `848ca507b74da2bb106c1192fb7b9bfbf1f76152`. The unmodified copied test cannot load on master because `HELD_FOR_CALLERS` does not exist. This is not a claim that master's own suite ran these tests.

A portable copy removed only the missing `HELD_FOR_CALLERS` import and its separate assertion. Both requested assertions then fail against clean pinned master and pinned part 5 implementations, without product edits:
- `no refused member is classed under a capability the Rust engine reports`, `test/rust-engine-capability-classes.test.ts:35`: `expect(offenders).toEqual([])` fails. Master reports 38 offenders, including `readBeliefHistoryRows: belief_ledger`, `listVisibleBeliefLifetimes: belief_ledger`, and `listAmendmentsNotApplied: links`.
- `every capability in REPORTED is reported`, line40: `expect(REPORTED.filter(cap => !served.has(cap))).toEqual([])` fails. Master misses `access_control`, `belief_ledger`, `code_edges`, `health`, `links`, `page_body`, `telemetry`, `timeline`, `transactions`.

Current WIP's exact two tests fail with six offenders and missing `belief_ledger`, `files`, `links`, `sources`. The behavior predates part 7; the exact offender sets differ across stages. The assertions already fail before part 6/7, but these are injected witness comparisons, not native master tests. No capability-floor fix or weakened product test enters part 7. These failures remain a READY blocker under the no-failing-test ruling until the owner resolves them.
