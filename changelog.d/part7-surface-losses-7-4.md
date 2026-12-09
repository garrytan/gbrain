## Slice 7.4: Rust surface losses

Each method below rejects with `engine_capability_missing`, capability `raw_sql`, outcome `none`, written `nothing`. The shared pre-dispatch path runs before store admission or argument inspection. PGLite and Postgres retain their implementations. No empty or guessed Rust answer is returned. Tests: `test/rust-part7-surface-refusals.test.ts`, all 55 method cases.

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
