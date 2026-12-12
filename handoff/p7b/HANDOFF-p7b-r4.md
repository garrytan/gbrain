# Part 7b handoff r4 (draft kept current; publish to handoff/p7b/ on origin/vorflux/part7b-handoff-r2 at the 4th compaction)

TL;DR: Master ffab42f2bb is merged into vorflux/part7b (f5b756aebb) and a release note is committed and pushed (982bea5062). Two reviews of 9f7deeca95 (neon: 11 must-fix, carbon: 9 must-fix, mostly overlapping) are being fixed on two worker branches. The PR is HELD until those fixes are pushed.

## Heads
| Ref | SHA | State |
|---|---|---|
| previous origin/vorflux/part7b | 9f7deeca95 | last READY; reviewed by both reviews |
| origin/vorflux/part7b | 982bea5062 | = f5b756aebb (merge of master ffab42f2bb) + changelog.d/vorflux-part7b.md |
| vorflux/part7b-neon-a | worktree /code/p7b/na, DB p7b_na, target /var/tmp/p7b/target-na | subagent task p7b-neon-a |
| vorflux/part7b-neon-b | worktree /code/p7b/nb, DB p7b_nb, target /var/tmp/p7b/target-nb | subagent task p7b-neon-b |

## Gates at f5b756aebb (merge head)
- check:regen-all 0 (26 fresh); verify 111/0/1 skip (first run typecheck timeout under load; typecheck alone 0, rerun green); master-preserved 0/12; coverage.test.ts 11/0; shadow-adapter-identity + shadow-addon-file-identity 43/0; boundary test 281/0 (doc recomputed: 8,855 sites, Allowed 385|6,385, 1 Appendix row changed).
- Fresh addon /var/tmp/p7b/addons/merged-f5b756a.node: 19-file parity PGLite/PG/Rust all green, same per-file counts as 9f7deeca95 (237/237/236+1 pinned); test/rust-engine-store.test.ts 21/0.
- Cargo gate (job 295fa57c, target /var/tmp/p7b/target-gate): fmt 0, clippy 0, cargo test --locked pass=3606 fail=0 ignored=24, boundaries ok (554 files, 8855 cross-domain imports). target-gate deleted.
- Source lines vs master unchanged: +6218 -1942; inherited 1b801f80ef +207 -9, a9042194ab +16 -2; generated +45 -5; tests +15163 -214.

## Review fix assignment
- Briefs: /var/tmp/p7b/briefs/worker-a.md, worker-b.md, common.md, carbon-additions.md. Neon report: /var/tmp/p7b/scratch/neon-report.md (from session 27288074 DONE message).
- A: neon 1, 2, 6, 7, 10; should 14, 16; carbon C7a, C7b, C8, refuted-pg_int parity spellings, C12; note C13.
- B: neon 3, 4, 5, 8, 9, 11; should 12, 13 (now must via C6-extra), 15; carbon C3, C6-extra, C9.2, C11; note C14.
- Notes to list in READY: neon 17-20, carbon C13, C14.

## After workers finish
1. In /code/p7b/main: `git merge --no-ff vorflux/part7b-neon-a`, then neon-b. Generated conflicts (coverage.tsv, adapter digests): checkout --ours then regenerate (`bun test/engine-parity/coverage.ts --write`, `bun run regen:all`).
2. Plain-merge current origin/master; regenerate coverage.tsv; recompute RUST_STORE_CRATE_BOUNDARIES.md from `node rust/scripts/check-store-boundaries.mjs --edges` if the boundary test fails (script pattern: /var/tmp/p7b/scratch/docrows.py with H/rows; see this session).
3. Full gates at the final head: verify, typecheck, coverage.test.ts, master-preserved, cargo fmt/clippy/workspace (own target dir, delete after), boundaries + boundary test, fresh-build 3-arm parity (/var/tmp/p7b/scratch/parity-g5.sh pattern, fresh DB).
4. Push (plain). Send READY with fix SHAs and red/green/revert-red counts. Then a review delta pair runs; PR opens only after that is cleared by the coordinator.

## PR (when allowed)
- Approvals form (replaces the earlier dated line): row `Rust engine part PRs at about 15K source lines, parity-gated, byte-identical output, reviewer-merged | "Do it" (Dec 2) | Owner go-ahead | The Rust engine plan of record (internal/docs/designs/RUST_ENGINE.md)`; line `Owner go-ahead, Dec 7 2026: each part lands after a Gemini carbon and neon review and no open must-fix finding`; line `Owner go-ahead, Dec 9 2026: full PR CI on the exact head replaces the full local test run`.
- Body: <=3 lines before fold, What changed / Why / Blast radius, source-line count (inherited separate), D1 table, collapsed Agent notes (remember-1, F07 limits, F11/F12/F15/F16, review fixes, receipt). Opened through the sandbox's GitHub login; GitHub shows the repository owner's account as author. Label rust-engine. Non-draft. Template: part 7a PR 11384 body (/var/tmp/p7b/scratch/pr11384.md).
- /ship on the final pushed head; diff 4.4 MB with shared TS -> per-area receipts plus a final check. No full-ci ask to the merge bot. Never merge.
