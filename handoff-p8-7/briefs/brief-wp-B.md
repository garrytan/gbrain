# Brief: failing tests for the served writers that still use generic JSON decoders (TESTS ONLY)

Read /var/tmp/p8/brief-common.md first and follow it. It holds the standing rules, the reserved-key explanation, the runner, the build lock and the hard constraints. Garry rules paragraph (pass it on if you start anyone): Standing rules from Garry Tan for ALL Vorflux work: before any work, read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full and follow it. Keep going; tell the truth, losses included; never hide a skipped check, a failed test or a guess; be quiet.

## Where
- Worktree: /var/tmp/p8/wt-wp, local branch `vorflux/part8-writers-prereq`, at master-based **ed9c27411a** (node_modules and rust/target are symlinks; never commit them).
- Base addon already built from ed9c27411a: `/var/tmp/p8/addons/p8-ed9c.node`. Do not rebuild it unless the file is missing. You change no Rust code, so you need no other addon.
- Postgres DB names: use the prefix `gbrain_test_wpb_` (create each with `CREATE EXTENSION vector`).
- Logs: /var/tmp/p8/logs/wp-B/.
- Note: ed9c27411a has NO `rust/crates/gbrain-store/src/jsonb/plain.rs`. Every decoder below is generic on the base, so every reserved-key test should fail on the Rust arm.

## What (write tests only; write NO fix code; change no Rust or src/ file)
A reviewer (Gemini, session c2e5a173) proved that these served writer members decode JSON input through serde_json's generic `Value` visitor. An object whose first key is `$serde_json::private::RawValue` is refused (`invalid_argument` / "invalid input syntax for type json") or silently rewritten (for example `{"$serde_json::private::RawValue":"0"}` becomes the number 0, and in retryBusyEffectRow `merged(&e.data, &json!(0))` at effect_worker.rs:121 overwrites the whole stored data object with 0). PGLite and Postgres store the object unchanged.

Writers (one test group per writer; served through the engine member on all 3 engines):
1. `retryBusyEffectRow`, `requeueEffectRow`, `parkEffectRow` (src/core/rust-engine/store-members/effect-worker.ts:21-23 -> rust/crates/gbrain-store/src/persistence/effect_worker.rs:386, 429-431 `json_param` -> EffectRecord.data).
2. `setPurgeEffectData` (store-members/part7-facts.ts:87 -> persistence/purge_effects.rs:157).
3. `writeOpCheckpointRecords` (store-members/op-checkpoint.ts:10-12) and `writeRepairCursor` (store-members/part7b-7375-r.ts:19-21) -> gbrain-napi families/op_checkpoint.rs:18,137 `RecordRow.record: Value` -> HousekeepingRow.completed_keys. **writeRepairCursor is coordinated with Part 7b (gbrain#11510): do NOT change any part7b file (src/core/rust-engine/store-members/part7b-*.ts, test/engine-parity/part7b-*.test.ts). Test it only through `engine.writeRepairCursor` from a NEW test file, and list the overlap (which part 7b files/members it touches) in your report.**
4. `recordPurgeFailureRecord` (store-members/retention-purge.ts:31-34 -> persistence/retention_purge.rs:348), read back with `readOpCheckpointDoc`.
5. `writeFenceScanRecord`, `upsertFenceCandidatePart` (src/core/rust-engine/members/doctor.ts:35-36 -> napi families/cli_reads_doctor_fence.rs:80,92 -> cli_reads/doctor_fence.rs:76,90 `ScanRecordWrite.record`, `CandidatePartWrite.finding`).
6. The 4 managed-persistence facades, served with the `managed_persistence` capability lift exactly as the existing tests do it (see test/engine-parity/group-publish-direct.test.ts:20, persistence-upkeep-direct.test.ts:22, git-durability-store-direct.test.ts, managed-sync-statements-direct.test.ts):
   - `groupPublishStore` (persistence/group_publish_store.rs:63,71,111,215,514,528,552: recordRecoveries, clearRecoveries, claimFollowers, renewClaims, markDispatched, insertImportCheckpoints, deleteImportCheckpoints, completeGroup), at least the members that take JSON.
   - `persistenceUpkeepStore` (upkeep.rs:388,509: rearmEffect, recordSkippedTarget).
   - `gitDurabilityStore` (git_durability.rs:94,418: requeueParkedEffect).
   - `runSyncStatement` (managed_sync_store.rs:127 jsonb_param: checkpoint_put_first, pass_cost_insert, legacy_markers_insert, slice_put, ghost_report_write, failure_record, tail_clear, checkpoint_delete_if_first), at least the statements that write JSON.

For each writer, cover three placements of the reserved key:
- (a) reserved key FIRST in the JS object (as JS insertion order passes it to napi),
- (b) reserved key that becomes first only AFTER the jsonb reorder (keys ordered by length then bytes; put it beside longer keys, and also check a stored read where the SQL engines reorder),
- (c) NESTED one or more levels inside the value.
Use both a value that serde would re-parse (`"0"`, so a silent rewrite) and one that it refuses (`"not JSON"`, or an object `{"inner":1}`).

For each case check, on all 3 engines: the call's outcome, the STORED value through the served read member (e.g. readRequestEffects / readRemirrorEffects / readOpCheckpointDoc / the doctor fence reads / the facade's reads), and the value after `engine.reconnect()` (reopen). PGLite and Postgres are the oracle; Rust must equal them byte for byte (key order as the SQL engines return it).

Also add these three assertions (a reviewer found the existing tests on other branches too weak):
- Remirror: `insertRemirrorEffects` with a reserved-key data object, including `{ ...value, parked: true }`, must check `data` itself (top-level keys and `data.outer`), not only kind/state/parked/skipped.
- Claim owner: `stampEffectClaim` with a reserved-key owner; after `engine.reconnect()` assert `claim_owner` on the Rust arm too, through a served read that returns claim_owner (find one; if none returns it on Rust, say so).
- Surrounding whitespace: putPage over an existing page with a body that has JS-trimmable whitespace AROUND real text (e.g. `" text\uFEFF "`, `"\u00A0text\u3000"`) must store the body exactly as given (not trimmed), on all 3 engines and after reopen.

## Proof
1. Put the tests in NEW files under test/engine-parity/ (for example `part8-writers-prereq-red.test.ts`, split into 2-3 files if one gets large; keep under the module-size limits). Use the existing parity harness (`parityArms(testBackends())`, `parityTest`), as test/engine-parity/part8-*.test.ts on other worktrees do (look at /var/tmp/p8/wt-c1/test/engine-parity/part8-rawvalue-final-red*.test.ts for the style).
2. Run them with `pt.sh /var/tmp/p8/addons/p8-ed9c.node ...` on the base. PGLite and Postgres must pass every case. Record which cases fail on the Rust arm and how (error vs silent rewrite). A case that passes on Rust on the base is NOT a red test: report it plainly as green-on-base (a guard), do not bend it to fail.
3. `bun test/engine-parity/coverage.ts --write`, `bun run check:regen-all`, typecheck (with the tsc lock), `bun run check:module-size`, `bun run check:function-size`. All must be rc=0 except the red tests themselves.
4. Commit ONLY your test files and test/engine-parity/coverage.tsv, with explicit paths, one commit, plain-English message ("Add red tests: ..."), on `vorflux/part8-writers-prereq`. **Do NOT push.** The main agent pushes.

## Report (final message)
- Commit SHA, files, +/- counts.
- Per writer and per placement: Rust outcome on the base (refused with code/message, silent rewrite with the stored value, or green), and SQL outcome.
- Total pass/fail of the run on the base, log paths.
- The three extra assertions and their base result.
- The Part 7b overlap for writeRepairCursor.
- Anything you could not reach through a served member, and why.
