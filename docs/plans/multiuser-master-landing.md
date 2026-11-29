# Multi-user Rust engine: landing plan for master

Cut against `rust-engine/multiuser` e3f4861b49 (sync 24, pushed 11:08 AM PST Sun Nov 29). Master merge-base 586d1faab8. Trunk base: a local synthetic merge of `rust-engine/main` c98d7f8f80 and master 586d1faab8 (293f87ab28, see Base commits).
This is the recut. The first cut (against 83143fbb16) is in the git history of this file.

## TL;DR

- The branch differs from master in 4,524 files. 3,671 of them (+331,504/-30,543, 29.05 MB of diff) are trunk content: they are byte-identical to the trunk base or to master. They land with the trunk landings (rust-engine/main to master), not with this plan.
- The multi-user work is 853 files. This plan cuts it into 12 parts: 3 Rust parts, 5 TS parts, 2 test parts, one registry/fixture part and one docs/CI part. Each part was applied cumulatively on the trunk base and compiled by itself (`cargo check --locked --tests` for the Rust parts, `tsc --noEmit` for the TS parts). With every part applied, the tree equals the head (apart from the exec bit on two scripts).
- Every part is at most 1.37 MB post-trunk, under the 2 MB single-review limit, so each takes one ship receipt at its final head. There is no file or line cap.
- Since the first cut, the branch merged master 586d1faab8 directly (sync 24), but `rust-engine/main` does not hold that master yet. So this cut uses a synthetic trunk base: `rust-engine/main` merged with master, each conflicting hunk taking main (84 files conflict). That base does not compile by itself, so the first TS part, S0 (230 files, 219 source), holds the `BrainEngine` interface, its member fragments, the PGLite, Postgres and Rust engines, engine SQL and most Rust-engine TS: the files the base needs, plus their imports. S0 carries trunk-sync lines as well as multi-user lines. The TS split after S0 (L0-L3) compiled at the first try.
- No Rust-only part is stable at this head, so part (b) has no receipt yet. `rust-engine/main` has not moved since the sync, so the only cause is open multi-user lanes: R1 and R2 hold files that the L5 swap-fence lanes, the managed-connector lane (row 70a) and the access-lift lane still edit, and R3 holds `rust/README.md` (edited by the L5 lanes) and builds on R1. The Rust parts are the same files as in the first cut and compile on this base.
- When `rust-engine/main` takes this master (sync 23, about 2 PM PST Mon Nov 30), recut against the real synced trunk: S0 should shrink to its multi-user lines, and the trunk-sync lines leave the parts.

## Base commits

| Name | Commit | Use |
|---|---|---|
| Multi-user head | `e3f4861b49` | the recut (sync 24; Rust CLI parity run 46298371328 and self-check run 46298371292 passed on it) |
| Master merge-base | `586d1faab8` (v0.60.786.0, merged by 68f78b123e) | line counts and "bytes vs MB" |
| Trunk base (synthetic) | `293f87ab28` | local commit, not pushed: `git merge-tree --write-tree -X ours c98d7f8f80 586d1faab8` (84 files conflict without `-X ours`; each conflicting hunk takes `rust-engine/main`). Stream split, compile-check base and "post-trunk" numbers |
| Last trunk sync | `c98d7f8f80` (`rust-engine/main` tip; an ancestor of the head) | first parent of the synthetic base |
| Master now | `6eaef00e53` | the per-part count of files master changed after the merge-base |
| PR 10668 | `2af5ef2a25` | landed on master 7:13 AM PST Sun Nov 29; not an ancestor of the head; it reaches the branch through `rust-engine/main` sync 23, about 2 PM PST Mon Nov 30 |
| `rust-engine/main` | `c98d7f8f80` | the per-part count of files the next sync rewrites (0 at this head: main has not moved since the sync) |
| First cut | multi-user 83143fbb16, merge-base 97f2a31250, trunk sync 9063ea55b5 | the previous version of this file |

The synthetic base is not pushed. Rebuild it with `t=$(git merge-tree --write-tree -X ours c98d7f8f80 586d1faab8)` and `git commit-tree "$t" -p c98d7f8f80 -p 586d1faab8 -m syn`; the tree is deterministic, so `git rev-parse "$t"` should equal `cdca61627a`.

The next recut reruns the same scripts against the new head and these bases, so it shows as a diff of this file.

## Method

1. Diff: `git diff --numstat 586d1faab8 e3f4861b49` (master merge-base to head), no rename detection.
2. Stream per file: **trunk** when the head content equals the synthetic trunk base (293f87ab28: `rust-engine/main` plus master 586d1faab8) or master; **multi-user** otherwise. Only multi-user files are cut here.
3. Dependency graph: TS imports at the symbol level (an import of a file new since the sync, or of a name the sync does not export), plus test files that name a changed file by path. The graph is acyclic apart from one 2-file cycle (`src/core/rust-engine/served/session.ts` and `served/session-calls.ts`, kept in one part).
4. Parts: TS files by depth band in that graph; tests after the latest part they need. Then a fix pass: apply the parts cumulatively on a worktree at 293f87ab28, run `tsc`, defer each file that fails to the next part and pull each needed later file forward, until every part compiles. Type-level dependencies (an interface that gains members) are found only by this pass.
5. Line counts per part come from the same numstat. Categories: Rust = `rust/**` source; Rust tests = `rust/**/tests` and `*_tests.rs`; shared TS = `src/**` outside `src/core/rust-engine*`; Rust-engine TS = `src/core/rust-engine*`; tests = `test/**` code; fixtures = `test/fixtures/**` and non-code test data.
6. Bytes = size of `git diff` for the part paths, against the merge-base (MB) and against the synthetic trunk base (post-trunk).

## Landing size

There is no file cap and no line cap on a Rust landing. The maintainer ruled: "Uncap the landing size please" (5:16 AM PST Wed Nov 25, Slack channel C0CJDTJG5PE, thread 13d536a7, message 1795612594.465559). The merge bot confirmed it at about 6:05 AM PST Sun Nov 29.

One limit stays: a single `/ship` review reads at most 2 MB of diff. So:

- A part of 2 MB or less (post-trunk) takes one `SHIP_RECEIPT` at its final head.
- A part over 2 MB that holds shared TS takes one receipt per area, plus a final check on the combined head.
- A Rust-only part over 2 MB takes the sliced review (`SHIP_REVIEW_SLICED`).

Line counts in this plan (for example the 2,681 added shared-TS lines in part S0, post-trunk) are review-size facts, not limits.

## Parts in order

Lines are added lines against the merge-base; the number in brackets is the multi-user delta (added lines against the synthetic trunk base). "Post-trunk bytes" is the diff the reviewer reads once the trunk is on master.

| # | Part | Files (src) | Rust | Rust tests | Shared TS | Rust-engine TS | Tests | Fixtures | Other | Bytes vs MB | Post-trunk bytes | Needs | Status |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 1 | R1: Rust store crate | 124 (93) | 29,006 (16,532) | 14,536 (10,377) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 2.05 MB | 1.37 MB | trunk | late |
| 2 | R2: Rust addon and smoke cases | 26 (24) | 3,420 (2,014) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0.17 MB | 0.11 MB | R1 | late |
| 3 | R3: New Rust test crates and Rust docs | 30 (0) | 0 (0) | 14,126 (14,126) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 1,326 (465) | 0.79 MB | 0.62 MB | R1 | late |
| 4 | S0: TS core: the BrainEngine interface, the three engines, engine SQL, Rust-engine TS, and the head files the synthetic base needs | 230 (219) | 0 (0) | 0 (0) | 20,075 (2,681) | 16,776 (7,387) | 1,688 (152) | 0 (0) | 0 (0) | 4.27 MB | 1.22 MB | trunk | late |
| 5 | L0: TS follow-on 1 (persistence, doctor checks, Rust-engine helpers) | 49 (39) | 0 (0) | 0 (0) | 1,364 (361) | 1,124 (23) | 1,474 (1,458) | 72 (72) | 0 (0) | 0.53 MB | 0.18 MB | S0 | late |
| 6 | L1: TS follow-on 2 | 15 (8) | 0 (0) | 0 (0) | 296 (285) | 324 (34) | 593 (281) | 267 (267) | 0 (0) | 0.15 MB | 0.11 MB | S0, L0 | late |
| 7 | L2: TS follow-on 3 (mostly tests and parity helpers) | 50 (2) | 0 (0) | 0 (0) | 10 (10) | 0 (0) | 12,877 (3,502) | 6,980 (1,784) | 0 (0) | 2.14 MB | 0.59 MB | S0, L0, L1 | late |
| 8 | L3: TS follow-on 4 (persistence, engine swap, CLI entry points) | 91 (69) | 0 (0) | 0 (0) | 3,112 (1,170) | 207 (207) | 5,383 (2,762) | 0 (0) | 0 (0) | 1.15 MB | 0.50 MB | S0, L0, L1, L2 | late |
| 9 | T1: Parity tests (test/engine-parity) | 58 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 13,794 (7,467) | 0 (0) | 0 (0) | 1.05 MB | 0.62 MB | S0, L2, L3 | late |
| 10 | T2: Other tests | 80 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 16,197 (13,961) | 0 (0) | 56 (56) | 1.08 MB | 0.93 MB | S0, L0, L2, L3, T1 | late |
| 11 | X: Residual tests, fixtures and generated registries | 36 (1) | 0 (0) | 0 (0) | 8 (7) | 0 (0) | 942 (412) | 22,526 (467) | 754 (127) | 2.91 MB | 0.61 MB | T2 | late |
| 12 | D: Docs, CI workflows and scripts | 64 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 5,657 (3,566) | 1.92 MB | 0.97 MB | S0, L3, X | late |

### Review size

| Part | Source files | Shared TS added (MB / post-trunk) | Rust-engine lines added (MB / post-trunk) | Diff (MB / post-trunk) | Review |
|---|---:|---:|---:|---:|---|
| R1 | 93 | 0 / 0 | 43,542 / 26,909 | 2.05 MB / 1.37 MB | one receipt |
| R2 | 24 | 0 / 0 | 3,420 / 2,014 | 0.17 MB / 0.11 MB | one receipt |
| R3 | 0 | 0 / 0 | 15,452 / 14,591 | 0.79 MB / 0.62 MB | one receipt |
| S0 | 219 | 20,075 / 2,681 | 16,776 / 7,387 | 4.27 MB / 1.22 MB | one receipt |
| L0 | 39 | 1,364 / 361 | 1,124 / 23 | 0.53 MB / 0.18 MB | one receipt |
| L1 | 8 | 296 / 285 | 324 / 34 | 0.15 MB / 0.11 MB | one receipt |
| L2 | 2 | 10 / 10 | 0 / 0 | 2.14 MB / 0.59 MB | one receipt |
| L3 | 69 | 3,112 / 1,170 | 207 / 207 | 1.15 MB / 0.50 MB | one receipt |
| T1 | 0 | 0 / 0 | 0 / 0 | 1.05 MB / 0.62 MB | one receipt |
| T2 | 0 | 0 / 0 | 0 / 0 | 1.08 MB / 0.93 MB | one receipt |
| X | 1 | 8 / 7 | 0 / 0 | 2.91 MB / 0.61 MB | one receipt |
| D | 0 | 0 / 0 | 0 / 0 | 1.92 MB / 0.97 MB | one receipt |

Against the merge-base, files the multi-user work changed also carry trunk changes, so several parts exceed 2 MB there. Post-trunk, every part is under 2 MB and takes one receipt.

## Part R1: Rust store crate

- Files: 124 (93 source, 35 new against the trunk base). Paths: `rust/crates/gbrain-store/` (124). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): Rust +29,006 (16,532); Rust tests +14,536 (10,377). Total +43,542/-845 (+26,909/-935).
- Diff bytes: 2,054,271 vs merge-base; 1,374,822 post-trunk.
- Needs: the trunk only. Compile check: `cargo check --locked --tests -p gbrain-store` and the same with `--features sim` pass on the trunk base plus R1.
- Default-off proof:
  - `rust/crates/gbrain-store/src/lib.rs:274`: `StoreOpenOptions::default()` has `multiuser: false`.
  - `rust/crates/gbrain-store/src/lib.rs:642-644, 657`: multi-user mode is on only by the open option or the brain config key; the sub-switches are read only when it is on.
  - Test `rust/crates/gbrain-store/src/clock_floor.rs:222` (`with_multi_user_mode_off_the_clock_and_the_records_are_untouched`).
  - Test `rust/crates/gbrain-store/src/persistence/claim_fence_tests.rs:595, 907` (`with_multiuser_off_and_no_fence_the_calls_are_what_they_were_and_write_no_lease_key`).
  - The Rust store is not reached on master unless `engine: rust` is set (`src/core/config.ts:757-759`). With multi-user mode off (the default open option), the in-crate tests above prove the clock, the records and the fence calls are unchanged. Run: `cargo test -p gbrain-store` (and the CI step with `GBRAIN_RUST_CONCURRENT_WRITES=1`).
- Status: **late**: 10 file(s) that active lanes edit: `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 1 file(s) that master changed after the merge-base.
- Content digest at this head: `0c493a93ad65ea53`.

## Part R2: Rust addon and smoke cases

- Files: 26 (24 source, 9 new against the trunk base). Paths: `rust/crates/gbrain-napi/` (24), `rust/smoke/` (2). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): Rust +3,420 (2,014). Total +3,420/-105 (+2,014/-95).
- Diff bytes: 171,478 vs merge-base; 111,834 post-trunk.
- Needs: R1. Compile check: `cargo check --locked --tests --workspace` passes on the trunk base plus R1 and R2.
- Default-off proof:
  - `rust/crates/gbrain-napi/src/store_binding.rs:89-90, 310`: `multiuser: Option<bool>`, `unwrap_or(false)`: an absent option opens the store as before.
  - The addon passes `multiuser` only when the caller sets it; an absent option keeps the old open. The TS caller that sets it (`src/core/rust-engine/store.ts:362`) lands in a later part, so with R2 alone nothing can turn the mode on.
- Status: **late**: 3 file(s) that active lanes edit: `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST).
- Content digest at this head: `30326b037b6389fe`.

## Part R3: New Rust test crates and Rust docs

- Files: 30 (0 source, 18 new against the trunk base). Paths: `rust/crates/gbrain-store/` (16), `rust/docs/store/` (13), `rust/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): Rust tests +14,126 (14,126); docs, CI and scripts +1,326 (465). Total +15,452/-134 (+14,591/-17).
- Diff bytes: 785,641 vs merge-base; 620,730 post-trunk.
- Needs: R1. Compile check: `cargo check --locked --tests --workspace` passes on the trunk base plus R1-R3.
- Default-off proof:
  - Test `rust/crates/gbrain-store/tests/commit_log.rs:512, 1053` (`the_switch_off_leaves_format_and_records_without_any_log_field`).
  - Test `rust/crates/gbrain-store/tests/fences.rs:1365, 1464` (`g6_with_the_mode_off_a_stamp_is_exactly_what_it_was`).
  - Test `rust/crates/gbrain-store/tests/id_reservation.rs:258` (`mode_off_keeps_the_old_numbering`).
  - Test `rust/crates/gbrain-store/tests/implicit_leases.rs:725` (`with_the_switch_off_an_unfenced_call_writes_nothing_under_the_lease_family`).
  - Test `rust/crates/gbrain-store/tests/lease_fences.rs:392` (`lf1_with_the_mode_off_a_notifier_write_does_not_read_the_lease`).
  - Test `rust/crates/gbrain-store/tests/replica_ack.rs:402` (`with_multi_user_mode_off_replica_acks_do_nothing`).
  - Test `rust/crates/gbrain-store/tests/takeover.rs:1171, 1376` (`the_single_writer_store_never_serves_as_primary_and_writes_no_lease`).
  - Test-only and docs. The new crates hold the off-mode tests listed above; they run in `cargo test -p gbrain-store`.
- Status: **late**: 1 file(s) that active lanes edit: `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST).
- Content digest at this head: `4078f898d14c5a8c`.

## Part S0: TS core: the BrainEngine interface, the three engines, engine SQL, Rust-engine TS, and the head files the synthetic base needs

- Files: 230 (219 source, 53 new against the trunk base). Paths: `src/core/rust-engine/` (107), `src/core/engine-sql/` (30), `src/core/persistence/` (29), `src/core/` (13), `test/` (7), `src/core/engine-members/` (6), `src/core/facts/` (6), `src/core/minions/` (5), `src/core/cycle/` (3), `src/core/engine-swap/` (3), `test/engine-parity/` (3), `src/commands/` (2) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +20,075 (2,681); Rust-engine TS +16,776 (7,387); tests +1,688 (152). Total +38,539/-4,722 (+10,220/-1,241).
- Diff bytes: 4,273,361 vs merge-base; 1,216,485 post-trunk.
- Needs: the trunk only. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - `src/core/config.ts:757-759`: engine inference: with no `engine` key the engine is PGLite or Postgres; Rust runs only with an explicit `engine: rust`.
  - `src/core/rust-engine/multiuser-switch.ts:14, 17, 25-27`: the switch: `GBRAIN_RUST_MULTIUSER` (on only when exactly `1`) and config key `engine.rust.multiuser`; default off.
  - `src/core/rust-engine/multiuser-switch.ts:64-66`: each sub-switch needs the store opened multi-user and its own variable set to `1`.
  - `src/core/rust-engine/served/engine.ts:41`: `if (!rustMultiuserFromEnv(env)) return null;`: no served client without the switch.
  - `src/core/rust-engine/store.ts:362`: the store open passes `multiuser: true` only when the switch is on.
  - Not behind the switch. Each S0 file is the head version of a file the synthetic main-plus-master base needs before it compiles; the real trunk sync will supply most of them. Its default-off proof is the same as the shared-TS parts: the goldens and the PGLite and Postgres parity suite pass unchanged. After sync 23 the part is recut and its trunk lines leave it.
- Status: **late**: 23 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 6:50 AM PST), `rust-engine/mu-close-l3` (last commit Fri Nov 27 7:38 PM PST), `rust-engine/mu-connector-admitted-rerun` (last commit Sat Nov 28 8:02 AM PST), `rust-engine/mu-owner-client-gate` (last commit Sun Nov 29 4:33 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 15 file(s) that master changed after the merge-base.
- No file is split (per the ruling "keep L3 whole, no product-code split"). The first cut's L3 is now S0 plus the new L3: the synthetic base pulled the engine core forward, and the rest of the old top layer compiled after it. Review: one `SHIP_RECEIPT` at its final head (1.22 MB post-trunk). Recut after sync 23.
- Content digest at this head: `5dc3804791045366`.

## Part L0: TS follow-on 1 (persistence, doctor checks, Rust-engine helpers)

- Files: 49 (39 source, 12 new against the trunk base). Paths: `src/core/persistence/` (8), `test/` (5), `src/commands/` (4), `src/commands/doctor/` (3), `src/core/rust-engine/` (3), `test/engine-parity/` (3), `src/core/` (2), `src/core/repair/` (2), `src/shadow/` (2), `src/core/access/` (1), `src/core/belief/` (1), `src/core/cli-socket/` (1) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +1,364 (361); Rust-engine TS +1,124 (23); tests +1,474 (1,458); fixtures +72 (72). Total +4,034/-893 (+1,914/-67).
- Diff bytes: 527,428 vs merge-base; 176,405 post-trunk.
- Needs: S0. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - The shared-TS lines in this part (361 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 4 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 6:50 AM PST), `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 1 file(s) that master changed after the merge-base.
- Content digest at this head: `ebb23c2af576d731`.

## Part L1: TS follow-on 2

- Files: 15 (8 source, 4 new against the trunk base). Paths: `test/` (6), `src/core/persistence/` (5), `src/core/rust-engine/` (2), `src/core/ops/` (1), `test/engine-parity/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +296 (285); Rust-engine TS +324 (34); tests +593 (281); fixtures +267 (267). Total +1,480/-123 (+867/-88).
- Diff bytes: 148,219 vs merge-base; 106,890 post-trunk.
- Needs: S0, L0. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - The shared-TS lines in this part (285 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 2 file(s) that active lanes edit: `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST).
- Content digest at this head: `b0ff4fc5bad9d3d9`.

## Part L2: TS follow-on 3 (mostly tests and parity helpers)

- Files: 50 (2 source, 19 new against the trunk base). Paths: `test/` (27), `test/engine-parity/` (9), `test/helpers/` (7), `test/rust-stop-pins/` (2), `src/core/` (1), `src/core/feedback/` (1), `test/e2e/` (1), `test/fixtures/goldens/` (1), `test/fixtures/served-member-lists/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +10 (10); tests +12,877 (3,502); fixtures +6,980 (1,784). Total +19,867/-1,312 (+5,296/-271).
- Diff bytes: 2,143,358 vs merge-base; 591,852 post-trunk.
- Needs: S0, L0, L1. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - The shared-TS lines in this part (10 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 10 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 6:50 AM PST), `rust-engine/mu-close-l3` (last commit Fri Nov 27 7:38 PM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 5 file(s) that master changed after the merge-base.
- Content digest at this head: `ed0c379eb41bc795`.

## Part L3: TS follow-on 4 (persistence, engine swap, CLI entry points)

- Files: 91 (69 source, 16 new against the trunk base). Paths: `src/core/persistence/` (28), `test/` (12), `src/commands/` (6), `src/core/` (6), `src/core/engine-swap/` (6), `test/helpers/` (6), `src/core/facts/` (4), `src/core/rust-engine/` (3), `test/engine-parity/` (3), `src/core/cycle/` (2), `src/core/minions/` (2), `src/core/page-body/` (2) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +3,112 (1,170); Rust-engine TS +207 (207); tests +5,383 (2,762). Total +8,702/-2,060 (+4,139/-382).
- Diff bytes: 1,145,188 vs merge-base; 496,291 post-trunk.
- Needs: S0, L0, L1, L2. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - `src/core/engine-construct.ts:21`: `case 'rust'`: the only path that reaches the Rust engine and the served target.
  - The shared-TS lines in this part (1,170 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 16 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 6:50 AM PST), `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/mu-owner-client-gate` (last commit Sun Nov 29 4:33 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 4 file(s) that master changed after the merge-base.
- Content digest at this head: `5fd5976c38d5342a`.

## Part T1: Parity tests (test/engine-parity)

- Files: 58 (0 source, 38 new against the trunk base). Paths: `test/engine-parity/` (58). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): tests +13,794 (7,467). Total +13,794/-4 (+7,467/-111).
- Diff bytes: 1,049,665 vs merge-base; 618,852 post-trunk.
- Needs: S0, L2, L3. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - Test-only. These are the parity cases; they prove the PGLite and Postgres answers are unchanged and the Rust answers match them.
- Status: **late**: 4 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 6:50 AM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST).
- L3b input: the served remote read proofs (107 unproven reads, 26 new test files under `test/engine-parity/`, branch `rust-engine/mu-served-proofs`) join this part as they merge to the multi-user branch, last files by 6 PM PST Fri Dec 4. Status for those files: late but before the cut. They are test-only and add no default-on gap.
- Content digest at this head: `3351d7f5e4f26ba5`.

## Part T2: Other tests

- Files: 80 (0 source, 63 new against the trunk base). Paths: `test/` (76), `scripts/` (1), `test/helpers/` (1), `test/pathological/` (1), `test/scripts/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): tests +16,197 (13,961); docs, CI and scripts +56 (56). Total +16,253/-54 (+14,017/-43).
- Diff bytes: 1,079,469 vs merge-base; 925,793 post-trunk.
- Needs: S0, L0, L2, L3, T1. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - Test `test/rust-multiuser-switch-callers.test.ts:41-42` (`environment-only reads of the switch appear only in the named files`).
  - Test `test/rust-multiuser-config-route-sites.serial.test.ts` (`every config route site reads the switch through the one helper`).
  - Test `test/rust-multiuser-single-host.test.ts:83` (`a single host with no fence: protected calls are unchanged`).
  - Test `test/rust-engine-construct.test.ts:170-171` (``storeCapabilities({ multiuser: false })` keeps the single-host capability set`).
  - Test-only.
- Status: **late**: 11 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 6:50 AM PST), `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/mu-connector-admitted-rerun` (last commit Sat Nov 28 8:02 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST).
- Content digest at this head: `93072ae026c7eb94`.

## Part X: Residual tests, fixtures and generated registries

- Files: 36 (1 source, 5 new against the trunk base). Paths: `test/fixtures/goldens/` (11), `scripts/` (9), `test/` (9), `test/engine-parity/` (2), `llms-full.txt` (1), `src/core/` (1), `test/fixtures/access-derivation-coverage/` (1), `test/helpers/` (1), `test/scripts/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +8 (7); tests +942 (412); fixtures +22,526 (467); docs, CI and scripts +754 (127). Total +24,230/-3,126 (+1,013/-164).
- Diff bytes: 2,912,021 vs merge-base; 614,801 post-trunk.
- Needs: T2. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - Registries, goldens and fixtures. A golden change here is a recorded behaviour change: each one must name the part whose code changed the output. Registries (module-size limits, serial files, baselines, tallies) are regenerated per part, not hand-split.
- Status: **late**: 8 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 6:50 AM PST), `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/mu-owner-client-gate` (last commit Sun Nov 29 4:33 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 3 file(s) that master changed after the merge-base.
- Content digest at this head: `f7839d45f4b6d9d6`.

## Part D: Docs, CI workflows and scripts

- Files: 64 (0 source, 23 new against the trunk base). Paths: `docs/architecture/key-files/` (19), `changelog.d/` (13), `scripts/` (7), `behavior-changes.d/` (6), `docs/guides/` (5), `.github/workflows/` (3), `docs/designs/` (3), `docs/architecture/` (2), `TODOS.md` (1), `docs/` (1), `docs/contracts/` (1), `docs/designs/rust-engine/` (1) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): docs, CI and scripts +5,657 (3,566). Total +5,657/-456 (+3,566/-1,074).
- Diff bytes: 1,918,994 vs merge-base; 965,095 post-trunk.
- Needs: S0, L3, X. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - Docs, CI and scripts. CI adds the optimistic-store unit step (`GBRAIN_RUST_CONCURRENT_WRITES=1 cargo test -p gbrain-store`), replaces the managed-hold parity step with "Managed mode on a multi-user Rust brain" and adds `.github/workflows/rust-multiuser-selfcheck.yml`. None of these change master behaviour; they add test lanes.
- Status: **late**: 9 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 6:50 AM PST), `rust-engine/mu-close-l3` (last commit Fri Nov 27 7:38 PM PST), `rust-engine/mu-owner-client-gate` (last commit Sun Nov 29 4:33 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 12 file(s) that master changed after the merge-base.
- Content digest at this head: `a9a6ab2c08e4819f`.

## Inputs from other lanes

- **Served remote read proofs (lane L3b).** Of 283 remote reads, 171 are proven byte-for-byte against the in-process answer, 107 are not proven yet, 4 are exclusion candidates (ruled by lane L3, group g1) and 1 is held (`readBeliefCoverageEvents`, waits on L3 g1). The 107 land as 26 new test files by 6 PM PST Fri Dec 4, ranked by privacy and wrong-answer risk: ranks 1-4 (pages policy, sources, access control, persistence journal; 29 reads) Mon Nov 30; ranks 5-10 (pages, raw data, page body, links, files, page versions; 55 total) Tue Dec 1; ranks 11-14 (78 total) Wed Dec 2; ranks 15-21 (101 total) Thu Dec 3; ranks 22-26 (107) noon Fri Dec 4. They ride with part T1.
- **The one condition that changes the cut:** a real difference between a remote and an in-process answer becomes a decision and only that file slips. A slip in ranks 1-10 (privacy) blocks default-on until it is fixed.
- **Guard rows for the 19 typed reads** come from lane L3 (a named list by Tue Dec 1). They are an L3 item, not part of the L3b files.

## Risks

1. **The trunk must land first.** Every part was compiled on top of the synthetic trunk base (`rust-engine/main` merged with master, conflicting hunks taking main). Measured against master, each part also carries the trunk changes in the same files. Until the trunk landings (rust-engine/main to master) merge, no part can be reviewed at the post-trunk size.
2. **The TS parts are type-coupled.** The `BrainEngine` interface and its member fragments gain members that every engine must implement, so they move with the PGLite, Postgres and Rust engines in one part (S0). A later change that adds an interface member reorders the cut.
3. **Shadow adapter version.** Earlier trunk parts each needed a shadow adapter version bump at merge. No bump is planned here; if a part needs one, it takes the highest version on any branch plus one (at least 41).
4. **Registries per part.** Module-size limits, serial files, structural suites, the Postgres unit arms, the SQL and read baselines, the Rust tallies, the coverage table, the export and SQL-text goldens, the served member lists, the CLI flag registry and `llms-full.txt` must be regenerated for each part, or a part fails CI on a row for a file it does not hold. Part X holds what is left.
5. **Each part must pass full CI by itself.** The compile checks above prove types and Rust builds only, not test results.
6. **Late lanes.** Files that active lanes still edit change the part digests. A receipt pinned to a head goes stale when a later Rust part it builds on changes (R2 and R3 build on R1).
7. **Shared code is not behind the switch.** Shared TS in S0 and the L parts runs on master's default engines. Its default-off proof is the golden and parity gates, not a switch.

## (b) Ship receipts for stable Rust-only parts

None at e3f4861b49. No Rust-only part is stable at this head, so `/ship` was not run on any part. The pending trunk sync is no longer a cause (`rust-engine/main` has not moved). The open multi-user lanes are: R1 and R2 hold files that `vorflux/l5-swap-fence-mu`, `vorflux/l5-followups`, `rust-engine/row70a-connectors` and `rust-engine/mu-access-lift` edit; R3 holds `rust/README.md` (edited by both L5 lanes) and its test crates build on R1. Each Rust part gets its receipt at the first head where those lanes have merged or closed and the part digest stops moving.

Dates: the outer date is before Sun Dec 6 PST (the brief says "before Thu Dec 6"; Dec 6 2026 is a Sunday, and the date stands). The working target for the receipts is Thu Dec 3.

## (c) Shared-TS files outside `rust/` and the Rust-engine dirs

Every multi-user file outside `rust/` and `src/core/rust-engine*`, grouped by area. Trunk-content files are not listed: they ride the trunk landings. "MB" is against the master merge-base; "Multiuser" is against the synthetic trunk base.

| Area | Files | MB +/- | Multiuser +/- |
|---|---:|---:|---:|
| CLI | 11 | +285/-345 | +104/-17 |
| MCP | 7 | +118/-88 | +68/-10 |
| Core ops | 188 | +22,317/-6,524 | +3,575/-767 |
| Shadow and engine swap | 16 | +2,145/-103 | +767/-60 |
| Tests | 260 | +82,793/-2,885 | +32,585/-964 |
| CI workflows | 3 | +412/-30 | +135/-4 |
| Docs | 54 | +4,105/-384 | +2,223/-103 |
| Scripts and registries | 18 | +1,950/-1,881 | +1,391/-1,025 |
| **Total** | 557 | +114,125/-12,240 | +40,848/-2,950 |

#### CLI (11 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/commands/auth-rust-server-owner.ts` | +38/-0 | +38/-0 | L3 | access and privacy |
| `src/commands/auth.ts` | +73/-57 | +2/-0 | L3 | access and privacy |
| `src/commands/access-serves.ts` | +17/-16 | +2/-1 | S0 | docs |
| `src/commands/sources.ts` | +60/-88 | +1/-1 | S0 | docs |
| `src/commands/doctor/checks/extraction-sync.ts` | +13/-118 | +1/-0 | S0 | doctor |
| `src/commands/doctor/checks/parked-effects.ts` | +5/-11 | +2/-1 | L0 | doctor |
| `src/commands/doctor/checks/people-promotions.ts` | +4/-0 | +4/-0 | L0 | doctor |
| `src/commands/doctor/wave-checks.ts` | +11/-1 | +11/-1 | L0 | doctor |
| `src/commands/embed.ts` | +7/-5 | +4/-1 | L0 | sync, git and connectors |
| `src/commands/sources-git-gap.ts` | +37/-45 | +19/-8 | L0 | sync, git and connectors |
| `src/commands/sync/operator.ts` | +20/-4 | +20/-4 | L3 | sync, git and connectors |

#### MCP (7 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/commands/serve-http-mcp.ts` | +33/-50 | +6/-4 | L3 | MCP and HTTP |
| `src/commands/serve-http-registration.ts` | +16/-19 | +4/-0 | L0 | MCP and HTTP |
| `src/commands/serve-http.ts` | +4/-2 | +2/-1 | L3 | MCP and HTTP |
| `src/commands/serve.ts` | +6/-0 | +6/-0 | L3 | MCP and HTTP |
| `src/mcp/dispatch.ts` | +6/-1 | +6/-1 | L3 | MCP and HTTP |
| `src/mcp/http-transport.ts` | +23/-16 | +14/-4 | L3 | MCP and HTTP |
| `src/mcp/session-dispatch.ts` | +30/-0 | +30/-0 | L0 | MCP and HTTP |

#### Core ops (188 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/core/access/policy-migrate.ts` | +12/-8 | +3/-1 | L0 | access and privacy |
| `src/core/access/policy.ts` | +52/-89 | +3/-2 | L3 | access and privacy |
| `src/core/consent.ts` | +14/-8 | +14/-8 | L3 | access and privacy |
| `src/core/eligibility/scan.ts` | +25/-45 | +2/-0 | L0 | access and privacy |
| `src/core/member-claim.ts` | +63/-0 | +63/-0 | S0 | access and privacy |
| `src/core/secret-store/store.ts` | +39/-83 | +2/-0 | L0 | access and privacy |
| `src/core/trust/page-handlers.ts` | +5/-5 | +2/-0 | S0 | access and privacy |
| `src/core/write-gate-recheck.ts` | +9/-5 | +9/-5 | L0 | access and privacy |
| `src/core/belief/backfill.ts` | +12/-9 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/belief/projection-point.ts` | +3/-0 | +3/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/belief/purge-mirror.ts` | +50/-27 | +19/-2 | S0 | brain ops (facts, pages, cycle) |
| `src/core/cycle/dream-taint.ts` | +3/-3 | +1/-1 | S0 | brain ops (facts, pages, cycle) |
| `src/core/cycle/extract-atoms-batch-route.ts` | +7/-0 | +7/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/cycle/extract-atoms.ts` | +18/-44 | +3/-1 | S0 | brain ops (facts, pages, cycle) |
| `src/core/cycle/extract-takes.ts` | +44/-24 | +25/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/cycle/phantom-redirect.ts` | +16/-52 | +5/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/cycle/phases/consolidate.ts` | +12/-54 | +6/-10 | S0 | brain ops (facts, pages, cycle) |
| `src/core/facts/backstop.ts` | +17/-4 | +16/-3 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/bulk-days.ts` | +2/-41 | +1/-1 | S0 | brain ops (facts, pages, cycle) |
| `src/core/facts/conversation-memo.ts` | +27/-13 | +12/-2 | S0 | brain ops (facts, pages, cycle) |
| `src/core/facts/conversation-relink-carry.ts` | +5/-12 | +4/-3 | S0 | brain ops (facts, pages, cycle) |
| `src/core/facts/conversation-relink.ts` | +20/-49 | +2/-1 | S0 | brain ops (facts, pages, cycle) |
| `src/core/facts/fence-write.ts` | +7/-12 | +5/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/forget.ts` | +26/-50 | +14/-5 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/proposal-supersede.ts` | +11/-14 | +4/-0 | S0 | brain ops (facts, pages, cycle) |
| `src/core/facts/purge.ts` | +61/-126 | +4/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/facts/unfenced-facts.ts` | +16/-40 | +5/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/withdrawal.ts` | +28/-86 | +4/-0 | S0 | brain ops (facts, pages, cycle) |
| `src/core/mentions/pass.ts` | +43/-138 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/page-body/projection.ts` | +29/-69 | +9/-3 | L3 | brain ops (facts, pages, cycle) |
| `src/core/page-body/rechunk.ts` | +16/-34 | +4/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/page-body/segmented-embedding.ts` | +21/-56 | +6/-3 | L3 | brain ops (facts, pages, cycle) |
| `src/core/page-state/guards.ts` | +4/-0 | +4/-0 | S0 | brain ops (facts, pages, cycle) |
| `src/core/page-state/projections.ts` | +46/-114 | +7/-2 | S0 | brain ops (facts, pages, cycle) |
| `src/core/repair/keep-db-policy.ts` | +1/-0 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/repair/label-write.ts` | +15/-5 | +14/-1 | L3 | brain ops (facts, pages, cycle) |
| `src/core/repair/secret-spans.ts` | +63/-61 | +6/-2 | L0 | brain ops (facts, pages, cycle) |
| `src/core/wakeshift/drain.ts` | +39/-124 | +9/-4 | L3 | brain ops (facts, pages, cycle) |
| `src/core/generations/repair.ts` | +19/-34 | +2/-0 | S0 | docs |
| `src/core/schema-migrations/registry.generated.ts` | +8/-0 | +8/-0 | S0 | docs |
| `src/core/minions/claim-fences.ts` | +72/-0 | +72/-0 | S0 | jobs and leases |
| `src/core/minions/delegated-spend.ts` | +1/-4 | +1/-1 | L0 | jobs and leases |
| `src/core/minions/queue.ts` | +214/-1426 | +33/-22 | S0 | jobs and leases |
| `src/core/minions/spend-authorization.ts` | +15/-11 | +1/-1 | S0 | jobs and leases |
| `src/core/minions/types.ts` | +6/-0 | +6/-0 | S0 | jobs and leases |
| `src/core/minions/watchdog-attribution.ts` | +4/-44 | +2/-1 | S0 | jobs and leases |
| `src/core/minions/worker-fence.ts` | +97/-0 | +97/-0 | L3 | jobs and leases |
| `src/core/minions/worker.ts` | +39/-33 | +10/-2 | L3 | jobs and leases |
| `src/core/page-embedding-lease.ts` | +12/-12 | +7/-3 | L3 | jobs and leases |
| `src/core/agent-markers.ts` | +34/-4 | +34/-4 | L3 | op contract and agent output |
| `src/core/agent-output.ts` | +91/-16 | +85/-16 | S0 | op contract and agent output |
| `src/core/cli-flag-registry.generated.ts` | +8/-8 | +7/-7 | X | op contract and agent output |
| `src/core/error-registry.ts` | +26/-5 | +25/-4 | S0 | op contract and agent output |
| `src/core/operation-load.ts` | +31/-1 | +31/-1 | L3 | op contract and agent output |
| `src/core/ops/loops.ts` | +42/-33 | +3/-2 | L0 | op contract and agent output |
| `src/core/ops/request-tools.ts` | +28/-17 | +20/-3 | S0 | op contract and agent output |
| `src/core/ops/takes.ts` | +10/-24 | +3/-1 | L1 | op contract and agent output |
| `src/core/shell-quote.ts` | +30/-1 | +30/-1 | S0 | op contract and agent output |
| `src/core/verbs.ts` | +3/-1 | +3/-1 | S0 | op contract and agent output |
| `src/core/persistence/activation.ts` | +18/-17 | +1/-1 | S0 | persistence and managed sync |
| `src/core/persistence/atom-maintenance.ts` | +10/-76 | +5/-0 | S0 | persistence and managed sync |
| `src/core/persistence/authority.ts` | +24/-10 | +1/-1 | S0 | persistence and managed sync |
| `src/core/persistence/bounded-reads.ts` | +32/-6 | +6/-0 | L3 | persistence and managed sync |
| `src/core/persistence/concept-rebuild.ts` | +30/-98 | +1/-0 | L3 | persistence and managed sync |
| `src/core/persistence/connector-checkpoint-migration.ts` | +41/-43 | +1/-0 | S0 | persistence and managed sync |
| `src/core/persistence/connector-kind-stop.ts` | +28/-0 | +28/-0 | S0 | persistence and managed sync |
| `src/core/persistence/connector-state.ts` | +11/-24 | +5/-9 | S0 | persistence and managed sync |
| `src/core/persistence/connector-sync.ts` | +75/-75 | +45/-49 | S0 | persistence and managed sync |
| `src/core/persistence/consumer-election.ts` | +43/-5 | +40/-2 | S0 | persistence and managed sync |
| `src/core/persistence/consumer-heartbeat.ts` | +23/-37 | +2/-1 | S0 | persistence and managed sync |
| `src/core/persistence/consumer.ts` | +73/-79 | +9/-2 | S0 | persistence and managed sync |
| `src/core/persistence/coordinator.ts` | +75/-32 | +22/-5 | S0 | persistence and managed sync |
| `src/core/persistence/deactivation.ts` | +27/-46 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/diagnostics.ts` | +12/-35 | +8/-0 | S0 | persistence and managed sync |
| `src/core/persistence/effect-facts.ts` | +14/-22 | +2/-1 | S0 | persistence and managed sync |
| `src/core/persistence/effect-git.ts` | +133/-48 | +133/-48 | L1 | persistence and managed sync |
| `src/core/persistence/effect-journal.ts` | +57/-90 | +26/-13 | L3 | persistence and managed sync |
| `src/core/persistence/effect-links.ts` | +14/-12 | +12/-8 | L3 | persistence and managed sync |
| `src/core/persistence/effect-model.ts` | +6/-1 | +6/-1 | L3 | persistence and managed sync |
| `src/core/persistence/effect-retry.ts` | +10/-14 | +3/-2 | L0 | persistence and managed sync |
| `src/core/persistence/effect-settle.ts` | +10/-5 | +10/-5 | L1 | persistence and managed sync |
| `src/core/persistence/effects.ts` | +49/-44 | +34/-11 | L3 | persistence and managed sync |
| `src/core/persistence/embedding-noop-settle.ts` | +8/-33 | +1/-0 | L0 | persistence and managed sync |
| `src/core/persistence/fact-purge-path-members.ts` | +178/-0 | +1/-0 | L0 | persistence and managed sync |
| `src/core/persistence/fenced-members.ts` | +70/-0 | +70/-0 | S0 | persistence and managed sync |
| `src/core/persistence/file-claims.ts` | +6/-38 | +6/-38 | L3 | persistence and managed sync |
| `src/core/persistence/git-commit-holds.ts` | +129/-0 | +129/-0 | L1 | persistence and managed sync |
| `src/core/persistence/git-conversion.ts` | +6/-2 | +6/-2 | L1 | persistence and managed sync |
| `src/core/persistence/git-diagnostic.ts` | +123/-0 | +123/-0 | L0 | persistence and managed sync |
| `src/core/persistence/git-door.ts` | +2/-2 | +2/-2 | S0 | persistence and managed sync |
| `src/core/persistence/git-push-holds.ts` | +8/-17 | +4/-1 | L1 | persistence and managed sync |
| `src/core/persistence/group-publish.ts` | +72/-58 | +3/-2 | L3 | persistence and managed sync |
| `src/core/persistence/head-blocker.ts` | +23/-50 | +2/-2 | L3 | persistence and managed sync |
| `src/core/persistence/host-fence.ts` | +169/-0 | +169/-0 | S0 | persistence and managed sync |
| `src/core/persistence/host-registration.ts` | +161/-0 | +161/-0 | S0 | persistence and managed sync |
| `src/core/persistence/housekeeping-turn.ts` | +10/-15 | +3/-2 | L3 | persistence and managed sync |
| `src/core/persistence/import-deferral.ts` | +3/-7 | +2/-1 | S0 | persistence and managed sync |
| `src/core/persistence/journal.ts` | +147/-296 | +35/-19 | S0 | persistence and managed sync |
| `src/core/persistence/managed-atom-sql.ts` | +41/-0 | +7/-1 | L0 | persistence and managed sync |
| `src/core/persistence/managed-lock.ts` | +189/-0 | +189/-0 | S0 | persistence and managed sync |
| `src/core/persistence/managed-operations.ts` | +114/-0 | +114/-0 | S0 | persistence and managed sync |
| `src/core/persistence/managed-registration.ts` | +63/-0 | +63/-0 | S0 | persistence and managed sync |
| `src/core/persistence/ownership.ts` | +67/-27 | +17/-11 | S0 | persistence and managed sync |
| `src/core/persistence/page-mutations.ts` | +45/-29 | +7/-2 | L3 | persistence and managed sync |
| `src/core/persistence/page-prepare.ts` | +39/-30 | +26/-21 | S0 | persistence and managed sync |
| `src/core/persistence/page-purge.ts` | +52/-105 | +2/-0 | L0 | persistence and managed sync |
| `src/core/persistence/pre-activation-release.ts` | +9/-13 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/purge-path-members.ts` | +247/-0 | +5/-4 | L3 | persistence and managed sync |
| `src/core/persistence/purge-slug-stores.ts` | +16/-36 | +4/-0 | L0 | persistence and managed sync |
| `src/core/persistence/refresh-run.ts` | +4/-3 | +4/-3 | L3 | persistence and managed sync |
| `src/core/persistence/rows-behind.ts` | +4/-1 | +4/-1 | L0 | persistence and managed sync |
| `src/core/persistence/schema.ts` | +13/-2 | +31/-1 | S0 | persistence and managed sync |
| `src/core/persistence/service.ts` | +33/-6 | +23/-5 | S0 | persistence and managed sync |
| `src/core/persistence/skill-activation.ts` | +48/-10 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/soak-counters.ts` | +19/-13 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/supersession-sql.ts` | +72/-0 | +19/-2 | S0 | persistence and managed sync |
| `src/core/persistence/sync-cursor-key.ts` | +9/-14 | +2/-1 | L3 | persistence and managed sync |
| `src/core/persistence/sync-lease.ts` | +35/-30 | +31/-13 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-apply.ts` | +10/-12 | +6/-6 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-batch.ts` | +17/-10 | +12/-0 | L3 | persistence and managed sync |
| `src/core/persistence/sync-prepare.ts` | +42/-47 | +2/-1 | S0 | persistence and managed sync |
| `src/core/persistence/sync-run.ts` | +37/-31 | +13/-3 | L3 | persistence and managed sync |
| `src/core/persistence/sync-status-sql.ts` | +62/-0 | +4/-2 | S0 | persistence and managed sync |
| `src/core/persistence/sync-status.ts` | +58/-72 | +40/-12 | L3 | persistence and managed sync |
| `src/core/persistence/sync-waivers.ts` | +22/-26 | +7/-1 | L3 | persistence and managed sync |
| `src/core/persistence/topology-clone.ts` | +31/-26 | +3/-2 | L3 | persistence and managed sync |
| `src/core/persistence/topology-locks.ts` | +32/-41 | +8/-5 | L3 | persistence and managed sync |
| `src/core/persistence/transient-retry.ts` | +5/-7 | +2/-1 | L3 | persistence and managed sync |
| `src/core/persistence/worktree-refresh.ts` | +75/-101 | +25/-12 | L3 | persistence and managed sync |
| `src/core/feedback/answer-id.ts` | +2/-0 | +2/-0 | S0 | retrieval |
| `src/core/feedback/rate.ts` | +5/-1 | +5/-1 | L2 | retrieval |
| `src/core/feedback/record.ts` | +119/-26 | +119/-26 | S0 | retrieval |
| `src/core/search/exact-scan.ts` | +22/-9 | +17/-2 | S0 | retrieval |
| `src/core/search/private-visibility.ts` | +52/-26 | +18/-1 | S0 | retrieval |
| `src/core/company-brain/runtime.ts` | +4/-0 | +4/-0 | L0 | shared skills |
| `src/core/shared-skills/membership.ts` | +26/-47 | +5/-5 | L0 | shared skills |
| `src/core/shared-skills/publication.ts` | +94/-29 | +3/-0 | S0 | shared skills |
| `src/core/shared-skills/rust-publication.ts` | +85/-1 | +4/-0 | L3 | shared skills |
| `src/core/config.ts` | +6/-0 | +4/-0 | S0 | storage engines and parity |
| `src/core/db-lock.ts` | +24/-9 | +22/-8 | S0 | storage engines and parity |
| `src/core/engine-capabilities.ts` | +42/-2 | +33/-2 | S0 | storage engines and parity |
| `src/core/engine-construct.ts` | +16/-1 | +5/-0 | L3 | storage engines and parity |
| `src/core/engine-members/commit-log.ts` | +64/-0 | +64/-0 | S0 | storage engines and parity |
| `src/core/engine-members/facts-statements.ts` | +831/-7 | +5/-2 | S0 | storage engines and parity |
| `src/core/engine-members/jobs.ts` | +396/-2 | +17/-16 | S0 | storage engines and parity |
| `src/core/engine-members/persistence.ts` | +580/-8 | +7/-6 | S0 | storage engines and parity |
| `src/core/engine-members/read-statements.ts` | +520/-4 | +7/-0 | S0 | storage engines and parity |
| `src/core/engine-members/segmented-writes.ts` | +55/-0 | +2/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/atom-backlog.ts` | +537/-0 | +145/-90 | S0 | storage engines and parity |
| `src/core/engine-sql/cli-reads-import.ts` | +178/-81 | +18/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/concept-rebuild.ts` | +195/-0 | +1/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/cycle-locks.ts` | +54/-1 | +1/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/doctor-persistence.ts` | +36/-8 | +18/-7 | S0 | storage engines and parity |
| `src/core/engine-sql/doctor-terminal.ts` | +49/-10 | +44/-10 | S0 | storage engines and parity |
| `src/core/engine-sql/dream-cycle.ts` | +398/-0 | +12/-9 | S0 | storage engines and parity |
| `src/core/engine-sql/embedding-install.ts` | +5/-0 | +5/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/facts-conversation.ts` | +380/-0 | +5/-2 | S0 | storage engines and parity |
| `src/core/engine-sql/facts-cycle.ts` | +672/-1 | +9/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/facts-repair.ts` | +659/-0 | +2/-2 | S0 | storage engines and parity |
| `src/core/engine-sql/facts.ts` | +116/-13 | +1/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/file-claims.ts` | +54/-0 | +54/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/git-effects.ts` | +82/-0 | +3/-2 | S0 | storage engines and parity |
| `src/core/engine-sql/group-publish-store.ts` | +211/-0 | +8/-7 | S0 | storage engines and parity |
| `src/core/engine-sql/jobs-wake.ts` | +456/-0 | +3/-2 | S0 | storage engines and parity |
| `src/core/engine-sql/jobs.ts` | +614/-0 | +3/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/lease-token.ts` | +17/-0 | +17/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/managed-connector-statements.ts` | +106/-0 | +106/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/managed-sync-store.ts` | +452/-0 | +12/-3 | S0 | storage engines and parity |
| `src/core/engine-sql/notifier.ts` | +346/-0 | +9/-2 | S0 | storage engines and parity |
| `src/core/engine-sql/page-purge-sweep.ts` | +141/-0 | +11/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/persistence-claims.ts` | +271/-3 | +12/-5 | S0 | storage engines and parity |
| `src/core/engine-sql/persistence-effect-worker.ts` | +159/-2 | +4/-3 | S0 | storage engines and parity |
| `src/core/engine-sql/persistence-housekeeping.ts` | +297/-1 | +6/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/persistence-journal.ts` | +169/-1 | +5/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/publication-journal.ts` | +48/-3 | +4/-3 | S0 | storage engines and parity |
| `src/core/engine-sql/refresh-store.ts` | +224/-0 | +13/-5 | S0 | storage engines and parity |
| `src/core/engine-sql/repair-page-scans.ts` | +261/-0 | +7/-4 | S0 | storage engines and parity |
| `src/core/engine-sql/segmented-writes.ts` | +362/-0 | +7/-0 | S0 | storage engines and parity |
| `src/core/engine.ts` | +1356/-341 | +22/-17 | S0 | storage engines and parity |
| `src/core/pglite-engine.ts` | +2536/-187 | +13/-2 | S0 | storage engines and parity |
| `src/core/postgres-engine.ts` | +2674/-253 | +16/-5 | S0 | storage engines and parity |
| `src/core/types.ts` | +25/-8 | +5/-0 | S0 | storage engines and parity |
| `src/core/cli-socket/identity.ts` | +12/-0 | +12/-0 | L0 | sync, git and connectors |
| `src/core/commit-notifier.ts` | +5/-4 | +5/-4 | L2 | sync, git and connectors |
| `src/core/connectors/item-holds-store.ts` | +39/-39 | +14/-27 | L3 | sync, git and connectors |
| `src/core/github-source.ts` | +5/-12 | +4/-8 | L3 | sync, git and connectors |
| `src/core/lost-commit-file.ts` | +23/-0 | +23/-0 | L0 | sync, git and connectors |
| `src/core/notifier/store.ts` | +39/-177 | +2/-1 | L3 | sync, git and connectors |

#### Shadow and engine swap (16 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/commands/engine-shadow.ts` | +40/-5 | +11/-4 | L0 | engine swap and shadow |
| `src/commands/engine-swap.ts` | +331/-34 | +92/-5 | L3 | engine swap and shadow |
| `src/core/engine-swap/destination.ts` | +160/-0 | +160/-0 | S0 | engine swap and shadow |
| `src/core/engine-swap/failback-read.ts` | +350/-0 | +7/-2 | L0 | engine swap and shadow |
| `src/core/engine-swap/plan.ts` | +124/-17 | +58/-21 | L3 | engine swap and shadow |
| `src/core/engine-swap/probe-token.ts` | +68/-0 | +68/-0 | L3 | engine swap and shadow |
| `src/core/engine-swap/readiness.ts` | +55/-18 | +38/-8 | S0 | engine swap and shadow |
| `src/core/engine-swap/record.ts` | +145/-0 | +2/-2 | L3 | engine swap and shadow |
| `src/core/engine-swap/refusals.ts` | +37/-6 | +13/-6 | S0 | engine swap and shadow |
| `src/core/engine-swap/route.ts` | +122/-0 | +28/-5 | L3 | engine swap and shadow |
| `src/core/engine-swap/run.ts` | +233/-0 | +63/-6 | L3 | engine swap and shadow |
| `src/core/engine-swap/served-probe.ts` | +161/-0 | +161/-0 | L3 | engine swap and shadow |
| `src/shadow/evidence-epoch.ts` | +1/-1 | +1/-1 | L0 | engine swap and shadow |
| `src/shadow/store-identity.ts` | +35/-0 | +35/-0 | L0 | engine swap and shadow |
| `src/shadow/write-capture.ts` | +53/-10 | +23/-0 | S0 | engine swap and shadow |
| `src/shadow/write-map.ts` | +230/-12 | +7/-0 | S0 | engine swap and shadow |

#### Tests (260 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `test/backup-rust-preflight.test.ts` | +1/-1 | +1/-1 | X | Rust engine TS |
| `test/backup-rust-roundtrip.test.ts` | +1/-1 | +1/-1 | L1 | Rust engine TS |
| `test/engine-swap-served-probe.test.ts` | +252/-0 | +252/-0 | T2 | Rust engine TS |
| `test/managed-multiuser-callers.test.ts` | +137/-0 | +137/-0 | T2 | Rust engine TS |
| `test/managed-multiuser-fairness.test.ts` | +113/-0 | +113/-0 | T2 | Rust engine TS |
| `test/rust-access-derivation-coverage.test.ts` | +83/-0 | +83/-0 | X | Rust engine TS |
| `test/rust-access-derive.serial.test.ts` | +496/-0 | +496/-0 | T2 | Rust engine TS |
| `test/rust-access-record.serial.test.ts` | +139/-0 | +139/-0 | T2 | Rust engine TS |
| `test/rust-access-selfcheck-mode.serial.test.ts` | +65/-0 | +65/-0 | T2 | Rust engine TS |
| `test/rust-arm-harness.test.ts` | +264/-2 | +29/-0 | T2 | Rust engine TS |
| `test/rust-cli-parity.serial.test.ts` | +323/-24 | +3/-1 | X | Rust engine TS |
| `test/rust-commit-log-engine.test.ts` | +153/-0 | +153/-0 | T2 | Rust engine TS |
| `test/rust-engine-construct.test.ts` | +74/-9 | +7/-3 | T2 | Rust engine TS |
| `test/rust-engine-lock-owner.serial.test.ts` | +67/-0 | +2/-1 | L2 | Rust engine TS |
| `test/rust-engine-multiuser-transactions.serial.test.ts` | +504/-0 | +504/-0 | T2 | Rust engine TS |
| `test/rust-engine-shadow.serial.test.ts` | +42/-12 | +39/-12 | L0 | Rust engine TS |
| `test/rust-engine-store.test.ts` | +866/-10 | +2/-1 | T2 | Rust engine TS |
| `test/rust-follower-napi.test.ts` | +145/-0 | +145/-0 | X | Rust engine TS |
| `test/rust-managed-claim-fences.test.ts` | +431/-0 | +431/-0 | T2 | Rust engine TS |
| `test/rust-managed-hold.test.ts` | +259/-0 | +44/-16 | S0 | Rust engine TS |
| `test/rust-managed-recovery-hold.test.ts` | +174/-0 | +7/-6 | T2 | Rust engine TS |
| `test/rust-managed-refresh-hold.test.ts` | +174/-0 | +7/-6 | T2 | Rust engine TS |
| `test/rust-mcp-http-transport.serial.test.ts` | +138/-0 | +138/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-cli-processes.test.ts` | +109/-0 | +109/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-commit-log.test.ts` | +82/-0 | +82/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-config-route-sites.serial.test.ts` | +151/-0 | +151/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-cycle-lock-fence.test.ts` | +141/-0 | +141/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-fence-dispatch.test.ts` | +195/-0 | +195/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-fences.test.ts` | +534/-0 | +534/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-hosts.test.ts` | +287/-0 | +287/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-lease-fence-callers-inventory.test.ts` | +178/-0 | +178/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-lease-fences.test.ts` | +256/-0 | +256/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-leases.test.ts` | +144/-0 | +144/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-mode-on.test.ts` | +35/-0 | +35/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-single-host.test.ts` | +117/-0 | +117/-0 | T2 | Rust engine TS |
| `test/rust-multiuser-switch-callers.test.ts` | +65/-0 | +65/-0 | T2 | Rust engine TS |
| `test/rust-owner-admit-job.serial.test.ts` | +82/-0 | +82/-0 | T2 | Rust engine TS |
| `test/rust-owner-clients.test.ts` | +39/-0 | +2/-1 | X | Rust engine TS |
| `test/rust-owner-failover.test.ts` | +286/-0 | +131/-4 | T2 | Rust engine TS |
| `test/rust-owner-handoff.serial.test.ts` | +175/-0 | +175/-0 | T2 | Rust engine TS |
| `test/rust-owner-ipc-frame-access.test.ts` | +72/-0 | +72/-0 | L0 | Rust engine TS |
| `test/rust-owner-ipc-frames.test.ts` | +3/-1 | +3/-1 | T2 | Rust engine TS |
| `test/rust-owner-ipc-limits.test.ts` | +6/-3 | +6/-3 | T2 | Rust engine TS |
| `test/rust-owner-ipc-read-classes.test.ts` | +652/-0 | +96/-14 | T2 | Rust engine TS |
| `test/rust-owner-ipc-remote-check.serial.test.ts` | +230/-0 | +230/-0 | T2 | Rust engine TS |
| `test/rust-owner-ipc-remote-mark-tools.test.ts` | +12/-7 | +4/-2 | L2 | Rust engine TS |
| `test/rust-owner-ipc-remote.test.ts` | +72/-2 | +70/-1 | L2 | Rust engine TS |
| `test/rust-owner-ipc.test.ts` | +503/-61 | +126/-6 | L3 | Rust engine TS |
| `test/rust-owner-whole-ops.serial.test.ts` | +105/-0 | +105/-0 | T2 | Rust engine TS |
| `test/rust-principal-session.serial.test.ts` | +230/-0 | +230/-0 | T2 | Rust engine TS |
| `test/rust-serve-http-config-route.serial.test.ts` | +126/-0 | +126/-0 | T2 | Rust engine TS |
| `test/rust-serve-http.serial.test.ts` | +169/-0 | +169/-0 | T2 | Rust engine TS |
| `test/rust-served-a1-lock.test.ts` | +111/-0 | +111/-0 | L3 | Rust engine TS |
| `test/rust-served-arm-peer.serial.test.ts` | +66/-0 | +66/-0 | T2 | Rust engine TS |
| `test/rust-served-cli.test.ts` | +329/-0 | +329/-0 | L2 | Rust engine TS |
| `test/rust-served-diverged-tail.test.ts` | +127/-0 | +127/-0 | L1 | Rust engine TS |
| `test/rust-served-follower-apply.serial.test.ts` | +173/-0 | +173/-0 | T2 | Rust engine TS |
| `test/rust-served-follower-frames.test.ts` | +244/-0 | +244/-0 | L0 | Rust engine TS |
| `test/rust-served-follower-serve.serial.test.ts` | +172/-0 | +172/-0 | T2 | Rust engine TS |
| `test/rust-served-frame-access-wiring.test.ts` | +52/-0 | +52/-0 | T2 | Rust engine TS |
| `test/rust-served-http-owner-gate.serial.test.ts` | +126/-0 | +126/-0 | T2 | Rust engine TS |
| `test/rust-served-mcp.serial.test.ts` | +118/-0 | +118/-0 | T2 | Rust engine TS |
| `test/rust-served-member-lists.test.ts` | +132/-0 | +132/-0 | L2 | Rust engine TS |
| `test/rust-served-nonowner-claims.serial.test.ts` | +181/-0 | +181/-0 | T2 | Rust engine TS |
| `test/rust-served-owner-expiry.test.ts` | +51/-0 | +51/-0 | L3 | Rust engine TS |
| `test/rust-served-read-position.serial.test.ts` | +103/-0 | +103/-0 | T2 | Rust engine TS |
| `test/rust-served-reconnect.test.ts` | +172/-0 | +172/-0 | T2 | Rust engine TS |
| `test/rust-served-remote-doctor.serial.test.ts` | +301/-0 | +301/-0 | T2 | Rust engine TS |
| `test/rust-served-remote-whole-ops.test.ts` | +143/-0 | +143/-0 | L1 | Rust engine TS |
| `test/rust-served-remote-writes.serial.test.ts` | +573/-0 | +573/-0 | T2 | Rust engine TS |
| `test/rust-served-replica-ack.serial.test.ts` | +262/-0 | +262/-0 | T2 | Rust engine TS |
| `test/rust-served-replica-gate.test.ts` | +200/-0 | +200/-0 | L3 | Rust engine TS |
| `test/rust-served-review.test.ts` | +338/-0 | +338/-0 | T2 | Rust engine TS |
| `test/rust-served-store-returning.serial.test.ts` | +109/-0 | +109/-0 | T2 | Rust engine TS |
| `test/rust-served-tls-framing.test.ts` | +580/-0 | +580/-0 | T2 | Rust engine TS |
| `test/rust-served-txn-fairness.serial.test.ts` | +115/-0 | +115/-0 | T2 | Rust engine TS |
| `test/rust-served-txn-no-switch.serial.test.ts` | +137/-0 | +137/-0 | T2 | Rust engine TS |
| `test/rust-served-txn-retry.test.ts` | +185/-0 | +185/-0 | T2 | Rust engine TS |
| `test/rust-served-wire.test.ts` | +395/-0 | +395/-0 | T2 | Rust engine TS |
| `test/rust-session-owner-reads.serial.test.ts` | +222/-0 | +222/-0 | T2 | Rust engine TS |
| `test/rust-store-read-lane.test.ts` | +173/-0 | +173/-0 | T2 | Rust engine TS |
| `test/trust-write-gate-drift.test.ts` | +2/-23 | +1/-0 | L1 | Rust engine TS |
| `test/fixtures/served-member-lists/a1-arg-guards.tsv` | +72/-0 | +72/-0 | L0 | Rust engine TS (served lists) |
| `test/fixtures/served-member-lists/local-only.tsv` | +1480/-0 | +1480/-0 | L2 | Rust engine TS (served lists) |
| `test/rust-stop-pins/l3-served-denies.tsv` | +4/-0 | +4/-0 | L2 | Rust engine TS (served lists) |
| `test/rust-stop-pins/l3-served-doctor.tsv` | +1/-0 | +1/-0 | L2 | Rust engine TS (served lists) |
| `test/engine-sql-guest-delete-row.test.ts` | +107/-0 | +107/-0 | L3 | access and privacy |
| `test/fixtures/access-derivation-coverage/bad.ts` | +13/-0 | +13/-0 | X | access and privacy |
| `test/e2e/shadow-seed.test.ts` | +11/-1 | +4/-0 | S0 | engine swap and shadow |
| `test/engine-swap-cli.test.ts` | +50/-12 | +12/-7 | S0 | engine swap and shadow |
| `test/engine-swap-multi-host.test.ts` | +533/-0 | +533/-0 | T2 | engine swap and shadow |
| `test/engine-swap-policy-dec3.test.ts` | +117/-0 | +5/-3 | L2 | engine swap and shadow |
| `test/engine-swap-readiness.test.ts` | +10/-1 | +1/-1 | L2 | engine swap and shadow |
| `test/engine-swap-run.serial.test.ts` | +392/-0 | +169/-0 | L3 | engine swap and shadow |
| `test/engine-swap-two-host-pg.serial.test.ts` | +324/-0 | +324/-0 | T2 | engine swap and shadow |
| `test/engine-swap-two-host.test.ts` | +78/-0 | +78/-0 | T2 | engine swap and shadow |
| `test/engine-swap-write-bar.test.ts` | +204/-0 | +24/-1 | L3 | engine swap and shadow |
| `test/shadow-bench.test.ts` | +3/-1 | +1/-1 | L2 | engine swap and shadow |
| `test/shadow-evidence.test.ts` | +1/-1 | +1/-1 | L2 | engine swap and shadow |
| `test/shadow-follow-producer.test.ts` | +38/-3 | +22/-4 | S0 | engine swap and shadow |
| `test/shadow-follow-seal.test.ts` | +1/-1 | +1/-1 | S0 | engine swap and shadow |
| `test/shadow-follow-units.test.ts` | +4/-3 | +2/-2 | S0 | engine swap and shadow |
| `test/fixtures/goldens/doctor/content-pglite-json.json` | +38/-20 | +16/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/hot-checks-pglite-json.json` | +76/-40 | +32/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/hot-checks-postgres-json.json` | +84/-32 | +32/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/json-pglite-degraded.json` | +18/-0 | +16/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/json-pglite-fresh.json` | +38/-20 | +16/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/json-postgres-fresh.json` | +42/-16 | +16/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/exports/error-codes.json` | +6/-0 | +6/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/exports/runtime.json` | +4068/-2 | +14/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/exports/types.json` | +8262/-123 | +122/-78 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/migrations/records.json` | +139/-27 | +95/-5 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/rls-scope-inventory.json` | +8620/-972 | +7/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/sql-text/_classification.json` | +2263/-133 | +11/-2 | L2 | golden owners (export and SQL text pins) |
| `test/multi-writer-c18-claims.test.ts` | +97/-0 | +97/-0 | L2 | jobs and leases |
| `test/pathological/g2-fence-generations.test.ts` | +17/-0 | +17/-0 | T2 | jobs and leases |
| `test/engine-parity/access-tokens.test.ts` | +934/-0 | +5/-2 | T1 | parity harness |
| `test/engine-parity/arm-capabilities.ts` | +28/-10 | +12/-6 | L2 | parity harness |
| `test/engine-parity/c16-postgres.ts` | +125/-0 | +125/-0 | L2 | parity harness |
| `test/engine-parity/cli-reads-import.test.ts` | +539/-0 | +21/-2 | T1 | parity harness |
| `test/engine-parity/connector-kind-refusals.test.ts` | +150/-0 | +150/-0 | T1 | parity harness |
| `test/engine-parity/connector-retry-rerun.test.ts` | +190/-0 | +190/-0 | T1 | parity harness |
| `test/engine-parity/connector-statements-on-rust.test.ts` | +503/-0 | +503/-0 | T1 | parity harness |
| `test/engine-parity/coverage.test.ts` | +9/-4 | +6/-5 | T1 | parity harness |
| `test/engine-parity/coverage.ts` | +508/-106 | +48/-12 | L2 | parity harness |
| `test/engine-parity/coverage.tsv` | +2672/-568 | +242/-207 | L2 | parity harness |
| `test/engine-parity/cycle-txn-rerun.test.ts` | +237/-0 | +237/-0 | T1 | parity harness |
| `test/engine-parity/database-only-page-checks.test.ts` | +115/-0 | +115/-0 | T1 | parity harness |
| `test/engine-parity/doctor-persistence.test.ts` | +393/-0 | +9/-3 | S0 | parity harness |
| `test/engine-parity/dream-cycle-sites.test.ts` | +480/-0 | +11/-7 | S0 | parity harness |
| `test/engine-parity/eval-harness-reads.test.ts` | +636/-0 | +11/-5 | T1 | parity harness |
| `test/engine-parity/fact-purge-rerun.test.ts` | +183/-0 | +183/-0 | T1 | parity harness |
| `test/engine-parity/facts-repair-sites.test.ts` | +580/-0 | +12/-5 | T1 | parity harness |
| `test/engine-parity/facts-txn-rerun.test.ts` | +209/-0 | +209/-0 | T1 | parity harness |
| `test/engine-parity/file-claims.test.ts` | +182/-0 | +182/-0 | T1 | parity harness |
| `test/engine-parity/fixtures/mw-writer.ts` | +97/-0 | +97/-0 | L3 | parity harness |
| `test/engine-parity/force-rerun.ts` | +95/-0 | +95/-0 | L2 | parity harness |
| `test/engine-parity/generation-write-parity.test.ts` | +196/-0 | +1/-1 | S0 | parity harness |
| `test/engine-parity/github-connector-sync-end-to-end.test.ts` | +145/-0 | +145/-0 | T1 | parity harness |
| `test/engine-parity/harness.ts` | +1213/-60 | +621/-21 | L3 | parity harness |
| `test/engine-parity/hot-memory-meta.test.ts` | +164/-0 | +9/-1 | T1 | parity harness |
| `test/engine-parity/journal-upkeep-steps.test.ts` | +261/-0 | +56/-13 | T1 | parity harness |
| `test/engine-parity/links-effect-rerun.test.ts` | +149/-0 | +149/-0 | T1 | parity harness |
| `test/engine-parity/managed-claims-on-rust.test.ts` | +315/-0 | +17/-7 | T1 | parity harness |
| `test/engine-parity/managed-git-commit-holds.test.ts` | +395/-0 | +395/-0 | T1 | parity harness |
| `test/engine-parity/managed-on-rust.test.ts` | +455/-0 | +53/-16 | T1 | parity harness |
| `test/engine-parity/managed-publication-rerun.test.ts` | +218/-0 | +218/-0 | T1 | parity harness |
| `test/engine-parity/managed-recovery-on-rust.test.ts` | +366/-0 | +4/-0 | T1 | parity harness |
| `test/engine-parity/managed-sync-pass-on-rust.test.ts` | +341/-0 | +5/-2 | T1 | parity harness |
| `test/engine-parity/managed-sync-run-on-rust.test.ts` | +456/-0 | +10/-2 | T1 | parity harness |
| `test/engine-parity/multi-writer-bar.ts` | +518/-0 | +518/-0 | L2 | parity harness |
| `test/engine-parity/multi-writer-cases.ts` | +611/-0 | +611/-0 | L0 | parity harness |
| `test/engine-parity/multi-writer-conformance.test.ts` | +1493/-0 | +1493/-0 | T1 | parity harness |
| `test/engine-parity/multi-writer-entries.ts` | +65/-0 | +65/-0 | L0 | parity harness |
| `test/engine-parity/multi-writer-ledger.ts` | +97/-0 | +97/-0 | L0 | parity harness |
| `test/engine-parity/multi-writer-support.ts` | +257/-0 | +257/-0 | L2 | parity harness |
| `test/engine-parity/nonowner-remote-writes.test.ts` | +174/-0 | +174/-0 | T1 | parity harness |
| `test/engine-parity/oauth-dcr.test.ts` | +133/-0 | +5/-2 | T1 | parity harness |
| `test/engine-parity/ontology-propose.test.ts` | +214/-0 | +14/-1 | T1 | parity harness |
| `test/engine-parity/owner-only-reads.test.ts` | +208/-0 | +7/-2 | T1 | parity harness |
| `test/engine-parity/owner-write-privacy.test.ts` | +214/-0 | +71/-30 | T1 | parity harness |
| `test/engine-parity/page-mutation-reads.test.ts` | +216/-0 | +43/-8 | T1 | parity harness |
| `test/engine-parity/page-purge-rerun.test.ts` | +221/-0 | +221/-0 | T1 | parity harness |
| `test/engine-parity/page-purge-sweep.test.ts` | +457/-0 | +3/-1 | T1 | parity harness |
| `test/engine-parity/read-shared-sources.test.ts` | +119/-0 | +4/-2 | T1 | parity harness |
| `test/engine-parity/request-tools-persist.test.ts` | +93/-0 | +27/-5 | T1 | parity harness |
| `test/engine-parity/rust-arm.ts` | +385/-6 | +346/-3 | L3 | parity harness |
| `test/engine-parity/rust-managed-tally.tsv` | +561/-0 | +41/-3 | X | parity harness |
| `test/engine-parity/rust-managed.ts` | +38/-0 | +12/-8 | L3 | parity harness |
| `test/engine-parity/rust-served-set.tsv` | +267/-0 | +267/-0 | L1 | parity harness |
| `test/engine-parity/rust-tally.ts` | +155/-0 | +23/-5 | L2 | parity harness |
| `test/engine-parity/rust-tally.tsv` | +561/-0 | +41/-3 | X | parity harness |
| `test/engine-parity/served-arg-reads-entity.test.ts` | +68/-0 | +68/-0 | T1 | parity harness |
| `test/engine-parity/served-arg-reads-facts.test.ts` | +49/-0 | +49/-0 | T1 | parity harness |
| `test/engine-parity/served-arg-reads-relaxed.test.ts` | +50/-0 | +50/-0 | T1 | parity harness |
| `test/engine-parity/served-arg-reads-search.test.ts` | +73/-0 | +73/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-context-reads.test.ts` | +129/-0 | +129/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-doctor.test.ts` | +63/-0 | +63/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-entity-context.test.ts` | +66/-0 | +66/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-feedback-record.test.ts` | +102/-0 | +102/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-g1-belief-links.test.ts` | +89/-0 | +89/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-g1-body.test.ts` | +61/-0 | +61/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-g1-brief.test.ts` | +60/-0 | +60/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-g1-exact-scan.test.ts` | +65/-0 | +65/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-g1-facts-recall.test.ts` | +143/-0 | +143/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-g1-household-members.test.ts` | +45/-0 | +45/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-g1-link-notes.test.ts` | +75/-0 | +75/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-g1-search-probes.test.ts` | +74/-0 | +74/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-read-fixtures.ts` | +62/-0 | +62/-0 | L2 | parity harness |
| `test/engine-parity/served-remote-resolve.test.ts` | +108/-0 | +108/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-search-reads.test.ts` | +224/-0 | +224/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-segmented.test.ts` | +128/-0 | +128/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-think.test.ts` | +181/-0 | +181/-0 | T1 | parity harness |
| `test/engine-parity/served-remote-writes.test.ts` | +110/-0 | +110/-0 | T1 | parity harness |
| `test/engine-parity/sync-txn-rerun.test.ts` | +277/-0 | +277/-0 | T1 | parity harness |
| `test/engine-parity/takes-txn-rerun.test.ts` | +280/-0 | +280/-0 | T1 | parity harness |
| `test/e2e/git-root-ahead-unknown-postgres.test.ts` | +3/-0 | +3/-0 | L2 | persistence and managed sync |
| `test/effect-git-secret-gate.test.ts` | +34/-0 | +34/-0 | T2 | persistence and managed sync |
| `test/engine-swap-managed-storage.test.ts` | +226/-14 | +198/-40 | L3 | persistence and managed sync |
| `test/git-canonical-conversion-g8a.test.ts` | +10/-0 | +10/-0 | T2 | persistence and managed sync |
| `test/git-canonical-conversion-progress.test.ts` | +11/-0 | +11/-0 | T2 | persistence and managed sync |
| `test/git-commit-holds.test.ts` | +437/-0 | +437/-0 | L2 | persistence and managed sync |
| `test/git-legacy-diagnostic-gch01a.test.ts` | +189/-0 | +189/-0 | T2 | persistence and managed sync |
| `test/git-root-ahead-unknown.test.ts` | +275/-0 | +275/-0 | L2 | persistence and managed sync |
| `test/managed-git-missing-identity.test.ts` | +95/-0 | +95/-0 | T2 | persistence and managed sync |
| `test/managed-lock-callers.test.ts` | +48/-0 | +48/-0 | X | persistence and managed sync |
| `test/managed-lock.test.ts` | +355/-0 | +355/-0 | T2 | persistence and managed sync |
| `test/persistence-connector-retry.test.ts` | +39/-1 | +39/-1 | T2 | persistence and managed sync |
| `test/persistence-journal-statements.test.ts` | +777/-0 | +23/-19 | L3 | persistence and managed sync |
| `test/persistence-request-indexes.test.ts` | +3/-3 | +3/-3 | L1 | persistence and managed sync |
| `test/persistence-sync-checkpoint-validation.test.ts` | +95/-11 | +4/-7 | L2 | persistence and managed sync |
| `test/persistence-test-seams.test.ts` | +8/-1 | +8/-1 | L2 | persistence and managed sync |
| `test/refresh-barrier-state-audit.test.ts` | +22/-23 | +1/-1 | T2 | persistence and managed sync |
| `test/agent-output.test.ts` | +407/-3 | +388/-3 | L3 | test infra |
| `test/cli-socket.test.ts` | +7/-0 | +5/-0 | T2 | test infra |
| `test/consent.test.ts` | +54/-0 | +54/-0 | L2 | test infra |
| `test/doctor-engine-fit.serial.test.ts` | +15/-0 | +31/-0 | L2 | test infra |
| `test/doctor-search-sql.test.ts` | +256/-0 | +42/-22 | S0 | test infra |
| `test/dream-cycle-sites-sql-pin.test.ts` | +317/-0 | +6/-5 | L1 | test infra |
| `test/engine-capabilities.test.ts` | +10/-1 | +10/-1 | L3 | test infra |
| `test/engine-sql-caller-raw-sql-pins.test.ts` | +5256/-0 | +4/-3 | L2 | test infra |
| `test/engine-surface-coverage.test.ts` | +623/-78 | +7/-3 | L2 | test infra |
| `test/feedback-record-context.test.ts` | +58/-0 | +58/-0 | L2 | test infra |
| `test/feedback-record-loss.test.ts` | +106/-0 | +106/-0 | L2 | test infra |
| `test/fix-wave-4-integration.test.ts` | +6/-5 | +4/-3 | T2 | test infra |
| `test/helpers/config-reader-registry.ts` | +21/-0 | +3/-0 | L2 | test infra |
| `test/helpers/persistence-typed-seed.ts` | +100/-0 | +14/-5 | L3 | test infra |
| `test/helpers/postgres-engine-sql-cases.ts` | +2516/-372 | +8/-0 | L2 | test infra |
| `test/helpers/rust-backup-owner-child.ts` | +32/-0 | +32/-0 | L3 | test infra |
| `test/helpers/rust-host-fence.ts` | +56/-0 | +56/-0 | L3 | test infra |
| `test/helpers/rust-managed-multiuser.ts` | +63/-0 | +63/-0 | L3 | test infra |
| `test/helpers/rust-owner-child.ts` | +74/-25 | +9/-1 | L3 | test infra |
| `test/helpers/rust-owner-handoff-child.ts` | +46/-0 | +46/-0 | L3 | test infra |
| `test/helpers/served-arg-reads.ts` | +157/-0 | +157/-0 | L2 | test infra |
| `test/helpers/served-remote-brain.ts` | +105/-0 | +105/-0 | L2 | test infra |
| `test/helpers/shadow-checks-scenarios.ts` | +0/-0 | +2/-2 | L2 | test infra |
| `test/helpers/shadow-write-compare-scenarios.ts` | +70/-7 | +2/-1 | L2 | test infra |
| `test/helpers/store-session-counter.ts` | +62/-0 | +62/-0 | T2 | test infra |
| `test/helpers/swap-ready-status.ts` | +23/-0 | +1/-1 | L2 | test infra |
| `test/helpers/terminal-sql-compose.ts` | +61/-0 | +6/-4 | X | test infra |
| `test/helpers/two-host-brain.ts` | +270/-0 | +270/-0 | L0 | test infra |
| `test/hybrid-arm-rethrow.test.ts` | +21/-4 | +9/-4 | L2 | test infra |
| `test/keep-checkout-publish-stderr.test.ts` | +153/-0 | +153/-0 | T2 | test infra |
| `test/loops-remote-scope-notice-7286.test.ts` | +1/-1 | +1/-1 | L2 | test infra |
| `test/loops-source-read-failure-8452.test.ts` | +1/-2 | +1/-1 | L2 | test infra |
| `test/migrations-golden.test.ts` | +10/-1 | +4/-2 | X | test infra |
| `test/multi-writer-bar.test.ts` | +460/-0 | +460/-0 | T2 | test infra |
| `test/multi-writer-cases.test.ts` | +394/-0 | +394/-0 | L2 | test infra |
| `test/multi-writer-harness.test.ts` | +784/-0 | +784/-0 | T2 | test infra |
| `test/optimistic-callback-rerun.test.ts` | +54/-0 | +54/-0 | L0 | test infra |
| `test/postgres-unit-arms.txt` | +560/-2 | +46/-0 | L2 | test infra |
| `test/provenance-drift-7891.test.ts` | +27/-0 | +27/-0 | L2 | test infra |
| `test/remote-read-floor.test.ts` | +19/-12 | +6/-8 | L0 | test infra |
| `test/scripts/ci-rust-multiuser-selfcheck.test.ts` | +127/-0 | +127/-0 | T2 | test infra |
| `test/scripts/run-rust-served-set.test.ts` | +113/-0 | +113/-0 | X | test infra |
| `test/search-exact.test.ts` | +23/-0 | +23/-0 | L2 | test infra |
| `test/setup-brain-layout-personal.test.ts` | +2/-1 | +2/-1 | X | test infra |
| `test/setup-brain-layout.test.ts` | +0/-0 | +4/-245 | S0 | test infra |
| `test/source-id-order-collation.test.ts` | +117/-0 | +5/-0 | X | test infra |
| `test/typed-preparation-reads-sweep.test.ts` | +291/-0 | +59/-0 | L3 | test infra |

#### CI workflows (3 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `.github/workflows/persistence-validation.yml` | +6/-2 | +3/-1 | D | CI |
| `.github/workflows/rust-engine.yml` | +300/-28 | +26/-3 | D | CI |
| `.github/workflows/rust-multiuser-selfcheck.yml` | +106/-0 | +106/-0 | D | CI |

#### Docs (54 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `TODOS.md` | +233/-30 | +5/-0 | D | docs |
| `behavior-changes.d/agent_text_bidi_controls_escaped.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/agent_text_bidi_marks_escaped.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/agent_text_controls_and_whole_commands.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/managed_git_commit_holds.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/managed_git_exact_fix_commands.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/managed_git_pruned_upstream_pushes.md` | +4/-0 | +4/-0 | D | docs |
| `changelog.d/effect-recovery-typed.md` | +5/-0 | +5/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-4.md` | +17/-0 | +17/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-5.md` | +14/-0 | +14/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-6.md` | +18/-0 | +18/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-7.md` | +12/-0 | +12/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-8.md` | +10/-0 | +10/-0 | D | docs |
| `changelog.d/managed-git-commit-holds.md` | +15/-0 | +15/-0 | D | docs |
| `changelog.d/mu-scan-active-deleted.md` | +7/-0 | +7/-0 | D | docs |
| `changelog.d/rust-engine-mu-served-member-refusals.md` | +8/-0 | +8/-0 | D | docs |
| `changelog.d/vorflux-row61-managed-prepare-rust.md` | +6/-0 | +6/-0 | D | docs |
| `changelog.d/vorflux-row64-mirror-retype-rust.md` | +5/-0 | +5/-0 | D | docs |
| `changelog.d/vorflux-row70-connector-sync-loss.md` | +4/-0 | +4/-0 | D | docs |
| `changelog.d/vorflux-row70-github-connector-sync-rust.md` | +6/-0 | +6/-0 | D | docs |
| `docs/ENGINES.md` | +27/-20 | +1/-1 | D | docs |
| `docs/architecture/canonical-writers.tsv` | +79/-45 | +1/-1 | D | docs |
| `docs/architecture/key-files/agent-contract.md` | +1/-1 | +1/-1 | D | docs |
| `docs/architecture/key-files/canonical-reconciliation.md` | +3/-3 | +1/-1 | D | docs |
| `docs/architecture/key-files/commands-2.md` | +1/-1 | +2/-0 | D | docs |
| `docs/architecture/key-files/commands-3-continued.md` | +3/-0 | +2/-0 | D | docs |
| `docs/architecture/key-files/commands-3.md` | +2/-3 | +1/-3 | D | docs |
| `docs/architecture/key-files/core-persistence-continued.md` | +1/-0 | +1/-0 | D | docs |
| `docs/architecture/key-files/core-persistence-facts.md` | +3/-3 | +2/-2 | D | docs |
| `docs/architecture/key-files/core-persistence-git.md` | +3/-0 | +2/-0 | D | docs |
| `docs/architecture/key-files/core-persistence.md` | +3/-4 | +0/-1 | D | docs |
| `docs/architecture/key-files/core-services-1.md` | +4/-4 | +2/-2 | D | docs |
| `docs/architecture/key-files/core-services-2.md` | +4/-4 | +1/-1 | D | docs |
| `docs/architecture/key-files/core-utilities-2.md` | +1/-1 | +1/-1 | D | docs |
| `docs/architecture/key-files/engines-2-continued-2.md` | +41/-2 | +35/-2 | D | docs |
| `docs/architecture/key-files/engines-2-continued.md` | +25/-11 | +3/-19 | D | docs |
| `docs/architecture/key-files/engines-2-more-continued.md` | +35/-0 | +1/-1 | D | docs |
| `docs/architecture/key-files/engines-2-purge.md` | +13/-0 | +1/-1 | D | docs |
| `docs/architecture/key-files/engines-2.md` | +10/-19 | +0/-4 | D | docs |
| `docs/architecture/key-files/managed-sync-bookkeeping.md` | +5/-5 | +1/-1 | D | docs |
| `docs/architecture/key-files/skills-continued.md` | +1/-1 | +1/-1 | D | docs |
| `docs/architecture/system-of-record.md` | +26/-46 | +1/-0 | D | docs |
| `docs/contracts/public-surface.json` | +6/-0 | +6/-0 | D | docs |
| `docs/designs/BELIEF_LEDGER.md` | +4/-1 | +4/-1 | D | docs |
| `docs/designs/RUST_ENGINE.md` | +193/-72 | +36/-23 | D | docs |
| `docs/designs/RUST_ENGINE_INTERFACES.md` | +960/-39 | +6/-0 | D | docs |
| `docs/designs/rust-engine/multi-user-server.md` | +954/-8 | +952/-7 | D | docs |
| `docs/guides/concurrent-writes.md` | +28/-0 | +28/-0 | D | docs |
| `docs/guides/engine-swap.md` | +324/-22 | +69/-21 | D | docs |
| `docs/guides/error-codes.md` | +80/-6 | +67/-5 | D | docs |
| `docs/guides/shared-checkout-git.md` | +19/-2 | +19/-2 | D | docs |
| `docs/guides/troubleshooting.md` | +9/-5 | +1/-0 | D | docs |
| `docs/research/rust-engine/txn-rerun-audit.tsv` | +816/-0 | +816/-0 | D | docs |
| `llms-full.txt` | +37/-26 | +2/-1 | X | docs |

#### Scripts and registries (18 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `package.json` | +2/-1 | +1/-0 | D | CI guards and registries |
| `scripts/bench-rust-served.ts` | +144/-0 | +144/-0 | D | CI guards and registries |
| `scripts/check-engine-sql-dynamic.ts` | +153/-47 | +1/-0 | D | CI guards and registries |
| `scripts/check-orphan-modules.mjs` | +0/-6 | +0/-1 | D | CI guards and registries |
| `scripts/ci-rust-multiuser-selfcheck.sh` | +56/-0 | +56/-0 | T2 | CI guards and registries |
| `scripts/core-world-reads-baseline.tsv` | +37/-3 | +21/-1 | X | CI guards and registries |
| `scripts/engine-kind-branches-baseline.tsv` | +10/-13 | +1/-1 | X | CI guards and registries |
| `scripts/engine-raw-sql-baseline.tsv` | +212/-904 | +15/-11 | X | CI guards and registries |
| `scripts/function-size-baseline.tsv` | +6/-8 | +6/-3 | X | CI guards and registries |
| `scripts/module-size-limits.tsv` | +41/-40 | +32/-29 | X | CI guards and registries |
| `scripts/page-body-readers-baseline.tsv` | +277/-258 | +16/-8 | X | CI guards and registries |
| `scripts/postgres-arm-weights.json` | +496/-1 | +968/-946 | D | CI guards and registries |
| `scripts/run-rust-served-set.sh` | +49/-0 | +49/-0 | D | CI guards and registries |
| `scripts/serial-files.tsv` | +59/-0 | +30/-0 | X | CI guards and registries |
| `scripts/silent-read-catches-baseline.tsv` | +48/-575 | +0/-2 | X | CI guards and registries |
| `scripts/structural-suites.tsv` | +27/-12 | +4/-2 | X | CI guards and registries |
| `scripts/test-weights.json` | +324/-11 | +5/-0 | D | CI guards and registries |
| `scripts/test-weights.metadata.json` | +9/-2 | +42/-21 | D | CI guards and registries |



## Appendix: paths per part

<details><summary>R1: 124 files</summary>

- `rust/crates/gbrain-store/Cargo.toml`
- `rust/crates/gbrain-store/src/access_derive.rs`
- `rust/crates/gbrain-store/src/access_flag.rs`
- `rust/crates/gbrain-store/src/access_record.rs`
- `rust/crates/gbrain-store/src/call_context.rs`
- `rust/crates/gbrain-store/src/cli_reads/doctor_terminal.rs`
- `rust/crates/gbrain-store/src/clock_floor.rs`
- `rust/crates/gbrain-store/src/commit_log.rs`
- `rust/crates/gbrain-store/src/concept_rebuild.rs`
- `rust/crates/gbrain-store/src/consumers.rs`
- `rust/crates/gbrain-store/src/diverged_tail.rs`
- `rust/crates/gbrain-store/src/dream_reads.rs`
- `rust/crates/gbrain-store/src/error.rs`
- `rust/crates/gbrain-store/src/eval_harness_catalog.rs`
- `rust/crates/gbrain-store/src/facts.rs`
- `rust/crates/gbrain-store/src/facts/conversation.rs`
- `rust/crates/gbrain-store/src/facts/cycle.rs`
- `rust/crates/gbrain-store/src/facts/doctor.rs`
- `rust/crates/gbrain-store/src/facts/entity_order.rs`
- `rust/crates/gbrain-store/src/facts/entity_order_tests.rs`
- `rust/crates/gbrain-store/src/facts/relink.rs`
- `rust/crates/gbrain-store/src/facts/relink_writes.rs`
- `rust/crates/gbrain-store/src/fence.rs`
- `rust/crates/gbrain-store/src/file_claims.rs`
- `rust/crates/gbrain-store/src/follower.rs`
- `rust/crates/gbrain-store/src/format.rs`
- `rust/crates/gbrain-store/src/identity_reviews.rs`
- `rust/crates/gbrain-store/src/jobs.rs`
- `rust/crates/gbrain-store/src/jobs/drain_lease.rs`
- `rust/crates/gbrain-store/src/jobs/inbox.rs`
- `rust/crates/gbrain-store/src/jobs/mutations.rs`
- `rust/crates/gbrain-store/src/jobs/private_queues.rs`
- `rust/crates/gbrain-store/src/jobs/sweeps.rs`
- `rust/crates/gbrain-store/src/jobs/wake.rs`
- `rust/crates/gbrain-store/src/journal.rs`
- `rust/crates/gbrain-store/src/keyed_index/tests.rs`
- `rust/crates/gbrain-store/src/keys.rs`
- `rust/crates/gbrain-store/src/keyword.rs`
- `rust/crates/gbrain-store/src/keyword/index_build.rs`
- `rust/crates/gbrain-store/src/keyword/pending/tests.rs`
- `rust/crates/gbrain-store/src/kv.rs`
- `rust/crates/gbrain-store/src/leases.rs`
- `rust/crates/gbrain-store/src/leases_tests.rs`
- `rust/crates/gbrain-store/src/legacy_postings/tests.rs`
- `rust/crates/gbrain-store/src/lib.rs`
- `rust/crates/gbrain-store/src/link_queries/atom_backlog.rs`
- `rust/crates/gbrain-store/src/occ_kv.rs`
- `rust/crates/gbrain-store/src/occ_kv_fairness_tests.rs`
- `rust/crates/gbrain-store/src/ontology.rs`
- `rust/crates/gbrain-store/src/page_body/purge_record.rs`
- `rust/crates/gbrain-store/src/page_body/segmented_embedding.rs`
- `rust/crates/gbrain-store/src/persistence.rs`
- `rust/crates/gbrain-store/src/persistence/claim_fence_tests.rs`
- `rust/crates/gbrain-store/src/persistence/effect_worker.rs`
- `rust/crates/gbrain-store/src/persistence/git_effects.rs`
- `rust/crates/gbrain-store/src/persistence/group_publish_store.rs`
- `rust/crates/gbrain-store/src/persistence/housekeeping.rs`
- `rust/crates/gbrain-store/src/persistence/idle_probe.rs`
- `rust/crates/gbrain-store/src/persistence/lane_head.rs`
- `rust/crates/gbrain-store/src/persistence/lane_head_tests.rs`
- `rust/crates/gbrain-store/src/persistence/lease_order_tests.rs`
- `rust/crates/gbrain-store/src/persistence/managed_connector_store.rs`
- `rust/crates/gbrain-store/src/persistence/managed_connector_store_tests.rs`
- `rust/crates/gbrain-store/src/persistence/managed_sync_run_store.rs`
- `rust/crates/gbrain-store/src/persistence/managed_sync_store.rs`
- `rust/crates/gbrain-store/src/persistence/notifier.rs`
- `rust/crates/gbrain-store/src/persistence/op_checkpoint.rs`
- `rust/crates/gbrain-store/src/persistence/projection_queue.rs`
- `rust/crates/gbrain-store/src/persistence/publication.rs`
- `rust/crates/gbrain-store/src/persistence/refresh_store.rs`
- `rust/crates/gbrain-store/src/persistence/worktree_admission.rs`
- `rust/crates/gbrain-store/src/persistence/worktree_claim_tests.rs`
- `rust/crates/gbrain-store/src/persistence/writer_status_queue.rs`
- `rust/crates/gbrain-store/src/primary.rs`
- `rust/crates/gbrain-store/src/primary/tests.rs`
- `rust/crates/gbrain-store/src/redb_kv.rs`
- `rust/crates/gbrain-store/src/repair_scans.rs`
- `rust/crates/gbrain-store/src/replica.rs`
- `rust/crates/gbrain-store/src/restore/tests.rs`
- `rust/crates/gbrain-store/src/scope.rs`
- `rust/crates/gbrain-store/src/scope/tests.rs`
- `rust/crates/gbrain-store/src/snapshot.rs`
- `rust/crates/gbrain-store/src/takeover.rs`
- `rust/crates/gbrain-store/src/test_support.rs`
- `rust/crates/gbrain-store/src/transactions.rs`
- `rust/crates/gbrain-store/src/transactions/fairness_tests.rs`
- `rust/crates/gbrain-store/src/transactions/harness_review_tests.rs`
- `rust/crates/gbrain-store/src/transactions/id_give_back_tests.rs`
- `rust/crates/gbrain-store/src/transactions/optimistic_tests.rs`
- `rust/crates/gbrain-store/src/transactions/review_tests.rs`
- `rust/crates/gbrain-store/src/vectors.rs`
- `rust/crates/gbrain-store/src/verify.rs`
- `rust/crates/gbrain-store/src/write_origin.rs`
- `rust/crates/gbrain-store/src/write_trust.rs`
- `rust/crates/gbrain-store/tests/cli_reads_doctor_terminal.rs`
- `rust/crates/gbrain-store/tests/common/clock.rs`
- `rust/crates/gbrain-store/tests/common/format.rs`
- `rust/crates/gbrain-store/tests/common/logged.rs`
- `rust/crates/gbrain-store/tests/common/mod.rs`
- `rust/crates/gbrain-store/tests/common/mode.rs`
- `rust/crates/gbrain-store/tests/common/mu.rs`
- `rust/crates/gbrain-store/tests/concurrency.rs`
- `rust/crates/gbrain-store/tests/facts_cycle.rs`
- `rust/crates/gbrain-store/tests/facts_doctor.rs`
- `rust/crates/gbrain-store/tests/facts_extractor_classify.rs`
- `rust/crates/gbrain-store/tests/format_registry.rs`
- `rust/crates/gbrain-store/tests/generation_atom_reads.rs`
- `rust/crates/gbrain-store/tests/jobs.rs`
- `rust/crates/gbrain-store/tests/jobs_insight.rs`
- `rust/crates/gbrain-store/tests/jobs_slice2.rs`
- `rust/crates/gbrain-store/tests/jobs_wake.rs`
- `rust/crates/gbrain-store/tests/lifecycle.rs`
- `rust/crates/gbrain-store/tests/memory_env/mod.rs`
- `rust/crates/gbrain-store/tests/multi_writer_conformance.rs`
- `rust/crates/gbrain-store/tests/occ_history.rs`
- `rust/crates/gbrain-store/tests/persistence.rs`
- `rust/crates/gbrain-store/tests/persistence_diagnostic_checkpoints.rs`
- `rust/crates/gbrain-store/tests/publication_effects.rs`
- `rust/crates/gbrain-store/tests/read_only.rs`
- `rust/crates/gbrain-store/tests/repair_scans.rs`
- `rust/crates/gbrain-store/tests/search.rs`
- `rust/crates/gbrain-store/tests/sim.rs`
- `rust/crates/gbrain-store/tests/takes_supersession_repair.rs`
- `rust/crates/gbrain-store/tests/worktrees.rs`

</details>

<details><summary>R2: 26 files</summary>

- `rust/crates/gbrain-napi/src/access_derive.rs`
- `rust/crates/gbrain-napi/src/binding.rs`
- `rust/crates/gbrain-napi/src/families/access_scope.rs`
- `rust/crates/gbrain-napi/src/families/commit_log.rs`
- `rust/crates/gbrain-napi/src/families/consumers.rs`
- `rust/crates/gbrain-napi/src/families/dream_cycle.rs`
- `rust/crates/gbrain-napi/src/families/embedding_install.rs`
- `rust/crates/gbrain-napi/src/families/file_claims.rs`
- `rust/crates/gbrain-napi/src/families/follower.rs`
- `rust/crates/gbrain-napi/src/families/jobs.rs`
- `rust/crates/gbrain-napi/src/families/jobs/ops.rs`
- `rust/crates/gbrain-napi/src/families/jobs/wake.rs`
- `rust/crates/gbrain-napi/src/families/journal.rs`
- `rust/crates/gbrain-napi/src/families/leases.rs`
- `rust/crates/gbrain-napi/src/families/managed_sync_store.rs`
- `rust/crates/gbrain-napi/src/families/mod.rs`
- `rust/crates/gbrain-napi/src/families/page_body.rs`
- `rust/crates/gbrain-napi/src/families/publication_journal.rs`
- `rust/crates/gbrain-napi/src/families/replica_acks.rs`
- `rust/crates/gbrain-napi/src/families/served_position.rs`
- `rust/crates/gbrain-napi/src/families/transactions.rs`
- `rust/crates/gbrain-napi/src/lib.rs`
- `rust/crates/gbrain-napi/src/pool.rs`
- `rust/crates/gbrain-napi/src/store_binding.rs`
- `rust/smoke/addon.ts`
- `rust/smoke/cases.ts`

</details>

<details><summary>R3: 30 files</summary>

- `rust/README.md`
- `rust/crates/gbrain-store/tests/commit_log.rs`
- `rust/crates/gbrain-store/tests/commit_log_bench.rs`
- `rust/crates/gbrain-store/tests/effect_settle_validation.rs`
- `rust/crates/gbrain-store/tests/fences.rs`
- `rust/crates/gbrain-store/tests/fences_jobs.rs`
- `rust/crates/gbrain-store/tests/follower.rs`
- `rust/crates/gbrain-store/tests/id_reservation.rs`
- `rust/crates/gbrain-store/tests/implicit_leases.rs`
- `rust/crates/gbrain-store/tests/lease_fences.rs`
- `rust/crates/gbrain-store/tests/leases.rs`
- `rust/crates/gbrain-store/tests/managed_connector_store.rs`
- `rust/crates/gbrain-store/tests/multi_writer_log.rs`
- `rust/crates/gbrain-store/tests/multi_writer_props.rs`
- `rust/crates/gbrain-store/tests/multi_writer_sim.rs`
- `rust/crates/gbrain-store/tests/replica_ack.rs`
- `rust/crates/gbrain-store/tests/takeover.rs`
- `rust/docs/store/cli-reads-doctor-search.md`
- `rust/docs/store/cli-reads-doctor-terminal.md`
- `rust/docs/store/commit-log.md`
- `rust/docs/store/dream.md`
- `rust/docs/store/eval-harness-reads.md`
- `rust/docs/store/facts.md`
- `rust/docs/store/file-claims.md`
- `rust/docs/store/format.md`
- `rust/docs/store/jobs.md`
- `rust/docs/store/journal.md`
- `rust/docs/store/managed-mode.md`
- `rust/docs/store/persistence.md`
- `rust/docs/store/transactions.md`

</details>

<details><summary>S0: 230 files</summary>

- `src/commands/access-serves.ts`
- `src/commands/doctor/checks/extraction-sync.ts`
- `src/commands/sources.ts`
- `src/core/agent-output.ts`
- `src/core/belief/purge-mirror.ts`
- `src/core/config.ts`
- `src/core/cycle/dream-taint.ts`
- `src/core/cycle/extract-atoms.ts`
- `src/core/cycle/phases/consolidate.ts`
- `src/core/db-lock.ts`
- `src/core/engine-capabilities.ts`
- `src/core/engine-members/commit-log.ts`
- `src/core/engine-members/facts-statements.ts`
- `src/core/engine-members/jobs.ts`
- `src/core/engine-members/persistence.ts`
- `src/core/engine-members/read-statements.ts`
- `src/core/engine-members/segmented-writes.ts`
- `src/core/engine-sql/atom-backlog.ts`
- `src/core/engine-sql/cli-reads-import.ts`
- `src/core/engine-sql/concept-rebuild.ts`
- `src/core/engine-sql/cycle-locks.ts`
- `src/core/engine-sql/doctor-persistence.ts`
- `src/core/engine-sql/doctor-terminal.ts`
- `src/core/engine-sql/dream-cycle.ts`
- `src/core/engine-sql/embedding-install.ts`
- `src/core/engine-sql/facts-conversation.ts`
- `src/core/engine-sql/facts-cycle.ts`
- `src/core/engine-sql/facts-repair.ts`
- `src/core/engine-sql/facts.ts`
- `src/core/engine-sql/file-claims.ts`
- `src/core/engine-sql/git-effects.ts`
- `src/core/engine-sql/group-publish-store.ts`
- `src/core/engine-sql/jobs-wake.ts`
- `src/core/engine-sql/jobs.ts`
- `src/core/engine-sql/lease-token.ts`
- `src/core/engine-sql/managed-connector-statements.ts`
- `src/core/engine-sql/managed-sync-store.ts`
- `src/core/engine-sql/notifier.ts`
- `src/core/engine-sql/page-purge-sweep.ts`
- `src/core/engine-sql/persistence-claims.ts`
- `src/core/engine-sql/persistence-effect-worker.ts`
- `src/core/engine-sql/persistence-housekeeping.ts`
- `src/core/engine-sql/persistence-journal.ts`
- `src/core/engine-sql/publication-journal.ts`
- `src/core/engine-sql/refresh-store.ts`
- `src/core/engine-sql/repair-page-scans.ts`
- `src/core/engine-sql/segmented-writes.ts`
- `src/core/engine-swap/destination.ts`
- `src/core/engine-swap/readiness.ts`
- `src/core/engine-swap/refusals.ts`
- `src/core/engine.ts`
- `src/core/error-registry.ts`
- `src/core/facts/bulk-days.ts`
- `src/core/facts/conversation-memo.ts`
- `src/core/facts/conversation-relink-carry.ts`
- `src/core/facts/conversation-relink.ts`
- `src/core/facts/proposal-supersede.ts`
- `src/core/facts/withdrawal.ts`
- `src/core/feedback/answer-id.ts`
- `src/core/feedback/record.ts`
- `src/core/generations/repair.ts`
- `src/core/member-claim.ts`
- `src/core/minions/claim-fences.ts`
- `src/core/minions/queue.ts`
- `src/core/minions/spend-authorization.ts`
- `src/core/minions/types.ts`
- `src/core/minions/watchdog-attribution.ts`
- `src/core/ops/request-tools.ts`
- `src/core/page-state/guards.ts`
- `src/core/page-state/projections.ts`
- `src/core/persistence/activation.ts`
- `src/core/persistence/atom-maintenance.ts`
- `src/core/persistence/authority.ts`
- `src/core/persistence/connector-checkpoint-migration.ts`
- `src/core/persistence/connector-kind-stop.ts`
- `src/core/persistence/connector-state.ts`
- `src/core/persistence/connector-sync.ts`
- `src/core/persistence/consumer-election.ts`
- `src/core/persistence/consumer-heartbeat.ts`
- `src/core/persistence/consumer.ts`
- `src/core/persistence/coordinator.ts`
- `src/core/persistence/diagnostics.ts`
- `src/core/persistence/effect-facts.ts`
- `src/core/persistence/fenced-members.ts`
- `src/core/persistence/git-door.ts`
- `src/core/persistence/host-fence.ts`
- `src/core/persistence/host-registration.ts`
- `src/core/persistence/import-deferral.ts`
- `src/core/persistence/journal.ts`
- `src/core/persistence/managed-lock.ts`
- `src/core/persistence/managed-operations.ts`
- `src/core/persistence/managed-registration.ts`
- `src/core/persistence/ownership.ts`
- `src/core/persistence/page-prepare.ts`
- `src/core/persistence/schema.ts`
- `src/core/persistence/service.ts`
- `src/core/persistence/supersession-sql.ts`
- `src/core/persistence/sync-prepare.ts`
- `src/core/persistence/sync-status-sql.ts`
- `src/core/pglite-engine.ts`
- `src/core/postgres-engine.ts`
- `src/core/rust-engine.ts`
- `src/core/rust-engine/access-self-check.ts`
- `src/core/rust-engine/brain-multiuser.ts`
- `src/core/rust-engine/fence-dispatch.ts`
- `src/core/rust-engine/member-access.ts`
- `src/core/rust-engine/members/facts.ts`
- `src/core/rust-engine/members/ledgers.ts`
- `src/core/rust-engine/members/pages.ts`
- `src/core/rust-engine/multiuser-switch.ts`
- `src/core/rust-engine/optimistic-transaction.ts`
- `src/core/rust-engine/owner-ipc/client.ts`
- `src/core/rust-engine/owner-ipc/codec.ts`
- `src/core/rust-engine/owner-ipc/forwarded-names.ts`
- `src/core/rust-engine/owner-ipc/frame-access.ts`
- `src/core/rust-engine/owner-ipc/held-row.ts`
- `src/core/rust-engine/owner-ipc/owner-ops.ts`
- `src/core/rust-engine/owner-ipc/protocol.ts`
- `src/core/rust-engine/owner-ipc/remote-check.ts`
- `src/core/rust-engine/owner-ipc/routes.ts`
- `src/core/rust-engine/owner-ipc/server.ts`
- `src/core/rust-engine/owner-ipc/whole-op.ts`
- `src/core/rust-engine/served/auth.ts`
- `src/core/rust-engine/served/client-files.ts`
- `src/core/rust-engine/served/client.ts`
- `src/core/rust-engine/served/engine.ts`
- `src/core/rust-engine/served/errors.ts`
- `src/core/rust-engine/served/follower-apply.ts`
- `src/core/rust-engine/served/follower-frames.ts`
- `src/core/rust-engine/served/follower-serve.ts`
- `src/core/rust-engine/served/framing.ts`
- `src/core/rust-engine/served/listener.ts`
- `src/core/rust-engine/served/positions.ts`
- `src/core/rust-engine/served/read-position.ts`
- `src/core/rust-engine/served/remote-claim.ts`
- `src/core/rust-engine/served/remote-member-policy.ts`
- `src/core/rust-engine/served/remote-scan-guard.ts`
- `src/core/rust-engine/served/remote-whole-ops.ts`
- `src/core/rust-engine/served/replica-gate.ts`
- `src/core/rust-engine/served/requests.ts`
- `src/core/rust-engine/served/retrieval-event-policy.ts`
- `src/core/rust-engine/served/serve-listen.ts`
- `src/core/rust-engine/served/session-calls.ts`
- `src/core/rust-engine/served/session-replica.ts`
- `src/core/rust-engine/served/session.ts`
- `src/core/rust-engine/served/store-returning.ts`
- `src/core/rust-engine/store-capabilities.ts`
- `src/core/rust-engine/store-errors.ts`
- `src/core/rust-engine/store-members/access-policies.ts`
- `src/core/rust-engine/store-members/access-setup.ts`
- `src/core/rust-engine/store-members/belief-ledger.ts`
- `src/core/rust-engine/store-members/belief-purge-ledger.ts`
- `src/core/rust-engine/store-members/belief-purge.ts`
- `src/core/rust-engine/store-members/brief-reads.ts`
- `src/core/rust-engine/store-members/cli-reads-import.ts`
- `src/core/rust-engine/store-members/cli-sources.ts`
- `src/core/rust-engine/store-members/commit-log.ts`
- `src/core/rust-engine/store-members/common.ts`
- `src/core/rust-engine/store-members/concept-rebuild.ts`
- `src/core/rust-engine/store-members/doctor-search.ts`
- `src/core/rust-engine/store-members/doctor-terminal.ts`
- `src/core/rust-engine/store-members/dream-cycle.ts`
- `src/core/rust-engine/store-members/embedding-install.ts`
- `src/core/rust-engine/store-members/enforced-member-policy.ts`
- `src/core/rust-engine/store-members/entity-identities.ts`
- `src/core/rust-engine/store-members/fact-pool.ts`
- `src/core/rust-engine/store-members/fact-relink-writes.ts`
- `src/core/rust-engine/store-members/fact-visibility.ts`
- `src/core/rust-engine/store-members/facts-cycle.ts`
- `src/core/rust-engine/store-members/facts-doctor.ts`
- `src/core/rust-engine/store-members/facts-held.ts`
- `src/core/rust-engine/store-members/facts-purge.ts`
- `src/core/rust-engine/store-members/facts-rest.ts`
- `src/core/rust-engine/store-members/facts-trust.ts`
- `src/core/rust-engine/store-members/facts.ts`
- `src/core/rust-engine/store-members/file-claims.ts`
- `src/core/rust-engine/store-members/git-effects.ts`
- `src/core/rust-engine/store-members/git-gap-census.ts`
- `src/core/rust-engine/store-members/group-publish-store.ts`
- `src/core/rust-engine/store-members/housekeeping.ts`
- `src/core/rust-engine/store-members/index.ts`
- `src/core/rust-engine/store-members/jobs.ts`
- `src/core/rust-engine/store-members/leases.ts`
- `src/core/rust-engine/store-members/link-temporal.ts`
- `src/core/rust-engine/store-members/links.ts`
- `src/core/rust-engine/store-members/list-reads.ts`
- `src/core/rust-engine/store-members/managed-sync-store.ts`
- `src/core/rust-engine/store-members/memory-mutation-reads.ts`
- `src/core/rust-engine/store-members/notifier.ts`
- `src/core/rust-engine/store-members/ontology.ts`
- `src/core/rust-engine/store-members/page-mutation-reads.ts`
- `src/core/rust-engine/store-members/page-purge-sweep.ts`
- `src/core/rust-engine/store-members/page-visibility.ts`
- `src/core/rust-engine/store-members/persistence.ts`
- `src/core/rust-engine/store-members/private-provenance.ts`
- `src/core/rust-engine/store-members/projection-rebuild.ts`
- `src/core/rust-engine/store-members/publication-journal.ts`
- `src/core/rust-engine/store-members/refresh-store.ts`
- `src/core/rust-engine/store-members/remote-floor.ts`
- `src/core/rust-engine/store-members/remote-links.ts`
- `src/core/rust-engine/store-members/repair-page-scans.ts`
- `src/core/rust-engine/store-members/repair-plan-scans.ts`
- `src/core/rust-engine/store-members/segmented-writes.ts`
- `src/core/rust-engine/store-members/sync-status-reads.ts`
- `src/core/rust-engine/store-members/transactions.ts`
- `src/core/rust-engine/store-members/trust-fence.ts`
- `src/core/rust-engine/store-members/trust-tier-reads.ts`
- `src/core/rust-engine/store-members/write-attribution.ts`
- `src/core/rust-engine/store.ts`
- `src/core/schema-migrations/registry.generated.ts`
- `src/core/search/exact-scan.ts`
- `src/core/search/private-visibility.ts`
- `src/core/shared-skills/publication.ts`
- `src/core/shell-quote.ts`
- `src/core/trust/page-handlers.ts`
- `src/core/types.ts`
- `src/core/verbs.ts`
- `src/shadow/write-capture.ts`
- `src/shadow/write-map.ts`
- `test/doctor-search-sql.test.ts`
- `test/e2e/shadow-seed.test.ts`
- `test/engine-parity/doctor-persistence.test.ts`
- `test/engine-parity/dream-cycle-sites.test.ts`
- `test/engine-parity/generation-write-parity.test.ts`
- `test/engine-swap-cli.test.ts`
- `test/rust-managed-hold.test.ts`
- `test/setup-brain-layout.test.ts`
- `test/shadow-follow-producer.test.ts`
- `test/shadow-follow-seal.test.ts`
- `test/shadow-follow-units.test.ts`

</details>

<details><summary>L0: 49 files</summary>

- `src/commands/doctor/checks/parked-effects.ts`
- `src/commands/doctor/checks/people-promotions.ts`
- `src/commands/doctor/wave-checks.ts`
- `src/commands/embed.ts`
- `src/commands/engine-shadow.ts`
- `src/commands/serve-http-registration.ts`
- `src/commands/sources-git-gap.ts`
- `src/core/access/policy-migrate.ts`
- `src/core/belief/backfill.ts`
- `src/core/cli-socket/identity.ts`
- `src/core/company-brain/runtime.ts`
- `src/core/cycle/extract-atoms-batch-route.ts`
- `src/core/eligibility/scan.ts`
- `src/core/engine-swap/failback-read.ts`
- `src/core/facts/purge.ts`
- `src/core/lost-commit-file.ts`
- `src/core/mentions/pass.ts`
- `src/core/minions/delegated-spend.ts`
- `src/core/ops/loops.ts`
- `src/core/page-body/rechunk.ts`
- `src/core/persistence/effect-retry.ts`
- `src/core/persistence/embedding-noop-settle.ts`
- `src/core/persistence/fact-purge-path-members.ts`
- `src/core/persistence/git-diagnostic.ts`
- `src/core/persistence/managed-atom-sql.ts`
- `src/core/persistence/page-purge.ts`
- `src/core/persistence/purge-slug-stores.ts`
- `src/core/persistence/rows-behind.ts`
- `src/core/repair/keep-db-policy.ts`
- `src/core/repair/secret-spans.ts`
- `src/core/rust-engine/owner-ipc/typed-member-classes.ts`
- `src/core/rust-engine/store-members/managed-hold.ts`
- `src/core/rust-engine/store-members/purge-absent-stores.ts`
- `src/core/secret-store/store.ts`
- `src/core/shared-skills/membership.ts`
- `src/core/write-gate-recheck.ts`
- `src/mcp/session-dispatch.ts`
- `src/shadow/evidence-epoch.ts`
- `src/shadow/store-identity.ts`
- `test/engine-parity/multi-writer-cases.ts`
- `test/engine-parity/multi-writer-entries.ts`
- `test/engine-parity/multi-writer-ledger.ts`
- `test/fixtures/served-member-lists/a1-arg-guards.tsv`
- `test/helpers/two-host-brain.ts`
- `test/optimistic-callback-rerun.test.ts`
- `test/remote-read-floor.test.ts`
- `test/rust-engine-shadow.serial.test.ts`
- `test/rust-owner-ipc-frame-access.test.ts`
- `test/rust-served-follower-frames.test.ts`

</details>

<details><summary>L1: 15 files</summary>

- `src/core/ops/takes.ts`
- `src/core/persistence/effect-git.ts`
- `src/core/persistence/effect-settle.ts`
- `src/core/persistence/git-commit-holds.ts`
- `src/core/persistence/git-conversion.ts`
- `src/core/persistence/git-push-holds.ts`
- `src/core/rust-engine/store-members/jobs-queue.ts`
- `src/core/rust-engine/store-members/jobs-wake.ts`
- `test/backup-rust-roundtrip.test.ts`
- `test/dream-cycle-sites-sql-pin.test.ts`
- `test/engine-parity/rust-served-set.tsv`
- `test/persistence-request-indexes.test.ts`
- `test/rust-served-diverged-tail.test.ts`
- `test/rust-served-remote-whole-ops.test.ts`
- `test/trust-write-gate-drift.test.ts`

</details>

<details><summary>L2: 50 files</summary>

- `src/core/commit-notifier.ts`
- `src/core/feedback/rate.ts`
- `test/consent.test.ts`
- `test/doctor-engine-fit.serial.test.ts`
- `test/e2e/git-root-ahead-unknown-postgres.test.ts`
- `test/engine-parity/arm-capabilities.ts`
- `test/engine-parity/c16-postgres.ts`
- `test/engine-parity/coverage.ts`
- `test/engine-parity/coverage.tsv`
- `test/engine-parity/force-rerun.ts`
- `test/engine-parity/multi-writer-bar.ts`
- `test/engine-parity/multi-writer-support.ts`
- `test/engine-parity/rust-tally.ts`
- `test/engine-parity/served-remote-read-fixtures.ts`
- `test/engine-sql-caller-raw-sql-pins.test.ts`
- `test/engine-surface-coverage.test.ts`
- `test/engine-swap-policy-dec3.test.ts`
- `test/engine-swap-readiness.test.ts`
- `test/feedback-record-context.test.ts`
- `test/feedback-record-loss.test.ts`
- `test/fixtures/goldens/sql-text/_classification.json`
- `test/fixtures/served-member-lists/local-only.tsv`
- `test/git-commit-holds.test.ts`
- `test/git-root-ahead-unknown.test.ts`
- `test/helpers/config-reader-registry.ts`
- `test/helpers/postgres-engine-sql-cases.ts`
- `test/helpers/served-arg-reads.ts`
- `test/helpers/served-remote-brain.ts`
- `test/helpers/shadow-checks-scenarios.ts`
- `test/helpers/shadow-write-compare-scenarios.ts`
- `test/helpers/swap-ready-status.ts`
- `test/hybrid-arm-rethrow.test.ts`
- `test/loops-remote-scope-notice-7286.test.ts`
- `test/loops-source-read-failure-8452.test.ts`
- `test/multi-writer-c18-claims.test.ts`
- `test/multi-writer-cases.test.ts`
- `test/persistence-sync-checkpoint-validation.test.ts`
- `test/persistence-test-seams.test.ts`
- `test/postgres-unit-arms.txt`
- `test/provenance-drift-7891.test.ts`
- `test/rust-engine-lock-owner.serial.test.ts`
- `test/rust-owner-ipc-remote-mark-tools.test.ts`
- `test/rust-owner-ipc-remote.test.ts`
- `test/rust-served-cli.test.ts`
- `test/rust-served-member-lists.test.ts`
- `test/rust-stop-pins/l3-served-denies.tsv`
- `test/rust-stop-pins/l3-served-doctor.tsv`
- `test/search-exact.test.ts`
- `test/shadow-bench.test.ts`
- `test/shadow-evidence.test.ts`

</details>

<details><summary>L3: 91 files</summary>

- `src/commands/auth-rust-server-owner.ts`
- `src/commands/auth.ts`
- `src/commands/engine-swap.ts`
- `src/commands/serve-http-mcp.ts`
- `src/commands/serve-http.ts`
- `src/commands/serve.ts`
- `src/commands/sync/operator.ts`
- `src/core/access/policy.ts`
- `src/core/agent-markers.ts`
- `src/core/belief/projection-point.ts`
- `src/core/connectors/item-holds-store.ts`
- `src/core/consent.ts`
- `src/core/cycle/extract-takes.ts`
- `src/core/cycle/phantom-redirect.ts`
- `src/core/engine-construct.ts`
- `src/core/engine-swap/plan.ts`
- `src/core/engine-swap/probe-token.ts`
- `src/core/engine-swap/record.ts`
- `src/core/engine-swap/route.ts`
- `src/core/engine-swap/run.ts`
- `src/core/engine-swap/served-probe.ts`
- `src/core/facts/backstop.ts`
- `src/core/facts/fence-write.ts`
- `src/core/facts/forget.ts`
- `src/core/facts/unfenced-facts.ts`
- `src/core/github-source.ts`
- `src/core/minions/worker-fence.ts`
- `src/core/minions/worker.ts`
- `src/core/notifier/store.ts`
- `src/core/operation-load.ts`
- `src/core/page-body/projection.ts`
- `src/core/page-body/segmented-embedding.ts`
- `src/core/page-embedding-lease.ts`
- `src/core/persistence/bounded-reads.ts`
- `src/core/persistence/concept-rebuild.ts`
- `src/core/persistence/deactivation.ts`
- `src/core/persistence/effect-journal.ts`
- `src/core/persistence/effect-links.ts`
- `src/core/persistence/effect-model.ts`
- `src/core/persistence/effects.ts`
- `src/core/persistence/file-claims.ts`
- `src/core/persistence/group-publish.ts`
- `src/core/persistence/head-blocker.ts`
- `src/core/persistence/housekeeping-turn.ts`
- `src/core/persistence/page-mutations.ts`
- `src/core/persistence/pre-activation-release.ts`
- `src/core/persistence/purge-path-members.ts`
- `src/core/persistence/refresh-run.ts`
- `src/core/persistence/skill-activation.ts`
- `src/core/persistence/soak-counters.ts`
- `src/core/persistence/sync-cursor-key.ts`
- `src/core/persistence/sync-lease.ts`
- `src/core/persistence/sync-pass-apply.ts`
- `src/core/persistence/sync-pass-batch.ts`
- `src/core/persistence/sync-run.ts`
- `src/core/persistence/sync-status.ts`
- `src/core/persistence/sync-waivers.ts`
- `src/core/persistence/topology-clone.ts`
- `src/core/persistence/topology-locks.ts`
- `src/core/persistence/transient-retry.ts`
- `src/core/persistence/worktree-refresh.ts`
- `src/core/repair/label-write.ts`
- `src/core/rust-engine/principal-session.ts`
- `src/core/rust-engine/served/http-session.ts`
- `src/core/rust-engine/served/owner-token.ts`
- `src/core/shared-skills/rust-publication.ts`
- `src/core/wakeshift/drain.ts`
- `src/mcp/dispatch.ts`
- `src/mcp/http-transport.ts`
- `test/agent-output.test.ts`
- `test/engine-capabilities.test.ts`
- `test/engine-parity/fixtures/mw-writer.ts`
- `test/engine-parity/harness.ts`
- `test/engine-parity/rust-arm.ts`
- `test/engine-parity/rust-managed.ts`
- `test/engine-sql-guest-delete-row.test.ts`
- `test/engine-swap-managed-storage.test.ts`
- `test/engine-swap-run.serial.test.ts`
- `test/engine-swap-write-bar.test.ts`
- `test/helpers/persistence-typed-seed.ts`
- `test/helpers/rust-backup-owner-child.ts`
- `test/helpers/rust-host-fence.ts`
- `test/helpers/rust-managed-multiuser.ts`
- `test/helpers/rust-owner-child.ts`
- `test/helpers/rust-owner-handoff-child.ts`
- `test/persistence-journal-statements.test.ts`
- `test/rust-owner-ipc.test.ts`
- `test/rust-served-a1-lock.test.ts`
- `test/rust-served-owner-expiry.test.ts`
- `test/rust-served-replica-gate.test.ts`
- `test/typed-preparation-reads-sweep.test.ts`

</details>

<details><summary>T1: 58 files</summary>

- `test/engine-parity/access-tokens.test.ts`
- `test/engine-parity/cli-reads-import.test.ts`
- `test/engine-parity/connector-kind-refusals.test.ts`
- `test/engine-parity/connector-retry-rerun.test.ts`
- `test/engine-parity/connector-statements-on-rust.test.ts`
- `test/engine-parity/coverage.test.ts`
- `test/engine-parity/cycle-txn-rerun.test.ts`
- `test/engine-parity/database-only-page-checks.test.ts`
- `test/engine-parity/eval-harness-reads.test.ts`
- `test/engine-parity/fact-purge-rerun.test.ts`
- `test/engine-parity/facts-repair-sites.test.ts`
- `test/engine-parity/facts-txn-rerun.test.ts`
- `test/engine-parity/file-claims.test.ts`
- `test/engine-parity/github-connector-sync-end-to-end.test.ts`
- `test/engine-parity/hot-memory-meta.test.ts`
- `test/engine-parity/journal-upkeep-steps.test.ts`
- `test/engine-parity/links-effect-rerun.test.ts`
- `test/engine-parity/managed-claims-on-rust.test.ts`
- `test/engine-parity/managed-git-commit-holds.test.ts`
- `test/engine-parity/managed-on-rust.test.ts`
- `test/engine-parity/managed-publication-rerun.test.ts`
- `test/engine-parity/managed-recovery-on-rust.test.ts`
- `test/engine-parity/managed-sync-pass-on-rust.test.ts`
- `test/engine-parity/managed-sync-run-on-rust.test.ts`
- `test/engine-parity/multi-writer-conformance.test.ts`
- `test/engine-parity/nonowner-remote-writes.test.ts`
- `test/engine-parity/oauth-dcr.test.ts`
- `test/engine-parity/ontology-propose.test.ts`
- `test/engine-parity/owner-only-reads.test.ts`
- `test/engine-parity/owner-write-privacy.test.ts`
- `test/engine-parity/page-mutation-reads.test.ts`
- `test/engine-parity/page-purge-rerun.test.ts`
- `test/engine-parity/page-purge-sweep.test.ts`
- `test/engine-parity/read-shared-sources.test.ts`
- `test/engine-parity/request-tools-persist.test.ts`
- `test/engine-parity/served-arg-reads-entity.test.ts`
- `test/engine-parity/served-arg-reads-facts.test.ts`
- `test/engine-parity/served-arg-reads-relaxed.test.ts`
- `test/engine-parity/served-arg-reads-search.test.ts`
- `test/engine-parity/served-remote-context-reads.test.ts`
- `test/engine-parity/served-remote-doctor.test.ts`
- `test/engine-parity/served-remote-entity-context.test.ts`
- `test/engine-parity/served-remote-feedback-record.test.ts`
- `test/engine-parity/served-remote-g1-belief-links.test.ts`
- `test/engine-parity/served-remote-g1-body.test.ts`
- `test/engine-parity/served-remote-g1-brief.test.ts`
- `test/engine-parity/served-remote-g1-exact-scan.test.ts`
- `test/engine-parity/served-remote-g1-facts-recall.test.ts`
- `test/engine-parity/served-remote-g1-household-members.test.ts`
- `test/engine-parity/served-remote-g1-link-notes.test.ts`
- `test/engine-parity/served-remote-g1-search-probes.test.ts`
- `test/engine-parity/served-remote-resolve.test.ts`
- `test/engine-parity/served-remote-search-reads.test.ts`
- `test/engine-parity/served-remote-segmented.test.ts`
- `test/engine-parity/served-remote-think.test.ts`
- `test/engine-parity/served-remote-writes.test.ts`
- `test/engine-parity/sync-txn-rerun.test.ts`
- `test/engine-parity/takes-txn-rerun.test.ts`

</details>

<details><summary>T2: 80 files</summary>

- `scripts/ci-rust-multiuser-selfcheck.sh`
- `test/cli-socket.test.ts`
- `test/effect-git-secret-gate.test.ts`
- `test/engine-swap-multi-host.test.ts`
- `test/engine-swap-served-probe.test.ts`
- `test/engine-swap-two-host-pg.serial.test.ts`
- `test/engine-swap-two-host.test.ts`
- `test/fix-wave-4-integration.test.ts`
- `test/git-canonical-conversion-g8a.test.ts`
- `test/git-canonical-conversion-progress.test.ts`
- `test/git-legacy-diagnostic-gch01a.test.ts`
- `test/helpers/store-session-counter.ts`
- `test/keep-checkout-publish-stderr.test.ts`
- `test/managed-git-missing-identity.test.ts`
- `test/managed-lock.test.ts`
- `test/managed-multiuser-callers.test.ts`
- `test/managed-multiuser-fairness.test.ts`
- `test/multi-writer-bar.test.ts`
- `test/multi-writer-harness.test.ts`
- `test/pathological/g2-fence-generations.test.ts`
- `test/persistence-connector-retry.test.ts`
- `test/refresh-barrier-state-audit.test.ts`
- `test/rust-access-derive.serial.test.ts`
- `test/rust-access-record.serial.test.ts`
- `test/rust-access-selfcheck-mode.serial.test.ts`
- `test/rust-arm-harness.test.ts`
- `test/rust-commit-log-engine.test.ts`
- `test/rust-engine-construct.test.ts`
- `test/rust-engine-multiuser-transactions.serial.test.ts`
- `test/rust-engine-store.test.ts`
- `test/rust-managed-claim-fences.test.ts`
- `test/rust-managed-recovery-hold.test.ts`
- `test/rust-managed-refresh-hold.test.ts`
- `test/rust-mcp-http-transport.serial.test.ts`
- `test/rust-multiuser-cli-processes.test.ts`
- `test/rust-multiuser-commit-log.test.ts`
- `test/rust-multiuser-config-route-sites.serial.test.ts`
- `test/rust-multiuser-cycle-lock-fence.test.ts`
- `test/rust-multiuser-fence-dispatch.test.ts`
- `test/rust-multiuser-fences.test.ts`
- `test/rust-multiuser-hosts.test.ts`
- `test/rust-multiuser-lease-fence-callers-inventory.test.ts`
- `test/rust-multiuser-lease-fences.test.ts`
- `test/rust-multiuser-leases.test.ts`
- `test/rust-multiuser-mode-on.test.ts`
- `test/rust-multiuser-single-host.test.ts`
- `test/rust-multiuser-switch-callers.test.ts`
- `test/rust-owner-admit-job.serial.test.ts`
- `test/rust-owner-failover.test.ts`
- `test/rust-owner-handoff.serial.test.ts`
- `test/rust-owner-ipc-frames.test.ts`
- `test/rust-owner-ipc-limits.test.ts`
- `test/rust-owner-ipc-read-classes.test.ts`
- `test/rust-owner-ipc-remote-check.serial.test.ts`
- `test/rust-owner-whole-ops.serial.test.ts`
- `test/rust-principal-session.serial.test.ts`
- `test/rust-serve-http-config-route.serial.test.ts`
- `test/rust-serve-http.serial.test.ts`
- `test/rust-served-arm-peer.serial.test.ts`
- `test/rust-served-follower-apply.serial.test.ts`
- `test/rust-served-follower-serve.serial.test.ts`
- `test/rust-served-frame-access-wiring.test.ts`
- `test/rust-served-http-owner-gate.serial.test.ts`
- `test/rust-served-mcp.serial.test.ts`
- `test/rust-served-nonowner-claims.serial.test.ts`
- `test/rust-served-read-position.serial.test.ts`
- `test/rust-served-reconnect.test.ts`
- `test/rust-served-remote-doctor.serial.test.ts`
- `test/rust-served-remote-writes.serial.test.ts`
- `test/rust-served-replica-ack.serial.test.ts`
- `test/rust-served-review.test.ts`
- `test/rust-served-store-returning.serial.test.ts`
- `test/rust-served-tls-framing.test.ts`
- `test/rust-served-txn-fairness.serial.test.ts`
- `test/rust-served-txn-no-switch.serial.test.ts`
- `test/rust-served-txn-retry.test.ts`
- `test/rust-served-wire.test.ts`
- `test/rust-session-owner-reads.serial.test.ts`
- `test/rust-store-read-lane.test.ts`
- `test/scripts/ci-rust-multiuser-selfcheck.test.ts`

</details>

<details><summary>X: 36 files</summary>

- `llms-full.txt`
- `scripts/core-world-reads-baseline.tsv`
- `scripts/engine-kind-branches-baseline.tsv`
- `scripts/engine-raw-sql-baseline.tsv`
- `scripts/function-size-baseline.tsv`
- `scripts/module-size-limits.tsv`
- `scripts/page-body-readers-baseline.tsv`
- `scripts/serial-files.tsv`
- `scripts/silent-read-catches-baseline.tsv`
- `scripts/structural-suites.tsv`
- `src/core/cli-flag-registry.generated.ts`
- `test/backup-rust-preflight.test.ts`
- `test/engine-parity/rust-managed-tally.tsv`
- `test/engine-parity/rust-tally.tsv`
- `test/fixtures/access-derivation-coverage/bad.ts`
- `test/fixtures/goldens/doctor/content-pglite-json.json`
- `test/fixtures/goldens/doctor/hot-checks-pglite-json.json`
- `test/fixtures/goldens/doctor/hot-checks-postgres-json.json`
- `test/fixtures/goldens/doctor/json-pglite-degraded.json`
- `test/fixtures/goldens/doctor/json-pglite-fresh.json`
- `test/fixtures/goldens/doctor/json-postgres-fresh.json`
- `test/fixtures/goldens/exports/error-codes.json`
- `test/fixtures/goldens/exports/runtime.json`
- `test/fixtures/goldens/exports/types.json`
- `test/fixtures/goldens/migrations/records.json`
- `test/fixtures/goldens/rls-scope-inventory.json`
- `test/helpers/terminal-sql-compose.ts`
- `test/managed-lock-callers.test.ts`
- `test/migrations-golden.test.ts`
- `test/rust-access-derivation-coverage.test.ts`
- `test/rust-cli-parity.serial.test.ts`
- `test/rust-follower-napi.test.ts`
- `test/rust-owner-clients.test.ts`
- `test/scripts/run-rust-served-set.test.ts`
- `test/setup-brain-layout-personal.test.ts`
- `test/source-id-order-collation.test.ts`

</details>

<details><summary>D: 64 files</summary>

- `.github/workflows/persistence-validation.yml`
- `.github/workflows/rust-engine.yml`
- `.github/workflows/rust-multiuser-selfcheck.yml`
- `TODOS.md`
- `behavior-changes.d/agent_text_bidi_controls_escaped.md`
- `behavior-changes.d/agent_text_bidi_marks_escaped.md`
- `behavior-changes.d/agent_text_controls_and_whole_commands.md`
- `behavior-changes.d/managed_git_commit_holds.md`
- `behavior-changes.d/managed_git_exact_fix_commands.md`
- `behavior-changes.d/managed_git_pruned_upstream_pushes.md`
- `changelog.d/effect-recovery-typed.md`
- `changelog.d/managed-git-commit-holds-4.md`
- `changelog.d/managed-git-commit-holds-5.md`
- `changelog.d/managed-git-commit-holds-6.md`
- `changelog.d/managed-git-commit-holds-7.md`
- `changelog.d/managed-git-commit-holds-8.md`
- `changelog.d/managed-git-commit-holds.md`
- `changelog.d/mu-scan-active-deleted.md`
- `changelog.d/rust-engine-mu-served-member-refusals.md`
- `changelog.d/vorflux-row61-managed-prepare-rust.md`
- `changelog.d/vorflux-row64-mirror-retype-rust.md`
- `changelog.d/vorflux-row70-connector-sync-loss.md`
- `changelog.d/vorflux-row70-github-connector-sync-rust.md`
- `docs/ENGINES.md`
- `docs/architecture/canonical-writers.tsv`
- `docs/architecture/key-files/agent-contract.md`
- `docs/architecture/key-files/canonical-reconciliation.md`
- `docs/architecture/key-files/commands-2.md`
- `docs/architecture/key-files/commands-3-continued.md`
- `docs/architecture/key-files/commands-3.md`
- `docs/architecture/key-files/core-persistence-continued.md`
- `docs/architecture/key-files/core-persistence-facts.md`
- `docs/architecture/key-files/core-persistence-git.md`
- `docs/architecture/key-files/core-persistence.md`
- `docs/architecture/key-files/core-services-1.md`
- `docs/architecture/key-files/core-services-2.md`
- `docs/architecture/key-files/core-utilities-2.md`
- `docs/architecture/key-files/engines-2-continued-2.md`
- `docs/architecture/key-files/engines-2-continued.md`
- `docs/architecture/key-files/engines-2-more-continued.md`
- `docs/architecture/key-files/engines-2-purge.md`
- `docs/architecture/key-files/engines-2.md`
- `docs/architecture/key-files/managed-sync-bookkeeping.md`
- `docs/architecture/key-files/skills-continued.md`
- `docs/architecture/system-of-record.md`
- `docs/contracts/public-surface.json`
- `docs/designs/BELIEF_LEDGER.md`
- `docs/designs/RUST_ENGINE.md`
- `docs/designs/RUST_ENGINE_INTERFACES.md`
- `docs/designs/rust-engine/multi-user-server.md`
- `docs/guides/concurrent-writes.md`
- `docs/guides/engine-swap.md`
- `docs/guides/error-codes.md`
- `docs/guides/shared-checkout-git.md`
- `docs/guides/troubleshooting.md`
- `docs/research/rust-engine/txn-rerun-audit.tsv`
- `package.json`
- `scripts/bench-rust-served.ts`
- `scripts/check-engine-sql-dynamic.ts`
- `scripts/check-orphan-modules.mjs`
- `scripts/postgres-arm-weights.json`
- `scripts/run-rust-served-set.sh`
- `scripts/test-weights.json`
- `scripts/test-weights.metadata.json`

</details>
