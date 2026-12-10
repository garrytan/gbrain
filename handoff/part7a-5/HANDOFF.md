# Part 7a handoff 5 (throwaway branch, never merge)

PR: https://github.com/garrytan/gbrain/pull/11384, branch `vorflux/part7a-wip`.
Head at handoff: **68ec373314b84538464520c5ab33153a19e5689d** (pushed, working tree clean).
Rulings in force: EMBER-p7-r8-ci, EMBER-p7-p3, EMBER-p7-capy-mediums (no GitHub replies), and the
Capy LOW 01M9GTR35JPD0KK9BFA5SZMKBY ruling (run `cargo fmt`, fold into the next ff push, add to the
Capy block). Handoff trigger: second compaction after EMBER-p7-p3.

## Layout
- `ship/` — the /ship run dir (`$RUN=/code/.generated_artifacts/part7a-ship-d728b0`): p1–p5, tokens, record.md, started-at.
- `ledgers/` — `~/.gstack/projects/garrytan-gbrain/vorflux-part7a-wip-reviews.jsonl` and `gate-diff`.
- `logs/` — `/var/tmp/p7a/*.txt`.
- `scripts/` — gs.sh, part7a-lane.sh, ov-run*.sh, part7a-p2*.sh, env.sh, fixround-lane.sh, boundaries-doc.patch.

## Commits since handoff 4 (all fast-forward, pushed)
c797a2cc72 held-move deadline; 738106b1cd coverage; 54376a559e OV1/OV2; d27c70c37c typed config lock;
7259cf6ad9 OV6 + Capy1 e2e; 772699d80b Capy2; d07622b7fe OV4 (+ed3087f941 clippy, 973ac31388 fmt);
c096473055 OV5 (+f2e50a6fd9 test probe); b31941775b regen digests/coverage;
**68ec373314** "Rust store split plan: count the four new fact-to-trust import sites" (CI fix, below).

## What happened in this session (since the last summary)
1. **Fix-check reader (pass p5) done.** Token d712dc59-5d0c-4339-8957-4b5f6e19053e, head f2e50a6fd9,
   same voices route, targeted reader only, `instructions` scoped to `git diff b97e56a114 HEAD`
   (Ember's "fix range only" ruling; disclose). Result: `REVIEWED_TREE 8ef75f7eef08…` (= f2e50a6fd9 tree),
   `blocking=0`, `NO FINDINGS`. COLLECT agrees; verify printed
   `TARGETED_RECORD: classes=money,gate,auth status=done findings=0 brief=11e787e14e2e rules=28a7f7bb37a3f1bd read=f2e50a6fd9d0`
   and `VERIFY: dirty briefs=3 outputs=1` (adversarial-native and outside-voice not sent, by ruling).
   Row logged with `--finish` (status clean, commit f2e50a6fd9, dirty=false). No new blocker, so no DECISION.
   Pass p4 (token cb66dd46…) was abandoned when its reader was cancelled; its token was never finished. Disclose.
2. **Capy LOW 01M9GTR35JPD0KK9BFA5SZMKBY is a false positive; no code change.** `cargo fmt --all` on the
   pinned toolchain (cargo 1.100.0, rustfmt 1.11.0, workspace edition 2024) makes no change, and
   `cargo fmt --all --check` is rc 0 at f2e50a6fd9 and at 68ec373314. Edition-2024 version sorting keeps
   `use super::{FACT_ROWS_READ, InsertFactsArgs, source_rows};`; master files use the same order
   (`tests/lifecycle.rs:9 use gbrain_store::{FORMAT_VERSION, OpenOptions, Store};`). Only edition 2021
   would reorder it. The CI "Format" step on f2e50a6fd9 was **skipped**, not failed.
   Capy-block entry: "01M9GTR35JPD0KK9BFA5SZMKBY — no change: rustfmt (edition 2024) is clean; the
   Rust job's actual failure was the store boundary doc totals, fixed in 68ec373314."
   Ember asked for a SHA for this ID; there is none to give. Name 68ec373314 only as the fix for the real
   Rust-job failure.
3. **Real Rust-engine CI failure on f2e50a6fd9 (run 48641647761, job 149492903047):** step "Store
   boundary bypass regression tests", test `review 14: derives design totals from --edges` expected
   8,759 sites, doc said 8,755. Cause: OV4 imports `trust::withdrawals::fact_withdrawal_keys` into
   facts (4 sites, existing allowed pair facts→trust, no new module pair; `check-store-boundaries.mjs`
   passes). Fix 68ec373314 updates `docs/designs/RUST_STORE_CRATE_BOUNDARIES.md` totals
   (8,755→8,759), the allowed-direction row (6,331→6,335) and the facts→trust row (237→241).
   The "+34" items column on that row was not recomputed (same as earlier branch edits). Test: 281 pass.
   build:llms rc 0, no diff.
4. **Fixround lane finished:** 75/75 files rc 0. rust 654 pass/0 fail/5 skip; sql 654/0/5;
   pglite 443/0/29 (`logs/fixround-lane.txt`). Started at b31941775b; later commits are Rust test-only
   and a doc, so the TS results hold. No pooler SQL arm (direct Postgres 5434 only). Disclose.
5. **Slip to disclose:** a mistaken `git checkout b97e56a114 --` put the main checkout on a detached
   HEAD for about 5 seconds (20:39:04–20:39:09 UTC, from .git/logs/HEAD). Restored at once; nothing
   committed there. The reviewer was told and its REVIEWED_TREE matches f2e50a6fd9. The lane file in
   flight then (sql `facts-embedding-refusal-heal-8526`) was re-run: 10 pass, 0 fail
   (`logs/refusal-heal-sql-rerun.txt`).

## Next steps for the successor (in order)
1. `bun run test:stress` on the changed test files, held-move-plan-gst2497 included.
2. Step 14.5 docs audit, then finish /ship with `--lane "part7a=bash /var/tmp/part7a-lane.sh" --lane "full=bun run test"`.
3. SHIP_RECEIPT on the final head: `--review-loop` from `gstack-review-scope summary --since 2026-12-10T16:56:13Z`
   with the p1/p2/p3/p5 ledgers; `--review-targeted`, `--review-exclude df6e93e58d4c219a1234415d193cdf264eab2238c67f1f55d94957323ccbb5a0`,
   `--outside-voice`; Ruled note for OV7/p2#8 (EMBER-p7-capy-0x14); close the budget
   `gstack-ship-budget close --run ship-20261210T185409-a3992e` (lost run ship-20261210T165110-8c97f2).
   Note: p5 row is for f2e50a6fd9; 68ec373314 is doc-only. Decide whether the receipt needs a row at the
   final head and disclose.
4. CI green on the exact head: Rust engine (boundary test, Format, Clippy, unit tests), cargo-lane
   boundary check, verify raw-SQL job, stress, parity-coverage smoke on darwin and linux.
5. Agent-notes PATCH by REST (body source `handoff/part7a-3/scripts/pr11384-body.md.txt` on
   handoff-4 + `<!-- gstack:agent-notes -->`), full map below, Capy block (three IDs), the Rust-arm
   executeRaw limit, the test-only cancel_jobs/CancelOpts uses, strengthened expects, the anchor fix,
   generations.rs note, #9/#10/OV8 notes, the p4 abandonment, the fix-range-only reader, the 5-second
   detached HEAD. Read it back.
6. Reply READY: head, merge-tree vs origin/master c55646b7c3 (merge base db519b4c18), SHIP_RECEIPT,
   map, CI IDs, notes read-back, source size vs master (recompute).
7. Free disk: `rust/target/debug` (about 27 GB in debug/build); remove worktrees `/var/tmp/p7a/wt-fix`,
   `wt-base`, `wt-head`, `wt-d728`.

## Finding → SHA map (cumulative)
| Item | Finding | Commit |
|---|---|---|
| 1–4 | p1 targeted#1, specialist-batched#1, #2, adversarial-native#2 | a4678d6390, 26d918c4d9, 0612247242, d891545a0e |
| 5–14 | p1 OV#1,#2,#4,#5,#6,#7,#8,#11,#12,#13 | 91fe5a32a7, 3aac529894 (+docs 8ca82e15eb), 37bef6875e, 1e0efa665b, fe8eef78f1, 355188a2ec (seam eb812710f0), 5f26d59ab2, b0ea487b4b, 6f3e7b3e02, 29d30d42eb |
| Medium | p1 OV#14 / #15 | af7d672414 / 34673aa117 |
| Capy LOW | 01M9GKF71QCCZZH3E622TQCPXF (0x14 job index) | 0b135c51d6 |
| Capy LOW | 01M9GTR35JPD0KK9BFA5SZMKBY (rustfmt import order) | no change (false positive, fmt clean) |
| CI | coverage lists / request-abort seam | ed9ec8e57d / eb812710f0 |
| p2 | OV#1 / #3 / #4 / #5,#7 / #2,#6 | 28d0f0242e / 604c12ddbd / d2245d93f7 / fe0f5842aa / ea1e501f1d |
| p2 | #8 ruled (EMBER-p7-capy-0x14); #9, #10 notes | — |
| gen | adapter digests | b97e56a114, b31941775b |
| CI r8 | held-move deadline (also p3 specialist#1, adversarial#1, OV#3) / coverage.tsv | c797a2cc72 / 738106b1cd, b31941775b |
| CI r9 | store boundary design totals | 68ec373314 |
| p3 | OV#1, OV#2 | 54376a559e |
| r8 item 1 | raw-SQL limit (typed config lock) | d27c70c37c |
| p3 | OV#6 + Capy medium "Fact embedding backfill skips every candidate" e2e test | 7259cf6ad9 (fix afd497ef49 TS / 557a5f4f74 Rust) |
| Capy medium | "Parity completion checks require backends that were not selected" | 772699d80b |
| p3 | OV#4 single snapshot (+ anchor) | d07622b7fe (+ ed3087f941, 973ac31388) |
| p3 | OV#5 entity-scoped conflict read | c096473055 (+ f2e50a6fd9) |
| p3 | OV#7 / OV#8 | ruled EMBER-p7-capy-0x14 / note |
| p5 | fix-check reader (targeted, fix range) | NO FINDINGS at f2e50a6fd9 |

## Standing gates (unchanged)
No loosened tests, skips, stress exemptions, ratchet raises or dropped parity files. Part 6b members
stay out of the src diff. embedStaleFacts guard stays; sweepStaleRelationships byte-identical to master.
No `.pr-body.md`. `CARGO_PROFILE_DEV_DEBUG=line-tables-only`. Redirect test output to a file first.
