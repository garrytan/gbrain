# Brief: read-side red tests for a stored reserved-key-first effect, plus two green traces (TESTS ONLY)

Read /var/tmp/p8/brief-common.md first and follow it. It holds the standing rules, the reserved-key explanation, the runner, the build lock and the hard constraints. Garry rules paragraph (pass it on if you start anyone): Standing rules from Garry Tan for ALL Vorflux work: before any work, read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full and follow it. Keep going; tell the truth, losses included; never hide a skipped check, a failed test or a guess; be quiet.

## Where
- Worktree: /var/tmp/p8/wt-wp, local branch `vorflux/part8-writers-prereq`, at **a9cec858f8** (one test-only commit on ed9c27411a, already pushed). Add ONE new commit on top. node_modules and rust/target are symlinks; never commit them.
- Base addon (built from ed9c27411a; a9cec858f8 changes no Rust): `/var/tmp/p8/addons/p8-ed9c.node`. Do not rebuild it.
- Postgres DB names: prefix `gbrain_test_wpc_` (each with `CREATE EXTENSION vector`).
- Logs: /var/tmp/p8/logs/wp-C/.
- Existing tests from a9cec858f8 (read them first, reuse the fixtures file, do not change existing cases): test/engine-parity/part8-writers-prereq-fixtures.ts, part8-writers-prereq-red-effects.test.ts, part8-writers-prereq-red-records.test.ts, part8-writers-prereq-red-facades.test.ts. Last full base run: /var/tmp/p8/logs/wp-B/head-all.log (39 pass, 72 fail, every fail on the Rust arm).

## Background
In the a9cec858f8 run, a stored effect whose data has the reserved key first (stored through a served writer that the SQL engines accept) makes later reads on Rust fail with `rust_store_unreadable` (store_corrupt, "trailing comma at line 1 column 148"). The members seen failing were `selectClaimableEffect` and `readMirrorGateRows`. A fixed writer alone would still leave the next claim read broken, so the read side must be in the prerequisite.

## What (write tests only; write NO fix code; change no Rust or src/ file)
1. Read-side tests, in a NEW file `test/engine-parity/part8-writers-prereq-red-reads.test.ts` (keep under module-size limits):
   - Store an effect whose `data` has the reserved key FIRST (as JS insertion order), and the after-reorder and nested placements where the store accepts them, using a served writer that all 3 engines serve (for example insertRequestEffects / insertRemirrorEffects, or whatever the existing effects file uses). Use both a re-parse value (`"0"`) and a refuse value (`"not JSON"` or `{"inner":1}`) where the write is accepted on all arms.
   - Then call `selectClaimableEffect` and `readMirrorGateRows` (and any other served claim/gate read that reads effect data, if you find one in the same path; name it). Assert the outcome and the exact returned rows (including data byte for byte, key order as the SQL engines return it) on all 3 engines.
   - Then `engine.reconnect()` (reopen) and assert the same reads again. Note: reconnect on in-memory PGLite is a no-op; if a file-backed store is needed for a real PGLite reopen, do it as part8-review tests do (see /var/tmp/p8/wt-wpr/test/engine-parity/part8-review-r1-r3-red.test.ts), and say what you did.
   - If the write itself is refused on Rust so the read cannot be reached through the Rust arm, say so plainly and find another served way to put the stored row in place on the Rust arm (do not use a raw SQL write on Rust unless an existing parity test already does that pattern; if none, report the gap).
2. Group fixture: cover `claimFollowers` and `clearRecoveries` (groupPublishStore facade, `managed_persistence` capability lift as group-publish-direct.test.ts does) with a reserved-key payload in the three placements, IF a group fixture is cheap (reuse what part8-writers-prereq-red-facades.test.ts already builds). If it is not cheap, do not force it; list them as gaps with one line on why.
3. Trace (no test change needed unless the trace shows a test that cannot fail): why are `rearmEffect` (persistenceUpkeepStore, upkeep.rs:388) and `requeueParkedEffect` (gitDurabilityStore, git_durability.rs:94) green on the base in a9cec858f8? For each, answer in ONE line: "real guard" (the Rust path does not decode the payload through the generic Value visitor, with file:line that proves it) or "a test that cannot fail" (the case never reaches the generic decoder or never puts the reserved key first, with file:line and why). Read the Rust code at ed9c27411a and the test code. If a test cannot fail, do NOT edit the existing case; add a separate new case that can fail and report both.

## Proof
1. Run the new file(s) with `pt.sh /var/tmp/p8/addons/p8-ed9c.node ...` on the base. PGLite and Postgres must pass every case. Record each Rust failure (error code/message, or silent difference with the values). A case that passes on Rust on the base is NOT red: report it as green-on-base (a guard), do not bend it.
2. Then run ALL part8-writers-prereq-*.test.ts files together once with pt.sh on the base, fresh DB, log `/var/tmp/p8/logs/wp-C/head-all.log`, and give the total.
3. `bun test/engine-parity/coverage.ts --write`, `bun run check:regen-all`, typecheck (with the tsc lock), `bun run check:module-size`, `bun run check:function-size`. All must be rc=0. Run typecheck BEFORE you commit.
4. Commit ONLY your new test file(s), any fixtures-file additions (additions only), and test/engine-parity/coverage.tsv, with explicit paths, ONE commit, plain-English message ("Add red tests: ..."), on `vorflux/part8-writers-prereq`. **Do NOT push.** The main agent pushes.

## Report (final message)
- Commit SHA, files, +/- counts, parent SHA.
- Per read member and per placement/value: Rust outcome on the base, before and after reopen; SQL outcome.
- claimFollowers / clearRecoveries: covered (with results) or gap (with reason).
- The two one-line traces (rearmEffect, requeueParkedEffect), with file:line.
- New-file run total and the all-files total, log paths, check results.
- Anything you could not reach, and why.
