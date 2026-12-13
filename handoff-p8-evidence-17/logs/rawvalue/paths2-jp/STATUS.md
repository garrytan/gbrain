# paths2: mf2red tests, two checkpoint native tests, jsonb_param fix

Branch `vorflux/part8-rawvalue-paths2` = `96d5a87a981dc4c6f2300eafab7db2b4cd6099a9` (tree `f1bb080c1d`), pushed, ls-remote checked. Chain on `af30876132`:

| commit | kind | content |
|---|---|---|
| `4d918084aa` | test | cherry-pick -x of mf2red `32c33772cc`; coverage.tsv conflict taken as ours + `coverage.ts --write` (1465/1673) |
| `c5df818e3f` | test | `persistence/op_checkpoint.rs` `part8_purge_deletes_stale_checkpoints_with_a_reserved_key` (purgeStaleCheckpoints, HousekeepingRow scan op_checkpoint.rs:685) and `part8_atom_generation_bump_reads_checkpoints_with_a_reserved_key` (recordAtomGenerationBump, scan :785) |
| `96d5a87a98` | fix | `persistence.rs:401` `jsonb_param`: `serde_json::from_str(t)` -> `crate::jsonb::plain::from_slice(t.as_bytes())`; same "{what} is not JSON" refusal; no copied decoder |

Item 4 (native checkpoint tests): green 13 passed (`oc-native-green.log`). Revert of the `plain::de_value` attribute at housekeeping.rs:92: 9 passed / 4 failed, both new tests plus 2 existing part8_checkpoint tests (panics op_checkpoint.rs:1461, 1384, 1400, 1430) (`oc-native-revert.log`). Restored, dirty 0.

Fix parity (`p8-jp.node`, compiled wt-paths2, DB gbrain_test_p8j_a): page-purge-journal-direct + claim-lifecycle-direct + lane-claim-direct + persistence 48 pass / 0 fail (`parity-fix-green.log`). Revert (`p8-jp-rev.node`, DB p8j_b): page-purge-journal-direct 2 pass / 2 fail, the 2 mf2red cases (`parity-fix-revert.log`). Restored.

Side effect on the addon-key file (run from wt-ak, DB p8j_c): 33 pass / 39 fail, was 18 / 54. 15 cases turned green: redactWriteRequestRow outcome/errorDetail x3 shapes (6) and stampWriteClaim / renewWriteClaim / stampLaneHeadClaim phaseJson x3 (9) (`addon-key-with-jp.log`).

Gates: store all tests passed=3622 failed=1, the base red `tests/key_registry.rs the_scan_sees_the_kinds_it_exists_to_tell_apart` ("no declaration of keys::FACT 0x12"; red at dfa5 too) (`native-store-all.log`); fmt 0; clippy rc 101 only for the pre-existing `jobs.rs:1981` collapsible_if (paths2 is off 719e, before the batch3 lint fix) (`clippy.log`); tsc 0; regen 0. Driver output `jp-fix.out`.

Correction: the earlier gap reason "refused on Rust" was wrong. It was the jsonb_param decode, now fixed.
