# Part 9 HANDOFF (successor-1, ruling H: 4 compactions)

TL;DR: vorflux/part9 = b25f028624635fa2c62cd9a3c133557df93167a3, pushed. Ruling EMBER-p9-ready2-1 steps 1-5 are done. Step 6 is open: wait for the part 8 checkpoint that carries 7b 9f7deeca95.
We learned that part 9 has no open work of its own. You should wait for Ember's relay, do one plain merge, run full verify and report the checkpoint SHA.

/autoplan was not run: these are must-fix items inside the approved plan-of-record scope.
Tables and evidence: READY-p9-2.md and handoff-p9-2/evidence/ (INDEX.tsv, README-logs.md) on this branch.

## Ruling EMBER-p9-ready2-1 status

| Step | Status |
|---|---|
| 1 LOGS | DONE. 124 logs force-added (15ef1eb89c), plus HOLDERS logs. INDEX.tsv and README-logs.md list pass/fail and caveats. |
| 2 holders (B = YES) | DONE. 894897d5ed, merged as b25f028624. Red/green/revert-red on all 3 engines. |
| 3 MIG-11 | Follow-up, not built: "MIG-11 should-fix, follow-up (failback fingerprint agreement)". Red test: evidence/MIG-11-test.ts, MIG-11-red.log. |
| 4 Research snapshots | DONE. 16 moved to vorflux/p9-research-docs ce93faa967, 0 kept. Part 9 commit 4bbf998c79. |
| 5 WAITS owners | DONE. READY-p9-2.md section (a). No item needs a part 9 file, so no DECISION. |
| 6 7b merge | OPEN. origin/vorflux/part8 = c1f10d278e does not carry 9f7deeca95. |

## Gates on b25f028624

All 0 (master-preserved, module-size, function-size, raw-sql-ratchet, rust-ci-evidence, store-boundary, store-boundary-tests, postgres-lanes, regen-all 26/26). Verify fails only check:test-isolation, check:newlines and check:engine-sql-brands (7b-owned, same red lines as 4bbf998c79).

## Step 6 procedure (for the successor)

1. Wait for Ember to relay the part 8 checkpoint SHA that carries 7b 9f7deeca95. Do not merge 7b directly unless Ember relays 9f7deeca95 for a direct plain merge.
2. In /code/garrytan/gbrain-part9: `git fetch origin && git merge --no-ff --no-edit <sha>`. Plain merge only: no rebase, reset, amend, stash or force-push.
3. Run regen-all, typecheck, the gates (`flock /var/tmp/p9/tsc.lock bash /var/tmp/p9/gates.sh <wt> <outdir>`) and full verify. Expect the 3 7b reds to go green.
4. If rust/ changed, rebuild the addon and run cargo fmt, clippy and `cargo test -p gbrain-napi --lib`.
5. Push with a plain push and report the checkpoint SHA to Ember (session c4b7c015-a748-406a-89a1-292a3dbc69b9).

## Machine state kept for the successor

- Worktree /code/garrytan/gbrain-part9 on vorflux/part9.
- Postgres container p9pg on port 5451 (`postgresql://postgres:postgres@127.0.0.1:5451/<db>`); one DB per parallel job.
- Addon /var/tmp/p9/addon-part9.node; Rust target /var/tmp/p9/target-part9.
- Scripts /var/tmp/p9/{sweep.sh,gates.sh}; brief /var/tmp/p9/brief-common2.md.
- Removed: worktrees wt-holders and wt-research.

## Rules still in force

No PR until Ember says so (part 9 opens stacked after part 8's PR). Test-first (red, green, revert-red). No loosened tests. Long outputs to /var/tmp, read only tails. A Gemini carbon + neon pair reviews parts 8 and 9 together (B2). Report only READY, BLOCKED, DECISION, HANDOFF or a checkpoint SHA.
