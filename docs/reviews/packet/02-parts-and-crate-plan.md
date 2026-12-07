# 02. Parts plan and crate plan

Part of the cross-model review packet. Companion file: `01-plan-of-record.md`.

## 0. Sources and conventions

| Name | SHA | What I read there |
|---|---|---|
| master | `f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088` | [RUST_STORE_CRATE_BOUNDARIES.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md), the boundary check, the store-boundary test, the Rust CI workflow |
| rust-engine/main ("main") | `c75cce9076c3f7904c038c7b87e30f9d8023a921` | Same check files (identical to master), workflow differences |
| rust-engine/parts-manifest | `ef590240a55d8abcdb16f7232a79f8d053306472` | [README](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-cutter/README.md), [cut-plan.json](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-cutter/cut-plan.json), [manifest](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md) (4,678 lines) |

- "As I read it" marks my inference. "A1" is the manifest's source-line measure: lines added in non-test source files under `src/`, `rust/`, `scripts/` and `admin/` (test folders, `.md` and `*.generated.ts` excluded). The cap is about 15K A1 per PR. The owner gave the go-ahead for the 15K cap at 6:36 PM PST Sat Dec 5 ([manifest section 0, line 7](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L7)).
- Ember is the Rust-engine bot; the manifest cites Ember's rulings. GBrain Minder is the landing bot; the manifest says it decides how each PR merges.
- I ran the boundary check myself on exported copies of both trees (section 6). I did not run the cutter.

## 1. What the parts plan is

As I read it: the Rust engine was built on one long-lived integration branch (main). The parts plan cuts the difference between master and main into small, reviewable PRs for "parts 5 to 9" and lands them on master in order. The manifest says all figures are measured on `b8820dcf10` (merged head, "sync 8"), "none re-measured on c75cce9076" (sync 9) ([manifest section 1, line 137](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L137)).

Facts from cut-plan.json (I parsed the file):

| Key | Content |
|---|---|
| `files` | 3,367 paths, each mapped to one cut |
| `hubs` | 378 hub files, with 29,838 unit-to-cut entries (files cut by unit or by test case, not whole) |
| `masterOnly` | 40 paths that stay as master has them |
| `overrides` | 13 paths with replacement texts |
| `prs` | 47 ordered cut ids |
| `master` / `merged` | `e5bdba554e633c1412118a60ae6ca473e8baa35b` / `b8820dcf10524cd0e27a5f38de3e4b07009617f4` |

Mix of the 3,367 files, by top folder: `src/core` 1,246, `test/engine-parity` 482, `src/commands` 226, `changelog.d` 219, `rust/crates` only 33 (27 in `gbrain-store`). As I read it, most of the Rust store is already on master (538 `.rs` files in `gbrain-store` at master versus 539 on main) and the parts mainly carry the TypeScript side: members, callers, tests.

## 2. How cutting works

Source: [README.md](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-cutter/README.md) (plan p16.2).

1. **Plan.** `cut-plan.json` is plan p16.2 (sha1 starts `3c8abc4f71`). It is plan p16 (`fa62a8ed7d`) plus override texts of `src/core/persistence/bounded-reads.ts` at cuts 5.1c, 5.1e, 5.1g, 5.1h, 5.4, 5.8, 5.10 and 6.5. The generator scripts `generator/p16_1.py` then `generator/p16_2.py` apply those overrides. `generator/p16.py` rebuilds the plan from plan p15 plus the moves in `moves-p16.tsv`.
2. **Cutter.** [`cut.ts`](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-cutter/cut.ts) (`bun docs/handoff/parts-cutter/cut.ts <id> --out <dir>`) writes one cut's tree into a new detached worktree at the plan's master SHA. Merged head and master are looked up by SHA; it refuses to run if the merge of the two inputs does not give the expected tree.
3. **Blob check.** Every file the cut copies whole must hash to the same blob as its source commit. Rebuilt hub files differ on purpose and are only counted. A mismatch exits 3.
4. **Bounded-list check** ([`boundedlist.ts`](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-cutter/boundedlist.ts), [test](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-cutter/boundedlist.test.ts), [`bounded-allow.tsv`](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-cutter/bounded-allow.tsv)). A cut fails when its own `src` code calls an engine member that the merged head's `bounded-reads.ts` lists in a bounded set (`TYPED_PREPARATION_READS`, `VIEW_BOUND_STORES`) while the cut's own copy does not list it. Run it alone with `cut.ts <id|all> --bounded-check`. Every `--out` run also runs it after the blob check. It exits 6 on findings, and `CUT_BOUNDED_CHECK=0` skips it. `bounded-allow.tsv` accepts a finding where the merged PR's end cut lists the name.
5. **Overrides.** `overrides.tsv` plus `overrides/<cut>/<path>.blob`. For one path the latest text at or before the cut wins, and a `null` entry ends the override.
6. **Authored text.** `authored/` holds text written for the plan, not copied from the merged head. Each PR body flags it.
7. **Generator directory.** [`generator/`](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-cutter/generator/p16.py) has about 40 scripts (`p16*.py`, `guards.ts`, `latemember.ts`, `uncalled.ts`, `proofrun.sh`, and more). Per-PR guard rows for registries (`rust-tally.tsv`, `collate-rust-stops.md`, `coverage.tsv`, `postgres-unit-arms.txt`) come from `guards.ts`; those registries are `masterOnly` in the plan.

Proof for the first PR (5.1a-5.1c): cut 5.1c alone is the proof point and must pass on three arms: PGLite (64 shards), Rust (`GBRAIN_TEST_RUST_ARM=1`, addon built from the cut) and Postgres (E2E 8 shards plus unit arms). It uses the `vorflux/fullunit-driver` branch, needs a Rust toolchain and git 2.51 or newer, and `FU_P=6` needs about 60 GB of memory. At 5.1a, 36 of the 71 proof files fail, and 5.1b's tree equals 5.1a's. As I read it, that means two of the three commits in the first PR are red by design and a bisect can stop on one; the README says the PR body must say so.

Known red, not caused by the cut (README): `test/agent-register-guards.test.ts`; the doctor goldens (TMPDIR must be `/tmp`); `test/effect-git-secret-gate.test.ts` and `test/sync-partial-clone-2331.test.ts` (git older than 2.51); `test/setup-codex-bare-path.test.ts`; `test/skill-resolver-module-graph.test.ts` (open on master and head); `test/openclaw-skill-plugin.test.ts` (master times out, rc 143); `test/scripts/rust-engine-addon-shards-workflow.test.ts`; and a timing flake in `test/fix-wave-4-integration.test.ts` case X1 (2 of 6 runs).

## 3. Merged PRs (manifest section 0)

Source: [manifest section 0](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L5). 12 PRs: 3 standalone, 8 part PRs, and C1-proof. The longest chain is 8 PRs, from 5.1a-5.1c to 9.1-9.4, with C1-proof after it. Landing times are the manifest's size-scaled simulation (best / middle / worst / worst+1; PST).

| Merged PR | Member cuts | Depends on | A1 | Tests | Diff | Sliced review | Lands (best / middle / worst / worst+1) |
|---|---|---|---:|---:|---|---|---|
| PR-A | PR-A | - | 0 | 12 | 2 files | no | Mon Dec 7 10:00 / Tue Dec 8 13:00 / Thu Dec 10 18:00 / Fri Dec 11 08:00 |
| PR-B | PR-B | - | 90 | 28 | 3 files | no | Mon Dec 7 13:00 / Tue Dec 8 15:00 / Fri Dec 11 08:00 / Fri Dec 11 12:00 |
| PR-8 | PR-8 | - | 58 | 3 | 4 files | no | Mon Dec 7 15:00 / Tue Dec 8 17:00 / Fri Dec 11 12:00 / Fri Dec 11 15:00 |
| 5.1a-5.1c | 5.1a, 5.1b, 5.1c | - | 14,443 | 347 | 1.8 MB, 207 files | no | Thu Dec 10 08:00 / Fri Dec 11 10:00 / Mon Dec 14 15:00 / Mon Dec 14 18:00 |
| 5.1d-5.1f | 5.1d, 5.1e, 5.1f | 5.1a-5.1c | 14,318 | 758 | 1.8 MB, 207 files | no | Thu Dec 10 10:00 / Fri Dec 11 13:00 / Mon Dec 14 18:00 / Tue Dec 15 08:00 |
| 5.1g-5.3 | 5.1g, 5.1h, 5.1i, 5.2, 5.3 | PR-B, 5.1d-5.1f | 14,324 | 26,002 | 5.1 MB, 631 files | yes | Thu Dec 10 13:00 / Fri Dec 11 15:00 / Tue Dec 15 08:00 / Tue Dec 15 12:00 |
| 5.4-5.10 | 5.4 to 5.10 | 5.1d-5.1f, 5.1g-5.3 | 14,021 | 12,231 | 3.8 MB, 541 files | yes | Thu Dec 10 15:00 / Fri Dec 11 17:00 / Tue Dec 15 12:00 / Tue Dec 15 15:00 |
| 6.1-6.8 | 6.1 to 6.8 | PR-8, 5.4-5.10 | 13,218 | 28,772 | 5.7 MB, 825 files | yes | Thu Dec 10 17:00 / Fri Dec 11 20:00 / Tue Dec 15 15:00 / Tue Dec 15 18:00 |
| 7.1-7.6 | 7.1 to 7.6 | 6.1-6.8 | 4,883 | 20,946 | 3.2 MB, 419 files | yes | Thu Dec 10 20:00 / Sat Dec 12 08:00 / Tue Dec 15 18:00 / Wed Dec 16 08:00 |
| 8.1-8.7 | 8.1 to 8.7 | 6.1-6.8, 7.1-7.6 | 5,602 | 71,546 | 8.3 MB, 856 files | yes | Fri Dec 11 08:00 / Sat Dec 12 10:00 / Wed Dec 16 08:00 / Wed Dec 16 12:00 |
| 9.1-9.4 | 9.1 to 9.4 | 6.1-6.8, 8.1-8.7 | 7,050 | 34,157 | 6.6 MB, 511 files | yes | Fri Dec 11 10:00 / Sat Dec 12 13:00 / Wed Dec 16 12:00 / Wed Dec 16 15:00 |
| C1-proof | C1-proof | 9.4 | 0 | 554 | 1 file | no | Fri Dec 11 13:00 / Sat Dec 12 15:00 / Wed Dec 16 15:00 / Wed Dec 16 18:00 |

- Sum of merged-PR A1: 88,007 (my arithmetic). Section 1 gap A1 is 87,986 over 3,785 paths (1,651 added, 2,122 changed, 12 deleted). Per-cut test lines sum to 195,216.
- "Sliced review" means the diff is over 2 MB, so the PR is reviewed in slices.
- Cap fit: 5.1 has no cut 5.1j, so 5.2 and 5.3 join 5.1g-5.1i (14,552 A1 by the manifest's own count). 5.2 to 5.10 in one PR would be 16,352, over the cap.
- Outside the list and standalone: 11064 (page-twin parity test, open, test only), MF-1, MF-2, and PS (projection status read through a typed member, after 8.1, under 100 lines).
- Shrink-only "UNCALLED" totals per PR: 177, 268, 444, 556, 548, 409, 80, 0. 994 distinct names are UNCALLED on some end cut; 958 have smokes and 36 do not.
- End-cut proof (section 0): tsc 0; cargo check cached; `init --pglite` 0/1/tdz0; `init --rust` rc 2 before 5.1i (accepted by Ember's "ruling A") and 0/1/tdz0 after; own parity tests pass (for example 5.1g-5.3: 0 with 121 pass / 0 fail; all member cuts 1 with 270 pass / 2 fail).

## 4. Every part and cut

Source: [manifest section 2, lines 150-209](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L150). Depends-on is at cut level. Where p16.2 differs by a few lines I give the p16 figure and say so. "Tests" is test-and-fixture lines (not counted in A1).

| Cut | Merged PR | What it carries | Depends on | A1 | Tests | Notes |
|---|---|---|---|---:|---:|---|
| PR-A | PR-A | Backup round-trip test fix (test only) | - | 0 | 12 | |
| PR-B | PR-B | Split macOS Rust addon pool into two parallel cells (CI only) | - | 90 | 28 | Both PR-B and open PR 10940 change `rust-engine.yml`. |
| PR-8 | PR-8 | Doctor search skips purge-marked pages on every engine | - | 58 | 0 | Section 0 shows 3 test lines. |
| 5.1a | 5.1a-5.1c | Persistence: claims, effects, checkpoints and callers (1 of 9) | - | 14,199 | 1,022 | Largest cut. Red alone (36 of 71 proof files fail). |
| 5.1b | 5.1a-5.1c | Shared members and hub entries (2 of 9) | 5.1a | 0 | 0 | Tree equals 5.1a. |
| 5.1c | 5.1a-5.1c | Access, grants, OAuth, secret store, private pages (3 of 9) | 5.1b | 230 (p16.2: 244) | 522 | Only proof point of the first PR. |
| 5.1d | 5.1d-5.1f | Page, list, chunk and segmented-write members (4 of 9) | 5.1c | 7,439 | 113 | |
| 5.1e | 5.1d-5.1f | Page, list, chunk, segmented-write members (5 of 9) | 5.1d | 3,085 | 182 | |
| 5.1f | 5.1d-5.1f | Access, grants, OAuth, secret store (6 of 9) | 5.1e | 3,793 | 271 | |
| 5.1g | 5.1g-5.3 | Access, grants, OAuth, secret store (7 of 9) | 5.1f | 5,555 | 463 | |
| 5.1h | 5.1g-5.3 | Groundwork: schema v350 to v354, store errors, catalog, connect gate (8 of 9) | 5.1g | 4,834 | 499 | |
| 5.1i | 5.1g-5.3 | Same group (9 of 9) | PR-B, 5.1h | 1,563 | 20,441 | Needs PR-B. `init --rust` turns green here. |
| 5.2 | 5.1g-5.3 | Groundwork | 5.1i | 1,004 | 137 | |
| 5.3 | 5.1g-5.3 | Pages group | 5.2 | 1,366 | 3,958 | `chunk-reads.test.ts` has no row in `test/postgres-unit-arms.txt` (open). |
| 5.4 | 5.4-5.10 | Pages group | 5.3 | 2,806 | 1,158 | |
| 5.5 | 5.4-5.10 | Shared members and hub entries | 5.1e | 144 | 15 | Depends only on 5.1e. |
| 5.6 | 5.4-5.10 | Pages group | 5.4, 5.5 | 1,723 | 1,902 | |
| 5.7 | 5.4-5.10 | Access group | 5.6 | 1,380 | 2,751 | |
| 5.8 | 5.4-5.10 | Access group | 5.7 | 2,307 | 3,527 | |
| 5.9 | 5.4-5.10 | Chronicle ledgers, dream cycle, briefs | 5.6 | 1,850 | 125 | Depends only on 5.6. |
| 5.10 | 5.4-5.10 | Chronicle group | 5.7, 5.9 | 3,808 | 2,795 | |
| 6.1 | 6.1-6.8 | Links, mentions, backlinks, timeline reads | 5.10 | 1,987 | 2,407 | |
| 6.2 | 6.1-6.8 | Same | 5.8, 6.1 | 294 | 5,499 | |
| 6.3 | 6.1-6.8 | Job queue, telemetry, notifier, spend log | 6.2 | 1,355 | 1,658 | |
| 6.4 | 6.1-6.8 | Same | 6.3 | 620 | 5,998 | |
| 6.5 | 6.1-6.8 | Persistence group | 6.3 | 782 | 2,312 | |
| 6.6 | 6.1-6.8 | Same | 6.5 | 146 | 22 | Owns the fix if the macOS symlinked-TMPDIR backup failure is confirmed (section 7). |
| 6.7 | 6.1-6.8 | Same | 6.4, 6.5 | 4,205 | 5,615 | Also the one dependency of 7.6 and 9.1. |
| 6.8 | 6.1-6.8 | Doctor checks | PR-8, 6.7 | 3,828 | 3,933 | |
| 7.1 | 7.1-7.6 | Facts, fences, fact embeddings | 6.8 | 899 | 3,642 | |
| 7.2 | 7.1-7.6 | Same | 7.1 | 1,212 | 3,188 | Owns dated-fact reads for slot history. |
| 7.3 | 7.1-7.6 | Page, fact, belief, retention purge | 7.2 | 1,048 | 5,574 | One test case moved to 8.7. |
| 7.4 | 7.1-7.6 | Repair plans and repairs | 7.3 | 765 | 4,960 | |
| 7.5 | 7.1-7.6 | Same | 7.4 | 882 | 2,337 | |
| 7.6 | 7.1-7.6 | Write journal | 6.7 | 77 | 183 | Depends only on 6.7. |
| 8.1 | 8.1-8.7 | Derived generations and rebuilds | 6.6, 7.4 | 607 | 5,403 | |
| 8.2 | 8.1-8.7 | Search, embeddings, slot history, eval harness | 7.5, 8.1 | 1,576 | 9,104 | Two test groups moved to 9.4. |
| 8.3 | 8.1-8.7 | Managed sync, sources, topology | 7.5, 8.1 | 833 | 8,712 | |
| 8.4 | 8.1-8.7 | Same | 8.2, 8.3 | 300 | 7,560 | Section 2 proof column says "not run". |
| 8.5 | 8.1-8.7 | Trust tiers, beliefs, contradictions, decide store, withdrawals | 8.4 | 1,568 | 18,746 | Section 2 proof column says "not run". |
| 8.6 | 8.1-8.7 | Takes reads and take proposals | 8.5 | 533 | 7,291 | Section 2 proof column says "not run". |
| 8.7 | 8.1-8.7 | Shared skills and group publish | 7.6, 8.6 | 185 | 16,264 | |
| 9.1 | 9.1-9.4 | Engine swap and shadow writes | 6.7 | 3,878 | 1,046 | Depends only on 6.7. Needs MF-1 and MF-2 first. Open PR 10712 overlaps. |
| 9.2 | 9.1-9.4 | Same | 8.7, 9.1 | 443 | 7,162 | Needs MF-1 and MF-2 first. Open PRs 10835 and 10840 touch the shadow wrapper it changes. |
| 9.3 | 9.1-9.4 | Rust owner-process IPC, serve, CLI member enforcement | 8.7 | 426 | 14,274 | Section 2 proof column says "not run". |
| 9.4 | 9.1-9.4 | Remaining callers, Rust census, research docs | 9.2, 9.3 | 2,303 | 11,851 | |
| C1-proof | C1-proof | Fresh `gbrain init --rust` proof test and CI step (test and CI only) | 9.4 | 0 | 554 | Its Rust arm passes only on the full chain, not at 5.1i. |

Totals (manifest line 208): 43 part cuts plus PR-A, PR-B, PR-8 and C1-proof make 47 cuts; with 11064, MF-1, MF-2 and PS the plan has 51 PRs. A1 in the 43 part cuts is 87,838 (87,986 with PR-A, PR-B and PR-8). Largest cut: 5.1a at 14,199 ([line 4452](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L4452)).

### 4.1 The four standalone items

| Item | What | State |
|---|---|---|
| 11064 | Page-twin parity test | Open, test only. |
| MF-1 | Vector search memory stays bounded on a long run of equal distances (`vectors.rs:1123`, `:1069-1090`) | New work, "No repro was run for this manifest" ([line 221](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L221)). Must land before 9.1 and 9.2 and before any opt-in swap. Slot: Wed Dec 9 08:00 / Thu Dec 10 08:00 / Sat Dec 12 08:00. |
| MF-2 | Page-body purge stops reading every manifest row once per purge chunk (`purge_sweep.rs:50`, `:58`) | New work, not reproduced. Same landing rule. Slot: Wed Dec 9 10:00 / Thu Dec 10 10:00 / Sat Dec 12 12:00. |
| PS | Projection status through a typed member | After 8.1, under 100 lines. |

## 5. Dependency checks I ran

- I rebuilt the cut graph from the `Depends on` column in section 2. It is acyclic. The depth I get is 33 levels; the manifest says 34 ([line 4452](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L4452)). Difference is likely counting method; I did not chase it.
- The merged graph is a line: 5.1a-5.1c, 5.1d-5.1f, 5.1g-5.3, 5.4-5.10, 6.1-6.8, 7.1-7.6, 8.1-8.7, 9.1-9.4, C1-proof. Merging the cuts removes parallelism the cut graph had.

## 6. Crate boundaries plan

Source: [RUST_STORE_CRATE_BOUNDARIES.md](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md) at master (1,167 lines; identical on main). Status: "plan, not built". The owner approved it Dec 5, 2026. It landed in PR #11123 (commit `0b35666a94`). The physical split waits until `rust-engine/main` is on master. The doc measured main at `d840700ca2` (Dec 5, 2:29 PM PST): `gbrain-store` is 537 files and about 288,000 lines, with 151 top-level modules.

### 6.1 The split

Eight domain crates. `gbrain-store` stays as a thin facade (`Store`, `OpenOptions`, re-exports, `test-probes`) and `gbrain-napi` is its only Rust dependent ([sections 2 and 2.1, lines 24-64](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md#L24)).

| Domain | Crate | Lines | May import |
|---|---|---:|---|
| core | `gbrain-store-core` | 12,188 | nothing |
| pages | `gbrain-store-pages` | 35,755 | core |
| access | `gbrain-store-access` | 27,248 | core, pages |
| links | `gbrain-store-links` | 15,012 | core, pages, access |
| search | `gbrain-store-search` | 33,927 | core, pages, access |
| facts | `gbrain-store-facts` | 61,942 | core, pages, access, links, search |
| sync | `gbrain-store-sync` | 25,440 | core, pages, access, links, search, facts |
| ops | `gbrain-store-ops` | 74,437 | every domain |

The eight domains sum to 285,949 lines (my arithmetic). `ops` is the largest at 74,437, and some modules larger than whole domains are split by submodule.

### 6.2 Dependency map ([section 3, line 65](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md#L65))

Target order: core < pages < access < {links, search} < facts < sync < ops, with `links` and `search` as peers that may not import each other. `gbrain-napi` depends on the facade, which depends on `ops`. The machine-readable map is [`rust/scripts/store-boundaries/domains.tsv`](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/rust/scripts/store-boundaries/domains.tsv) (171 lines; a new top-level module needs a row).

### 6.3 Today's graph is not the target graph

From [section 4, line 86](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md#L86): "every pair of domains imports in both directions". The allowlist records 680 module pairs with 3,356 import sites.

| Kind | Module pairs | Import sites | Where it lands |
|---|---:|---:|---|
| Allowed direction | 380 | 2,266 | A crate dependency, or a dev-dependency |
| Against the order, importer in `core` | 41 | 145 | The facade (wiring) |
| Against the order, types or constants only | 18 | 38 | Type moves down to `core` |
| Against the order, pure Postgres-semantics helpers | 26 | 43 | Helper moves down to `core` |
| Against the order, other functions | 191 | 801 | Facade, or a hook trait in `core` |
| Against the order, tests only | 24 | 63 | The facade crate's tests |

As I read it: 300 of 680 pairs (44 percent) run against the target order, so the domain graph today has cycles at the crate level. A split cannot compile until each one is cut (section 6 of the doc counts the pairs to cut before each step). The doc names four patterns behind most of them ([section 4.1, line 115](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md#L115)): delete cascade (becomes a `PageRemoval` hook trait in `core`), write stamping, privacy reads (move to `access`) and Postgres text helpers (`cli_reads::pg_text` is imported at 94 sites).

What the check cannot see ([section 4.2, line 137](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md#L137)):
- Calls to `Store` methods. 407 `impl Store` blocks in 382 files add about 2,500 methods. A name match finds about 900 cross-domain call sites in 210 module pairs, "many in tests". These have no import line, so the check misses them and the split will show them as compile errors.
- New items imported along a module pair that is already on the allowlist, because the check works on module pairs.
- Macro-generated paths other than `$crate`.

`impl Store` plan ([section 5, line 153](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md#L153)): `core` defines `StoreCore`; each domain turns its `impl Store` blocks into one extension trait implemented for `StoreCore`; the facade's `Store` wraps `StoreCore` and re-exports every trait through `gbrain_store::prelude::*`; methods that cross domains against the order move to the facade.

Split order ([section 6, line 175](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/docs/designs/RUST_STORE_CRATE_BOUNDARIES.md#L175)): starts with the first PR after part 9 lands, expected Dec 11 to Dec 16, 2026. One PR per crate, bottom up: core (cut 50 pairs first), pages (126), access (51), links and search (25 and 15), facts (22), sync (11), ops (0). After step 7 the check retires. This window matches the parts plan's best and worst landing for 9.1-9.4 (Dec 11 and Dec 16).

### 6.4 The CI check

- Script: [`rust/scripts/check-store-boundaries.mjs`](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/rust/scripts/check-store-boundaries.mjs) (636 lines). Plain Node, no Rust toolchain, under a second.
- Inputs: [`domains.tsv`](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/rust/scripts/store-boundaries/domains.tsv) and [`allowlist.tsv`](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/rust/scripts/store-boundaries/allowlist.tsv) (783 lines, 680 pair rows). Fixtures are under [`rust/scripts/store-boundaries/fixtures`](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/rust/scripts/store-boundaries/fixtures/bad-new-use/EXPECTED).
- It reads every `.rs` file of `rust/crates/gbrain-store/src`, blanks comments, strings and char literals, finds each import and its top-level module, maps both ends to domains, and fails on a cross-domain import whose module pair is not in the allowlist, and on a module with no domain row. The failure names the file, line, item and both domains.
- `--self-test` runs the fixtures: `good` must pass and each `bad-*` fixture must fail with exactly the findings in its `EXPECTED` file.
- Wiring: the first step of the `checks` job in [`.github/workflows/rust-engine.yml`](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/.github/workflows/rust-engine.yml#L210) runs `node rust/scripts/check-store-boundaries.mjs --self-test` then the plain check ([lines 210-214](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/.github/workflows/rust-engine.yml#L210)). It is path-filtered with the workflow.
- Test: [`test/rust-engine-store-boundaries.test.ts`](https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/test/rust-engine-store-boundaries.test.ts) (308 lines) runs the same fixtures plus a fail-first case.
- The files are identical at master and main (same line counts at both SHAs). They are absent on the parts-manifest branch, which carries docs only.
- The allowlist is the union of main at `d840700ca2` and master at `29663f434c`, so the PRs that bring main to master pass without edits. It is regenerated with `node rust/scripts/check-store-boundaries.mjs --root <tree> --allowlist`.

What I ran: I exported `rust/crates/gbrain-store/src` and `rust/scripts` from each SHA with `git archive` into a scratch folder (not the checkout) and ran the script.

| Tree | `--self-test` | Check result |
|---|---|---|
| master | all fixtures ok | ok: 538 files, 3,361 cross-domain imports, all on the allowlist |
| main | all fixtures ok | ok: 539 files, 3,365 cross-domain imports, all on the allowlist |

The script counts 3,361 and 3,365 imports; the doc says 3,356. As I read it, that is drift of a few sites since the doc's measurement; the check still passes because it works on pairs.

How the check treats the baseline: it fails on a new pair, but "prints a note, not a failure, for allowlist rows no import uses", so removing an import never fails. "Adding a pair" is a one-line allowlist edit in the same PR. As I read it, the check blocks silent new edges but is not a shrink-only ratchet: nothing forces the 300 back edges down, and a PR can add a back edge by editing the allowlist. The doc relies on review and the design-doc update rule ("add one only with a design doc update", allowlist header), not on CI, for that last step.

## 7. Risks and open issues

### 7.1 Cut over the cap

| Item | Finding |
|---|---|
| Largest cut | 5.1a at 14,199 A1, under 15K. |
| Tightest PR | 5.1a-5.1c at 14,443, so 557 lines of headroom. Section 0 says p16.2 adds 2 to 3 lines to some cuts, and p15's 5.1a was 14,040 of 14,270. Any late member fix to this PR can push it over. |
| Next tightest | 5.1g-5.3 at 14,324 (676 left), 5.1d-5.1f at 14,318, 5.4-5.10 at 14,021. |
| Merging limits | 5.2 to 5.10 would be 16,352 (over). No 5.1j exists to rebalance. |
| Pending additions | Part 7 commits `2ce50e5eb3`, `8e5b6e4db8`, `508c98b100` are pending; the manifest estimates 7.1-7.6 A1 growing from 4,949 to about 5,560 while its table shows 4,883. Still far under the cap. |
| Cap is on A1 only | Test lines are uncapped: 8.1-8.7 carries 71,546 test lines and an 8.3 MB diff. Six of eight part PRs need sliced review. |

### 7.2 Cycles

- Cut graph: acyclic by my check. Merged PR graph: acyclic, but linear.
- Crate plan: the current domain graph has cycles (300 pairs against the order); the plan acknowledges it. Risk is split effort, not hidden cycles. The hook-trait and facade fixes are unproven; nothing is built.
- As I read it, one more risk: the 900 `Store` method call sites the check cannot see are cross-domain dependencies that only compile errors will reveal.

### 7.3 Unnecessary serialization

As I read the dependency columns:
- 5.5 depends only on 5.1e but sits after 5.4 in the merged PR; 5.9 depends only on 5.6; 7.6 depends only on 6.7.
- 9.1 depends only on 6.7, but the merged 9.1-9.4 PR waits for 6.1-6.8 and 8.1-8.7.
- The merged chain is 8 PRs deep and 9 with C1-proof; every PR waits for the previous one to merge. At 3 merges per day and one extra day per PR, the manifest's worst case runs to about Sat Dec 19 (my arithmetic from the table; the manifest's own worst+1 for C1-proof is Wed Dec 16 18:00).
- MF-1 and MF-2 are independent of the chain but gate 9.1 and 9.2 and any swap.
- Review slicing for 6 of the 8 part PRs also serializes reviewers.

### 7.4 Missing or unproven parity tests

- `chunk-reads.test.ts` has no row in `test/postgres-unit-arms.txt`, so "every parity file runs every arm" fails for it. Open at [manifest line 36](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L36); each PR adds its rows by hand.
- Section 2's proof column shows "fail" for 5.1a through 5.1i and "not run" for 8.4, 8.5, 8.6, 9.1, 9.2 and 9.3. Section 0 says every end cut passes. The manifest admits the proof, test-lines, diff, goldens and dates columns are still round p13 figures, not re-measured on p14 to p16 ([line 26](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L26)). Member cuts are only proven through the end cut of each merged PR, not each commit.
- The Rust arm of the purge-redaction privacy test stops on a `raw_sql` refusal on every cut from 5.1a to 7.6 and equals PGLite only at 8.7 and 9.4. As I read it, the privacy parity result arrives in the last two PRs.
- Section 3.5 ([line 246](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L246)): 14 Rust addon test files run in no CI lane (10 need Postgres, 4 are red).
- Part 6 must-check ([line 234](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L234)): `backup-rust-roundtrip` fails 22 of 25 when TMPDIR goes through a symlink (macOS risk). The fix would belong to 6.6.
- Late-member check: 434 findings are on the allow list ([generator/late-member-allow.tsv](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-cutter/generator/late-member-allow.tsv)).
- Not yet in the proof: `bun run verify` on each end cut.

### 7.5 Staleness of the whole plan

- Every figure is for `b8820dcf10`, which the manifest calls `rust-engine/main`, but the pinned main is `c75cce9076` (which merges master `af096d47f4`). Master was `e5bdba554e` at plan time and is now `f7a94e318c`. The tree to cut from is not the one the plan measured.
- Open master PRs overlap ([section 5, line 257](https://github.com/garrytan/gbrain/blob/ef590240a55d8abcdb16f7232a79f8d053306472/docs/handoff/parts-5-9-manifest.md#L257)): 10712 (engine swap run) overlaps main's `src/core/engine-swap/*`, and a decision is needed before 9.1 is cut. 10835 and 10840 touch the shadow wrapper 9.2 changes. 10940 and PR-B both change `rust-engine.yml`.
- Section 2's per-cut file and hub-unit counts drift from cut-plan.json. Example: 5.1a has 161 files in the JSON and 164 in the table. 9.2 has 166 hub units in the JSON and 0 in the table.
- The first PR's red intermediate commits (5.1a, 5.1b) and the README's three-arm proof need a 60 GB machine, so few reviewers can reproduce the proof.

### 7.6 Must-fix items

- MF-1 and MF-2 are named "before any opt-in engine swap" in status.md (see file 01) and have no repro. Both are new work; the manifest says MF-1's first commit is its fail-first test.
- Crate doc and parts plan agree on timing (split after part 9). The boundary check passes on both master and main today (section 6.4).

## 8. Questions for the reviewer

1. Should the plan be re-run against `c75cce9076` before any cut is merged? The manifest says nothing was re-measured there.
2. Can 5.5, 5.9, 7.6 and 9.1 move earlier, or is the merged chain deliberate to keep review in one order?
3. Is 5.1a-5.1c (557 lines of headroom) safe against late members, or should a cut be moved out of it?
4. Should the boundary check become a shrink-only ratchet on pair counts (it counts 680 rows today) before the split starts?
5. Who owns the `Store` method call sites that the check cannot see?
