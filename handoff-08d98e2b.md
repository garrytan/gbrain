# Managed Rust work handoff

fx-wt worktree commit: af5f964b4b

## Branches

- A1 Rust: `vorflux/managed-a1-master`, `afef18111944271f02d48889defca9f6852be446`. The accepted cut merged current master without conflict; see the A1-cut section below.
- A2: `vorflux/managed-a2-handoff`, `c473474e7fd842c07998cb36a0298a42a808471b`, pushed.
- Evidence: `vorflux/managed-handoff-evidence`; this file travels with the next evidence commit.
- Fixture worktree: `/var/tmp/m3/fx-wt`, detached at `af5f964b4bea5d2c09d42f42a82a33954c1b222a`.

## Completed this fix round

A2 regression commits: `87b7487cac`, `2ab826b67e`. Main fix: `b116948417`. Nullable-cutoff verification and PG lane follow-up: `ed4145e79c`. Guide: `c473474e7f`.

Full targeted local lane: 68 files, 1,290 passed, 0 failed, 35 skipped.
Full targeted PG lane: 16 files, 383 passed, 0 failed, 0 skipped.
Rust workspace: 3,510 passed, 0 failed, 24 ignored.
Verify: 111 passed, 0 failed, 1 explicit skip (`check:moved-skills`, no destination).
Serial/workflow tests: 31 passed, 0 failed. Addon census passes.
Native journal test: 1 passed; request admitted then cancelled through Rust's public APIs, then copied with its primary page id.
Edges: 35 passed across PGLite, PG, and the restricted-role PG test.
Addon SHA-256: `3e11b3266d3b7db45d5f6b86a1a27d3674705f8d4269c7f200fc645f196366d3`.

Evidence: `a2-evidence/fix-round-2.md`, `a2-evidence/fix-round-2/`, and refreshed `a2-evidence/pr-agent-notes.md`.

A2 is not yet reported READY to the parent. The parent requires a per-finding red/green table with regression commit, fix commit, baseline, green head, and PGLite/PG/Rust result for all MUSTs, SHOULDs and NITs. Current evidence maps the fixes but does not yet have every result cell.
The requested one test/fix commit pair per finding was not met: findings share two regression commits and one main fix commit. Preserve this deviation.
First PG red run was invalid because the restarted container lacked its test database. Corrected run followed database creation.
Initial N4 passed for the wrong reason (unrelated policies hid the graduation row). Corrected test disables unrelated RLS. Baseline fails later at an owner-only sequence operation; fixed code refuses at row security before copying.
The first nullable-cutoff green run failed final identity verification; ed4145e79c fixes it and both engine arms pass.

## Parent's latest order

A1 Rust-half draft is accepted READY-for-cut, not ready to open a PR.
First record the fixture commit in this handoff and the fx45 notes and push.
Before A1 work, check rotation: stop if input approaches 500M or input:output approaches 250:1. Runtime token counters are not exposed in the current tool schemas.
If continuing: merge current origin/master into A1 with plain git merge, never rebase or force. Preserve every master change outside A1 Rust paths. Count source lines (under about 15K, excluding tests/fixtures). Run cheap guards at merge head beside master and all parity lanes, with row-by-row comparison. Run a real /ship receipt pass at final head (at most two rounds), but DO NOT open the PR. Refresh A1 draft and report READY PR-cut; parent starts both model reviews.
A1-cut wins CPU over A2. A2 stays on its current branch; master re-cut comes later by merge.
No PR open/edit, no merge to trunk, no force-push, no rebase, no auto-merge, no Slack, no external review from this session.

## A1 evidence

Draft: `a1m-evidence/pr-body-draft.md`; guard commands/results: `a1m-evidence/guards-compare.md`.
Recorded head/base row comparisons: PGLite 1,157 + 2,059; PGLite/Rust parity 609; PG 3,245; PG/Rust parity 610. Rows match exit/pass/fail/skip.
The current session verified the recorded comparison and reran serial manifest (11/0), not the inherited full suites or guards.
Bytecode parity is flaky (118 head passes vs 117 baseline).
Identity is qualified, not byte-identical to c1243c6e63. One embed-backfill path is absent on both trees, not equal file bytes.
No live N3/N4/C9/C11 hit on the Rust-only A1 head. The TypeScript half is absent there.
Parent accepted these named losses. After merging master, rerun the checks as ordered; do not carry old results forward as fresh.

## Machine and ongoing builds

Worktrees: `/var/tmp/m3/a2`, `/var/tmp/m3/a1m`, `/var/tmp/m3/fx-wt`, `/var/tmp/m3/evidence`.
Red worktree removed after byte-comparing its modified edge file to the committed A2 file; its final diff is saved in /var/tmp/m3/r2/red-worktree-final.patch.
No test or verify job remains except the x45 fixture builds.
Fixture background job `394881e4`, no timeout. At last checkpoint: PGLite 57k/270k, PG 42k/270k; retries 0.
Logs: `/var/tmp/m3/fx45/build-x45.log`, `build-pg-x45.log`; completion files `builds.rc`, `builds.done`.
Both stores use distinct data directories. PG test port 55432; fixture PG 55433.
Test environment file: `/var/tmp/m3/r2/env.sh`. It sets addon paths, CARGO_TARGET_DIR for A2, and CARGO_PROFILE_TEST_DEBUG=0. Give A1 its own target directory.
A2 validation files: `/var/tmp/m3/r2/`. Do not use /tmp. Disk was 29% used.

## Remaining dates and reports

A1 PR-cut supersedes the accepted draft-only delivery; due Wednesday Dec 9, 6 PM PST.
A2 READY-for-trunk due Monday Dec 14, 6 PM PST.
45x note due Friday Dec 11, 6 PM PST: finish fixtures, then swap/census/digest benchmark at 4 KiB and 1 MiB.
Parent receives only READY, BLOCKED, DECISION or DONE. Lead with TL;DR and 'We learned X. You should do X.' Link last. Do not send routine progress.

## A1-cut now started

Master at merge: `fddd14b0d38d6fdec191ffafe1d8370eac18ce34`.
Merge commit: `a02bef0dba45db4895ac6b22dd96799f487bec43`, on `vorflux/managed-a1-master` in `/var/tmp/m3/a1m`.
Master is an ancestor. All changed paths versus master fall within the original A1 Rust/doc/test/changelog allowlist; no unexpected path differs.
Conservative source size: 2,963 added Rust lines excluding standalone tests but INCLUDING inline tests, comments and blanks. Full diff 264,312 bytes.
A1 addon build job `b08ab6f1` runs with A1's own target directory. Typecheck and plain push job `aa5ae568` runs.
Next: cheap guards beside master, all four parity lanes at merged head, real ship receipt with no PR, refreshed draft. No readiness claim for the merged head yet.

A1 merge is pushed. Addon rebuilt successfully, SHA-256 `d807da7944f6284eaee9ef11449d80fa58f660d13c91322e0df6564a1a9bb40a`.
All 118 guard commands pass at merged A1 and pinned master (236 executions); table in a1m-evidence/pr-cut/guards-compare.md. These run under Bun 1.4.5 and Node 24.23.0, before ship installed pinned Bun 1.4.4 and Node 24.18.0.
Fresh parity job `de6bf4b7` runs all lanes with pinned runtimes; its PG lanes run sequentially to avoid shared-database collisions.
Fresh Rust tests job `e2278bb5` runs in the A1 target directory.
Real ship preflight and audit ran. Ship run `managed-a1-cut-08d98e2b`; budget run `ship-20261208T122549-d496f8`, estimate meter, not host token evidence.
Ship manifest requires four blocking readers. No reader started because the parent's no-review boundary conflicts with the receipt request. DECISION sent to parent, message 10597727: permit only ship-required readers (recommended), or parent owns the receipt.
Ship install and launch details are in /var/tmp/m3/a1-cut/gstack-install.txt. Source the exact GSTACK_LAUNCH_FILE it names.
