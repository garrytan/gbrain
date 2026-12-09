## Slice 7.2: Rust surface losses

Each method below rejects with `engine_capability_missing`, capability `raw_sql`, outcome `none`, written `nothing`. The shared pre-dispatch path runs before store admission or argument inspection. PGLite and Postgres retain their implementations. No empty or guessed Rust answer is returned. Tests: `test/rust-part7-surface-refusals.test.ts`, all 55 method cases.

- `hasTakeClaim`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listFactsToRetireFromPage`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listLexicalContestCandidates`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listRestatedPrivateCopies`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listRetiredFenceItems`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listTakeRowNums`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `pruneHoldingPageVersions`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readClaimWithdrawal`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readFactVisibility`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readMemberPageWithdrawal`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readPendingWriteReceipt`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readReplacementTarget`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readTakeRowTierByClaim`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readWithdrawalAnchor`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.

## Refused-method user entry points

YES marks a first-day command reachability edge, not a successful fresh-init run. A conditional edge still blocks that fresh-init path. No direct init/search/query/get/recall call to these55 methods was found in the current caller trace; this is static inspection, not end-to-end proof.

| Refused method | Slice | User command or MCP tool | First-day | Evidence |
|---|---|---|---|---|
| `hasTakeClaim` | 7.2 | gbrain repair lost-fence-rows | No | `src/core/repair/lost-fence-rows.ts` |
| `listFactsToRetireFromPage` | 7.2 | connector import/sync retirement | YES: import, conditional connector retirement | `src/core/connectors/api-source.ts -> src/core/facts/retire.ts` |
| `listLexicalContestCandidates` | 7.2 | gbrain remember; remember MCP, managed keyless new claim | YES: remember | `src/core/persistence/memory-prepare.ts:151 -> src/core/trust/supersede-handlers.ts:57` |
| `listRestatedPrivateCopies` | 7.2 | gbrain remember; remember MCP, managed world-visible nonduplicate claim | YES: remember | `src/core/persistence/memory-prepare.ts:155 -> src/core/trust/supersede-handlers.ts:78` |
| `listRetiredFenceItems` | 7.2 | gbrain repair lost-fence-rows | No | `src/core/repair/lost-fence-rows.ts` |
| `listTakeRowNums` | 7.2 | gbrain repair lost-fence-rows | No | `src/core/repair/lost-fence-rows.ts` |
| `pruneHoldingPageVersions` | 7.2 | gbrain remember; remember MCP, existing inline holding page | YES: remember | `src/core/facts/fence-fact-append.ts:272` |
| `readClaimWithdrawal` | 7.2 | gbrain remember; remember MCP, local detailed withdrawal refusal | YES: remember, conditional withdrawn claim | `src/core/facts/single-prepare.ts:104-108; src/core/facts/write-single.ts:141` |
| `readFactVisibility` | 7.2 | gbrain remember --replaces; remember MCP replaces | YES: remember, explicit replacement | `src/core/persistence/memory-mutations.ts:278,299 -> src/core/facts/single-prepare.ts` |
| `readMemberPageWithdrawal` | 7.2 | remember MCP, remote member-page target | YES: remember, member credential | `src/core/facts/single-prepare.ts:63-93` |
| `readPendingWriteReceipt` | 7.2 | gbrain remember; remember MCP / import absorb error reconciliation | YES: remember/import, pending-write error path | `src/core/facts/absorb-log.ts:212-217` |
| `readReplacementTarget` | 7.2 | gbrain remember --replaces; remember MCP replaces | YES: remember, explicit replacement | `src/core/persistence/memory-mutations.ts:278,299 -> src/core/facts/single-prepare.ts` |
| `readTakeRowTierByClaim` | 7.2 | gbrain repair lost-fence-rows | No | `src/core/repair/lost-fence-rows.ts` |
| `readWithdrawalAnchor` | 7.2 | trust proposal review for fact withdrawal | No | `src/core/facts/proposal-review.ts:39` |

## Inherited capability-floor failures: not fixed in part 7

Comparison master: `6c9ae4e73b8f837d23c9174debff5f76a1d48d4f`. The exact test file is absent on master and part 5 `56656f9fe9d573bb03cec94bd4e4f6a2c9faf747`; it first arrives through part 6 `848ca507b74da2bb106c1192fb7b9bfbf1f76152`. The unmodified copied test cannot load on master because `HELD_FOR_CALLERS` does not exist. This is not a claim that master's own suite ran these tests.

A portable copy removed only the missing `HELD_FOR_CALLERS` import and its separate assertion. Both requested assertions then fail against clean pinned master and pinned part 5 implementations, without product edits:
- `no refused member is classed under a capability the Rust engine reports`, `test/rust-engine-capability-classes.test.ts:35`: `expect(offenders).toEqual([])` fails. Master reports 38 offenders, including `readBeliefHistoryRows: belief_ledger`, `listVisibleBeliefLifetimes: belief_ledger`, and `listAmendmentsNotApplied: links`.
- `every capability in REPORTED is reported`, line40: `expect(REPORTED.filter(cap => !served.has(cap))).toEqual([])` fails. Master misses `access_control`, `belief_ledger`, `code_edges`, `health`, `links`, `page_body`, `telemetry`, `timeline`, `transactions`.

Current WIP's exact two tests fail with six offenders and missing `belief_ledger`, `files`, `links`, `sources`. The behavior predates part 7; the exact offender sets differ across stages. The assertions already fail before part 6/7, but these are injected witness comparisons, not native master tests. No capability-floor fix or weakened product test enters part 7. These failures remain a READY blocker under the no-failing-test ruling until the owner resolves them.
