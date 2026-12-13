# Brief: LOCAL failing tests for review items R1-R3 (TESTS ONLY, never push)

Read /var/tmp/p8/brief-common.md first and follow it. It holds the standing rules, the reserved-key explanation, the runner, the build lock and the hard constraints. Garry rules paragraph (pass it on if you start anyone): Standing rules from Garry Tan for ALL Vorflux work: before any work, read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full and follow it. Keep going; tell the truth, losses included; never hide a skipped check, a failed test or a guess; be quiet.

## Hold
Part 8 is on HOLD for R1-R3: Garry decides. These tests stay LOCAL. **Never push this branch, never write fix code, change no Rust or src/ file.**

## Where
- Worktree: /var/tmp/p8/wt-wpr, local branch `vorflux/part8-writers-prereq-r`, at master-based **ed9c27411a** (symlinks node_modules and rust/target; never commit them).
- Addons (already built; do not rebuild): base ed9c27411a = `/var/tmp/p8/addons/p8-ed9c.node`; the C1 head 83a204e449 = `/var/tmp/p8/addons/p8-c1-head.node`.
- Postgres DB prefix: `gbrain_test_wpr_` (create each with `CREATE EXTENSION vector`). Logs: /var/tmp/p8/logs/wp-R/.
- Note: ed9c27411a has no `rust/crates/gbrain-store/src/jsonb/plain.rs`; the C1 tree /var/tmp/p8/wt-c1 (clean, at 83a204e449, used by nobody else now) has it.

## The items (found by a final review of 8c889ddcd7..83a204e449, session 81a40fc9 in /memory/sessions/20261213T185028Z-81a40fc9-*.jsonl; read its final report for the exact inputs)
- **R1, write-origin nesting.** At 83a204e449, write_trust.rs:197-199, 291-295 and jsonb/plain.rs:124-125 accept a write origin nested 127 deep. The enclosing write_origin record (pages.rs:188, 497) adds one level and hits serde_json's recursion limit (128), so a later read fails and the version list can drop the record. Test: write a page with a 127-deep origin through the served member that takes a write origin, then reopen (`engine.reconnect()`), read the page, and list versions (getVersions). Also add the 126 and 128 neighbours so the boundary is visible. PGLite/Postgres are the oracle.
- **R2.** write_scope.rs:197-200 `decode` uses generic `serde_json::from_slice::<Value>`. A managed write with frontmatter `{"data":{"$serde_json::private::RawValue":{"inner":1}}}` is rejected, and a string `"0"` there changes the comparison. Test through the served managed write path (find which member reaches write_scope decode).
- **R3.** eval_harness_catalog.rs:597/:659 `text_columns` uses the generic reader. A page with that frontmatter comes back as one raw `value` column instead of its title, and active-only filtering can fail after a delete. Test through the served member that reaches text_columns / scan_text_columns (find it), including the delete + active-only case.

For R2 and R3 cover the reserved key first, after the jsonb reorder (beside longer keys), and nested. Check the call outcome, the stored value through a served read, and the value after reopen, on all 3 engines.

## Proof
1. New test file(s) under test/engine-parity/ (for example `part8-review-r1-r3-red.test.ts`), parity harness style as in /var/tmp/p8/wt-c1/test/engine-parity/part8-rawvalue-final-red*.test.ts.
2. Run on the base: `pt.sh /var/tmp/p8/addons/p8-ed9c.node LOG FILES` from wt-wpr. SQL must pass every case. Record the Rust result per case.
3. Also run the same file(s) on 83a204e449: copy them into /var/tmp/p8/wt-c1/test/engine-parity/, run `pt.sh /var/tmp/p8/addons/p8-c1-head.node ...` from wt-c1, then DELETE the copies so wt-c1 is clean again (`git -C /var/tmp/p8/wt-c1 status --short` must show only `?? rust/target`). If the files need a helper that 83a204e449 lacks, say so instead of editing wt-c1.
4. A case that passes on Rust is not a red test: report it plainly as green, do not bend it.
5. `bun test/engine-parity/coverage.ts --write`, `bun run check:regen-all`, typecheck (tsc lock), module-size and function-size, all rc=0 except the red tests.
6. Commit ONLY your test file(s) and test/engine-parity/coverage.tsv with explicit paths, one commit, on the local branch. **Do NOT push.**

## Report (final message)
- Commit SHA, files, +/- counts.
- Per item and case: Rust outcome on ed9c27411a and on 83a204e449 (error code/message, silent change with stored value, dropped version, or green), and the SQL outcome.
- Run totals and log paths.
- Which served member reaches each item; anything not reachable and why.
