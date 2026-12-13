# Part 8 evidence 14: proofs for batch 2

Head under test: vorflux/part8-batch2 @ 7cae05f87a4a159dcd12f7a3408c2016dc77c5a2 (base: accepted batch 1 head dfa5fca286).

## Commits

| Commit | Item | What changed |
|---|---|---|
| 18b93509a7 | G4-3 | The engine-parity test now pins the duplicate lifecycle receipt as `{ code: '23505', constraint: 'persistence_topology_changes_principal_id_request_id_key' }`, not just `refused`. |
| 63e8d4ff29 | A1 | Write paths resolve the embedding column outside the read deadline (new `resolveWriteEmbeddingColumnFromEngine`, 13 call sites); a deadline is no longer swallowed into the legacy column. |
| 3137684779 | s4 | The fact reserve rethrows a capability refusal from `readableEntityPages` instead of treating it as "no pages". |
| f560973dcf | A1 review fix | Through a preparation's bounded engine view, the write resolver rethrows `preparation_deadline` and the coordinator abort codes. |
| 6ebbcd9e5f | n193 remainder | Identity and alias members raise the Postgres NUL error (22021, no member prefix) at the same bind position as SQL; 22P05 for a NUL in jsonb. |
| ae155d3257 | n193 review fix | Automatic-plan checks use flattened member rows; `decided_at` is checked at its column position. |
| 7cae05f87a | boundary fix | `reject_nul` moves into core `pg_input`, so identity code no longer imports from the pages domain (design totals 682 / 8,942 back to 680 / 8,922). |

## Logs

- `logs/g43/`: G4-3 green and mutation red (Rust constraint map line removed, then restored).
- `logs/a1/`: A1 probe (9 paths red before the fix), green 1 to 3, revert-red, mutations.
- `logs/a1r2/`: A1 review fix: green 3/0, revert-red 1/2, guards, related74 (1217/1; the 1 fail is the known doctor-embedding-backlog red under DATABASE_URL).
- `logs/s4/`: red 8/2, green 10/0, revert-red 8/2.
- `logs/n193r/`: parity red 3/3, green 6/0, revert-red 3/3; cargo red/green; review-round red/revert logs (r2-*); boundary-fix logs (r3-*: lib 1791 pass, entity_identities 18 pass, clippy 0 with the 1 pre-existing jobs.rs warning, store-boundaries ok, regen fresh).
- `logs/gates-ae155/`: gates on ae155d3257. store-boundary-tests rc 1 (design totals out of date). This red led to 7cae05f87a.
- `logs/gates-7cae/`: all 10 gates rc 0 on 7cae05f87a; census 2808 pass / 5 fail (the 5 known reds); PCE run alone on a fresh Postgres DB (gbrain_test_pce7cae): 20 pass / 0 fail.

## Known reds (unchanged from batch 1)

Census: remediation-command-resolution, no-valid-until-write, refresh-barrier-state-audit, schema-error-write-paths, write-attribution-legacy.

Cargo only, not in any gate: `rust/crates/gbrain-store/tests/key_registry.rs` `the_scan_sees_the_kinds_it_exists_to_tell_apart` ("the scan found no declaration of keys::FACT 0x12"). It also fails with src restored to dfa5, so it is a base red (see `logs/n193r/green-cargo-tests.log`).
