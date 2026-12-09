## Slice 7.2: Rust surface losses

Each method below rejects with `engine_capability_missing`, capability `raw_sql`, outcome `none`, written `nothing`. The shared pre-dispatch path runs before store admission or argument inspection. PGLite and Postgres retain their implementations. No empty or guessed Rust answer is returned. Tests: `test/rust-part7-surface-refusals.test.ts`, all 45 method cases.

- `hasTakeClaim`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listRetiredFenceItems`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `listTakeRowNums`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readTakeRowTierByClaim`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.
- `readWithdrawalAnchor`: Rust callers cannot use this method until populated three-engine parity replaces the refusal.

## Refused-method user entry points

The ten first-day methods now use native Rust bindings, with populated three-engine parity tests. The 45 remaining refusals are listed below. No direct init/search/query/get/recall call to these 45 methods was found in the current caller trace; this is static inspection, not end-to-end proof.

| Refused method | Slice | User command or MCP tool | First-day | Evidence |
|---|---|---|---|---|
| `hasTakeClaim` | 7.2 | gbrain repair lost-fence-rows | No | `src/core/repair/lost-fence-rows.ts` |
| `listRetiredFenceItems` | 7.2 | gbrain repair lost-fence-rows | No | `src/core/repair/lost-fence-rows.ts` |
| `listTakeRowNums` | 7.2 | gbrain repair lost-fence-rows | No | `src/core/repair/lost-fence-rows.ts` |
| `readTakeRowTierByClaim` | 7.2 | gbrain repair lost-fence-rows | No | `src/core/repair/lost-fence-rows.ts` |
| `readWithdrawalAnchor` | 7.2 | trust proposal review for fact withdrawal | No | `src/core/facts/proposal-review.ts:39` |

## Capability-floor cut disposition

Remove `test/rust-engine-capability-classes.test.ts` from this cut: its capability floor depends on unfinished part 6 members, outside part 7.

## First-day bindings

`test/engine-parity/first-day-fact-bindings.test.ts` replaces ten refusals with populated PGLite, Postgres and managed Rust evidence. Private provenance keeps the SQL floor, including explicit own-page exceptions.
