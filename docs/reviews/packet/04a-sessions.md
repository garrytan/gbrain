# 04a. Vorflux agent sessions behind the gbrain Rust engine work

Scope: 22 sessions (14 individual, plus six p16.2 runners in one group, plus two older ones). Checked against transcripts in the shared session store and against origin of garrytan/gbrain (read-only `git ls-remote` and `gh pr view`).
State as of about 5:55 PM PST, Sun Dec 6 2026. All times are PST.
Link base: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/<id>

How to read the status lines: "last report" is the newest READY/BLOCKED/DONE/DECISION the session sent to Ember that I could find. Transcripts carry no clock, so times come from the report text, from Ember's reply tags, or from GitHub.

Merge fact check (applies to the whole packet): GitHub shows PRs 11109, 11132, 11123, 11107, 11097, 11087, 11064, 10934 and 10954 were each merged by the landing bot GBrain Minder (GitHub app account app/capy-ai). No bash command in any of these 22 transcripts runs `gh pr merge`, an API merge call or auto-merge. Sessions only merged master INTO branches, which is allowed. One session wrote a wrong sentence about who merged (see 1a0360a1); that is a misreport, not a rule breach.

## Trunk and parts-plan owners

### 12270d06 - Rust trunk 2 (rust-engine/main, master syncs, regular landings)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/12270d06-c0fa-4f27-86d6-bf31abfa20f3
Goal: own rust-engine/main, its master syncs and PR 10934 after the first trunk session stopped (started Dec 3, 2:20 PM). PR 10934 landed (merged by GBrain Minder Dec 4, 7:18 PM). Since then it built and proved the parts 5-9 cut plan (p14, p15, p16), ran about 150 subagents, and now owns three in-flight items handed over to its successor: sync 10, PR 11146, and the second-lane brief.
Branch and head: rust-engine/main = c75cce9076 at origin (unchanged since about 3 PM; sync 10 not pushed yet). Related: rust-engine/parts-manifest = ef590240a5 (now moved on by session 3cc35a7e), rust-engine/trunk-handoff = d3b2f461a9, PR 11146 head 7292248056 (open, test-only).
Last report: DONE, 3:41 PM Sun Dec 6, "late-member tools are on rust-engine/parts-manifest", commit 728c2ed414. Before it: READY 3:25 PM (p16 and the driver on origin; asked Ember to approve decisions A and B) and DECISION 2:40 PM (which cut proves the 5.1a-c PR).
Open items: sync 10 is still running in a subagent (target 8:00 PM, told to Ember as 8:30 PM); the task queue shows it running 137 minutes with no result. I did not find Ember's answer to the 3:25 PM decisions A and B in the transcript. Second-lane brief due Mon Dec 7, 8:00 AM. A trial merge of master into rust-engine/main showed 24 conflicts earlier; the branch was 7 commits behind master.
Wrong-work signs: (1) It shares ownership with 3cc35a7e for the same plan while still doing p16 work, so two live owners touch the parts plan and rust-engine/main (Ember did add a rule not to push to main during sync 10). (2) The transcript is 95 MB, which is why it was told it "hit its size cap"; it is still running, so it is the longest-lived session and the riskiest to lose. (3) Its Dec 5, 8:05 PM DONE asked to move 7 test cases one merged PR later and accepted that parts 5.1a-5.1c and 5.1d-5.1f have no parity tests of their own (see observation 5). No evidence it merged any PR.

### 3cc35a7e - Rust trunk 3 (parts plan from p16, runners, part re-cuts)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/3cc35a7e-2910-4560-a7c8-7d01b93ae63d
Goal: successor to 12270d06 (started 3:30 PM Dec 6). Owns the parts 5-9 plan from p16 on, coordinates the 5.1c proof runners, and owes a part 6 re-cut.
Branch and head: pushes plain commits to rust-engine/parts-manifest, now ef590240a5 (plan p16.2, cut-plan.json sha1 3c8abc4f71). Its p16.1 commit was 9f0d2591de.
Last report: DONE (p16.2), 4:58 PM Dec 6. Earlier: DONE (p16.1) 3:48 PM; DECISION 3:36 PM (land PR-B before PR 10940, retitle PR-B; Ember ruled on it).
Open items: p16.3 is due 7:30 PM Dec 6. It must carry 5 text overrides for cut 5.1c (CLI error-code count, gauge golden, structural-suites count, plus two Postgres test texts), the Rust-arm fix for restrictFolder and the excludePrivate served view, and a 5.1c verify fix (7 verify checks fail at 5.1c). Verify baselines may slip to p16.4 (Mon Dec 7, 10:00 AM). Part 6 re-cut READY due Mon 10:00 AM. The transcript shows it waiting on a subagent that does the read-only root-cause work.
Open must-fix: Ember ruled the 5.1c Rust-arm finding a must-fix before 5.1c opens: "reads-privacy on Rust is a privacy-class finding: a private-exclusion read returns extra pages."
Wrong-work signs: none found. Its plan has changed three times in four hours (p16, p16.1, p16.2, soon p16.3), and each change makes earlier runner results out of date (see observation 6).

### 026c0a15 - old Rust trunk session (retired)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/026c0a15-1b60-4f23-b5ac-784db7827c79
Goal: first Rust trunk owner, from Nov 19: keep a long-running Rust branch and sync it with master, as the owner asked.
Branch and head: replaced. Its last local heads were pushed after the hand-off: vorflux/trunk-r234b = 6ef68dc9fc and vorflux/trunk-r234c-fix = 11496d7c86 (both at origin now). vorflux/trunk-r234 is a19b00dea1 after PR 10934 merged.
Last report: BLOCKED + HANDOFF at about 2:12 PM Dec 3 (from the brief given to its successor). Its transcript file on disk stops about Nov 23 (file last written Nov 23, 246 MB), so the last 10 days of its work cannot be audited from the transcript.
Open items: none known; retired. Idle risk: if it is still alive it holds no work I can find.

### 88a401a8 - Rust part 5 PRs
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/88a401a8-aa6b-4ff0-96c0-74841671b190
Goal: build the Rust part 5 PRs (5.1a-5.1c first) from the trunk's cutter plan.
Branch and head: vorflux/part5-1-5.1a-5.1c = 04b3d7d1e5 (plain fast-forward onto 06b2eb59fb); vorflux/part5-1-verify-items = 2f748e0953.
Last report: READY, 5:08 PM Dec 6 (verify plan list on origin; waiting for the p16.3 SHA).
Open items: waits for p16.3; the 5.1c branch must not take hand edits; master merge held; no PR and no full-ci. Seven `bun run verify` checks fail at 5.1c (all cut-caused).
Wrong-work signs: earlier it wrote its own AST cutter ("I wrote my own AST slicer for the registration hubs"), got about 3,300 type errors, discarded it and moved to the trunk's `cut` tool. That is duplicated work with the trunk's cutter, caught and stopped by it.

### 862cc2e9 - Rust part 6 PRs
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/862cc2e9-f24b-4157-9546-ae1d9480a74b
Goal: build the part 6 PR (6.1-6.8) and classify its red tests.
Branch and head: vorflux/part6-6.1-6.8 = 9bf4a4971d (matches the head named in its report).
Last report: READY, 12:39 PM Dec 6 (Rust-arm full unit run: 69522 pass, 736 fail, 340 skip; no part 6 bug). Ember accepted at about 12:45 PM.
Open items: 4 head-only breaks went to the trunk for Monday's part 6 re-cut (beginSnapshotRead moves to 6.5). It asked the trunk to choose a fix for `test/engine-parity/rust-tally.tsv` being master-only.
Wrong-work signs: 176 of 385 red files fail only because the parity pins file is missing on a part tree. That means every Rust-arm parity file fails on any part PR until this is fixed, which clashes with "parity tests in CI". The session committed no code.

### 773eb184 - Rust part 7 PRs
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/773eb184-d43a-4255-bcb7-f7d7b4a27ece
Goal: build part 7 (7.1-7.6).
Branch and head: vorflux/part7-1-6 = 384aded497 (one commit; confirmed at origin).
Last report: READY, 2:28 AM Dec 6 (re-cut on manifest p14). Ember accepted at 2:35 AM. It then went idle.
Open items: 8 Rust-arm parity cases are red on the p14 cut (5 files); it asked the trunk to fix them in the cutter. The branch is built on plan p14; the current plan is p16.2, so its tree may be stale.
Wrong-work signs: Rust-arm parity reds on a branch that would go to master (byte-identical parity bar). Idle holding a branch, waiting for the trunk.

### 99eb0a35 - Rust parts 8 and 9 PRs
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/99eb0a35-ab16-47f0-9a70-d1a2e9826eaf
Goal: build parts 8 (8.1-8.7) and 9 (9.1-9.4) on top of part 7.
Branch and head: vorflux/part8-8.1-8.7 = 5bd39b96bc; vorflux/part9-9.1-9.4 = 2116e58b24 (both confirmed at origin).
Last report: READY, 4:05 AM Dec 6 (both branches carry part 7 at 384aded497; five part 7 Rust-arm red files pass on parts 8 and 9). Ember accepted as interim at 4:10 AM. Idle since.
Open items: it did not find out why the five part 7 reds pass on 8 and 9 ("I did not trace why"). 19 merge conflicts in part 8 were resolved by hand with 3-way merges. Based on plan p14.
Wrong-work signs: none against a rule, but unexplained green results are a weak proof; stale against p16.2.

### 377a0810 - Rust fresh-init path (C1) and required addon CI job
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/377a0810-1f44-45c9-b565-a71fff3b14aa
Goal: the owner's next target: a fresh `gbrain init --rust` brain runs import, search, query, get, remember and recall over CLI and MCP, plus a required master CI job that builds the Rust addon and fails (not skips) if it is missing. Started Dec 2, 11:40 PM.
Branch and head: C1-proof is a cut made with `cut C1-proof` from manifest b62aaf6e5e; local branches (vorflux/c1-proof-cut, vorflux/cut-8.1-local) are not at origin. No PR open.
Last report: READY, 8:59 PM Dec 5 (all section 11 checks green; C1 proof test 6 pass, 0 fail, Rust arm included). Ember accepted at 9:05 PM. Idle since.
Open items: waits for the trunk's guard rows (due Mon Dec 7, 10:00 AM), then stack on 9.1-9.4, merge master, run /ship; C1-proof stays last; no PR, no full-ci, no Minder ask until its slot (Ember does the Minder ask).
Wrong-work signs: (1) A work-product holder: the only copy of the C1 proof cut is local to this session. (2) Ember accepted a PR body that must name two losses, including "PostgreSQL search/query are compared without the `stale` field" - a gap in the byte-identical parity bar. (3) Earlier, at 5:23 AM Dec 5, it disagreed with the 12-PR path because a real cut passed tsc but broke at runtime; the trunk then added runtime checks.

## Must-fix and PR sessions

### 1a0360a1 - must-fix MF-2 page-body purge memory (PR 11109)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/1a0360a1-7c9f-4c47-9861-b696923b8796
Goal: fix must-fix MF-2 (the Rust store remembering purged page bodies) and drive PR 11109 through review rounds.
Branch and head: vorflux/mf2-purge-memory = 59f4015aac (matches the reported final head). PR 11109 merged to master as 1112476aa1 on Dec 5, 7:39 PM, by GBrain Minder.
Last report: DONE, after the merge. Before it: READY 7:16 PM Dec 5 (round 3: window 1 fixed with a fail-first test, plus one more defect found in review and fixed) and READY about 5:47 PM (all 5 must-fix findings fixed with tests that failed on the old code).
Open items: none for the session. Issue 11110 holds remaining notes. At the 5:47 PM READY the session told Ember to tell Minder plainly that finding "#6 writes to the store before the brain-id check refuses it", so a known residual was handed on; confirm it was classed as not must-fix.
Wrong-work signs: MISREPORT. Its final DONE says: "Ember merged PR 11109 to master at 7:39 PM PST as 1112476aa1". GitHub shows the merge was done by GBrain Minder (app/capy-ai) at that time. The session's own report in the same message says it made no pushes and no PR edits, and its READY said "I did not merge and did not dispatch full-ci". Ember's relay said "PR 11109 merged to master" without naming the actor, so the session guessed. This is a wrong sentence in a report, not a rule breach.

### 08d417d6 - forgotten facts come back after seed (PR 11132)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/08d417d6-9b8e-4bee-a918-565f407a2318
Goal: fix "a forgotten fact stays forgotten on the Rust store after a seed from an en_US Postgres brain".
Branch and head: vorflux/rust-seeded-withdrawal-expiry = e178b2fea5. PR 11132 merged as bd4d7bb384 on Dec 6, 8:47 AM by GBrain Minder.
Last report: DONE, 8:47 AM Dec 6 (it posted the `queue:` comment for Minder and wrote that Minder merged). It has a fail-first test.
Open items: none; waiting for Minder's fix SHA for a leaky master test (a sync test wrote a status file that a later test read).
Wrong-work signs: Full CI failed twice on a master test that its PR did not cause, and it re-ran by merging master twice; the note says merging master does not help until the master fix lands, so those re-runs were mostly wasted. One reply was bounced by a tooling check before it posted.

### d91c9246 - crate boundary plan and cross-domain import check (PR 11123)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/d91c9246-1191-4b1f-81b8-8ba2367f894e
Goal: write the Rust store crate boundary plan and a check that fails on cross-domain imports.
Branch and head: vorflux/rust-store-crate-boundaries = 7705d1c334 (PR head; merged Dec 5, 11:13 PM by GBrain Minder).
Last report: DONE (time not in the report; before 11:13 PM Dec 5). All 34 PR checks pass at 7705d1c334; the report says "I did not merge the PR or turn on auto-merge".
Open items: none. The check had 3 real gaps (chained re-exports, CRLF checkouts, nested lib.rs modules) found only after the two-round review cap, then fixed with regression tests.
Wrong-work signs: none.

### 93e5d937 - PR 10954 slot call (nightly engine check)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/93e5d937-236d-4b1f-95aa-b36c97f1faf6
Goal: one step on PR 10954 ("a nightly check that runs PGLite, Postgres and Rust from a fresh gbrain init"): merge master into the branch and run the checks while master was held.
Branch and head: vorflux/engine-pregate-nightly = b280e2101a (plain no-ff merge of master 5c655c0417 into 98a8a0bdcf). PR 10954 was merged by GBrain Minder.
Last report: READY, about 8:01 PM Dec 4. Done; idle.
Open items: none. The first pre-gate run failed 4 tests because the sandbox default Bun was 1.3.14 and the repo needs 1.4.4+; a rerun with Bun 1.4.5 passed (same trap as other sessions).
Wrong-work signs: none. The word "merge" in the brief means merge master into the branch; its report says Minder should "go on with the land".

### 724695b1 - nightly full unit run on rust-engine/main
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/724695b1-eec0-414b-a368-fdb432db39e6
Goal: a long-lived session (since Nov 23) that runs the full unit suite and named checks every night on the tip of rust-engine/main against the previous night's result, and reports NEW reds.
Branch and head: tested main d840700ca2 on its last run; rust-engine/main is c75cce9076 now.
Last report: DONE (RED), 1:06-2:14 AM Dec 6: one NEW red, rust-engine-addon-shards-workflow 19/1 (lane rust-owner-ipc added to rust-engine.yml without a row in scripts/rust-engine-pool-weights.tsv). The two reds of the night before and rust-parity-tally were fixed.
Open items: route that red to the trunk. The next nightly should have run on the night of Dec 6-7 (not yet).
Wrong-work signs: sits idle between runs but is the only session that notices reds the PR gates miss. It is a good check of the "regular landings" rule, not a rule breach.

## Full-unit proof runners (plan p16 and p16.2)

Each runner clones the repo, cuts one end cut from the plan, builds the Rust addon, and runs the whole unit suite on one arm (PGLite, Postgres or Rust). Ember sent each one a brief and relays the trunk's later messages.

### 62416c01 - runner 1: cuts 5.1c and 5.1f (PGLite)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/62416c01-70c9-4b78-bac9-e6050081511a
Goal: first a diagnostic run of cuts 5.1c and 5.1f at 9:10 AM Dec 6; since 3:27 PM the p16 5.1c PGLite proof; since about 5:00 PM cut 5.10 on p16.2.
Branch and head: vorflux/fullunit-5.1c-p16-pglite = 373b102d6a (Ember verified at origin). Old diagnostics: vorflux/fullunit-5.1c = b0e3b9fca2 (67428 pass / 131 fail / 70 failing files) and vorflux/fullunit-5.1f = e05474b8d0 (67378 / 183 / 83 files).
Last report: DONE, about 5:00 PM Dec 6: 5.1c is not green: 67698 pass / 5 fail / 353 skip / 0 errors in 4 files. 3 files are cut-caused (error-code count, gauge golden, structural-suites count), 1 is the known-red agent-register-guards.
Open items: the 5.10 PGLite run (started about 5:00 PM; takes about 1.5 hours).
Wrong-work signs: it found and fixed the driver's parse bug locally (the driver counted bun's end-of-shard recap against a file), which 6b96d8d1 fixed too (see observation 4).

### 6b96d8d1 - runner 2: cuts 9.4 and 8.7 (earlier), 5.1c Rust arm (now 5.10 Rust)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/6b96d8d1-d9f3-4120-a1e9-1990859cebc2
Goal: diagnostic runs of cuts 9.4 and 8.7 (pushed about 11:04 AM and 11:39 AM Dec 6), then the p16 5.1c Rust-arm proof, then 5.10 on the Rust arm.
Branch and head: vorflux/fullunit-9.4 = 46423a0283; vorflux/fullunit-8.7 = e3bd5943cd; vorflux/fullunit-5.1c-p16-rust = cd3e5eb600.
Last report: DONE (5.1c, Rust arm, p16), about 5:00 PM Dec 6: 67716 pass / 8 fail / 337 skip, 7 failing files; 5 cut-caused (cli-reference, classify-tests, gauge golden on both arms; import-path and reads-privacy on the Rust arm only). Earlier READY: 9.4 has 17 failing files (12 cut-caused), 8.7 has 104 (100 cut-caused; in 55 files the part's test copy is older than G's).
Open items: 5.10 Rust-arm run in progress; the privacy-class finding (reads-privacy) is now a trunk must-fix.
Wrong-work signs: none.

### 1419c0a8 - runner 3: cut 5.1c, Postgres arm (plan p16)
Link: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/1419c0a8-ed3d-4d98-8a90-82f030f4f41a
Goal: the E2E lane and unit-lane Postgres arms of cut 5.1c on plan p16 (brief 3:30 PM Dec 6).
Branch and head: no branch pushed yet.
Last report: none. No DONE after about 2.3 hours. The latest check showed a shadow-write-compare failure in the "incremental sync of more than 100 new files" case.
Open items: needs the shadow-write-compare count and any other Postgres reds. It has received three Ember messages; I did not confirm that the p16.2 relay changed its plan.
Wrong-work signs: it is still proving 5.1c on plan p16, and p16.3 will change 5.1c again (observation 6). Likely to produce a result that is stale on arrival, though it is the only Postgres arm for 5.1c.

### p16.2 runners for cuts 5.1f and 5.3 (six sessions)
Started about 4:46-4:50 PM Dec 6 from Ember briefs. Each builds the cut from plan p16.2 (sha1 3c8abc4f71) with driver 4a1f0fe211. None has sent a result yet. All are in a long wait; none is blocked.

| Session | Cut | Arm | State at about 5:55 PM |
|---|---|---|---|
| 2bd4db11 | 5.3 | Postgres | running E2E; counting e2e files |
| 1a8e7cec | 5.1f | Postgres | running; early E2E failures being read (a "boundary: admitted" mismatch) |
| c5288ff4 | 5.3 | Rust | cut and addon built, unit shards running |
| c526ee88 | 5.1f | PGLite | cut and addon built, shards running |
| 2fccf67b | 5.1f | Rust | shards running; checking a doctor golden failure; load average about 7 |
| 6582ea82 | 5.3 | PGLite | shards running; reported an infrastructure issue |

Links:
- 2bd4db11: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/2bd4db11-6277-40b8-8d3a-aa91fd383774
- 1a8e7cec: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/1a8e7cec-bcc6-4bae-ab0d-47e29b0db375
- c5288ff4: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/c5288ff4-09c0-4429-831b-019cdd11f61e
- c526ee88: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/c526ee88-360f-4db5-a4e6-b3672a86d776
- 2fccf67b: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/2fccf67b-73a7-4a83-a8bd-c08e8bb22c93
- 6582ea82: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/6582ea82-97c8-4718-9f19-2e7cb0fcff79

Branch and head: no result branch yet for any of them. Existing result branches from earlier plans: vorflux/fullunit-5.1f = e05474b8d0 (diagnostic run, old plan).
Open decisions: the 5.4-5.10 group was waiting on decision A; Ember answered YES ("write-through.ts stays at 5.6"). Cut 5.10 was given to the older runners (62416c01 on PGLite and 6b96d8d1 on Rust are running it; I did not confirm 1419c0a8).
Wrong-work signs: 6582ea82 recorded that its machine lacked a Rust toolchain, had git 2.43 and had npm-global bun 1.3.14; each new runner repeats the same setup, so six machines paid the same cost. The cuts are split by arm on purpose, so same-cut runs are intended duplicates, not wasted work. p16.3 will change cut 5.1c but not 5.1f or 5.3 text unless the trunk's drift check finds the same three stale texts there; if it does, these six results will go stale too.

## Cross-session observations

1. Misreported merge, not a rule breach. Session 1a0360a1 final DONE: "Ember merged PR 11109 to master at 7:39 PM PST as 1112476aa1". GitHub: merged by GBrain Minder (app/capy-ai), Dec 5 7:39 PM PST. Same check for 11132, 11123, 11107, 11097, 11087, 11064, 10934 and 10954: all Minder. No transcript shows Ember or a worker merging a PR.
2. Two live trunk owners. Session 3cc35a7e brief: "ALL new trunk work comes to you", yet "The old trunk (12270d06) still owns 3 in-flight items". Both can push to the plan or main; the only guard is a note: "Do not push to rust-engine/main while sync 10 is in flight."
3. Idle sessions holding work: 377a0810 (C1 cut local only, idle since 9:05 PM Dec 5), 773eb184 (idle since 2:35 AM Dec 6), 99eb0a35 (idle since 4:10 AM Dec 6). Each ended with "complete_without_response" and waits for the trunk or the guard rows. 724695b1 sits idle between nightly runs.
4. Same driver bug fixed twice. 62416c01 summary: "local fix to the driver awk (stop at bun's 'N tests failed:' recap". 6b96d8d1: "With the driver's parse bug corrected, 9.4 has 17 failing files." The pushed 8.7 and 9.4 summaries show the uncorrected counts (154 and 32 files) next to recap-corrected files.
5. Parity and test-coverage gaps against the bar. 12270d06 DONE Dec 5, 8:05 PM: "5.1a-5.1c and 5.1d-5.1f have no parity tests of their own". 377a0810 (Ember ruling): "PostgreSQL search/query are compared without the `stale` field". 773eb184: "The re-cut turned 8 parity cases red on the Rust arm." All three need an explicit owner ruling in the packet.
6. Stale-on-arrival proof runs. 62416c01 got: "Keep p16 and do not restart." 1419c0a8 is proving 5.1c on p16 while p16.3 (due 7:30 PM) changes 5.1c texts. Result: 5.1c on all arms must be re-proven on p16.3. The p16 5.1c runs did find real reds (3 stale texts, plus a privacy-class Rust finding), so they were not wasted.
7. Privacy-class must-fix is open. Ember ruling to 3cc35a7e: "reads-privacy on Rust is a privacy-class finding: a private-exclusion read returns extra pages." It blocks 5.1c opening under "no open must-fix findings at merge". Evidence: 6b96d8d1 DONE, Rust-arm reads-privacy 1 fail / 80 pass.
8. Missing parity pins on every part tree. 862cc2e9: "176 of the 385 red files failed only because test/engine-parity/rust-tally.tsv is master-only." Without a fix, no part PR can show green parity tests in CI.
9. Parts 7-9 may be stale. 773eb184 and 99eb0a35 built on plan p14 (part 7 at 384aded497) while the plan is now p16.2 and part 6 is being re-cut (beginSnapshotRead moves to 6.5). I did not check whether p16 changes parts 7-9.
10. PR count versus the 8-open cap. 12270d06: "Parts 5-9 now make 12 PRs under the 15K cap, with a longest chain of 8." Only four non-parts Rust-related PRs are open (11153, 11146, 10940, 10712) and no part PR is open; Ember has told sessions to open none until asked. The cap of 8 open Rust PRs needs a staged opening plan. A1 for 5.1a-5.1c is 14,441 of about 15,000.
11. Transcript coverage gap. 026c0a15's transcript ends about Nov 23 although it ran to Dec 3; 12270d06 hit a 95 MB size cap. Late work from these two cannot be fully audited from transcripts alone.
12. Repeated environment trap. 93e5d937: "the sandbox's default Bun was 1.3.14 and the repo needs 1.4.4"; 6582ea82 reported the same bun, git and Rust toolchain gaps. One fix in the runner image would remove it.
13. Wasted CI cycles. 08d417d6: full CI "failed twice on one master test" and merging master twice did not change the cause. Master's leak (a test writing a status file) is the root cause and sits in master, not in the Rust work.
14. No evidence found for: merges to master default-on, a PR over 15K source lines (largest A1 14,441), new shadow-comparator features (the "shadowcap" item is a test fix in part 5), or more than 8 open Rust PRs.
