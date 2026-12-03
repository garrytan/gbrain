# Rust trunk handoff (BLOCKED, 2026-12-03)

Written by the Rust trunk owner session 026c0a15-1b60-4f23-b5ac-784db7827c79 under Ember ruling
EMBER-trunk-10934C-p3R51:1320-PST (ask 1 = B). The one read-only full review of the final head found
a new CRITICAL, so the outcome is BLOCKED. No more fix passes ran in this session. A fresh session
continues from here.

## TL;DR

- PR https://github.com/garrytan/gbrain/pull/10934 (vorflux/trunk-r234) is NOT ready.
- Final local head r234b 6ef68dc9fc (tree c326e0388a) is NOT pushed. The PR head on GitHub is still 345113728f.
- Two blocking findings remain: `facts/privacy.rs:418` (CRITICAL, auth) and `eval_harness_catalog.rs:541` (CRITICAL/Medium, scan false-clean).
- GATE 10 on a1fix3 952e838e5e went RED at 22:09Z (unit lane, 1 fail: page-row deleter guard). The rust-engine/main push did NOT happen; rust-engine/main stays e1fc4ed130.

## Heads (git ls-remote origin, 2026-12-03 ~22:15Z)

| Ref | Head |
|---|---|
| master | 89eb5595888840e7e5e34b152d5ab654d758eee1 (moved from a07d34f209 at ~22:10Z; the r234d review base was a07d34f209) |
| rust-engine/main | e1fc4ed1303b05bb825d56fd11122eb19f4ca5f0 |
| rust-engine/a1fix3-stage | 952e838e5e94c9b4ccb5d9fff11e5200b58309c1 |
| rust-engine/merge4-stage | 5fa1ee8c93c39ca4f1fc639ece07d31b43f2358c |
| vorflux/trunk-r234 (PR 10934) | 345113728fb1b564e556e4bb14aec015cbbebd40 |

Local, unpushed:

| Worktree | Branch | Head | Note |
|---|---|---|---|
| /var/tmp/trunk/r234b | vorflux/trunk-r234 | 6ef68dc9fc7b205cd3249d39570a5f67018d52ba | tree c326e0388a00a35b6620c3e9d71417cadd77df95, clean, the reviewed head |
| /var/tmp/trunk/r234c-fix | vorflux/trunk-r234-fix1 | 11496d7c865f3448adaab018f75fd3d89a6449cf | same tree; p3 fix commits 1412a11f26, 602c5ce2d0, f722c76db0, 11496d7c86 |
| /var/tmp/trunk/a1fix3 | vorflux/main-a1-fixes-3 | 952e838e5e | GATE 10 runs here |
| /var/tmp/trunk/merge4 | vorflux/main-merge4 | 5fa1ee8c93 | = merge4-stage |

PR 10934 base is `master`, head on GitHub 345113728f, isDraft false. 10934 does not need merge4.

## Gates

| Gate | Head | State |
|---|---|---|
| GATE 9 (a1fix3) | b38f9dd3a3 | RED 20:55Z: unit lane, 3 golden drifts from adapter 58 (sql-text _classification 414->417, exports runtime.json, types.json). Loss ~3.1h. |
| GATE 10 (a1fix3) | 952e838e5e | RED 22:09Z: unit-lane 1347 pass / 1 fail. `test/page-row-deleters-guard-6712.test.ts` "no page-row deleter outside the reviewed callers": `src/core/engine-sql/pages.ts: 4 page-row deletion(s); expected 3`. Earlier steps passed: setup, dupfn, cargo-test 3299/0, rust-build, addon-smoke, addon-job 654/0. Log /var/tmp/trunk/gate-a1fix3-10.log; lane log /var/tmp/trunk/pushgate-logs/952e838e5e94c9b4ccb5d9fff11e5200b58309c1/unit-lane.log. Cause not diagnosed (no new work after BLOCKED). |
| rust-cli-parity (a1fix3-stage) | 952e838e5e | success 47196825192 |
| rust-cli-parity (merge4-stage) | 5fa1ee8c93 | success 47204107463 |
| merge4 gate | 5fa1ee8c93 | NOT RUN; coverage+tally still to do; cannot finish before 04:00Z |
| /ship Step 5 tests (r234d) | 6ef68dc9fc | NOT RUN: ts lane needs the bun lock GATE 10 holds; pregate --timeout max 3600 s |
| rust-engine.yml | - | vector-score-f64 run 47195674956 was in_progress at ~21:33Z (macOS hold check fails until it ends) |

## Ledgers

- Format ledger: 25 is next (23 unclaimed).
- Adapter ledger: 59 is next (58 used for the 3 typed owner reads).
- Comparator: 7.
- Open slice PRs: 1 of 2 (10934). PR freeze ON.
- Fix ledger method (0210 GO C): "fix sha is an ancestor of X AND HEAD:rust == X:rust".

## /ship run r234d (open, closed as BLOCKED)

- Run ship-20261203T212326-r234d, journal /home/ubuntu/.gstack/ship-runs/ship-20261203T212326-r234d, scratch /var/tmp/trunk/r234d-ship (rec.md, p1out/).
- Phase 2 preflight (integrate only): 645 files, +100456/-1668, 50 commits, MERGE skipped (queue_mode stamp-at-merge), CARRY refused.
- Phase 3 pass p1: REVIEW_START f8245abe-cc96-4b18-9372-c48c46dcfa07, PASS_HEAD 6ef68dc9fc, depth full, 13 readers (specialists 3, red-team 3, voices 7). All 12 subagent readers collected. Outside voice gpt-5.4: UNAVAILABLE (read timed out after 2400 s, TimeoutError, no reply; collected with --unavailable). Red-team stage ran (3 readers).
- judge: JUDGMENT ok. verify: VERIFY clean briefs=13 outputs=13 voided=0 unavailable=1; VERIFY_VERDICT agree=12 asked=13.
- REVIEW_SCOPE policy=frozen pass=1 findings=21 fix=14 defer=3 note=4 blocking=5. review-log written with --finish f8245abe (issues_found, critical=2, 5 rows open).
- Run closed: gstack-ship-receipt stop refused (no via:ship review row bound to one committed tree); gstack-ship-budget close --reading 0 gave RUN_ENDED state=finished (22:10Z).
- Old run ship-20261203T165330-r234c ENDED (budget close, RUN_ENDED) after the R51 stop.

## Must-fix (blocking)

1. CRITICAL, auth. `rust/crates/gbrain-store/src/facts/privacy.rs:418` (found by tgt1, spec1, adv1#1).
   In `hidden_by_provenance_page_with`, the `owner_lineage` branch (`policy.owner_lineage && member_page != slug && !slug.starts_with(MEMBER_PAGE_PREFIX)`) uses `(policy.identity, owner_read=true)` BEFORE `provenance_judge`. The p3 audience guard (`if !policy.audience.is_empty() { return (&[], false); }`, ~line 447) sits inside `provenance_judge` only. Identity Alice, audience [Alice,Bob], `owner_lineage: true`, Alice-only non-member provenance page: the world fact stays visible to the audience. Canonical `private-visibility.ts:437,453` turns lineage off for multi-member audiences. The TS adapter rejects audience policies today, so this is a native API contract defect. The p3 fix 1412a11f26 is incomplete.
   Fix: apply the audience guard before both branches, or reject `owner_lineage` with a non-empty audience. Regression stub: `audience_never_inherits_owner_lineage` (put_fm notes/alice-only readable_by [ALICE]; policy {identity [ALICE], owner_lineage: true, ..audience_policy(&[&[ALICE],&[BOB]])}; assert hidden). Prove red on 6ef68dc9fc, green with the fix.
2. CRITICAL (red1) / Medium blocking (adv1#2). `rust/crates/gbrain-store/src/eval_harness_catalog.rs:541`.
   `number_text` drops an all-zero fraction of `Jsonb::Number(text)`, so an Exact-kept JSONB scalar `1.00` in `files.metadata` or `raw_data.data` scans as `1`. `scanTextColumns` with pattern `1.00` gives a false clean. Postgres `column::text` keeps `1.00`. The existing regression checks only `1.50`.
   Fix: keep the authoritative Exact text; limit `.0` normalisation to legacy serde spellings. Regressions for `1.00` and `0.00` through seed and reopen.

No outside-voice findings: the outside voice did not answer.

## Low

- `rust/docs/store/repair-bookkeeping.md:222` (adv3#1, red3#1). The p3 doc commit 11496d7c86 says legacy-twins "merges the pair on Rust like the SQL engines". Wrong: `src/core/repair/legacy-twins.ts:173,193,207,222,304` and `src/core/persistence/twin-merge.ts:73,76,79,82` call `executeRaw`, which Rust refuses (`engine_capability_missing/raw_sql`). The cited `test/engine-parity/repair-owner-kinds.test.ts` does not exist. This is the second wrong doc fix (after OV2#2).

## Informational (per Ember 1320; not must-fix)

Carried from p3:
- spec2: managed_sync_store fm_id digits (`managed_sync_store.rs:561`, also 574, 1373, 1490; adv2#2 repeats it as Low).
- spec2: lane_head_tests masking (`lane_head_tests.rs:149`).
- spec3: `tests/repair_secret_spans.rs:577` never checks remove_take_vector.
- spec3: `tests/embed_stale_work.rs:249` never exercises stale-vector removal.
- red1: meeting_pages fm_text digits (`meeting_pages.rs:34`).
- red1: list_reads O(LxE) (`list_reads.rs:1297`).
- red2: topology_store source-name uniqueness (`topology_store.rs:969,1016`; adv2#3 repeats as Low).
- red2: managed_sync_run_store JSONB equality (`managed_sync_run_store.rs:173`; adv2#1 repeats as Low).
- the extract-bookkeeping.md stale path.

New in r234d p1 (classified informational here; native API, no active TS route claimed):
- red1#2: `gbrain-napi/src/families/extract_bookkeeping.rs:33` takes `i32` directly; NAPI int32 conversion narrows 4294967297 to 1 and NaN to 0 before Store validation.
- red1#5: `facts/visibility_scans.rs:397` `listNamedVisibilityRows` always returns `guarded:false` (verified in code); schedules redundant guard repairs.
- red1#6: `extract_bookkeeping.rs:89` `check_day` accepts 2026-02-31 (verified: only checks month 1-12, day 1-31).

## Refutations (Ember's ruling, not the owner's: refuted by code evidence)

- OV3#1: refuted by code evidence. Re-confirmed on 6ef68dc9fc: transactions.rs:576 and lib.rs:846 are the only 2 `writes.begin` callers; cycle_window.rs:36 matches on `self.writes.oldest()`.
- OV3#2: refuted by code evidence. Re-confirmed on 6ef68dc9fc: guest_promotions.rs:313-325 unchanged, returns `{hidden:false, guest, kept, writer}`. On the human privacy/security review list.

## Human-review list

guest_promotions.rs (incl. OV3#2 at :313), seed/follow.rs, seed/follow/remove_core.rs (+holder_of), persistence/pass_blockers.rs, the seed/privacy.rs line, purge_tx.rs, topology_store.rs (+jsonb_exact.rs), v348/v354, the #10971 Rust store files incl. chunk_queries.rs, getLinks includeRederiveHidden, and now facts/privacy.rs owner_lineage.

## Background jobs at handoff

- Disk guard: job 43f34a04, pid 1842. Leave running.
- GATE 10: ended RED at 22:09Z (pid 1884185 gone); the bun lock is free.
- Outside voice pid 1976057 ended (timeout). No other job of this session runs.

## Next step for the fresh session

1. Fix both must-fix items in /var/tmp/trunk/r234c-fix, red/green each, then cherry-pick to r234b (and merge4 if it carries the file). Correct repair-bookkeeping.md:222.
2. Start a new /ship run on the fixed head (`gstack-ship-preflight --base master`, then a full review pass).
3. The bun lock is free now. Run Step 5: `gstack-ship-preflight --tests-only --base master --lanes serial --timeout 3600 --step-timeout 9000 --lane rust='bash $S/lane-rust.sh' --lane ts='bash $S/lane-ts.sh'` (lane scripts in /var/tmp/trunk/r234d-ship; env /var/tmp/trunk/r234d-env.sh; CARGO_TARGET_DIR=/var/tmp/trunk-target/r234b).
4. Fix the GATE 10 red on a1fix3 (decide whether the 4th `pages.ts` page-row deletion is reviewed and update REVIEWED in `test/page-row-deleters-guard-6712.test.ts`, or remove it), run GATE 11, then: stale-pin-check `bash /var/tmp/trunk/stale-pin-check.sh 952e838e5e 2026-12-03` (CLEAN, ORPHANS 0) and `bash /var/tmp/trunk/adapter-counted-r1main.sh`, push a1fix3 to rust-engine/main (named deviation, base master 9efa7e00ed), one rust-engine.yml dispatch after hold checks, DONE/PUSHED naming the p3 fixes and the two must-fix items as open on main. Do NOT add the p3 fixes to a1fix3.
5. One rust-engine.yml run per head; 10934 needs its own green run with no known-red waiver.

## Rulings to keep

- Ember 12:00 PM PST: 8 PM PST (04:00Z) hard deadline; rotate after READY/BLOCKED; HANDOFF section; this file on scratch branch rust-engine/trunk-handoff, no PR, not on rust-engine/main; no new work after the report.
- EMBER-trunk-10934C-p3R51:1320-PST: ask 1 = B (one read-only full review; new CRITICAL -> BLOCKED, no more fix passes; A refused). Ask 2 = D (OV3#1/#2 as Ember's ruling, not the owner's; review-log p3 `skipped` with refutation reason). Main push ~3:50 PM PST after GATE 10 is a named deviation, one rust-engine run. Cargo uses CARGO_TARGET_DIR=/var/tmp/trunk-target/<worktree>.
- GARRY via Ember 8:15 AM PST: ~5K cap counts source lines only; each PR carries its parity tests in CI; re-cut parts 5-9 source-only (~34-39 PRs, up to 4 open); do not change any readiness threshold, override date or eval gate.
- EMBER merge3:0450 A: master fix push 9efa7e00ed is a named deviation; migration cases a-d each need a test; conflicts in #10971 files keep master behaviour; 10934 needs its own green rust-engine run with no known-red waiver; each DONE gives the master..main gap and merge-base age.
- EMBER v354:0602 A: v354.sql byte-identical to v348 with a pin test; adapter 58 for the 3 typed owner reads; import skip for managed brains only; named loss rust-cli-parity reds; round-7 HIGHs are documented limits.
- 0210 GO C: human-review list above; ledger method; E1 = DECISION on any FORMAT_VERSION, seed_id or output-byte change.
- A1B1-rule:2045: 2 open slice PRs until Minder says yes to 4.
- Standing: no merge to master, no auto-merge, no force-push, no --no-verify, no git stash, no PR comments/Slack/queue lines, no hand-written receipts, no test.yml/e2e.yml dispatch, no hand-rolled PR push, no CI cancel, no `git branch -D/-d`, no pattern kill, no env print, no /tmp. macOS hold: at most one rust-engine.yml dispatch per head, none while one is queued/in_progress, last comment on PR 10213 still 7275089494.

## Source-only recut (unchanged)

/var/tmp/trunk/a1/cutplan-source.md: V2 34 PRs (worst case 43), 122,343 lines. Part 5: 2 PRs/3,925; 6: 6/23,314; 7: 5/20,404; 8: 5/18,241; 9: 16/56,459. With 4 open: Fri Dec 4 11 PM to Sat Dec 5 PST. With 2 open: Sat Dec 5 11 PM to Sun Dec 6 2:30 PM PST.

## Cleanup still to do

- Worktrees: ra, mesdbg, r1main, merge3, r234c-fix, a1fix3, merge4, r234b, r234c-p3rt, r234c-merge, clipdbg-tmp, /var/tmp/gitleaks.
- Rename (do not delete) branches vorflux/trunk-r234-wide, -c-copy1, -b-ddb6, vorflux/trunk-r234-fix1. Stage branches.
- pg-merge3 container and role seal_tok_2800175_81217 (do not touch gbrain-runtime images).
- Scratch: /var/tmp/trunk/p3fix-bak*, p3msg, p3fix*.log, cp-*.log, r234c-ship ov/p3out files, old p2b-unused, r234d-ship files. /var/tmp/trunk/r234c-env.sh points at the removed merge3 target dir.
