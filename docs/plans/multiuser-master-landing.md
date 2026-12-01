# Multi-user Rust engine: landing plan for master

Cut against `rust-engine/multiuser` 28f1564ebf (multi-user sync 25, pushed 1:49 AM PST Tue Dec 1; it holds `rust-engine/main` sync 23, 78a45efb18). Master merge-base 89b355cf51. Trunk base: the real `rust-engine/main` merge-base 196d139ffc. There is no synthetic base in this cut.
This is the second recut. The earlier cuts (against 83143fbb16 and e3f4861b49) are in the git history of this file.

## TL;DR

- The branch differs from master in 4,685 files. 3,735 of them (+333,876/-31,371, 29.80 MB of diff) are trunk content: they are byte-identical to `rust-engine/main` at the trunk base. They land with the trunk landings (rust-engine/main to master), not with this plan.
- The multi-user work is 950 files, plus 133 files that equal master 89b355cf51 but are not on `rust-engine/main` yet (the branch merged that master directly). Those files carry no line against master; they ride in the parts only so that each part compiles on the real trunk base.
- This plan cuts the work into 12 parts: 3 Rust parts, 5 TS parts, 2 test parts, one registry/fixture part and one docs/CI part. Each part was applied cumulatively on the trunk base and compiled by itself (`cargo check --locked --tests` for the Rust parts, `tsc --noEmit` for the TS parts). The trunk base compiles by itself (cargo and tsc both clean). With every part applied, the tree equals the head in bytes and in file modes: the tree ids match and the apply-all check shows zero mode changes (Method step 7).
- Every part is at most 1.61 MB post-trunk, under the 2 MB single-review limit, so each takes one ship receipt at its final head. There is no file or line cap.
- S0 is now 153 files (150 source, 1.06 MB post-trunk, +10,990/-474 against the trunk base). It holds the `BrainEngine` interface, its member fragments, the PGLite, Postgres and Rust engines, the error registry, and the files they need to compile. With the real base it carries no trunk-sync lines; 16 of its files equal master and add no line against master.
- No Rust-only part is stable at this head, so part (b) has no receipt. R1 and R2 hold files that lanes L5 (`vorflux/l5-swap-fence-mu`, `vorflux/l5-followups`), LM (`rust-engine/row70a-connectors`) and L4 (`rust-engine/mu-access-lift`) still edit. R1 and R3 also hold test files that the unmerged branch `rust-engine/mu-l2-twins` edits, and R3 builds on R1. All three Rust parts compile on the real trunk base.
- Limit (lane L4 ruling, 2:23 AM PST Tue Dec 1): member keys refused on the served wire until server pins land, about Tue Dec 8. Parts with served-admission files: S0 (28), L0 (1), L3 (5).

## Base commits

| Name | Commit | Use |
|---|---|---|
| Multi-user head | `28f1564ebf` | the recut (sync 25; Rust CLI parity run 46620205737 passed on it) |
| Master merge-base | `89b355cf51` (merged into the multi-user branch directly) | line counts and "bytes vs MB" |
| Trunk base | `196d139ffc` (merge-base of the head and `rust-engine/main`; holds sync 23, 78a45efb18, and master 586d1faab8) | stream split, compile-check base and "post-trunk" numbers |
| `rust-engine/main` now | `41f515bcc3` | the per-part count of files main changed after the trunk base (the next multi-user sync rewrites them) |
| Master now | `605ed568c7` | the per-part count of files master changed after the merge-base |
| PR 10668 | `2af5ef2a25` | on master; an ancestor of the trunk base and of the head |
| Earlier cuts | multi-user 83143fbb16 (trunk 9063ea55b5); multi-user e3f4861b49 (synthetic trunk base) | previous versions of this file |

The next recut reruns the same scripts against the new head and these bases, so it shows as a diff of this file.

## Method

1. Diff: `git diff --numstat 89b355cf51 28f1564ebf` (master merge-base to head), no rename detection.
2. Stream per file: **trunk** when the head content equals the trunk base (196d139ffc); **multi-user** otherwise. Files equal to master 89b355cf51 but not to the trunk base are kept in the parts (zero lines against master) so the compile check sees them.
3. Dependency graph: TS imports at the symbol level (an import of a file new since the sync, or of a name the sync does not export), plus test files that name a changed file by path. The graph is acyclic apart from one 2-file cycle (`src/core/rust-engine/served/session.ts` and `served/session-calls.ts`, kept in one part).
4. Parts: TS files by depth band in that graph; tests after the latest part they need. Then a fix pass: apply the parts cumulatively on a worktree at 196d139ffc, run `tsc`, defer each file that fails to the next part and pull each needed later file forward, until every part compiles. Type-level dependencies (an interface that gains members) are found only by this pass.
5. Line counts per part come from the same numstat. Categories: Rust = `rust/**` source; Rust tests = `rust/**/tests` and `*_tests.rs`; shared TS = `src/**` outside `src/core/rust-engine*`; Rust-engine TS = `src/core/rust-engine*`; tests = `test/**` code; fixtures = `test/fixtures/**` and non-code test data.
6. Bytes = size of `git diff` for the part paths, against the merge-base (MB) and against the trunk base (post-trunk).
7. Apply-all check (bytes and modes): on a worktree at the trunk base, apply each part in order with `git checkout <head> -- <part paths>`, which writes the head's blob and the head's git mode (100755 stays 100755). After each part, the index entries of its files must equal `git ls-tree <head>` (mode and blob) and `git diff --summary` must show no mode change. After the last part, `git add -A && git write-tree` must equal the head's tree id, `git diff --summary <applied> <head>` must show zero `mode change` lines, and the `ls-tree -r` modes must match. Script: `/memory/scripts/muland/recut3/applyall.sh`. Output at this head:

```
R1 files=166 put=166 del=0 index-vs-head modes+blobs=ok (166/166 entries) worktree-mode-changes=0
R2 files=25 put=25 del=0 index-vs-head modes+blobs=ok (25/25 entries) worktree-mode-changes=0
R3 files=34 put=34 del=0 index-vs-head modes+blobs=ok (34/34 entries) worktree-mode-changes=0
S0 files=153 put=153 del=0 index-vs-head modes+blobs=ok (153/153 entries) worktree-mode-changes=0
L0 files=96 put=96 del=0 index-vs-head modes+blobs=ok (96/96 entries) worktree-mode-changes=0
L1 files=47 put=47 del=0 index-vs-head modes+blobs=ok (47/47 entries) worktree-mode-changes=0
L2 files=118 put=118 del=0 index-vs-head modes+blobs=ok (118/118 entries) worktree-mode-changes=0
L3 files=119 put=119 del=0 index-vs-head modes+blobs=ok (119/119 entries) worktree-mode-changes=0
T1 files=59 put=59 del=0 index-vs-head modes+blobs=ok (59/59 entries) worktree-mode-changes=0
T2 files=108 put=108 del=0 index-vs-head modes+blobs=ok (108/108 entries) worktree-mode-changes=0
X files=51 put=51 del=0 index-vs-head modes+blobs=ok (51/51 entries) worktree-mode-changes=0
D files=107 put=107 del=0 index-vs-head modes+blobs=ok (107/107 entries) worktree-mode-changes=0
applied tree 7f7842c4b29a7489eae01d65b4f3716a99bb936c
head tree    7f7842c4b29a7489eae01d65b4f3716a99bb936c
tree ids equal: yes
git diff --summary <applied> <head> | grep -c 'mode change': 0
git diff --stat <applied> <head> files: 0
ls-tree modes differing: 0
scripts/ci-rust-multiuser-selfcheck.sh: applied 100755 head 100755 disk 755
scripts/run-rust-served-set.sh: applied 100755 head 100755 disk 755
```

## Landing size

There is no file cap and no line cap on a Rust landing. The maintainer ruled: "Uncap the landing size please" (5:16 AM PST Wed Nov 25, Slack channel C0CJDTJG5PE, thread 13d536a7, message 1795612594.465559). The merge bot confirmed it at about 6:05 AM PST Sun Nov 29.

One limit stays: a single `/ship` review reads at most 2 MB of diff. So:

- A part of 2 MB or less (post-trunk) takes one `SHIP_RECEIPT` at its final head.
- A part over 2 MB that holds shared TS takes one receipt per area, plus a final check on the combined head.
- A Rust-only part over 2 MB takes the sliced review (`SHIP_REVIEW_SLICED`).

Line counts in this plan (for example the 3,300 added shared-TS lines in part S0, post-trunk) are review-size facts, not limits.

## Parts in order

Lines are added lines against the merge-base; the number in brackets is the multi-user delta (added lines against the trunk base). "Post-trunk bytes" is the diff the reviewer reads once the trunk is on master.

| # | Part | Files (src) | Rust | Rust tests | Shared TS | Rust-engine TS | Tests | Fixtures | Other | Bytes vs MB | Post-trunk bytes | Needs | Status |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 1 | R1: Rust store crate | 166 (134) | 36,511 (17,648) | 17,087 (11,377) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 2.60 MB | 1.53 MB | trunk | late |
| 2 | R2: Rust addon and smoke cases | 25 (23) | 3,136 (1,995) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0.16 MB | 0.11 MB | R1 | late |
| 3 | R3: New Rust test crates and Rust docs | 34 (0) | 0 (0) | 16,379 (16,379) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 1,462 (492) | 0.91 MB | 0.72 MB | R1 | late |
| 4 | S0: TS core: the BrainEngine interface, the three engines, engine SQL, Rust-engine TS, the error registry and the files they need to compile | 153 (150) | 0 (0) | 0 (0) | 16,037 (3,300) | 10,598 (7,601) | 823 (88) | 122 (1) | 0 (0) | 3.15 MB | 1.06 MB | trunk | late |
| 5 | L0: TS follow-on 1 (persistence, doctor checks, Rust-engine helpers) | 96 (84) | 0 (0) | 0 (0) | 2,657 (910) | 1,644 (34) | 1,579 (1,484) | 182 (182) | 0 (0) | 0.77 MB | 0.34 MB | S0 | late |
| 6 | L1: TS follow-on 2 | 47 (33) | 0 (0) | 0 (0) | 514 (739) | 1,194 (108) | 476 (1,348) | 267 (267) | 0 (0) | 0.24 MB | 0.28 MB | S0, L0 | late |
| 7 | L2: TS follow-on 3 (mostly tests and parity helpers) | 118 (63) | 0 (0) | 0 (0) | 355 (452) | 6,705 (927) | 14,465 (4,020) | 7,152 (1,929) | 0 (7) | 2.92 MB | 0.94 MB | S0, L0, L1 | late |
| 8 | L3: TS follow-on 4 (persistence, engine swap, CLI entry points) | 119 (96) | 0 (0) | 0 (0) | 4,058 (1,987) | 2,131 (356) | 6,668 (2,736) | 0 (0) | 0 (0) | 1.58 MB | 0.65 MB | S0, L0, L1, L2 | late |
| 9 | T1: Parity tests (test/engine-parity) | 59 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 14,017 (6,441) | 0 (0) | 0 (0) | 1.07 MB | 0.57 MB | S0, L2, L3 | late |
| 10 | T2: Other tests | 108 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 21,051 (19,736) | 0 (0) | 56 (56) | 1.46 MB | 1.37 MB | S0, L0, L1, L2, L3, T1 | late |
| 11 | X: Residual tests, fixtures and generated registries | 51 (1) | 0 (0) | 0 (0) | 12 (9) | 0 (0) | 772 (506) | 22,467 (3,147) | 505 (1,162) | 2.74 MB | 1.53 MB | L2, T2 | late |
| 12 | D: Docs, CI workflows and scripts | 107 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 6,184 (8,990) | 1.90 MB | 1.61 MB | S0, L3, X | late |

### Review size

| Part | Source files | Shared TS added (MB / post-trunk) | Rust-engine lines added (MB / post-trunk) | Diff (MB / post-trunk) | Review |
|---|---:|---:|---:|---:|---|
| R1 | 134 | 0 / 0 | 53,598 / 29,025 | 2.60 MB / 1.53 MB | one receipt |
| R2 | 23 | 0 / 0 | 3,136 / 1,995 | 0.16 MB / 0.11 MB | one receipt |
| R3 | 0 | 0 / 0 | 17,841 / 16,871 | 0.91 MB / 0.72 MB | one receipt |
| S0 | 150 | 16,037 / 3,300 | 10,598 / 7,601 | 3.15 MB / 1.06 MB | one receipt |
| L0 | 84 | 2,657 / 910 | 1,644 / 34 | 0.77 MB / 0.34 MB | one receipt |
| L1 | 33 | 514 / 739 | 1,194 / 108 | 0.24 MB / 0.28 MB | one receipt |
| L2 | 63 | 355 / 452 | 6,705 / 927 | 2.92 MB / 0.94 MB | one receipt |
| L3 | 96 | 4,058 / 1,987 | 2,131 / 356 | 1.58 MB / 0.65 MB | one receipt |
| T1 | 0 | 0 / 0 | 0 / 0 | 1.07 MB / 0.57 MB | one receipt |
| T2 | 0 | 0 / 0 | 0 / 0 | 1.46 MB / 1.37 MB | one receipt |
| X | 1 | 12 / 9 | 0 / 0 | 2.74 MB / 1.53 MB | one receipt |
| D | 0 | 0 / 0 | 0 / 0 | 1.90 MB / 1.61 MB | one receipt |

Against the merge-base, files the multi-user work changed also carry trunk changes, so several parts exceed 2 MB there. Post-trunk, every part is under 2 MB and takes one receipt.

## Part R1: Rust store crate

- Files: 166 (134 source, 36 new against the trunk base). Paths: `rust/crates/gbrain-store/` (166). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): Rust +36,511 (17,648); Rust tests +17,087 (11,377). Total +53,598/-1,185 (+29,025/-1,044).
- Diff bytes: 2,597,070 vs merge-base; 1,533,591 post-trunk.
- Needs: the trunk only. Compile check: `cargo check --locked --tests -p gbrain-store` and the same with `--features sim` pass on the trunk base plus R1.
- Default-off proof:
  - `rust/crates/gbrain-store/src/lib.rs:284`: `StoreOpenOptions::default()` has `multiuser: false`.
  - `rust/crates/gbrain-store/src/lib.rs:668-670, 683`: multi-user mode is on only by the open option or the brain config key; the sub-switches are read only when it is on.
  - Test `rust/crates/gbrain-store/src/clock_floor.rs:222` (`with_multi_user_mode_off_the_clock_and_the_records_are_untouched`).
  - Test `rust/crates/gbrain-store/src/persistence/claim_fence_tests.rs:595, 907` (`with_multiuser_off_and_no_fence_the_calls_are_what_they_were_and_write_no_lease_key`).
  - The Rust store is not reached on master unless `engine: rust` is set (`src/core/config.ts:757-759`). With multi-user mode off (the default open option), the in-crate tests above prove the clock, the records and the fence calls are unchanged. Run: `cargo test -p gbrain-store` (and the CI step with `GBRAIN_RUST_CONCURRENT_WRITES=1`).
- Status: **late**: 12 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 9 file(s) that active lanes edit: `rust-engine/mu-access-lift` (last commit Tue Dec 1 2:12 AM PST), `rust-engine/mu-l2-twins` (last commit Sun Nov 29 2:19 PM PST), `rust-engine/row70a-connectors` (last commit Mon Nov 30 1:43 PM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 6 file(s) that master changed after the merge-base.
- Content digest at this head: `7d3121a5349de052`.

## Part R2: Rust addon and smoke cases

- Files: 25 (23 source, 8 new against the trunk base). Paths: `rust/crates/gbrain-napi/` (23), `rust/smoke/` (2). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): Rust +3,136 (1,995). Total +3,136/-107 (+1,995/-94).
- Diff bytes: 163,703 vs merge-base; 111,406 post-trunk.
- Needs: R1. Compile check: `cargo check --locked --tests --workspace` passes on the trunk base plus R1 and R2.
- Default-off proof:
  - `rust/crates/gbrain-napi/src/store_binding.rs:89-90, 321`: `multiuser: Option<bool>`, `unwrap_or(false)`: an absent option opens the store as before.
  - The addon passes `multiuser` only when the caller sets it; an absent option keeps the old open. The TS caller that sets it (`src/core/rust-engine/store.ts:412`) lands in a later part, so with R2 alone nothing can turn the mode on.
- Status: **late**: 1 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 2 file(s) that active lanes edit: `rust-engine/mu-access-lift` (last commit Tue Dec 1 2:12 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST).
- Content digest at this head: `146f8c577555edee`.

## Part R3: New Rust test crates and Rust docs

- Files: 34 (0 source, 19 new against the trunk base). Paths: `rust/crates/gbrain-store/` (18), `rust/docs/store/` (15), `rust/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): Rust tests +16,379 (16,379); docs, CI and scripts +1,462 (492). Total +17,841/-160 (+16,871/-28).
- Diff bytes: 909,579 vs merge-base; 720,060 post-trunk.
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
- Status: **late**: 3 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 1 file(s) that active lanes edit: `rust-engine/mu-l2-twins` (last commit Sun Nov 29 2:19 PM PST); 1 file(s) that master changed after the merge-base.
- Content digest at this head: `57e9f78f9ee403b7`.

## Part S0: TS core: the BrainEngine interface, the three engines, engine SQL, Rust-engine TS, the error registry and the files they need to compile

- Files: 153 (150 source, 58 new against the trunk base). Paths: `src/core/rust-engine/` (56), `src/core/engine-sql/` (22), `src/core/` (17), `src/core/persistence/` (14), `src/commands/doctor/` (10), `src/core/policy/` (8), `src/core/engine-members/` (7), `src/core/search/` (3), `src/core/feedback/` (2), `src/core/ops/` (2), `test/engine-parity/` (2), `src/commands/` (1) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +16,037 (3,300); Rust-engine TS +10,598 (7,601); tests +823 (88); fixtures +122 (1). Total +27,580/-2,383 (+10,990/-474).
- Diff bytes: 3,146,721 vs merge-base; 1,055,007 post-trunk.
- Needs: the trunk only. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - `src/core/config.ts:757-759`: engine inference: with no `engine` key the engine is PGLite or Postgres; Rust runs only with an explicit `engine: rust`.
  - `src/core/rust-engine/multiuser-switch.ts:14, 17, 25-27`: the switch: `GBRAIN_RUST_MULTIUSER` (on only when exactly `1`) and config key `engine.rust.multiuser`; default off.
  - `src/core/rust-engine/multiuser-switch.ts:73-75`: each sub-switch needs the store opened multi-user and its own variable set to `1`.
  - `src/core/rust-engine/served/engine.ts:41`: `if (!rustMultiuserFromEnv(env)) return null;`: no served client without the switch.
  - `src/core/rust-engine/store.ts:412`: the store open passes `multiuser: true` only when the switch is on.
  - Not behind the switch where it is shared TS. Its default-off proof is the same as the other shared-TS parts: the goldens and the PGLite and Postgres parity suite pass unchanged. The Rust-engine TS in it is reached only through `engine: rust` (anchors above, in the part that holds them).
- Status: **late**: 5 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 19 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Mon Nov 30 1:06 PM PST), `rust-engine/mu-close-l3` (last commit Fri Nov 27 7:38 PM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 5 file(s) that master changed after the merge-base.
- 16 file(s) here equal master 89b355cf51 and are not on `rust-engine/main` yet: zero lines against master, kept for the compile check.
- Limit: member keys refused on the served wire until server pins land (about Tue Dec 8). This part holds 28 served-admission file(s): `src/core/member-claim.ts`, `src/core/member-refusal.ts`, `src/core/rust-engine/member-access.ts`, `src/core/rust-engine/served/auth.ts`, `src/core/rust-engine/served/client-files.ts`, `src/core/rust-engine/served/client.ts`, `src/core/rust-engine/served/engine.ts`, `src/core/rust-engine/served/errors.ts` ....
- No file is split (per the ruling "keep L3 whole, no product-code split"). The fix pass pulled the engine core and its imports into S0; the TS parts after it needed only a few deferrals. Review: one `SHIP_RECEIPT` at its final head (1.06 MB post-trunk).
- Content digest at this head: `377ac33f1451e527`.

## Part L0: TS follow-on 1 (persistence, doctor checks, Rust-engine helpers)

- Files: 96 (84 source, 13 new against the trunk base). Paths: `src/shadow/` (12), `src/core/persistence/` (11), `src/commands/` (10), `src/core/rust-engine/` (8), `test/` (7), `src/core/` (6), `src/core/ops/` (5), `src/cli/` (3), `src/commands/doctor/` (3), `test/engine-parity/` (3), `src/core/access/` (2), `src/core/belief/` (2) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +2,657 (910); Rust-engine TS +1,644 (34); tests +1,579 (1,484); fixtures +182 (182). Total +6,062/-1,133 (+2,610/-309).
- Diff bytes: 766,721 vs merge-base; 342,732 post-trunk.
- Needs: S0. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - The shared-TS lines in this part (910 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 2 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 6 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Mon Nov 30 1:06 PM PST), `rust-engine/mu-access-lift` (last commit Tue Dec 1 2:12 AM PST), `rust-engine/mu-l2-twins` (last commit Sun Nov 29 2:19 PM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 16 file(s) that master changed after the merge-base.
- 22 file(s) here equal master 89b355cf51 and are not on `rust-engine/main` yet: zero lines against master, kept for the compile check.
- Limit: member keys refused on the served wire until server pins land (about Tue Dec 8). This part holds 1 served-admission file(s): `src/commands/serve-http-registration.ts`.
- Content digest at this head: `bb302ef064fa432b`.

## Part L1: TS follow-on 2

- Files: 47 (33 source, 9 new against the trunk base). Paths: `test/` (12), `src/core/rust-engine/` (11), `src/core/persistence/` (5), `src/core/skills/` (4), `src/core/ai/` (3), `src/core/context/` (2), `src/core/search/` (2), `src/core/cycle/` (1), `src/core/engine-swap/` (1), `src/core/minions/` (1), `src/core/ops/` (1), `src/core/think/` (1) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +514 (739); Rust-engine TS +1,194 (108); tests +476 (1,348); fixtures +267 (267). Total +2,451/-139 (+2,462/-208).
- Diff bytes: 240,280 vs merge-base; 279,326 post-trunk.
- Needs: S0, L0. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - The shared-TS lines in this part (739 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 2 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Mon Nov 30 1:06 PM PST), `rust-engine/mu-served-proofs` (last commit Sun Nov 29 6:19 PM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST); 8 file(s) that master changed after the merge-base.
- 11 file(s) here equal master 89b355cf51 and are not on `rust-engine/main` yet: zero lines against master, kept for the compile check.
- Content digest at this head: `092267550115f0ba`.

## Part L2: TS follow-on 3 (mostly tests and parity helpers)

- Files: 118 (63 source, 24 new against the trunk base). Paths: `src/core/rust-engine/` (51), `test/` (30), `test/engine-parity/` (9), `test/helpers/` (7), `src/core/persistence/` (3), `src/core/minions/` (2), `test/fixtures/served-member-lists/` (2), `test/rust-stop-pins/` (2), `test/scripts/` (2), `scripts/` (1), `src/cli/commands/` (1), `src/commands/` (1) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +355 (452); Rust-engine TS +6,705 (927); tests +14,465 (4,020); fixtures +7,152 (1,929); docs, CI and scripts +0 (7). Total +28,677/-1,797 (+7,335/-689).
- Diff bytes: 2,922,990 vs merge-base; 940,083 post-trunk.
- Needs: S0, L0, L1. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - The shared-TS lines in this part (452 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 11 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 12 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Mon Nov 30 1:06 PM PST), `rust-engine/mu-close-l3` (last commit Fri Nov 27 7:38 PM PST), `rust-engine/mu-served-proofs` (last commit Sun Nov 29 6:19 PM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST), `rust-engine/row70a-connectors` (last commit Mon Nov 30 1:43 PM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST); 6 file(s) that master changed after the merge-base.
- 10 file(s) here equal master 89b355cf51 and are not on `rust-engine/main` yet: zero lines against master, kept for the compile check.
- Content digest at this head: `6010d4e0a5155c53`.

## Part L3: TS follow-on 4 (persistence, engine swap, CLI entry points)

- Files: 119 (96 source, 22 new against the trunk base). Paths: `src/core/persistence/` (29), `src/core/rust-engine/` (21), `test/` (12), `src/commands/` (11), `test/helpers/` (7), `src/core/engine-swap/` (6), `src/core/` (5), `src/core/facts/` (4), `src/core/minions/` (3), `src/mcp/` (3), `test/engine-parity/` (3), `src/core/cycle/` (2) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +4,058 (1,987); Rust-engine TS +2,131 (356); tests +6,668 (2,736). Total +12,857/-3,662 (+5,079/-575).
- Diff bytes: 1,578,652 vs merge-base; 647,041 post-trunk.
- Needs: S0, L0, L1, L2. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - `src/core/engine-construct.ts:21`: `case 'rust'`: the only path that reaches the Rust engine and the served target.
  - The shared-TS lines in this part (1,987 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 1 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 14 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Mon Nov 30 1:06 PM PST), `rust-engine/mu-access-lift` (last commit Tue Dec 1 2:12 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/row70a-connectors` (last commit Mon Nov 30 1:43 PM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 1 file(s) that master changed after the merge-base.
- 8 file(s) here equal master 89b355cf51 and are not on `rust-engine/main` yet: zero lines against master, kept for the compile check.
- Limit: member keys refused on the served wire until server pins land (about Tue Dec 8). This part holds 5 served-admission file(s): `src/commands/serve-http-access.ts`, `src/commands/serve-http-mcp.ts`, `src/commands/serve-http.ts`, `src/core/rust-engine/served/http-session.ts`, `src/core/rust-engine/served/owner-token.ts`.
- Content digest at this head: `749a8a22b6ff6d28`.

## Part T1: Parity tests (test/engine-parity)

- Files: 59 (0 source, 33 new against the trunk base). Paths: `test/engine-parity/` (59). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): tests +14,017 (6,441). Total +14,017/-26 (+6,441/-141).
- Diff bytes: 1,065,335 vs merge-base; 571,512 post-trunk.
- Needs: S0, L2, L3. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - Test-only. These are the parity cases; they prove the PGLite and Postgres answers are unchanged and the Rust answers match them.
- Status: **late**: 5 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Mon Nov 30 1:06 PM PST), `rust-engine/row70a-connectors` (last commit Mon Nov 30 1:43 PM PST).
- L3b input: the served remote read proofs (107 unproven reads, 26 new test files under `test/engine-parity/`, branch `rust-engine/mu-served-proofs`) join this part as they merge to the multi-user branch, last files by 6 PM PST Fri Dec 4. Status for those files: late but before the cut. They are test-only and add no default-on gap.
- Content digest at this head: `538900a5a6cd4548`.

## Part T2: Other tests

- Files: 108 (0 source, 79 new against the trunk base). Paths: `test/` (101), `test/helpers/` (2), `test/pathological/` (2), `scripts/` (1), `test/e2e/` (1), `test/scripts/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): tests +21,051 (19,736); docs, CI and scripts +56 (56). Total +21,107/-84 (+19,792/-77).
- Diff bytes: 1,456,298 vs merge-base; 1,369,651 post-trunk.
- Needs: S0, L0, L1, L2, L3, T1. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - Test `test/rust-multiuser-switch-callers.test.ts:41-42` (`environment-only reads of the switch appear only in the named files`).
  - Test `test/rust-multiuser-config-route-sites.serial.test.ts` (`every config route site reads the switch through the one helper`).
  - Test `test/rust-multiuser-single-host.test.ts:83` (`a single host with no fence: protected calls are unchanged`).
  - Test `test/rust-engine-construct.test.ts:170-171` (``storeCapabilities({ multiuser: false })` keeps the single-host capability set`).
  - Test-only.
- Status: **late**: 2 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 18 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Mon Nov 30 1:06 PM PST), `rust-engine/mu-access-lift` (last commit Tue Dec 1 2:12 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 6 file(s) that master changed after the merge-base.
- 12 file(s) here equal master 89b355cf51 and are not on `rust-engine/main` yet: zero lines against master, kept for the compile check.
- Content digest at this head: `e97fbec871445750`.

## Part X: Residual tests, fixtures and generated registries

- Files: 51 (1 source, 7 new against the trunk base). Paths: `test/fixtures/goldens/` (17), `scripts/` (10), `test/scripts/` (9), `test/` (8), `test/engine-parity/` (2), `llms-full.txt` (1), `scripts/persistence/` (1), `src/core/` (1), `test/fixtures/access-derivation-coverage/` (1), `test/rust-stop-pins/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +12 (9); tests +772 (506); fixtures +22,467 (3,147); docs, CI and scripts +505 (1,162). Total +23,756/-2,832 (+4,824/-1,179).
- Diff bytes: 2,744,831 vs merge-base; 1,529,291 post-trunk.
- Needs: L2, T2. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - Registries, goldens and fixtures. A golden change here is a recorded behaviour change: each one must name the part whose code changed the output. Registries (module-size limits, serial files, baselines, tallies) are regenerated per part, not hand-split.
- Status: **late**: 7 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 7 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Mon Nov 30 1:06 PM PST), `rust-engine/mu-access-lift` (last commit Tue Dec 1 2:12 AM PST), `rust-engine/mu-served-proofs` (last commit Sun Nov 29 6:19 PM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST), `rust-engine/row70a-connectors` (last commit Mon Nov 30 1:43 PM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 21 file(s) that master changed after the merge-base.
- 17 file(s) here equal master 89b355cf51 and are not on `rust-engine/main` yet: zero lines against master, kept for the compile check.
- Content digest at this head: `1a9a25e02c9f5ce8`.

## Part D: Docs, CI workflows and scripts

- Files: 107 (0 source, 41 new against the trunk base). Paths: `changelog.d/` (24), `docs/architecture/key-files/` (22), `docs/guides/` (12), `behavior-changes.d/` (11), `scripts/` (11), `.github/workflows/` (5), `docs/` (4), `docs/designs/` (3), `.gstack/` (2), `docs/designs/rust-engine/` (2), `.gitignore` (1), `CONTRIBUTING.md` (1) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): docs, CI and scripts +6,184 (8,990). Total +6,184/-388 (+8,990/-5,874).
- Diff bytes: 1,896,548 vs merge-base; 1,605,405 post-trunk.
- Needs: S0, L3, X. Compile check: `tsc --noEmit` passes on the trunk base plus every part up to this one.
- Default-off proof:
  - Docs, CI and scripts. CI adds the optimistic-store unit step (`GBRAIN_RUST_CONCURRENT_WRITES=1 cargo test -p gbrain-store`), replaces the managed-hold parity step with "Managed mode on a multi-user Rust brain" and adds `.github/workflows/rust-multiuser-selfcheck.yml`. None of these change master behaviour; they add test lanes.
- Status: **late**: 5 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 10 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Mon Nov 30 1:06 PM PST), `rust-engine/mu-close-l3` (last commit Fri Nov 27 7:38 PM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST), `rust-engine/row70a-connectors` (last commit Mon Nov 30 1:43 PM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 26 file(s) that master changed after the merge-base.
- 37 file(s) here equal master 89b355cf51 and are not on `rust-engine/main` yet: zero lines against master, kept for the compile check.
- Content digest at this head: `bb37724ff96a64e7`.

## Inputs from other lanes

- **Served remote read proofs (lane L3b).** Of 283 remote reads, 171 are proven byte-for-byte against the in-process answer, 107 are not proven yet, 4 are exclusion candidates (ruled by lane L3, group g1) and 1 is held (`readBeliefCoverageEvents`, waits on L3 g1). The 107 land as 26 new test files by 6 PM PST Fri Dec 4, ranked by privacy and wrong-answer risk: ranks 1-4 (pages policy, sources, access control, persistence journal; 29 reads) Mon Nov 30; ranks 5-10 (pages, raw data, page body, links, files, page versions; 55 total) Tue Dec 1; ranks 11-14 (78 total) Wed Dec 2; ranks 15-21 (101 total) Thu Dec 3; ranks 22-26 (107) noon Fri Dec 4. They ride with part T1.
- **The one condition that changes the cut:** a real difference between a remote and an in-process answer becomes a decision and only that file slips. A slip in ranks 1-10 (privacy) blocks default-on until it is fixed.
- **Guard rows for the 19 typed reads** come from lane L3 (a named list by Tue Dec 1). They are an L3 item, not part of the L3b files.

## Risks

1. **The trunk must land first.** Every part was compiled on top of the real trunk base (`rust-engine/main` at the merge-base). Measured against master, each part also carries the trunk changes in the same files. Until the trunk landings (rust-engine/main to master) merge, no part can be reviewed at the post-trunk size.
2. **The TS parts are type-coupled.** The `BrainEngine` interface and its member fragments gain members that every engine must implement, so they move with the PGLite, Postgres and Rust engines in one part (S0). A later change that adds an interface member reorders the cut.
3. **Shadow adapter version.** Earlier trunk parts each needed a shadow adapter version bump at merge. No bump is planned here; if a part needs one, it takes the highest version on any branch plus one (at least 41).
4. **Registries per part.** Module-size limits, serial files, structural suites, the Postgres unit arms, the SQL and read baselines, the Rust tallies, the coverage table, the export and SQL-text goldens, the served member lists, the CLI flag registry and `llms-full.txt` must be regenerated for each part, or a part fails CI on a row for a file it does not hold. Part X holds what is left.
5. **Each part must pass full CI by itself.** The compile checks above prove types and Rust builds only, not test results.
6. **Late lanes.** Files that active lanes still edit change the part digests. A receipt pinned to a head goes stale when a later Rust part it builds on changes (R2 and R3 build on R1).
7. **Shared code is not behind the switch.** Shared TS in S0 and the L parts runs on master's default engines. Its default-off proof is the golden and parity gates, not a switch.

## Accepted losses (named)

1. **Master residue.** 133 files equal master 89b355cf51 but are not on `rust-engine/main` yet (the branch merged that master directly). They add zero lines against master and ride in the parts only so that each part compiles on the real trunk base.
2. **Main moved past the trunk base.** At the recut, `rust-engine/main` (41f515bcc3) is 104 commits past the trunk base 196d139ffc, in 96 files. Part files that main changed after the base are marked late; the next sync rewrites them.
3. **`src/core/error-registry.ts` moved to S0.** The first fix pass left S0 with 5 files that failed `tsc`: the error-code union lives in the error registry, which S0 reaches through `src/core/ops/contract.ts`, and the fix pass does not pull transitive imports. Moving the registry to S0 made every part compile in one pass.

## (b) Ship receipts for stable Rust-only parts

None at 28f1564ebf. No Rust-only part is stable at this head, so `/ship` was not run on any part. A lane counts as editing a part when merging the lane tip into the head changes a file of the part (`git merge-tree`), so edits the head already holds do not count.

| Part | Pending edits from unmerged lanes |
|---|---|
| R1 | `rust-engine/mu-access-lift`: `gbrain-store/src/scope.rs`, `gbrain-store/src/scope/tests.rs`; `rust-engine/mu-l2-twins`: `gbrain-store/tests/common/mu.rs`, `gbrain-store/tests/multi_writer_conformance.rs`; `rust-engine/row70a-connectors`: `gbrain-store/src/persistence.rs`; `vorflux/l5-followups`: `gbrain-store/src/consumers.rs`, `gbrain-store/src/leases.rs`, `gbrain-store/src/leases_tests.rs`, `gbrain-store/src/lib.rs`; `vorflux/l5-swap-fence-mu`: `gbrain-store/src/consumers.rs`, `gbrain-store/src/leases.rs`, `gbrain-store/src/leases_tests.rs`, `gbrain-store/src/lib.rs` |
| R2 | `rust-engine/mu-access-lift`: `gbrain-napi/src/families/access_scope.rs`; `vorflux/l5-followups`: `gbrain-napi/src/store_binding.rs`; `vorflux/l5-swap-fence-mu`: `gbrain-napi/src/store_binding.rs` |
| R3 | `rust-engine/mu-l2-twins`: `gbrain-store/tests/multi_writer_log.rs` (and R3 builds on R1) |

Each Rust part gets its receipt (sliced review if a part grows over 2 MB) at the first head where those lanes have merged or closed and the part digest stops moving.

Lane state at 2:35 AM PST Tue Dec 1: lane L1 (780bce6994) is merged into the multi-user branch. Not merged, and their files are marked late: L5 `vorflux/l5-swap-fence-mu` 0a1fa3fa20 and `vorflux/l5-followups` 907795153d; LM `rust-engine/row70a-connectors` ba8dc7cbff; L4 `rust-engine/mu-access-lift` d98935c58f; L3 `rust-engine/mu-a1-guards` d8cdb39f27 (lane L3 drops 3 a1-arg-guards rows on g3). Lane names here are the landing lanes, not the part names L0-L3.

Dates: the outer date is before Sun Dec 6 PST (the brief says "before Thu Dec 6"; Dec 6 2026 is a Sunday, and the date stands). The working target for the receipts is Thu Dec 3.

## (c) Shared-TS files outside `rust/` and the Rust-engine dirs

Every multi-user file outside `rust/` and `src/core/rust-engine*`, grouped by area. Trunk-content files are not listed: they ride the trunk landings. "MB" is against the master merge-base; "Multiuser" is against the trunk base.

| Area | Files | MB +/- | Multiuser +/- |
|---|---:|---:|---:|
| CLI | 36 | +302/-242 | +1,005/-146 |
| MCP | 9 | +122/-91 | +75/-10 |
| Core ops | 210 | +19,731/-6,066 | +5,401/-691 |
| Shadow and engine swap | 24 | +3,478/-190 | +916/-179 |
| Tests | 310 | +90,041/-2,898 | +41,885/-759 |
| CI workflows | 5 | +228/-11 | +298/-97 |
| Docs | 89 | +4,427/-343 | +2,811/-141 |
| Scripts and registries | 27 | +2,090/-1,603 | +7,106/-6,689 |
| **Total** | 710 | +120,419/-11,444 | +59,497/-8,712 |

#### CLI (36 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/commands/auth-rust-server-owner.ts` | +38/-0 | +38/-0 | L3 | access and privacy |
| `src/commands/auth.ts` | +73/-57 | +2/-0 | L3 | access and privacy |
| `src/cli/commands/doctor.ts` | +0/-0 | +4/-2 | L2 | docs |
| `src/cli/enforced-member-classes.ts` | +0/-0 | +1/-1 | L0 | docs |
| `src/cli/equals-readers.ts` | +0/-0 | +2/-2 | L0 | docs |
| `src/cli/help/doctor.ts` | +0/-0 | +3/-1 | L0 | docs |
| `src/cli/subcommands.ts` | +0/-0 | +1/-1 | L0 | docs |
| `src/commands/agent-register.ts` | +45/-50 | +6/-7 | L0 | docs |
| `src/commands/hook-policy.ts` | +0/-0 | +113/-0 | L3 | docs |
| `src/commands/hook.ts` | +0/-0 | +13/-2 | L3 | docs |
| `src/commands/jobs/submit.ts` | +0/-0 | +6/-4 | L0 | docs |
| `src/commands/mcp-provision.ts` | +18/-10 | +8/-1 | L0 | docs |
| `src/commands/policy-setup.ts` | +0/-0 | +203/-0 | L3 | docs |
| `src/commands/policy.ts` | +0/-0 | +45/-3 | L3 | docs |
| `src/commands/propose.ts` | +0/-0 | +6/-3 | L0 | docs |
| `src/commands/skill-save-log.ts` | +0/-0 | +8/-7 | L0 | docs |
| `src/commands/skillify.ts` | +0/-0 | +23/-15 | L0 | docs |
| `src/commands/skills-loop.ts` | +0/-0 | +183/-57 | L2 | docs |
| `src/commands/doctor.ts` | +0/-0 | +19/-6 | S0 | doctor |
| `src/commands/doctor/alert.ts` | +0/-0 | +6/-3 | S0 | doctor |
| `src/commands/doctor/budget.ts` | +17/-1 | +11/-0 | S0 | doctor |
| `src/commands/doctor/checks/graph-health.ts` | +6/-28 | +6/-3 | S0 | doctor |
| `src/commands/doctor/checks/parked-effects.ts` | +5/-11 | +2/-1 | L0 | doctor |
| `src/commands/doctor/checks/people-promotions.ts` | +4/-0 | +4/-0 | L0 | doctor |
| `src/commands/doctor/checks/policy-hook.ts` | +0/-0 | +46/-0 | S0 | doctor |
| `src/commands/doctor/checks/policy-served.ts` | +0/-0 | +33/-0 | S0 | doctor |
| `src/commands/doctor/checks/privacy-label-ignored.ts` | +2/-16 | +33/-8 | S0 | doctor |
| `src/commands/doctor/context.ts` | +0/-0 | +3/-0 | S0 | doctor |
| `src/commands/doctor/last-known.ts` | +3/-8 | +3/-2 | S0 | doctor |
| `src/commands/doctor/priority.ts` | +0/-0 | +112/-0 | S0 | doctor |
| `src/commands/doctor/registry.ts` | +15/-5 | +7/-2 | S0 | doctor |
| `src/commands/doctor/wave-checks.ts` | +11/-1 | +11/-1 | L0 | doctor |
| `src/commands/engine-shadow-replay.ts` | +1/-1 | +1/-1 | L0 | engine swap and shadow |
| `src/commands/embed.ts` | +7/-5 | +4/-1 | L0 | sync, git and connectors |
| `src/commands/sources-git-gap.ts` | +37/-45 | +19/-8 | L0 | sync, git and connectors |
| `src/commands/sync/operator.ts` | +20/-4 | +20/-4 | L3 | sync, git and connectors |

#### MCP (9 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/commands/serve-http-access.ts` | +4/-3 | +3/-0 | L3 | MCP and HTTP |
| `src/commands/serve-http-mcp.ts` | +33/-50 | +6/-4 | L3 | MCP and HTTP |
| `src/commands/serve-http-registration.ts` | +16/-19 | +4/-0 | L0 | MCP and HTTP |
| `src/commands/serve-http.ts` | +4/-2 | +2/-1 | L3 | MCP and HTTP |
| `src/commands/serve.ts` | +6/-0 | +6/-0 | L3 | MCP and HTTP |
| `src/mcp/dispatch.ts` | +6/-1 | +6/-1 | L3 | MCP and HTTP |
| `src/mcp/http-transport.ts` | +23/-16 | +14/-4 | L3 | MCP and HTTP |
| `src/mcp/resolve-ipc-binding.ts` | +0/-0 | +4/-0 | L3 | MCP and HTTP |
| `src/mcp/session-dispatch.ts` | +30/-0 | +30/-0 | L0 | MCP and HTTP |

#### Core ops (210 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/core/access/owner.ts` | +8/-3 | +7/-2 | L0 | access and privacy |
| `src/core/access/policy-migrate.ts` | +12/-8 | +3/-1 | L0 | access and privacy |
| `src/core/access/policy.ts` | +52/-89 | +3/-2 | L3 | access and privacy |
| `src/core/consent.ts` | +14/-8 | +14/-8 | L3 | access and privacy |
| `src/core/eligibility/registry.ts` | +0/-0 | +1/-1 | L0 | access and privacy |
| `src/core/eligibility/scan.ts` | +25/-45 | +2/-0 | L0 | access and privacy |
| `src/core/member-claim.ts` | +76/-0 | +76/-0 | S0 | access and privacy |
| `src/core/secret-store/store.ts` | +39/-83 | +2/-0 | L0 | access and privacy |
| `src/core/trust/page-handlers.ts` | +13/-9 | +10/-4 | S0 | access and privacy |
| `src/core/write-gate-recheck.ts` | +9/-5 | +9/-5 | L0 | access and privacy |
| `src/core/belief/backfill.ts` | +12/-9 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/belief/projection-point.ts` | +3/-0 | +3/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/belief/purge-mirror.ts` | +50/-27 | +18/-2 | L0 | brain ops (facts, pages, cycle) |
| `src/core/cycle/decide-slot.ts` | +2/-3 | +2/-3 | L1 | brain ops (facts, pages, cycle) |
| `src/core/cycle/extract-atoms-batch-route.ts` | +7/-0 | +7/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/cycle/extract-takes.ts` | +44/-24 | +25/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/cycle/phantom-redirect.ts` | +16/-52 | +5/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/backstop.ts` | +17/-4 | +16/-3 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/conversation-memo.ts` | +27/-13 | +3/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/facts/fence-write.ts` | +7/-12 | +5/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/forget.ts` | +26/-50 | +14/-5 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/proposal-supersede.ts` | +11/-14 | +4/-0 | S0 | brain ops (facts, pages, cycle) |
| `src/core/facts/purge.ts` | +58/-125 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/facts/unfenced-facts.ts` | +16/-40 | +5/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/mentions/pass.ts` | +86/-144 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/page-body/projection.ts` | +29/-69 | +9/-3 | L3 | brain ops (facts, pages, cycle) |
| `src/core/page-body/rechunk.ts` | +16/-34 | +4/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/page-body/segment-derive.ts` | +35/-22 | +4/-0 | S0 | brain ops (facts, pages, cycle) |
| `src/core/page-body/segmented-embedding.ts` | +21/-56 | +6/-3 | L3 | brain ops (facts, pages, cycle) |
| `src/core/page-state/guards.ts` | +4/-0 | +4/-0 | S0 | brain ops (facts, pages, cycle) |
| `src/core/page-state/projections.ts` | +46/-114 | +7/-2 | L2 | brain ops (facts, pages, cycle) |
| `src/core/repair/keep-db-policy.ts` | +1/-0 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/repair/label-write.ts` | +15/-5 | +14/-1 | L3 | brain ops (facts, pages, cycle) |
| `src/core/repair/secret-spans.ts` | +63/-61 | +6/-2 | L0 | brain ops (facts, pages, cycle) |
| `src/core/wakeshift/drain.ts` | +39/-124 | +9/-4 | L3 | brain ops (facts, pages, cycle) |
| `src/core/ai/decide/config.ts` | +27/-0 | +27/-0 | L0 | docs |
| `src/core/ai/decide/index.ts` | +2/-3 | +2/-3 | L1 | docs |
| `src/core/ai/decide/review-lane.ts` | +6/-7 | +4/-5 | L1 | docs |
| `src/core/ai/decide/sweep.ts` | +3/-4 | +3/-4 | L1 | docs |
| `src/core/backfill-effective-date.ts` | +19/-16 | +13/-4 | L0 | docs |
| `src/core/config-snapshot.ts` | +13/-3 | +8/-4 | S0 | docs |
| `src/core/context/policy-hook-ipc.ts` | +0/-0 | +68/-0 | S0 | docs |
| `src/core/context/recall-needed.ts` | +2/-3 | +2/-3 | L1 | docs |
| `src/core/context/resolve-ipc.ts` | +1/-1 | +24/-1 | L1 | docs |
| `src/core/doctor-categories.ts` | +2/-0 | +4/-0 | S0 | docs |
| `src/core/doctor-priority.ts` | +1/-1 | +124/-0 | S0 | docs |
| `src/core/doctor-remote-tier.ts` | +0/-0 | +2/-1 | L0 | docs |
| `src/core/ledger/store.ts` | +2/-2 | +109/-9 | S0 | docs |
| `src/core/member-refusal.ts` | +27/-0 | +27/-0 | S0 | docs |
| `src/core/onboard/propose-accept.ts` | +0/-0 | +6/-1 | L0 | docs |
| `src/core/operation-manifest.generated.ts` | +0/-0 | +27/-1 | L0 | docs |
| `src/core/policy/approvals.ts` | +0/-0 | +76/-12 | S0 | docs |
| `src/core/policy/authority.ts` | +0/-0 | +3/-0 | S0 | docs |
| `src/core/policy/check.ts` | +0/-0 | +3/-1 | L0 | docs |
| `src/core/policy/dispatch-guard.ts` | +0/-0 | +3/-1 | L0 | docs |
| `src/core/policy/enforcement.ts` | +0/-0 | +1/-1 | S0 | docs |
| `src/core/policy/hook-serve.ts` | +0/-0 | +182/-0 | S0 | docs |
| `src/core/policy/hook.ts` | +0/-0 | +110/-0 | L3 | docs |
| `src/core/policy/hosted.ts` | +0/-0 | +73/-0 | L3 | docs |
| `src/core/policy/post-spool.ts` | +0/-0 | +81/-0 | S0 | docs |
| `src/core/policy/served.ts` | +0/-0 | +196/-0 | S0 | docs |
| `src/core/policy/store.ts` | +2/-2 | +1/-1 | S0 | docs |
| `src/core/policy/tool-map.ts` | +0/-0 | +213/-0 | S0 | docs |
| `src/core/setup/openclaw-skill-plugin-code.ts` | +0/-0 | +110/-4 | L2 | docs |
| `src/core/setup/policy-hook.ts` | +0/-0 | +275/-0 | S0 | docs |
| `src/core/skills/candidates.ts` | +0/-0 | +132/-0 | L1 | docs |
| `src/core/skills/check.ts` | +0/-0 | +4/-1 | L0 | docs |
| `src/core/skills/drafts.ts` | +0/-0 | +73/-28 | L1 | docs |
| `src/core/skills/resolver/hook-lane.ts` | +0/-0 | +3/-1 | L1 | docs |
| `src/core/skills/surfaced.ts` | +0/-0 | +99/-0 | L0 | docs |
| `src/core/skills/versions.ts` | +0/-0 | +33/-16 | L1 | docs |
| `src/core/think/decide.ts` | +2/-3 | +2/-3 | L1 | docs |
| `src/core/minions/claim-fences.ts` | +72/-0 | +72/-0 | L2 | jobs and leases |
| `src/core/minions/queue.ts` | +214/-1426 | +33/-22 | L3 | jobs and leases |
| `src/core/minions/types.ts` | +6/-0 | +6/-0 | L1 | jobs and leases |
| `src/core/minions/watchdog-attribution.ts` | +4/-44 | +2/-1 | L2 | jobs and leases |
| `src/core/minions/worker-fence.ts` | +97/-0 | +97/-0 | L3 | jobs and leases |
| `src/core/minions/worker.ts` | +39/-33 | +10/-2 | L3 | jobs and leases |
| `src/core/page-embedding-lease.ts` | +12/-12 | +7/-3 | L3 | jobs and leases |
| `src/core/agent-markers.ts` | +34/-4 | +34/-4 | L3 | op contract and agent output |
| `src/core/agent-output.ts` | +91/-16 | +85/-16 | S0 | op contract and agent output |
| `src/core/cli-flag-registry.generated.ts` | +12/-12 | +9/-9 | X | op contract and agent output |
| `src/core/error-registry.ts` | +27/-5 | +66/-4 | S0 | op contract and agent output |
| `src/core/operation-load.ts` | +57/-4 | +39/-3 | L3 | op contract and agent output |
| `src/core/operation-loaders.generated.ts` | +0/-0 | +1/-0 | L0 | op contract and agent output |
| `src/core/ops/backlinks-paged.ts` | +15/-11 | +5/-1 | L0 | op contract and agent output |
| `src/core/ops/context.ts` | +25/-9 | +14/-1 | S0 | op contract and agent output |
| `src/core/ops/jobs.ts` | +2/-2 | +17/-13 | L0 | op contract and agent output |
| `src/core/ops/ledger.ts` | +0/-0 | +2/-0 | L0 | op contract and agent output |
| `src/core/ops/loops.ts` | +42/-33 | +3/-2 | L0 | op contract and agent output |
| `src/core/ops/policy.ts` | +0/-0 | +15/-1 | L3 | op contract and agent output |
| `src/core/ops/propose.ts` | +0/-0 | +1/-1 | L0 | op contract and agent output |
| `src/core/ops/request-tools.ts` | +28/-17 | +20/-3 | S0 | op contract and agent output |
| `src/core/ops/takes.ts` | +10/-24 | +3/-1 | L1 | op contract and agent output |
| `src/core/shell-quote.ts` | +30/-1 | +30/-1 | S0 | op contract and agent output |
| `src/core/verbs.ts` | +3/-1 | +3/-1 | S0 | op contract and agent output |
| `src/core/persistence/activation.ts` | +18/-17 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/atom-maintenance.ts` | +10/-76 | +1/-0 | S0 | persistence and managed sync |
| `src/core/persistence/authority.ts` | +24/-10 | +1/-1 | L0 | persistence and managed sync |
| `src/core/persistence/bounded-reads.ts` | +32/-6 | +2/-0 | L3 | persistence and managed sync |
| `src/core/persistence/concept-rebuild.ts` | +30/-98 | +1/-0 | L3 | persistence and managed sync |
| `src/core/persistence/connector-checkpoint-migration.ts` | +41/-43 | +1/-0 | L0 | persistence and managed sync |
| `src/core/persistence/consumer-election.ts` | +77/-5 | +53/-6 | S0 | persistence and managed sync |
| `src/core/persistence/consumer-heartbeat.ts` | +23/-37 | +2/-1 | S0 | persistence and managed sync |
| `src/core/persistence/consumer.ts` | +73/-79 | +9/-2 | S0 | persistence and managed sync |
| `src/core/persistence/coordinator.ts` | +75/-32 | +22/-5 | L2 | persistence and managed sync |
| `src/core/persistence/deactivation.ts` | +27/-46 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/effect-facts.ts` | +14/-22 | +2/-1 | L2 | persistence and managed sync |
| `src/core/persistence/effect-git.ts` | +133/-48 | +133/-48 | L1 | persistence and managed sync |
| `src/core/persistence/effect-journal.ts` | +57/-90 | +26/-13 | L3 | persistence and managed sync |
| `src/core/persistence/effect-links.ts` | +24/-18 | +22/-14 | L3 | persistence and managed sync |
| `src/core/persistence/effect-model.ts` | +6/-1 | +6/-1 | L3 | persistence and managed sync |
| `src/core/persistence/effect-retry.ts` | +10/-14 | +3/-2 | L0 | persistence and managed sync |
| `src/core/persistence/effect-settle.ts` | +10/-5 | +10/-5 | L1 | persistence and managed sync |
| `src/core/persistence/effects.ts` | +49/-44 | +34/-11 | L3 | persistence and managed sync |
| `src/core/persistence/embedding-noop-settle.ts` | +8/-33 | +1/-0 | L0 | persistence and managed sync |
| `src/core/persistence/fenced-members.ts` | +70/-0 | +70/-0 | S0 | persistence and managed sync |
| `src/core/persistence/git-commit-holds.ts` | +129/-0 | +129/-0 | L1 | persistence and managed sync |
| `src/core/persistence/git-conversion.ts` | +6/-2 | +6/-2 | L1 | persistence and managed sync |
| `src/core/persistence/git-diagnostic.ts` | +123/-0 | +123/-0 | L0 | persistence and managed sync |
| `src/core/persistence/git-push-holds.ts` | +8/-17 | +4/-1 | L1 | persistence and managed sync |
| `src/core/persistence/group-publish.ts` | +72/-58 | +3/-2 | L3 | persistence and managed sync |
| `src/core/persistence/head-blocker.ts` | +23/-50 | +2/-2 | L3 | persistence and managed sync |
| `src/core/persistence/host-fence.ts` | +169/-0 | +169/-0 | S0 | persistence and managed sync |
| `src/core/persistence/host-registration.ts` | +161/-0 | +161/-0 | S0 | persistence and managed sync |
| `src/core/persistence/housekeeping-turn.ts` | +10/-15 | +3/-2 | L3 | persistence and managed sync |
| `src/core/persistence/import-deferral.ts` | +3/-7 | +2/-1 | S0 | persistence and managed sync |
| `src/core/persistence/journal.ts` | +147/-296 | +29/-16 | S0 | persistence and managed sync |
| `src/core/persistence/managed-lock.ts` | +189/-0 | +189/-0 | L3 | persistence and managed sync |
| `src/core/persistence/managed-mode.ts` | +31/-9 | +15/-5 | L2 | persistence and managed sync |
| `src/core/persistence/managed-operations.ts` | +114/-0 | +114/-0 | S0 | persistence and managed sync |
| `src/core/persistence/managed-registration.ts` | +63/-0 | +63/-0 | S0 | persistence and managed sync |
| `src/core/persistence/ownership.ts` | +67/-27 | +17/-11 | L3 | persistence and managed sync |
| `src/core/persistence/page-purge.ts` | +52/-105 | +2/-13 | L0 | persistence and managed sync |
| `src/core/persistence/page-visibility.ts` | +70/-56 | +28/-12 | S0 | persistence and managed sync |
| `src/core/persistence/pre-activation-release.ts` | +9/-13 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/purge-deleted.ts` | +21/-38 | +49/-10 | L0 | persistence and managed sync |
| `src/core/persistence/purge-path-members.ts` | +250/-0 | +4/-2 | L3 | persistence and managed sync |
| `src/core/persistence/reconcile-backup.ts` | +8/-4 | +8/-4 | L0 | persistence and managed sync |
| `src/core/persistence/refresh-run.ts` | +4/-3 | +4/-3 | L3 | persistence and managed sync |
| `src/core/persistence/rows-behind.ts` | +4/-1 | +4/-1 | L0 | persistence and managed sync |
| `src/core/persistence/service.ts` | +35/-7 | +24/-6 | S0 | persistence and managed sync |
| `src/core/persistence/skill-activation.ts` | +48/-10 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/soak-counters.ts` | +19/-13 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/supersession-sql.ts` | +72/-0 | +7/-3 | L0 | persistence and managed sync |
| `src/core/persistence/sync-cursor-key.ts` | +9/-14 | +2/-1 | L3 | persistence and managed sync |
| `src/core/persistence/sync-lease.ts` | +35/-30 | +31/-13 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-apply.ts` | +12/-14 | +8/-8 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-batch.ts` | +17/-10 | +12/-0 | L3 | persistence and managed sync |
| `src/core/persistence/sync-prepare.ts` | +42/-47 | +2/-1 | S0 | persistence and managed sync |
| `src/core/persistence/sync-run.ts` | +37/-31 | +13/-3 | L3 | persistence and managed sync |
| `src/core/persistence/sync-status-sql.ts` | +62/-0 | +4/-2 | L0 | persistence and managed sync |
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
| `src/core/search/hybrid/cache-stages.ts` | +2/-3 | +2/-3 | L1 | retrieval |
| `src/core/search/ignored-privacy-labels.ts` | +0/-0 | +16/-7 | S0 | retrieval |
| `src/core/search/mode.ts` | +2/-2 | +2/-2 | L1 | retrieval |
| `src/core/search/private-visibility.ts` | +52/-26 | +18/-1 | S0 | retrieval |
| `src/core/company-brain/runtime.ts` | +9/-4 | +9/-4 | L0 | shared skills |
| `src/core/shared-skills/publication.ts` | +94/-29 | +3/-0 | S0 | shared skills |
| `src/core/shared-skills/rust-publication.ts` | +88/-1 | +8/-1 | L3 | shared skills |
| `src/core/config.ts` | +6/-0 | +4/-0 | S0 | storage engines and parity |
| `src/core/db-lock.ts` | +24/-9 | +22/-8 | S0 | storage engines and parity |
| `src/core/engine-capabilities.ts` | +52/-3 | +43/-3 | S0 | storage engines and parity |
| `src/core/engine-construct.ts` | +16/-1 | +5/-0 | L3 | storage engines and parity |
| `src/core/engine-members/commit-log.ts` | +64/-0 | +64/-0 | S0 | storage engines and parity |
| `src/core/engine-members/doctor.ts` | +435/-1 | +6/-2 | S0 | storage engines and parity |
| `src/core/engine-members/facts-statements.ts` | +831/-7 | +5/-2 | S0 | storage engines and parity |
| `src/core/engine-members/jobs.ts` | +396/-2 | +17/-16 | S0 | storage engines and parity |
| `src/core/engine-members/persistence.ts` | +580/-8 | +7/-6 | S0 | storage engines and parity |
| `src/core/engine-members/read-statements.ts` | +526/-4 | +7/-7 | S0 | storage engines and parity |
| `src/core/engine-members/segmented-writes.ts` | +55/-0 | +2/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/cli-reads-import.ts` | +178/-81 | +18/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/cycle-locks.ts` | +54/-1 | +1/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/doctor-derived.ts` | +181/-19 | +55/-12 | S0 | storage engines and parity |
| `src/core/engine-sql/doctor-persistence.ts` | +36/-8 | +18/-7 | S0 | storage engines and parity |
| `src/core/engine-sql/embedding-install.ts` | +5/-0 | +5/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/facts.ts` | +119/-16 | +4/-3 | S0 | storage engines and parity |
| `src/core/engine-sql/git-effects.ts` | +82/-0 | +3/-2 | S0 | storage engines and parity |
| `src/core/engine-sql/group-publish-store.ts` | +211/-0 | +8/-7 | S0 | storage engines and parity |
| `src/core/engine-sql/jobs-wake.ts` | +456/-0 | +3/-2 | S0 | storage engines and parity |
| `src/core/engine-sql/jobs.ts` | +614/-0 | +3/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/lease-token.ts` | +17/-0 | +17/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/managed-sync-store.ts` | +452/-0 | +8/-2 | S0 | storage engines and parity |
| `src/core/engine-sql/notifier.ts` | +346/-0 | +9/-2 | S0 | storage engines and parity |
| `src/core/engine-sql/page-purge-sweep.ts` | +141/-0 | +11/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/persistence-claims.ts` | +271/-3 | +12/-5 | S0 | storage engines and parity |
| `src/core/engine-sql/persistence-effect-worker.ts` | +159/-2 | +4/-3 | S0 | storage engines and parity |
| `src/core/engine-sql/persistence-housekeeping.ts` | +297/-1 | +2/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/persistence-journal.ts` | +169/-1 | +5/-0 | S0 | storage engines and parity |
| `src/core/engine-sql/publication-journal.ts` | +48/-3 | +4/-3 | S0 | storage engines and parity |
| `src/core/engine-sql/refresh-store.ts` | +224/-0 | +13/-5 | S0 | storage engines and parity |
| `src/core/engine-sql/repair-page-scans.ts` | +264/-0 | +2/-1 | S0 | storage engines and parity |
| `src/core/engine-sql/segmented-writes.ts` | +362/-0 | +7/-0 | S0 | storage engines and parity |
| `src/core/engine.ts` | +1360/-341 | +20/-15 | S0 | storage engines and parity |
| `src/core/pglite-engine.ts` | +2540/-187 | +10/-2 | S0 | storage engines and parity |
| `src/core/postgres-engine.ts` | +2678/-253 | +11/-3 | S0 | storage engines and parity |
| `src/core/types.ts` | +25/-8 | +5/-0 | S0 | storage engines and parity |
| `src/core/cli-socket/identity.ts` | +12/-0 | +12/-0 | L0 | sync, git and connectors |
| `src/core/commit-notifier.ts` | +5/-4 | +5/-4 | L2 | sync, git and connectors |
| `src/core/lost-commit-file.ts` | +23/-0 | +23/-0 | L0 | sync, git and connectors |
| `src/core/notifier/store.ts` | +39/-177 | +2/-1 | L3 | sync, git and connectors |

#### Shadow and engine swap (24 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/commands/engine-shadow.ts` | +42/-7 | +11/-4 | L0 | engine swap and shadow |
| `src/commands/engine-swap.ts` | +514/-37 | +92/-5 | L3 | engine swap and shadow |
| `src/core/engine-swap/destination.ts` | +160/-0 | +160/-0 | L1 | engine swap and shadow |
| `src/core/engine-swap/failback-read.ts` | +350/-0 | +7/-2 | L0 | engine swap and shadow |
| `src/core/engine-swap/plan.ts` | +254/-35 | +53/-17 | L3 | engine swap and shadow |
| `src/core/engine-swap/probe-token.ts` | +68/-0 | +68/-0 | L3 | engine swap and shadow |
| `src/core/engine-swap/readiness.ts` | +103/-15 | +25/-7 | L2 | engine swap and shadow |
| `src/core/engine-swap/record.ts` | +156/-0 | +2/-2 | L3 | engine swap and shadow |
| `src/core/engine-swap/route.ts` | +134/-0 | +28/-5 | L3 | engine swap and shadow |
| `src/core/engine-swap/run.ts` | +402/-0 | +78/-7 | L3 | engine swap and shadow |
| `src/core/engine-swap/served-probe.ts` | +161/-0 | +161/-0 | L3 | engine swap and shadow |
| `src/shadow/adapter-digests.generated.ts` | +508/-58 | +100/-92 | L0 | engine swap and shadow |
| `src/shadow/attach.ts` | +10/-4 | +2/-1 | L0 | engine swap and shadow |
| `src/shadow/child.ts` | +1/-1 | +1/-1 | L0 | engine swap and shadow |
| `src/shadow/drill.ts` | +2/-2 | +2/-2 | L0 | engine swap and shadow |
| `src/shadow/follow-child.ts` | +13/-1 | +16/-9 | L0 | engine swap and shadow |
| `src/shadow/reconcile.ts` | +0/-0 | +13/-3 | L0 | engine swap and shadow |
| `src/shadow/store-identity.ts` | +35/-0 | +35/-0 | L0 | engine swap and shadow |
| `src/shadow/supervisor.ts` | +0/-0 | +10/-4 | L0 | engine swap and shadow |
| `src/shadow/wrapper.ts` | +30/-7 | +4/-4 | L1 | engine swap and shadow |
| `src/shadow/write-bar.ts` | +232/-0 | +1/-1 | L0 | engine swap and shadow |
| `src/shadow/write-capture.ts` | +53/-10 | +39/-12 | L0 | engine swap and shadow |
| `src/shadow/write-compare-child.ts` | +1/-1 | +1/-1 | L0 | engine swap and shadow |
| `src/shadow/write-map.ts` | +249/-12 | +7/-0 | L0 | engine swap and shadow |

#### Tests (310 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `test/backup-rust-preflight.test.ts` | +1/-1 | +1/-1 | X | Rust engine TS |
| `test/backup-rust-roundtrip.test.ts` | +1/-1 | +1/-1 | L1 | Rust engine TS |
| `test/engine-swap-served-probe.test.ts` | +252/-0 | +252/-0 | T2 | Rust engine TS |
| `test/managed-multiuser-callers.test.ts` | +137/-0 | +137/-0 | T2 | Rust engine TS |
| `test/managed-multiuser-fairness.test.ts` | +113/-0 | +113/-0 | T2 | Rust engine TS |
| `test/multiuser-lock-skips.serial.test.ts` | +840/-0 | +840/-0 | T2 | Rust engine TS |
| `test/rust-access-derivation-coverage.test.ts` | +92/-0 | +92/-0 | X | Rust engine TS |
| `test/rust-access-derive.serial.test.ts` | +496/-0 | +496/-0 | T2 | Rust engine TS |
| `test/rust-access-record.serial.test.ts` | +139/-0 | +139/-0 | T2 | Rust engine TS |
| `test/rust-access-selfcheck-mode.serial.test.ts` | +65/-0 | +65/-0 | T2 | Rust engine TS |
| `test/rust-arm-harness.test.ts` | +264/-2 | +29/-0 | T2 | Rust engine TS |
| `test/rust-cli-parity.serial.test.ts` | +332/-26 | +6/-5 | X | Rust engine TS |
| `test/rust-commit-log-engine.test.ts` | +153/-0 | +153/-0 | T2 | Rust engine TS |
| `test/rust-engine-construct.test.ts` | +74/-9 | +7/-3 | T2 | Rust engine TS |
| `test/rust-engine-lock-owner.serial.test.ts` | +67/-0 | +2/-1 | L2 | Rust engine TS |
| `test/rust-engine-multiuser-transactions.serial.test.ts` | +539/-0 | +539/-0 | T2 | Rust engine TS |
| `test/rust-engine-private-reads.test.ts` | +107/-32 | +56/-9 | T2 | Rust engine TS |
| `test/rust-engine-shadow.serial.test.ts` | +42/-12 | +39/-12 | L0 | Rust engine TS |
| `test/rust-engine-shadow.test.ts` | +1/-1 | +67/-1 | L2 | Rust engine TS |
| `test/rust-engine-store.test.ts` | +870/-12 | +5/-3 | T2 | Rust engine TS |
| `test/rust-follower-napi.test.ts` | +145/-0 | +145/-0 | X | Rust engine TS |
| `test/rust-http-session-owner-id.test.ts` | +144/-0 | +144/-0 | T2 | Rust engine TS |
| `test/rust-managed-claim-fences.test.ts` | +431/-0 | +431/-0 | T2 | Rust engine TS |
| `test/rust-managed-hold.test.ts` | +269/-0 | +27/-16 | T2 | Rust engine TS |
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
| `test/rust-owner-client-http-gate.serial.test.ts` | +144/-0 | +144/-0 | T2 | Rust engine TS |
| `test/rust-owner-clients.test.ts` | +39/-0 | +2/-1 | X | Rust engine TS |
| `test/rust-owner-failover.test.ts` | +286/-0 | +131/-4 | T2 | Rust engine TS |
| `test/rust-owner-handoff.serial.test.ts` | +175/-0 | +175/-0 | T2 | Rust engine TS |
| `test/rust-owner-ipc-frame-access.test.ts` | +72/-0 | +72/-0 | L0 | Rust engine TS |
| `test/rust-owner-ipc-frames.test.ts` | +3/-1 | +3/-1 | T2 | Rust engine TS |
| `test/rust-owner-ipc-limits.test.ts` | +6/-3 | +6/-3 | T2 | Rust engine TS |
| `test/rust-owner-ipc-read-classes.test.ts` | +656/-0 | +101/-15 | T2 | Rust engine TS |
| `test/rust-owner-ipc-remote-check.serial.test.ts` | +230/-0 | +230/-0 | T2 | Rust engine TS |
| `test/rust-owner-ipc-remote-mark-tools.test.ts` | +13/-7 | +4/-2 | L2 | Rust engine TS |
| `test/rust-owner-ipc-remote.test.ts` | +78/-2 | +76/-1 | L2 | Rust engine TS |
| `test/rust-owner-ipc.test.ts` | +534/-70 | +132/-9 | L3 | Rust engine TS |
| `test/rust-owner-whole-ops.serial.test.ts` | +105/-0 | +105/-0 | T2 | Rust engine TS |
| `test/rust-principal-session.serial.test.ts` | +232/-0 | +232/-0 | T2 | Rust engine TS |
| `test/rust-serve-http-config-route.serial.test.ts` | +126/-0 | +126/-0 | T2 | Rust engine TS |
| `test/rust-serve-http.serial.test.ts` | +169/-0 | +169/-0 | T2 | Rust engine TS |
| `test/rust-served-a1-lock.test.ts` | +171/-0 | +171/-0 | L3 | Rust engine TS |
| `test/rust-served-arg-scope.serial.test.ts` | +329/-0 | +329/-0 | T2 | Rust engine TS |
| `test/rust-served-arm-peer.serial.test.ts` | +66/-0 | +66/-0 | T2 | Rust engine TS |
| `test/rust-served-cli.test.ts` | +329/-0 | +329/-0 | L2 | Rust engine TS |
| `test/rust-served-diverged-tail.test.ts` | +127/-0 | +127/-0 | L1 | Rust engine TS |
| `test/rust-served-follower-apply.serial.test.ts` | +173/-0 | +173/-0 | T2 | Rust engine TS |
| `test/rust-served-follower-frames.test.ts` | +244/-0 | +244/-0 | L0 | Rust engine TS |
| `test/rust-served-follower-serve.serial.test.ts` | +172/-0 | +172/-0 | T2 | Rust engine TS |
| `test/rust-served-frame-access-wiring.test.ts` | +52/-0 | +52/-0 | T2 | Rust engine TS |
| `test/rust-served-hand-reads.serial.test.ts` | +275/-0 | +275/-0 | T2 | Rust engine TS |
| `test/rust-served-http-owner-gate.serial.test.ts` | +126/-0 | +126/-0 | T2 | Rust engine TS |
| `test/rust-served-mcp.serial.test.ts` | +118/-0 | +118/-0 | T2 | Rust engine TS |
| `test/rust-served-member-lists.test.ts` | +132/-0 | +132/-0 | L2 | Rust engine TS |
| `test/rust-served-native-deadline.serial.test.ts` | +459/-0 | +459/-0 | T2 | Rust engine TS |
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
| `test/rust-served-wire.test.ts` | +399/-0 | +399/-0 | T2 | Rust engine TS |
| `test/rust-session-owner-reads.serial.test.ts` | +222/-0 | +222/-0 | T2 | Rust engine TS |
| `test/rust-store-read-lane.test.ts` | +173/-0 | +173/-0 | T2 | Rust engine TS |
| `test/fixtures/served-member-lists/a1-arg-guards.tsv` | +182/-0 | +182/-0 | L0 | Rust engine TS (served lists) |
| `test/fixtures/served-member-lists/a1-hand-reads.tsv` | +152/-0 | +152/-0 | L2 | Rust engine TS (served lists) |
| `test/fixtures/served-member-lists/local-only.tsv` | +1480/-0 | +1480/-0 | L2 | Rust engine TS (served lists) |
| `test/rust-stop-pins/l3-served-denies.tsv` | +6/-0 | +6/-0 | L2 | Rust engine TS (served lists) |
| `test/rust-stop-pins/l3-served-doctor.tsv` | +1/-0 | +1/-0 | L2 | Rust engine TS (served lists) |
| `test/rust-stop-pins/sync23-master-doctor.tsv` | +2/-0 | +0/-1 | X | Rust engine TS (served lists) |
| `test/engine-sql-guest-delete-row.test.ts` | +107/-0 | +107/-0 | L3 | access and privacy |
| `test/fixtures/access-derivation-coverage/bad.ts` | +17/-0 | +17/-0 | X | access and privacy |
| `test/guest-notes-contract.test.ts` | +0/-0 | +1/-0 | T2 | access and privacy |
| `test/privacy-label-ignored-audit.test.ts` | +0/-0 | +109/-0 | L1 | access and privacy |
| `test/remote-privacy-sweep.test.ts` | +0/-0 | +1/-0 | T2 | access and privacy |
| `test/e2e/shadow-write-compare.test.ts` | +0/-0 | +23/-0 | T2 | engine swap and shadow |
| `test/engine-swap-cli.test.ts` | +149/-16 | +8/-5 | T2 | engine swap and shadow |
| `test/engine-swap-multi-host.test.ts` | +542/-0 | +542/-0 | T2 | engine swap and shadow |
| `test/engine-swap-policy-dec3.test.ts` | +119/-0 | +2/-0 | L2 | engine swap and shadow |
| `test/engine-swap-run.serial.test.ts` | +783/-0 | +169/-0 | L3 | engine swap and shadow |
| `test/engine-swap-two-host-pg.serial.test.ts` | +324/-0 | +324/-0 | T2 | engine swap and shadow |
| `test/engine-swap-two-host.test.ts` | +78/-0 | +78/-0 | T2 | engine swap and shadow |
| `test/engine-swap-write-bar.test.ts` | +544/-0 | +45/-19 | L3 | engine swap and shadow |
| `test/fixtures/engine-swap-kill/child.ts` | +122/-0 | +1/-1 | S0 | engine swap and shadow |
| `test/shadow-epoch-running-build.test.ts` | +5/-1 | +3/-2 | L2 | engine swap and shadow |
| `test/shadow-follow-fingerprint-durability.test.ts` | +1/-1 | +19/-0 | L2 | engine swap and shadow |
| `test/shadow-follow-producer.test.ts` | +38/-3 | +5/-5 | L1 | engine swap and shadow |
| `test/shadow-follow-units.test.ts` | +4/-3 | +54/-0 | L1 | engine swap and shadow |
| `test/shadow-write-compare.test.ts` | +1/-0 | +68/-0 | T2 | engine swap and shadow |
| `test/shadow-write-order-switch.test.ts` | +0/-0 | +17/-0 | L1 | engine swap and shadow |
| `test/fixtures/goldens/cli/engine-free-db-down.json` | +0/-0 | +8/-1 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/cli/tools-json.json` | +0/-0 | +24/-3 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/content-pglite-human.json` | +1/-0 | +3/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/content-pglite-json.json` | +39/-20 | +346/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/hot-checks-pglite-json.json` | +78/-40 | +692/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/hot-checks-postgres-json.json` | +86/-32 | +696/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/json-pglite-degraded.json` | +19/-0 | +345/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/json-pglite-fast.json` | +0/-0 | +32/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/json-pglite-fresh.json` | +39/-20 | +345/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/json-postgres-fresh.json` | +43/-16 | +347/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/json-postgres-unreachable-fast.json` | +0/-0 | +32/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/json-postgres-unreachable.json` | +0/-0 | +32/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/doctor/registry-build-checks.json` | +4/-0 | +8/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/exports/error-codes.json` | +7/-0 | +15/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/exports/runtime.json` | +4076/-2 | +10/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/exports/types.json` | +8288/-123 | +114/-78 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/rls-scope-inventory.json` | +8632/-970 | +5/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/sql-text/_classification.json` | +2268/-134 | +8/-2 | L2 | golden owners (export and SQL text pins) |
| `test/claim-pair-as-of.test.ts` | +0/-0 | +32/-0 | X | jobs and leases |
| `test/multi-writer-c18-claims.test.ts` | +97/-0 | +97/-0 | L2 | jobs and leases |
| `test/pathological/g2-fence-generations.test.ts` | +17/-0 | +17/-0 | T2 | jobs and leases |
| `test/propose-skill-jobs.test.ts` | +0/-0 | +27/-1 | L2 | jobs and leases |
| `test/engine-parity/access-tokens.test.ts` | +934/-0 | +5/-2 | T1 | parity harness |
| `test/engine-parity/arm-capabilities.ts` | +28/-10 | +12/-6 | L2 | parity harness |
| `test/engine-parity/c16-postgres.ts` | +125/-0 | +125/-0 | L2 | parity harness |
| `test/engine-parity/cli-reads-import.test.ts` | +539/-0 | +21/-2 | T1 | parity harness |
| `test/engine-parity/connector-kind-refusals.test.ts` | +150/-0 | +3/-1 | T1 | parity harness |
| `test/engine-parity/connector-retry-rerun.test.ts` | +190/-0 | +30/-10 | T1 | parity harness |
| `test/engine-parity/connector-statements-on-rust.test.ts` | +503/-0 | +13/-6 | T1 | parity harness |
| `test/engine-parity/coverage.test.ts` | +9/-4 | +6/-5 | T1 | parity harness |
| `test/engine-parity/coverage.ts` | +510/-106 | +47/-11 | L2 | parity harness |
| `test/engine-parity/coverage.tsv` | +2678/-570 | +239/-206 | L2 | parity harness |
| `test/engine-parity/cycle-txn-rerun.test.ts` | +237/-0 | +237/-0 | T1 | parity harness |
| `test/engine-parity/distinct-page-writers.test.ts` | +127/-0 | +127/-0 | T1 | parity harness |
| `test/engine-parity/doctor-derived.test.ts` | +430/-0 | +79/-4 | S0 | parity harness |
| `test/engine-parity/doctor-persistence.test.ts` | +393/-0 | +9/-3 | S0 | parity harness |
| `test/engine-parity/eval-harness-reads.test.ts` | +731/-0 | +25/-11 | T1 | parity harness |
| `test/engine-parity/fact-purge-rerun.test.ts` | +183/-0 | +183/-0 | T1 | parity harness |
| `test/engine-parity/facts-repair-sites.test.ts` | +580/-0 | +12/-5 | T1 | parity harness |
| `test/engine-parity/facts-txn-rerun.test.ts` | +209/-0 | +209/-0 | T1 | parity harness |
| `test/engine-parity/fixtures/mw-writer.ts` | +97/-0 | +97/-0 | L3 | parity harness |
| `test/engine-parity/force-rerun.ts` | +95/-0 | +95/-0 | L2 | parity harness |
| `test/engine-parity/github-connector-sync-end-to-end.test.ts` | +145/-0 | +10/-3 | T1 | parity harness |
| `test/engine-parity/harness.ts` | +1213/-60 | +621/-21 | L3 | parity harness |
| `test/engine-parity/hot-memory-meta.test.ts` | +164/-0 | +9/-1 | T1 | parity harness |
| `test/engine-parity/journal-upkeep-steps.test.ts` | +261/-0 | +56/-13 | T1 | parity harness |
| `test/engine-parity/links-effect-rerun.test.ts` | +149/-0 | +149/-0 | T1 | parity harness |
| `test/engine-parity/managed-claims-on-rust.test.ts` | +320/-0 | +17/-7 | T1 | parity harness |
| `test/engine-parity/managed-git-commit-holds.test.ts` | +395/-0 | +395/-0 | T1 | parity harness |
| `test/engine-parity/managed-import-sources-extract.test.ts` | +309/-0 | +20/-1 | T1 | parity harness |
| `test/engine-parity/managed-on-rust.test.ts` | +455/-0 | +53/-16 | T1 | parity harness |
| `test/engine-parity/managed-publication-rerun.test.ts` | +218/-0 | +218/-0 | T1 | parity harness |
| `test/engine-parity/managed-sync-pass-on-rust.test.ts` | +341/-0 | +5/-2 | T1 | parity harness |
| `test/engine-parity/managed-sync-run-on-rust.test.ts` | +456/-0 | +10/-2 | T1 | parity harness |
| `test/engine-parity/mention-coverage.test.ts` | +305/-0 | +52/-5 | T1 | parity harness |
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
| `test/engine-parity/page-mutation-reads.test.ts` | +217/-0 | +2/-6 | T1 | parity harness |
| `test/engine-parity/page-purge-rerun.test.ts` | +221/-0 | +221/-0 | T1 | parity harness |
| `test/engine-parity/page-purge-sweep.test.ts` | +457/-0 | +3/-1 | T1 | parity harness |
| `test/engine-parity/read-shared-sources.test.ts` | +119/-0 | +4/-2 | T1 | parity harness |
| `test/engine-parity/reads-privacy.test.ts` | +32/-22 | +23/-0 | T1 | parity harness |
| `test/engine-parity/request-tools-persist.test.ts` | +93/-0 | +27/-5 | T1 | parity harness |
| `test/engine-parity/rust-arm.ts` | +392/-6 | +346/-3 | L3 | parity harness |
| `test/engine-parity/rust-managed-tally.tsv` | +568/-0 | +38/-5 | X | parity harness |
| `test/engine-parity/rust-managed.ts` | +38/-0 | +12/-8 | L3 | parity harness |
| `test/engine-parity/rust-served-set.tsv` | +267/-0 | +267/-0 | L1 | parity harness |
| `test/engine-parity/rust-tally.ts` | +155/-0 | +23/-5 | L2 | parity harness |
| `test/engine-parity/rust-tally.tsv` | +568/-0 | +38/-5 | X | parity harness |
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
| `test/engine-parity/served-remote-g1-link-notes.test.ts` | +87/-0 | +87/-0 | T1 | parity harness |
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
| `test/engine-swap-managed-storage.test.ts` | +610/-35 | +84/-1 | L3 | persistence and managed sync |
| `test/git-canonical-conversion-g8a.test.ts` | +10/-0 | +10/-0 | T2 | persistence and managed sync |
| `test/git-canonical-conversion-progress.test.ts` | +11/-0 | +11/-0 | T2 | persistence and managed sync |
| `test/git-commit-holds.test.ts` | +437/-0 | +437/-0 | L2 | persistence and managed sync |
| `test/git-legacy-diagnostic-gch01a.test.ts` | +189/-0 | +189/-0 | T2 | persistence and managed sync |
| `test/git-root-ahead-unknown.test.ts` | +275/-0 | +275/-0 | L2 | persistence and managed sync |
| `test/managed-git-missing-identity.test.ts` | +95/-0 | +95/-0 | T2 | persistence and managed sync |
| `test/managed-lock-callers.test.ts` | +48/-0 | +48/-0 | X | persistence and managed sync |
| `test/managed-lock.test.ts` | +355/-0 | +355/-0 | T2 | persistence and managed sync |
| `test/persistence-consumer-election.test.ts` | +45/-2 | +37/-1 | T2 | persistence and managed sync |
| `test/persistence-journal-statements.test.ts` | +777/-0 | +23/-19 | L3 | persistence and managed sync |
| `test/persistence-mode-fail-closed-6482.test.ts` | +25/-2 | +1/-1 | T2 | persistence and managed sync |
| `test/persistence-test-seams.test.ts` | +8/-1 | +8/-1 | L2 | persistence and managed sync |
| `test/agent-output.test.ts` | +407/-3 | +388/-3 | L3 | test infra |
| `test/cli-socket.test.ts` | +8/-1 | +5/-0 | T2 | test infra |
| `test/consent.test.ts` | +54/-0 | +54/-0 | L2 | test infra |
| `test/doctor-capability-refusal.test.ts` | +75/-0 | +1/-1 | T2 | test infra |
| `test/doctor-derived-sql.test.ts` | +105/-0 | +11/-4 | L0 | test infra |
| `test/doctor-priority.test.ts` | +0/-0 | +256/-0 | T2 | test infra |
| `test/engine-capabilities.test.ts` | +16/-1 | +16/-1 | L3 | test infra |
| `test/engine-sql-caller-raw-sql-pins.test.ts` | +5262/-0 | +3/-2 | L2 | test infra |
| `test/engine-surface-coverage.test.ts` | +625/-79 | +5/-3 | L2 | test infra |
| `test/facts-drain-scheduler.test.ts` | +0/-0 | +1/-1 | T2 | test infra |
| `test/facts-drain.test.ts` | +0/-0 | +1/-0 | T2 | test infra |
| `test/feedback-record-context.test.ts` | +58/-0 | +58/-0 | L2 | test infra |
| `test/feedback-record-loss.test.ts` | +106/-0 | +106/-0 | L2 | test infra |
| `test/helpers/claim-pair-as-of.ts` | +0/-0 | +7/-0 | L2 | test infra |
| `test/helpers/config-reader-registry.ts` | +22/-0 | +9/-0 | L2 | test infra |
| `test/helpers/lock-inventory.ts` | +163/-0 | +163/-0 | L1 | test infra |
| `test/helpers/lock-skip-guard.ts` | +117/-0 | +117/-0 | T2 | test infra |
| `test/helpers/persistence-typed-seed.ts` | +100/-0 | +14/-5 | L3 | test infra |
| `test/helpers/postgres-engine-sql-cases.ts` | +2523/-373 | +5/-0 | L2 | test infra |
| `test/helpers/rust-backup-owner-child.ts` | +32/-0 | +32/-0 | L3 | test infra |
| `test/helpers/rust-host-fence.ts` | +56/-0 | +56/-0 | L3 | test infra |
| `test/helpers/rust-managed-multiuser.ts` | +63/-0 | +63/-0 | L3 | test infra |
| `test/helpers/rust-multiuser-owner-child.ts` | +33/-0 | +33/-0 | L3 | test infra |
| `test/helpers/rust-owner-child.ts` | +107/-24 | +6/-1 | L3 | test infra |
| `test/helpers/rust-owner-handoff-child.ts` | +46/-0 | +46/-0 | L3 | test infra |
| `test/helpers/served-arg-reads.ts` | +157/-0 | +157/-0 | L2 | test infra |
| `test/helpers/served-remote-brain.ts` | +105/-0 | +105/-0 | L2 | test infra |
| `test/helpers/shadow-follow-scenarios.ts` | +4/-2 | +122/-2 | L2 | test infra |
| `test/helpers/shadow-write-compare-scenarios.ts` | +74/-11 | +224/-4 | L2 | test infra |
| `test/helpers/store-session-counter.ts` | +62/-0 | +62/-0 | T2 | test infra |
| `test/helpers/two-host-brain.ts` | +270/-0 | +270/-0 | L0 | test infra |
| `test/household-ops.test.ts` | +0/-0 | +2/-1 | L1 | test infra |
| `test/hybrid-arm-rethrow.test.ts` | +22/-4 | +5/-1 | L2 | test infra |
| `test/keep-checkout-publish-stderr.test.ts` | +153/-0 | +153/-0 | T2 | test infra |
| `test/learning-decide.test.ts` | +0/-0 | +8/-7 | L2 | test infra |
| `test/learning-ledger.test.ts` | +0/-0 | +6/-5 | L2 | test infra |
| `test/loops-remote-scope-notice-7286.test.ts` | +1/-1 | +1/-1 | L2 | test infra |
| `test/loops-source-read-failure-8452.test.ts` | +1/-2 | +1/-1 | L2 | test infra |
| `test/multi-writer-bar.test.ts` | +460/-0 | +460/-0 | T2 | test infra |
| `test/multi-writer-cases.test.ts` | +394/-0 | +394/-0 | L2 | test infra |
| `test/multi-writer-harness.test.ts` | +784/-0 | +784/-0 | T2 | test infra |
| `test/openclaw-skill-plugin-session-classes.serial.test.ts` | +607/-0 | +2/-2 | L2 | test infra |
| `test/openclaw-skill-plugin.serial.test.ts` | +1085/-0 | +1/-1 | L2 | test infra |
| `test/operations-coverage-ledger.test.ts` | +0/-0 | +1/-0 | T2 | test infra |
| `test/operations-source-isolation-matrix.test.ts` | +0/-0 | +1/-0 | L1 | test infra |
| `test/optimistic-callback-rerun-l0.test.ts` | +874/-0 | +874/-0 | T2 | test infra |
| `test/optimistic-callback-rerun.test.ts` | +54/-0 | +54/-0 | L0 | test infra |
| `test/pathological/c-9-facts-absorb-dead.test.ts` | +0/-0 | +1/-1 | T2 | test infra |
| `test/policy-carried-notes-3c-b.test.ts` | +0/-0 | +193/-0 | T2 | test infra |
| `test/policy-enforcement.test.ts` | +12/-4 | +1/-1 | T2 | test infra |
| `test/policy-hook-harness.test.ts` | +0/-0 | +251/-0 | T2 | test infra |
| `test/policy-hook-serve.test.ts` | +0/-0 | +239/-0 | T2 | test infra |
| `test/policy-hooks-b2.test.ts` | +0/-0 | +415/-0 | T2 | test infra |
| `test/postgres-unit-arms.txt` | +567/-2 | +43/-0 | L2 | test infra |
| `test/provenance-drift-7891.test.ts` | +27/-0 | +27/-0 | L2 | test infra |
| `test/remote-read-floor.test.ts` | +19/-12 | +5/-8 | L0 | test infra |
| `test/scripts/ci-pr-scope.test.ts` | +0/-0 | +3/-2 | L2 | test infra |
| `test/scripts/ci-rust-multiuser-selfcheck.test.ts` | +127/-0 | +127/-0 | T2 | test infra |
| `test/scripts/ci-typecheck.test.ts` | +0/-0 | +9/-1 | X | test infra |
| `test/scripts/data-safety-native-workflow.test.ts` | +0/-0 | +7/-5 | X | test infra |
| `test/scripts/e2e-matrix.test.ts` | +0/-0 | +5/-5 | X | test infra |
| `test/scripts/e2e-shard-budget.test.ts` | +0/-0 | +2/-2 | X | test infra |
| `test/scripts/e2e-wiring.test.ts` | +0/-0 | +3/-3 | X | test infra |
| `test/scripts/full-ci-workflow.test.ts` | +0/-0 | +2/-1 | X | test infra |
| `test/scripts/gstack-generated-registry.test.ts` | +0/-0 | +30/-0 | X | test infra |
| `test/scripts/macos-runner-events.test.ts` | +0/-0 | +74/-16 | L2 | test infra |
| `test/scripts/native-only-workflow.test.ts` | +0/-0 | +8/-4 | X | test infra |
| `test/scripts/run-rust-served-set.test.ts` | +113/-0 | +113/-0 | X | test infra |
| `test/search-exact.test.ts` | +23/-0 | +23/-0 | L2 | test infra |
| `test/serialized-transactions-guard.test.ts` | +419/-0 | +419/-0 | T2 | test infra |
| `test/serialized-transactions-ts-sites.test.ts` | +279/-0 | +279/-0 | T2 | test infra |
| `test/serialized-transactions.test.ts` | +299/-0 | +299/-0 | T2 | test infra |
| `test/setup-brain-layout-personal.test.ts` | +2/-1 | +1/-1 | X | test infra |
| `test/skill-resolver-hook-lane.test.ts` | +0/-0 | +15/-0 | L1 | test infra |
| `test/skill-saves.test.ts` | +0/-0 | +16/-0 | L0 | test infra |
| `test/skills-loop-retire.test.ts` | +0/-0 | +329/-0 | L1 | test infra |
| `test/skills-loop.test.ts` | +0/-0 | +382/-4 | L1 | test infra |
| `test/typed-preparation-reads-sweep.test.ts` | +291/-0 | +24/-0 | L3 | test infra |

#### CI workflows (5 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `.github/workflows/e2e.yml` | +0/-0 | +13/-11 | D | CI |
| `.github/workflows/persistence-validation.yml` | +10/-5 | +13/-7 | D | CI |
| `.github/workflows/rust-engine.yml` | +112/-6 | +38/-4 | D | CI |
| `.github/workflows/rust-multiuser-selfcheck.yml` | +106/-0 | +106/-0 | D | CI |
| `.github/workflows/test.yml` | +0/-0 | +128/-75 | D | CI |

#### Docs (89 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `.gitignore` | +0/-0 | +1/-0 | D | docs |
| `.gstack/generated.json` | +0/-0 | +42/-0 | D | docs |
| `.gstack/pregate.json` | +12/-0 | +2/-9 | D | docs |
| `CONTRIBUTING.md` | +0/-0 | +1/-1 | D | docs |
| `TODOS.md` | +234/-30 | +6/-0 | D | docs |
| `behavior-changes.d/agent_text_bidi_controls_escaped.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/agent_text_bidi_marks_escaped.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/agent_text_controls_and_whole_commands.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/managed_git_commit_holds.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/managed_git_exact_fix_commands.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/managed_git_pruned_upstream_pushes.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/policy_harness_hooks_gst4183.md` | +0/-0 | +4/-0 | D | docs |
| `behavior-changes.d/policy_hooks_kill_switch_gst4183.md` | +0/-0 | +5/-0 | D | docs |
| `behavior-changes.d/policy_setup_harness_gst4183.md` | +0/-0 | +4/-0 | D | docs |
| `behavior-changes.d/purge_approval_microseconds_gst4183.md` | +0/-0 | +4/-0 | D | docs |
| `behavior-changes.d/skillify_dry_run_no_folder_gst4184.md` | +0/-0 | +4/-0 | D | docs |
| `changelog.d/capy-fix-facts-drain-notice-leak.md` | +0/-0 | +1/-0 | D | docs |
| `changelog.d/capy-gst4183-policy-hooks-b1.md` | +0/-0 | +15/-0 | D | docs |
| `changelog.d/capy-gst4183-policy-hooks-b2.md` | +0/-0 | +22/-0 | D | docs |
| `changelog.d/capy-gst4399-ci-tail.md` | +0/-0 | +12/-0 | D | docs |
| `changelog.d/capy-gst4426-doctor-priority.md` | +0/-0 | +11/-0 | D | docs |
| `changelog.d/capy-gst4487-month-boundary-fixtures.md` | +0/-0 | +5/-0 | D | docs |
| `changelog.d/capy-skill-diff-hides-secrets.md` | +0/-0 | +9/-0 | D | docs |
| `changelog.d/effect-recovery-typed.md` | +5/-0 | +5/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-4.md` | +17/-0 | +17/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-5.md` | +14/-0 | +14/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-6.md` | +18/-0 | +18/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-7.md` | +12/-0 | +12/-0 | D | docs |
| `changelog.d/managed-git-commit-holds-8.md` | +10/-0 | +10/-0 | D | docs |
| `changelog.d/managed-git-commit-holds.md` | +15/-0 | +15/-0 | D | docs |
| `changelog.d/mu-scan-active-deleted.md` | +7/-0 | +7/-0 | D | docs |
| `changelog.d/onboard-propose-try-it-fixes.md` | +0/-0 | +9/-0 | D | docs |
| `changelog.d/rust-engine-mu-a1-guards.md` | +8/-0 | +8/-0 | D | docs |
| `changelog.d/rust-engine-mu-owner-client-gate.md` | +11/-0 | +11/-0 | D | docs |
| `changelog.d/rust-engine-mu-served-member-refusals.md` | +8/-0 | +8/-0 | D | docs |
| `changelog.d/rust-engine-serialized-transactions.md` | +6/-0 | +6/-0 | D | docs |
| `changelog.d/rust-engine-shadow-disable-settles-samples.md` | +0/-0 | +7/-0 | D | docs |
| `changelog.d/rust-engine-shadow-fact-check-invalidates.md` | +0/-0 | +5/-0 | D | docs |
| `changelog.d/skills-loop-v2-retire.md` | +0/-0 | +11/-0 | D | docs |
| `changelog.d/vorflux-row70-github-connector-sync-rust.md` | +6/-0 | +1/-1 | D | docs |
| `docs/ENGINES.md` | +51/-24 | +6/-3 | D | docs |
| `docs/TESTING.md` | +62/-0 | +6/-6 | D | docs |
| `docs/TOOL_CATALOG.md` | +0/-0 | +2/-1 | D | docs |
| `docs/architecture/canonical-writers.tsv` | +79/-45 | +1/-1 | D | docs |
| `docs/architecture/key-files/agent-contract.md` | +1/-1 | +1/-1 | D | docs |
| `docs/architecture/key-files/agent-policy.md` | +0/-0 | +14/-0 | D | docs |
| `docs/architecture/key-files/ci-health-and-test-guards.md` | +0/-0 | +1/-1 | D | docs |
| `docs/architecture/key-files/commands-3-continued.md` | +4/-0 | +2/-0 | D | docs |
| `docs/architecture/key-files/commands-3.md` | +2/-5 | +1/-3 | D | docs |
| `docs/architecture/key-files/core-decide.md` | +2/-2 | +1/-1 | D | docs |
| `docs/architecture/key-files/core-persistence-git.md` | +3/-0 | +2/-0 | D | docs |
| `docs/architecture/key-files/core-persistence.md` | +3/-4 | +0/-1 | D | docs |
| `docs/architecture/key-files/core-search-2.md` | +2/-2 | +1/-1 | D | docs |
| `docs/architecture/key-files/core-services-1.md` | +4/-4 | +2/-2 | D | docs |
| `docs/architecture/key-files/core-services-2.md` | +4/-4 | +1/-1 | D | docs |
| `docs/architecture/key-files/core-utilities-1.md` | +6/-6 | +1/-1 | D | docs |
| `docs/architecture/key-files/core-utilities-2.md` | +1/-1 | +1/-1 | D | docs |
| `docs/architecture/key-files/doctor-alert.md` | +1/-1 | +1/-0 | D | docs |
| `docs/architecture/key-files/engines-1.md` | +2/-3 | +1/-1 | D | docs |
| `docs/architecture/key-files/engines-2-continued-2.md` | +26/-2 | +1/-2 | D | docs |
| `docs/architecture/key-files/engines-2-more.md` | +51/-0 | +13/-13 | D | docs |
| `docs/architecture/key-files/engines-2-purge.md` | +21/-0 | +3/-2 | D | docs |
| `docs/architecture/key-files/engines-2-shadow.md` | +7/-0 | +7/-0 | D | docs |
| `docs/architecture/key-files/engines-2.md` | +10/-19 | +0/-2 | D | docs |
| `docs/architecture/key-files/skills-continued.md` | +1/-1 | +1/-1 | D | docs |
| `docs/architecture/key-files/tooling-and-tests.md` | +1/-1 | +1/-1 | D | docs |
| `docs/ci-event-parity.md` | +1/-0 | +10/-4 | D | docs |
| `docs/contracts/public-surface.json` | +8/-0 | +29/-0 | D | docs |
| `docs/designs/BELIEF_LEDGER.md` | +4/-1 | +4/-1 | D | docs |
| `docs/designs/RUST_ENGINE.md` | +197/-73 | +33/-24 | D | docs |
| `docs/designs/RUST_ENGINE_INTERFACES.md` | +967/-39 | +2/-0 | D | docs |
| `docs/designs/rust-engine/multi-user-server.md` | +1007/-8 | +1005/-7 | D | docs |
| `docs/designs/rust-engine/serialized-transactions-snapshot-notes.md` | +13/-0 | +13/-0 | D | docs |
| `docs/guides/access-designations.md` | +0/-0 | +3/-1 | D | docs |
| `docs/guides/action-ledger.md` | +0/-0 | +1/-1 | D | docs |
| `docs/guides/agent-policy.md` | +0/-0 | +60/-2 | D | docs |
| `docs/guides/ambient-writeback.md` | +0/-0 | +1/-1 | D | docs |
| `docs/guides/concurrent-writes.md` | +28/-0 | +28/-0 | D | docs |
| `docs/guides/engine-swap.md` | +456/-24 | +54/-11 | D | docs |
| `docs/guides/error-codes.md` | +90/-6 | +157/-5 | D | docs |
| `docs/guides/job-proposals.md` | +0/-0 | +10/-6 | D | docs |
| `docs/guides/shared-checkout-git.md` | +19/-2 | +19/-2 | D | docs |
| `docs/guides/skill-development.md` | +0/-0 | +60/-12 | D | docs |
| `docs/guides/skill-resolver.md` | +0/-0 | +5/-0 | D | docs |
| `docs/guides/troubleshooting.md` | +9/-5 | +42/-0 | D | docs |
| `docs/research/rust-engine/txn-rerun-audit.tsv` | +816/-0 | +816/-0 | D | docs |
| `docs/schemas/skill-saves.v1.json` | +0/-0 | +3/-3 | D | docs |
| `llms-full.txt` | +61/-30 | +48/-3 | X | docs |
| `plugin/README.md` | +0/-0 | +1/-1 | D | docs |

#### Scripts and registries (27 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `package.json` | +2/-1 | +1/-0 | D | CI guards and registries |
| `scripts/bench-rust-served.ts` | +144/-0 | +144/-0 | D | CI guards and registries |
| `scripts/check-agent-contract.ts` | +0/-0 | +3/-0 | D | CI guards and registries |
| `scripts/check-engine-sql-dynamic.ts` | +153/-47 | +1/-0 | D | CI guards and registries |
| `scripts/ci-macos-scope.sh` | +0/-0 | +7/-5 | L2 | CI guards and registries |
| `scripts/ci-rust-multiuser-selfcheck.sh` | +56/-0 | +56/-0 | T2 | CI guards and registries |
| `scripts/core-world-reads-baseline.tsv` | +42/-2 | +31/-1 | X | CI guards and registries |
| `scripts/e2e-matrix.ts` | +0/-0 | +1/-1 | X | CI guards and registries |
| `scripts/e2e-weights.json` | +0/-0 | +1007/-1005 | X | CI guards and registries |
| `scripts/e2e-weights.metadata.json` | +0/-0 | +26/-14 | D | CI guards and registries |
| `scripts/engine-kind-branches-baseline.tsv` | +11/-13 | +1/-1 | X | CI guards and registries |
| `scripts/engine-raw-sql-baseline.tsv` | +211/-903 | +5/-7 | X | CI guards and registries |
| `scripts/module-size-limits.tsv` | +31/-30 | +17/-16 | X | CI guards and registries |
| `scripts/persistence/validate.ts` | +0/-0 | +6/-3 | X | CI guards and registries |
| `scripts/postgres-arm-weights.json` | +496/-3 | +22/-22 | D | CI guards and registries |
| `scripts/postgres-unit-arms.ts` | +0/-0 | +1/-1 | D | CI guards and registries |
| `scripts/run-rust-served-set.sh` | +49/-0 | +49/-0 | D | CI guards and registries |
| `scripts/serial-files.tsv` | +70/-0 | +34/-1 | X | CI guards and registries |
| `scripts/serial-weights.json` | +14/-0 | +264/-263 | D | CI guards and registries |
| `scripts/serial-weights.metadata.json` | +1/-1 | +4/-4 | D | CI guards and registries |
| `scripts/sharding.ts` | +3/-2 | +1/-1 | X | CI guards and registries |
| `scripts/silent-read-catches-baseline.tsv` | +46/-577 | +1/-3 | X | CI guards and registries |
| `scripts/structural-suites.tsv` | +30/-12 | +10/-6 | X | CI guards and registries |
| `scripts/test-weights.json` | +325/-11 | +5331/-5305 | D | CI guards and registries |
| `scripts/test-weights.metadata.json` | +8/-1 | +12/-19 | D | CI guards and registries |
| `scripts/trunk/trunk-push-gate.sh` | +398/-0 | +70/-10 | D | CI guards and registries |
| `scripts/ubicloud/README.md` | +0/-0 | +1/-1 | D | CI guards and registries |



## Appendix: paths per part

<details><summary>R1: 166 files</summary>

- `rust/crates/gbrain-store/Cargo.toml`
- `rust/crates/gbrain-store/src/access_derive.rs`
- `rust/crates/gbrain-store/src/access_flag.rs`
- `rust/crates/gbrain-store/src/access_policy.rs`
- `rust/crates/gbrain-store/src/access_record.rs`
- `rust/crates/gbrain-store/src/call_context.rs`
- `rust/crates/gbrain-store/src/cli_reads/doctor_derived_health.rs`
- `rust/crates/gbrain-store/src/cli_reads/doctor_terminal.rs`
- `rust/crates/gbrain-store/src/cli_reads/mention_reads.rs`
- `rust/crates/gbrain-store/src/clock_floor.rs`
- `rust/crates/gbrain-store/src/commit_log.rs`
- `rust/crates/gbrain-store/src/concept_rebuild.rs`
- `rust/crates/gbrain-store/src/consumers.rs`
- `rust/crates/gbrain-store/src/counter_op.rs`
- `rust/crates/gbrain-store/src/cycle_window.rs`
- `rust/crates/gbrain-store/src/diverged_tail.rs`
- `rust/crates/gbrain-store/src/dream_config.rs`
- `rust/crates/gbrain-store/src/embeddings.rs`
- `rust/crates/gbrain-store/src/error.rs`
- `rust/crates/gbrain-store/src/eval_harness_catalog.rs`
- `rust/crates/gbrain-store/src/facts.rs`
- `rust/crates/gbrain-store/src/facts/conversation.rs`
- `rust/crates/gbrain-store/src/facts/doctor.rs`
- `rust/crates/gbrain-store/src/facts/entity_order.rs`
- `rust/crates/gbrain-store/src/facts/entity_order_tests.rs`
- `rust/crates/gbrain-store/src/facts/purge_writes.rs`
- `rust/crates/gbrain-store/src/facts/reconcile.rs`
- `rust/crates/gbrain-store/src/facts/relink.rs`
- `rust/crates/gbrain-store/src/facts/relink_writes.rs`
- `rust/crates/gbrain-store/src/facts/remember_reads.rs`
- `rust/crates/gbrain-store/src/fence.rs`
- `rust/crates/gbrain-store/src/follower.rs`
- `rust/crates/gbrain-store/src/format.rs`
- `rust/crates/gbrain-store/src/identity_reviews.rs`
- `rust/crates/gbrain-store/src/jobs.rs`
- `rust/crates/gbrain-store/src/jobs/access_tokens.rs`
- `rust/crates/gbrain-store/src/jobs/drain_lease.rs`
- `rust/crates/gbrain-store/src/jobs/inbox.rs`
- `rust/crates/gbrain-store/src/jobs/mutations.rs`
- `rust/crates/gbrain-store/src/jobs/oauth_codes.rs`
- `rust/crates/gbrain-store/src/jobs/oauth_tokens.rs`
- `rust/crates/gbrain-store/src/jobs/private_queues.rs`
- `rust/crates/gbrain-store/src/jobs/sweeps.rs`
- `rust/crates/gbrain-store/src/jobs/wake.rs`
- `rust/crates/gbrain-store/src/journal.rs`
- `rust/crates/gbrain-store/src/keyed_index.rs`
- `rust/crates/gbrain-store/src/keyed_index/tests.rs`
- `rust/crates/gbrain-store/src/keys.rs`
- `rust/crates/gbrain-store/src/keyword.rs`
- `rust/crates/gbrain-store/src/keyword/arm.rs`
- `rust/crates/gbrain-store/src/keyword/chunk_search.rs`
- `rust/crates/gbrain-store/src/keyword/index_build.rs`
- `rust/crates/gbrain-store/src/keyword/index_writer.rs`
- `rust/crates/gbrain-store/src/keyword/page_search.rs`
- `rust/crates/gbrain-store/src/keyword/pending.rs`
- `rust/crates/gbrain-store/src/keyword/pending/tests.rs`
- `rust/crates/gbrain-store/src/keyword/titles.rs`
- `rust/crates/gbrain-store/src/keyword/tsearch.rs`
- `rust/crates/gbrain-store/src/keyword/vector_cache.rs`
- `rust/crates/gbrain-store/src/kv.rs`
- `rust/crates/gbrain-store/src/leases.rs`
- `rust/crates/gbrain-store/src/leases_tests.rs`
- `rust/crates/gbrain-store/src/legacy_postings/tests.rs`
- `rust/crates/gbrain-store/src/lib.rs`
- `rust/crates/gbrain-store/src/link_queries/atom_backlog.rs`
- `rust/crates/gbrain-store/src/lock_skips.rs`
- `rust/crates/gbrain-store/src/mention_state.rs`
- `rust/crates/gbrain-store/src/occ_kv.rs`
- `rust/crates/gbrain-store/src/occ_kv_counter_tests.rs`
- `rust/crates/gbrain-store/src/occ_kv_fairness_tests.rs`
- `rust/crates/gbrain-store/src/ontology.rs`
- `rust/crates/gbrain-store/src/open_writes.rs`
- `rust/crates/gbrain-store/src/owner_only.rs`
- `rust/crates/gbrain-store/src/page_body.rs`
- `rust/crates/gbrain-store/src/page_body/purge_record.rs`
- `rust/crates/gbrain-store/src/page_body/segment_rewrite.rs`
- `rust/crates/gbrain-store/src/page_body/segmented_embedding.rs`
- `rust/crates/gbrain-store/src/pages.rs`
- `rust/crates/gbrain-store/src/persistence.rs`
- `rust/crates/gbrain-store/src/persistence/claim_fence_tests.rs`
- `rust/crates/gbrain-store/src/persistence/effect_retry_reads.rs`
- `rust/crates/gbrain-store/src/persistence/effect_worker.rs`
- `rust/crates/gbrain-store/src/persistence/git_effects.rs`
- `rust/crates/gbrain-store/src/persistence/group_publish_store.rs`
- `rust/crates/gbrain-store/src/persistence/housekeeping.rs`
- `rust/crates/gbrain-store/src/persistence/idle_probe.rs`
- `rust/crates/gbrain-store/src/persistence/lane_head.rs`
- `rust/crates/gbrain-store/src/persistence/lane_head_tests.rs`
- `rust/crates/gbrain-store/src/persistence/lease_order_tests.rs`
- `rust/crates/gbrain-store/src/persistence/managed_sync_run_store.rs`
- `rust/crates/gbrain-store/src/persistence/managed_sync_store.rs`
- `rust/crates/gbrain-store/src/persistence/noop_settle.rs`
- `rust/crates/gbrain-store/src/persistence/notifier.rs`
- `rust/crates/gbrain-store/src/persistence/op_checkpoint.rs`
- `rust/crates/gbrain-store/src/persistence/owner_scans.rs`
- `rust/crates/gbrain-store/src/persistence/projection_queue.rs`
- `rust/crates/gbrain-store/src/persistence/publication.rs`
- `rust/crates/gbrain-store/src/persistence/purge_effects.rs`
- `rust/crates/gbrain-store/src/persistence/refresh_store.rs`
- `rust/crates/gbrain-store/src/persistence/retention_purge.rs`
- `rust/crates/gbrain-store/src/persistence/topology_store.rs`
- `rust/crates/gbrain-store/src/persistence/worktree_admission.rs`
- `rust/crates/gbrain-store/src/persistence/worktree_claim_tests.rs`
- `rust/crates/gbrain-store/src/persistence/writer_status_queue.rs`
- `rust/crates/gbrain-store/src/primary.rs`
- `rust/crates/gbrain-store/src/primary/tests.rs`
- `rust/crates/gbrain-store/src/redb_kv.rs`
- `rust/crates/gbrain-store/src/replica.rs`
- `rust/crates/gbrain-store/src/restore/tests.rs`
- `rust/crates/gbrain-store/src/scope.rs`
- `rust/crates/gbrain-store/src/scope/tests.rs`
- `rust/crates/gbrain-store/src/snapshot.rs`
- `rust/crates/gbrain-store/src/takeover.rs`
- `rust/crates/gbrain-store/src/takes/held.rs`
- `rust/crates/gbrain-store/src/test_support.rs`
- `rust/crates/gbrain-store/src/timeline.rs`
- `rust/crates/gbrain-store/src/timeline/held.rs`
- `rust/crates/gbrain-store/src/transactions.rs`
- `rust/crates/gbrain-store/src/transactions/fairness_tests.rs`
- `rust/crates/gbrain-store/src/transactions/harness_review_tests.rs`
- `rust/crates/gbrain-store/src/transactions/id_give_back_tests.rs`
- `rust/crates/gbrain-store/src/transactions/optimistic_tests.rs`
- `rust/crates/gbrain-store/src/transactions/review_tests.rs`
- `rust/crates/gbrain-store/src/trust/held_rows.rs`
- `rust/crates/gbrain-store/src/trust/proposals.rs`
- `rust/crates/gbrain-store/src/trust/tier_reads.rs`
- `rust/crates/gbrain-store/src/trust/withdrawal_commit.rs`
- `rust/crates/gbrain-store/src/vectors.rs`
- `rust/crates/gbrain-store/src/verify.rs`
- `rust/crates/gbrain-store/src/wanted_links.rs`
- `rust/crates/gbrain-store/src/write_guards.rs`
- `rust/crates/gbrain-store/src/write_origin.rs`
- `rust/crates/gbrain-store/src/write_scope.rs`
- `rust/crates/gbrain-store/src/write_scope/tests.rs`
- `rust/crates/gbrain-store/src/write_trust.rs`
- `rust/crates/gbrain-store/tests/cli_reads_doctor_derived_health.rs`
- `rust/crates/gbrain-store/tests/cli_reads_doctor_terminal.rs`
- `rust/crates/gbrain-store/tests/common/clock.rs`
- `rust/crates/gbrain-store/tests/common/format.rs`
- `rust/crates/gbrain-store/tests/common/logged.rs`
- `rust/crates/gbrain-store/tests/common/mod.rs`
- `rust/crates/gbrain-store/tests/common/mode.rs`
- `rust/crates/gbrain-store/tests/common/mu.rs`
- `rust/crates/gbrain-store/tests/concurrency.rs`
- `rust/crates/gbrain-store/tests/facts_cycle.rs`
- `rust/crates/gbrain-store/tests/facts_extractor_classify.rs`
- `rust/crates/gbrain-store/tests/format_registry.rs`
- `rust/crates/gbrain-store/tests/generation_atom_reads.rs`
- `rust/crates/gbrain-store/tests/jobs.rs`
- `rust/crates/gbrain-store/tests/jobs_insight.rs`
- `rust/crates/gbrain-store/tests/jobs_slice2.rs`
- `rust/crates/gbrain-store/tests/jobs_wake.rs`
- `rust/crates/gbrain-store/tests/lifecycle.rs`
- `rust/crates/gbrain-store/tests/managed_connector_store.rs`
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

<details><summary>R2: 25 files</summary>

- `rust/crates/gbrain-napi/src/access_derive.rs`
- `rust/crates/gbrain-napi/src/binding.rs`
- `rust/crates/gbrain-napi/src/families/access_scope.rs`
- `rust/crates/gbrain-napi/src/families/cli_reads_doctor_derived_health.rs`
- `rust/crates/gbrain-napi/src/families/commit_log.rs`
- `rust/crates/gbrain-napi/src/families/consumers.rs`
- `rust/crates/gbrain-napi/src/families/embedding_install.rs`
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

<details><summary>R3: 34 files</summary>

- `rust/README.md`
- `rust/crates/gbrain-store/tests/commit_log.rs`
- `rust/crates/gbrain-store/tests/commit_log_bench.rs`
- `rust/crates/gbrain-store/tests/cycle_listing_instant.rs`
- `rust/crates/gbrain-store/tests/effect_settle_validation.rs`
- `rust/crates/gbrain-store/tests/fences.rs`
- `rust/crates/gbrain-store/tests/fences_jobs.rs`
- `rust/crates/gbrain-store/tests/follower.rs`
- `rust/crates/gbrain-store/tests/id_reservation.rs`
- `rust/crates/gbrain-store/tests/implicit_leases.rs`
- `rust/crates/gbrain-store/tests/lease_fences.rs`
- `rust/crates/gbrain-store/tests/leases.rs`
- `rust/crates/gbrain-store/tests/multi_writer_log.rs`
- `rust/crates/gbrain-store/tests/multi_writer_props.rs`
- `rust/crates/gbrain-store/tests/multi_writer_sim.rs`
- `rust/crates/gbrain-store/tests/multiuser_lock_skips.rs`
- `rust/crates/gbrain-store/tests/replica_ack.rs`
- `rust/crates/gbrain-store/tests/serialized_transactions.rs`
- `rust/crates/gbrain-store/tests/takeover.rs`
- `rust/docs/store/cli-reads-doctor-derived.md`
- `rust/docs/store/cli-reads-doctor-search.md`
- `rust/docs/store/cli-reads-doctor-terminal.md`
- `rust/docs/store/commit-log.md`
- `rust/docs/store/cycle-window.md`
- `rust/docs/store/embeddings.md`
- `rust/docs/store/eval-harness-reads.md`
- `rust/docs/store/facts.md`
- `rust/docs/store/format.md`
- `rust/docs/store/jobs.md`
- `rust/docs/store/journal.md`
- `rust/docs/store/keyword.md`
- `rust/docs/store/managed-mode.md`
- `rust/docs/store/persistence.md`
- `rust/docs/store/transactions.md`

</details>

<details><summary>S0: 153 files</summary>

- `src/commands/doctor.ts`
- `src/commands/doctor/alert.ts`
- `src/commands/doctor/budget.ts`
- `src/commands/doctor/checks/graph-health.ts`
- `src/commands/doctor/checks/policy-hook.ts`
- `src/commands/doctor/checks/policy-served.ts`
- `src/commands/doctor/checks/privacy-label-ignored.ts`
- `src/commands/doctor/context.ts`
- `src/commands/doctor/last-known.ts`
- `src/commands/doctor/priority.ts`
- `src/commands/doctor/registry.ts`
- `src/core/agent-output.ts`
- `src/core/config-snapshot.ts`
- `src/core/config.ts`
- `src/core/context/policy-hook-ipc.ts`
- `src/core/db-lock.ts`
- `src/core/doctor-categories.ts`
- `src/core/doctor-priority.ts`
- `src/core/engine-capabilities.ts`
- `src/core/engine-members/commit-log.ts`
- `src/core/engine-members/doctor.ts`
- `src/core/engine-members/facts-statements.ts`
- `src/core/engine-members/jobs.ts`
- `src/core/engine-members/persistence.ts`
- `src/core/engine-members/read-statements.ts`
- `src/core/engine-members/segmented-writes.ts`
- `src/core/engine-sql/cli-reads-import.ts`
- `src/core/engine-sql/cycle-locks.ts`
- `src/core/engine-sql/doctor-derived.ts`
- `src/core/engine-sql/doctor-persistence.ts`
- `src/core/engine-sql/embedding-install.ts`
- `src/core/engine-sql/facts.ts`
- `src/core/engine-sql/git-effects.ts`
- `src/core/engine-sql/group-publish-store.ts`
- `src/core/engine-sql/jobs-wake.ts`
- `src/core/engine-sql/jobs.ts`
- `src/core/engine-sql/lease-token.ts`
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
- `src/core/engine.ts`
- `src/core/error-registry.ts`
- `src/core/facts/proposal-supersede.ts`
- `src/core/feedback/answer-id.ts`
- `src/core/feedback/record.ts`
- `src/core/ledger/store.ts`
- `src/core/member-claim.ts`
- `src/core/member-refusal.ts`
- `src/core/ops/context.ts`
- `src/core/ops/request-tools.ts`
- `src/core/page-body/segment-derive.ts`
- `src/core/page-state/guards.ts`
- `src/core/persistence/atom-maintenance.ts`
- `src/core/persistence/consumer-election.ts`
- `src/core/persistence/consumer-heartbeat.ts`
- `src/core/persistence/consumer.ts`
- `src/core/persistence/fenced-members.ts`
- `src/core/persistence/host-fence.ts`
- `src/core/persistence/host-registration.ts`
- `src/core/persistence/import-deferral.ts`
- `src/core/persistence/journal.ts`
- `src/core/persistence/managed-operations.ts`
- `src/core/persistence/managed-registration.ts`
- `src/core/persistence/page-visibility.ts`
- `src/core/persistence/service.ts`
- `src/core/persistence/sync-prepare.ts`
- `src/core/pglite-engine.ts`
- `src/core/policy/approvals.ts`
- `src/core/policy/authority.ts`
- `src/core/policy/enforcement.ts`
- `src/core/policy/hook-serve.ts`
- `src/core/policy/post-spool.ts`
- `src/core/policy/served.ts`
- `src/core/policy/store.ts`
- `src/core/policy/tool-map.ts`
- `src/core/postgres-engine.ts`
- `src/core/rust-engine.ts`
- `src/core/rust-engine/access-self-check.ts`
- `src/core/rust-engine/brain-multiuser.ts`
- `src/core/rust-engine/errors.ts`
- `src/core/rust-engine/fence-dispatch.ts`
- `src/core/rust-engine/lock-skip-guarantees.ts`
- `src/core/rust-engine/member-access.ts`
- `src/core/rust-engine/members/facts.ts`
- `src/core/rust-engine/members/ledgers.ts`
- `src/core/rust-engine/members/pages.ts`
- `src/core/rust-engine/multiuser-switch.ts`
- `src/core/rust-engine/native-call-deadline.ts`
- `src/core/rust-engine/optimistic-transaction.ts`
- `src/core/rust-engine/owner-ipc/client.ts`
- `src/core/rust-engine/owner-ipc/codec.ts`
- `src/core/rust-engine/owner-ipc/confirming-reads.ts`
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
- `src/core/rust-engine/served/remote-arg-scope.ts`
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
- `src/core/rust-engine/store-members/commit-log.ts`
- `src/core/rust-engine/store-members/common.ts`
- `src/core/rust-engine/store-members/leases.ts`
- `src/core/rust-engine/store-members/transactions.ts`
- `src/core/rust-engine/store.ts`
- `src/core/search/exact-scan.ts`
- `src/core/search/ignored-privacy-labels.ts`
- `src/core/search/private-visibility.ts`
- `src/core/setup/policy-hook.ts`
- `src/core/shared-skills/publication.ts`
- `src/core/shell-quote.ts`
- `src/core/trust/page-handlers.ts`
- `src/core/types.ts`
- `src/core/verbs.ts`
- `test/engine-parity/doctor-derived.test.ts`
- `test/engine-parity/doctor-persistence.test.ts`
- `test/fixtures/engine-swap-kill/child.ts`

</details>

<details><summary>L0: 96 files</summary>

- `src/cli/enforced-member-classes.ts`
- `src/cli/equals-readers.ts`
- `src/cli/help/doctor.ts`
- `src/cli/subcommands.ts`
- `src/commands/agent-register.ts`
- `src/commands/doctor/checks/parked-effects.ts`
- `src/commands/doctor/checks/people-promotions.ts`
- `src/commands/doctor/wave-checks.ts`
- `src/commands/embed.ts`
- `src/commands/engine-shadow-replay.ts`
- `src/commands/engine-shadow.ts`
- `src/commands/jobs/submit.ts`
- `src/commands/mcp-provision.ts`
- `src/commands/propose.ts`
- `src/commands/serve-http-registration.ts`
- `src/commands/skill-save-log.ts`
- `src/commands/skillify.ts`
- `src/commands/sources-git-gap.ts`
- `src/core/access/owner.ts`
- `src/core/access/policy-migrate.ts`
- `src/core/ai/decide/config.ts`
- `src/core/backfill-effective-date.ts`
- `src/core/belief/backfill.ts`
- `src/core/belief/purge-mirror.ts`
- `src/core/cli-socket/identity.ts`
- `src/core/company-brain/runtime.ts`
- `src/core/cycle/extract-atoms-batch-route.ts`
- `src/core/doctor-remote-tier.ts`
- `src/core/eligibility/registry.ts`
- `src/core/eligibility/scan.ts`
- `src/core/engine-swap/failback-read.ts`
- `src/core/facts/conversation-memo.ts`
- `src/core/facts/purge.ts`
- `src/core/lost-commit-file.ts`
- `src/core/mentions/pass.ts`
- `src/core/onboard/propose-accept.ts`
- `src/core/operation-loaders.generated.ts`
- `src/core/operation-manifest.generated.ts`
- `src/core/ops/backlinks-paged.ts`
- `src/core/ops/jobs.ts`
- `src/core/ops/ledger.ts`
- `src/core/ops/loops.ts`
- `src/core/ops/propose.ts`
- `src/core/page-body/rechunk.ts`
- `src/core/persistence/authority.ts`
- `src/core/persistence/connector-checkpoint-migration.ts`
- `src/core/persistence/effect-retry.ts`
- `src/core/persistence/embedding-noop-settle.ts`
- `src/core/persistence/git-diagnostic.ts`
- `src/core/persistence/page-purge.ts`
- `src/core/persistence/purge-deleted.ts`
- `src/core/persistence/reconcile-backup.ts`
- `src/core/persistence/rows-behind.ts`
- `src/core/persistence/supersession-sql.ts`
- `src/core/persistence/sync-status-sql.ts`
- `src/core/policy/check.ts`
- `src/core/policy/dispatch-guard.ts`
- `src/core/repair/keep-db-policy.ts`
- `src/core/repair/secret-spans.ts`
- `src/core/rust-engine/owner-ipc/typed-member-classes.ts`
- `src/core/rust-engine/store-members/belief-purge.ts`
- `src/core/rust-engine/store-members/doctor-search.ts`
- `src/core/rust-engine/store-members/managed-hold.ts`
- `src/core/rust-engine/store-members/managed-sync-store.ts`
- `src/core/rust-engine/store-members/notifier.ts`
- `src/core/rust-engine/store-members/page-purge-sweep.ts`
- `src/core/rust-engine/store-members/projection-rebuild.ts`
- `src/core/secret-store/store.ts`
- `src/core/skills/check.ts`
- `src/core/skills/surfaced.ts`
- `src/core/write-gate-recheck.ts`
- `src/mcp/session-dispatch.ts`
- `src/shadow/adapter-digests.generated.ts`
- `src/shadow/attach.ts`
- `src/shadow/child.ts`
- `src/shadow/drill.ts`
- `src/shadow/follow-child.ts`
- `src/shadow/reconcile.ts`
- `src/shadow/store-identity.ts`
- `src/shadow/supervisor.ts`
- `src/shadow/write-bar.ts`
- `src/shadow/write-capture.ts`
- `src/shadow/write-compare-child.ts`
- `src/shadow/write-map.ts`
- `test/doctor-derived-sql.test.ts`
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
- `test/skill-saves.test.ts`

</details>

<details><summary>L1: 47 files</summary>

- `src/core/ai/decide/index.ts`
- `src/core/ai/decide/review-lane.ts`
- `src/core/ai/decide/sweep.ts`
- `src/core/context/recall-needed.ts`
- `src/core/context/resolve-ipc.ts`
- `src/core/cycle/decide-slot.ts`
- `src/core/engine-swap/destination.ts`
- `src/core/minions/types.ts`
- `src/core/ops/takes.ts`
- `src/core/persistence/effect-git.ts`
- `src/core/persistence/effect-settle.ts`
- `src/core/persistence/git-commit-holds.ts`
- `src/core/persistence/git-conversion.ts`
- `src/core/persistence/git-push-holds.ts`
- `src/core/rust-engine/store-members/doctor-derived.ts`
- `src/core/rust-engine/store-members/doctor-terminal.ts`
- `src/core/rust-engine/store-members/fact-relink-writes.ts`
- `src/core/rust-engine/store-members/facts-doctor.ts`
- `src/core/rust-engine/store-members/git-effects.ts`
- `src/core/rust-engine/store-members/group-publish-store.ts`
- `src/core/rust-engine/store-members/housekeeping.ts`
- `src/core/rust-engine/store-members/jobs-queue.ts`
- `src/core/rust-engine/store-members/jobs-wake.ts`
- `src/core/rust-engine/store-members/refresh-store.ts`
- `src/core/rust-engine/store-members/sync-status-reads.ts`
- `src/core/search/hybrid/cache-stages.ts`
- `src/core/search/mode.ts`
- `src/core/skills/candidates.ts`
- `src/core/skills/drafts.ts`
- `src/core/skills/resolver/hook-lane.ts`
- `src/core/skills/versions.ts`
- `src/core/think/decide.ts`
- `src/shadow/wrapper.ts`
- `test/backup-rust-roundtrip.test.ts`
- `test/engine-parity/rust-served-set.tsv`
- `test/helpers/lock-inventory.ts`
- `test/household-ops.test.ts`
- `test/operations-source-isolation-matrix.test.ts`
- `test/privacy-label-ignored-audit.test.ts`
- `test/rust-served-diverged-tail.test.ts`
- `test/rust-served-remote-whole-ops.test.ts`
- `test/shadow-follow-producer.test.ts`
- `test/shadow-follow-units.test.ts`
- `test/shadow-write-order-switch.test.ts`
- `test/skill-resolver-hook-lane.test.ts`
- `test/skills-loop-retire.test.ts`
- `test/skills-loop.test.ts`

</details>

<details><summary>L2: 118 files</summary>

- `scripts/ci-macos-scope.sh`
- `src/cli/commands/doctor.ts`
- `src/commands/skills-loop.ts`
- `src/core/commit-notifier.ts`
- `src/core/engine-swap/readiness.ts`
- `src/core/feedback/rate.ts`
- `src/core/minions/claim-fences.ts`
- `src/core/minions/watchdog-attribution.ts`
- `src/core/page-state/projections.ts`
- `src/core/persistence/coordinator.ts`
- `src/core/persistence/effect-facts.ts`
- `src/core/persistence/managed-mode.ts`
- `src/core/rust-engine/store-members/access-grants.ts`
- `src/core/rust-engine/store-members/access-members.ts`
- `src/core/rust-engine/store-members/access-policies.ts`
- `src/core/rust-engine/store-members/brief-reads.ts`
- `src/core/rust-engine/store-members/cli-reads-import.ts`
- `src/core/rust-engine/store-members/cli-sources.ts`
- `src/core/rust-engine/store-members/decide-proposals.ts`
- `src/core/rust-engine/store-members/dream-cycle.ts`
- `src/core/rust-engine/store-members/effect-worker.ts`
- `src/core/rust-engine/store-members/embed-stale-work.ts`
- `src/core/rust-engine/store-members/embedding-install.ts`
- `src/core/rust-engine/store-members/enforced-member-policy.ts`
- `src/core/rust-engine/store-members/fact-pool.ts`
- `src/core/rust-engine/store-members/fact-text-repair.ts`
- `src/core/rust-engine/store-members/fact-visibility.ts`
- `src/core/rust-engine/store-members/facts-conversation.ts`
- `src/core/rust-engine/store-members/facts-cycle.ts`
- `src/core/rust-engine/store-members/facts-held.ts`
- `src/core/rust-engine/store-members/facts-purge.ts`
- `src/core/rust-engine/store-members/facts-rest.ts`
- `src/core/rust-engine/store-members/facts-trust.ts`
- `src/core/rust-engine/store-members/facts-write-path.ts`
- `src/core/rust-engine/store-members/facts.ts`
- `src/core/rust-engine/store-members/fence-holds.ts`
- `src/core/rust-engine/store-members/jobs-client-grants.ts`
- `src/core/rust-engine/store-members/jobs.ts`
- `src/core/rust-engine/store-members/link-queries.ts`
- `src/core/rust-engine/store-members/managed-sync-orphans.ts`
- `src/core/rust-engine/store-members/memory-mutation-reads.ts`
- `src/core/rust-engine/store-members/mention-pass.ts`
- `src/core/rust-engine/store-members/noop-settle.ts`
- `src/core/rust-engine/store-members/ontology.ts`
- `src/core/rust-engine/store-members/persistence-admission.ts`
- `src/core/rust-engine/store-members/persistence.ts`
- `src/core/rust-engine/store-members/private-provenance.ts`
- `src/core/rust-engine/store-members/publication-journal.ts`
- `src/core/rust-engine/store-members/remote-floor.ts`
- `src/core/rust-engine/store-members/repair-applies.ts`
- `src/core/rust-engine/store-members/repair-bookkeeping.ts`
- `src/core/rust-engine/store-members/repair-plan-scans.ts`
- `src/core/rust-engine/store-members/secret-store.ts`
- `src/core/rust-engine/store-members/segmented-writes.ts`
- `src/core/rust-engine/store-members/shared-skill-members.ts`
- `src/core/rust-engine/store-members/topology-store.ts`
- `src/core/rust-engine/store-members/trust-fence.ts`
- `src/core/rust-engine/store-members/trust-proposals.ts`
- `src/core/rust-engine/store-members/worktree-claim.ts`
- `src/core/rust-engine/store-members/write-guards.ts`
- `src/core/rust-engine/store-members/write-misc.ts`
- `src/core/rust-engine/store-members/writer-admin.ts`
- `src/core/rust-engine/store-members/writer-release.ts`
- `src/core/setup/openclaw-skill-plugin-code.ts`
- `test/consent.test.ts`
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
- `test/feedback-record-context.test.ts`
- `test/feedback-record-loss.test.ts`
- `test/fixtures/goldens/sql-text/_classification.json`
- `test/fixtures/served-member-lists/a1-hand-reads.tsv`
- `test/fixtures/served-member-lists/local-only.tsv`
- `test/git-commit-holds.test.ts`
- `test/git-root-ahead-unknown.test.ts`
- `test/helpers/claim-pair-as-of.ts`
- `test/helpers/config-reader-registry.ts`
- `test/helpers/postgres-engine-sql-cases.ts`
- `test/helpers/served-arg-reads.ts`
- `test/helpers/served-remote-brain.ts`
- `test/helpers/shadow-follow-scenarios.ts`
- `test/helpers/shadow-write-compare-scenarios.ts`
- `test/hybrid-arm-rethrow.test.ts`
- `test/learning-decide.test.ts`
- `test/learning-ledger.test.ts`
- `test/loops-remote-scope-notice-7286.test.ts`
- `test/loops-source-read-failure-8452.test.ts`
- `test/multi-writer-c18-claims.test.ts`
- `test/multi-writer-cases.test.ts`
- `test/openclaw-skill-plugin-session-classes.serial.test.ts`
- `test/openclaw-skill-plugin.serial.test.ts`
- `test/persistence-test-seams.test.ts`
- `test/postgres-unit-arms.txt`
- `test/propose-skill-jobs.test.ts`
- `test/provenance-drift-7891.test.ts`
- `test/rust-engine-lock-owner.serial.test.ts`
- `test/rust-engine-shadow.test.ts`
- `test/rust-owner-ipc-remote-mark-tools.test.ts`
- `test/rust-owner-ipc-remote.test.ts`
- `test/rust-served-cli.test.ts`
- `test/rust-served-member-lists.test.ts`
- `test/rust-stop-pins/l3-served-denies.tsv`
- `test/rust-stop-pins/l3-served-doctor.tsv`
- `test/scripts/ci-pr-scope.test.ts`
- `test/scripts/macos-runner-events.test.ts`
- `test/search-exact.test.ts`
- `test/shadow-epoch-running-build.test.ts`
- `test/shadow-follow-fingerprint-durability.test.ts`

</details>

<details><summary>L3: 119 files</summary>

- `src/commands/auth-rust-server-owner.ts`
- `src/commands/auth.ts`
- `src/commands/engine-swap.ts`
- `src/commands/hook-policy.ts`
- `src/commands/hook.ts`
- `src/commands/policy-setup.ts`
- `src/commands/policy.ts`
- `src/commands/serve-http-access.ts`
- `src/commands/serve-http-mcp.ts`
- `src/commands/serve-http.ts`
- `src/commands/serve.ts`
- `src/commands/sync/operator.ts`
- `src/core/access/policy.ts`
- `src/core/agent-markers.ts`
- `src/core/belief/projection-point.ts`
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
- `src/core/minions/queue.ts`
- `src/core/minions/worker-fence.ts`
- `src/core/minions/worker.ts`
- `src/core/notifier/store.ts`
- `src/core/operation-load.ts`
- `src/core/ops/policy.ts`
- `src/core/page-body/projection.ts`
- `src/core/page-body/segmented-embedding.ts`
- `src/core/page-embedding-lease.ts`
- `src/core/persistence/activation.ts`
- `src/core/persistence/bounded-reads.ts`
- `src/core/persistence/concept-rebuild.ts`
- `src/core/persistence/deactivation.ts`
- `src/core/persistence/effect-journal.ts`
- `src/core/persistence/effect-links.ts`
- `src/core/persistence/effect-model.ts`
- `src/core/persistence/effects.ts`
- `src/core/persistence/group-publish.ts`
- `src/core/persistence/head-blocker.ts`
- `src/core/persistence/housekeeping-turn.ts`
- `src/core/persistence/managed-lock.ts`
- `src/core/persistence/ownership.ts`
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
- `src/core/policy/hook.ts`
- `src/core/policy/hosted.ts`
- `src/core/repair/label-write.ts`
- `src/core/rust-engine/principal-session.ts`
- `src/core/rust-engine/served/http-session.ts`
- `src/core/rust-engine/served/owner-token.ts`
- `src/core/rust-engine/store-members/access-setup.ts`
- `src/core/rust-engine/store-members/belief-ledger.ts`
- `src/core/rust-engine/store-members/belief-purge-ledger.ts`
- `src/core/rust-engine/store-members/concept-rebuild.ts`
- `src/core/rust-engine/store-members/entity-identities.ts`
- `src/core/rust-engine/store-members/git-gap-census.ts`
- `src/core/rust-engine/store-members/keyword.ts`
- `src/core/rust-engine/store-members/link-temporal.ts`
- `src/core/rust-engine/store-members/links.ts`
- `src/core/rust-engine/store-members/list-reads.ts`
- `src/core/rust-engine/store-members/page-mutation-reads.ts`
- `src/core/rust-engine/store-members/page-visibility.ts`
- `src/core/rust-engine/store-members/pages.ts`
- `src/core/rust-engine/store-members/remote-links.ts`
- `src/core/rust-engine/store-members/repair-page-scans.ts`
- `src/core/rust-engine/store-members/timeline.ts`
- `src/core/rust-engine/store-members/trust-tier-reads.ts`
- `src/core/rust-engine/store-members/write-attribution.ts`
- `src/core/shared-skills/rust-publication.ts`
- `src/core/wakeshift/drain.ts`
- `src/mcp/dispatch.ts`
- `src/mcp/http-transport.ts`
- `src/mcp/resolve-ipc-binding.ts`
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
- `test/helpers/rust-multiuser-owner-child.ts`
- `test/helpers/rust-owner-child.ts`
- `test/helpers/rust-owner-handoff-child.ts`
- `test/persistence-journal-statements.test.ts`
- `test/rust-owner-ipc.test.ts`
- `test/rust-served-a1-lock.test.ts`
- `test/rust-served-owner-expiry.test.ts`
- `test/rust-served-replica-gate.test.ts`
- `test/typed-preparation-reads-sweep.test.ts`

</details>

<details><summary>T1: 59 files</summary>

- `test/engine-parity/access-tokens.test.ts`
- `test/engine-parity/cli-reads-import.test.ts`
- `test/engine-parity/connector-kind-refusals.test.ts`
- `test/engine-parity/connector-retry-rerun.test.ts`
- `test/engine-parity/connector-statements-on-rust.test.ts`
- `test/engine-parity/coverage.test.ts`
- `test/engine-parity/cycle-txn-rerun.test.ts`
- `test/engine-parity/distinct-page-writers.test.ts`
- `test/engine-parity/eval-harness-reads.test.ts`
- `test/engine-parity/fact-purge-rerun.test.ts`
- `test/engine-parity/facts-repair-sites.test.ts`
- `test/engine-parity/facts-txn-rerun.test.ts`
- `test/engine-parity/github-connector-sync-end-to-end.test.ts`
- `test/engine-parity/hot-memory-meta.test.ts`
- `test/engine-parity/journal-upkeep-steps.test.ts`
- `test/engine-parity/links-effect-rerun.test.ts`
- `test/engine-parity/managed-claims-on-rust.test.ts`
- `test/engine-parity/managed-git-commit-holds.test.ts`
- `test/engine-parity/managed-import-sources-extract.test.ts`
- `test/engine-parity/managed-on-rust.test.ts`
- `test/engine-parity/managed-publication-rerun.test.ts`
- `test/engine-parity/managed-sync-pass-on-rust.test.ts`
- `test/engine-parity/managed-sync-run-on-rust.test.ts`
- `test/engine-parity/mention-coverage.test.ts`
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
- `test/engine-parity/reads-privacy.test.ts`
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

<details><summary>T2: 108 files</summary>

- `scripts/ci-rust-multiuser-selfcheck.sh`
- `test/cli-socket.test.ts`
- `test/doctor-capability-refusal.test.ts`
- `test/doctor-priority.test.ts`
- `test/e2e/shadow-write-compare.test.ts`
- `test/effect-git-secret-gate.test.ts`
- `test/engine-swap-cli.test.ts`
- `test/engine-swap-multi-host.test.ts`
- `test/engine-swap-served-probe.test.ts`
- `test/engine-swap-two-host-pg.serial.test.ts`
- `test/engine-swap-two-host.test.ts`
- `test/facts-drain-scheduler.test.ts`
- `test/facts-drain.test.ts`
- `test/git-canonical-conversion-g8a.test.ts`
- `test/git-canonical-conversion-progress.test.ts`
- `test/git-legacy-diagnostic-gch01a.test.ts`
- `test/guest-notes-contract.test.ts`
- `test/helpers/lock-skip-guard.ts`
- `test/helpers/store-session-counter.ts`
- `test/keep-checkout-publish-stderr.test.ts`
- `test/managed-git-missing-identity.test.ts`
- `test/managed-lock.test.ts`
- `test/managed-multiuser-callers.test.ts`
- `test/managed-multiuser-fairness.test.ts`
- `test/multi-writer-bar.test.ts`
- `test/multi-writer-harness.test.ts`
- `test/multiuser-lock-skips.serial.test.ts`
- `test/operations-coverage-ledger.test.ts`
- `test/optimistic-callback-rerun-l0.test.ts`
- `test/pathological/c-9-facts-absorb-dead.test.ts`
- `test/pathological/g2-fence-generations.test.ts`
- `test/persistence-consumer-election.test.ts`
- `test/persistence-mode-fail-closed-6482.test.ts`
- `test/policy-carried-notes-3c-b.test.ts`
- `test/policy-enforcement.test.ts`
- `test/policy-hook-harness.test.ts`
- `test/policy-hook-serve.test.ts`
- `test/policy-hooks-b2.test.ts`
- `test/remote-privacy-sweep.test.ts`
- `test/rust-access-derive.serial.test.ts`
- `test/rust-access-record.serial.test.ts`
- `test/rust-access-selfcheck-mode.serial.test.ts`
- `test/rust-arm-harness.test.ts`
- `test/rust-commit-log-engine.test.ts`
- `test/rust-engine-construct.test.ts`
- `test/rust-engine-multiuser-transactions.serial.test.ts`
- `test/rust-engine-private-reads.test.ts`
- `test/rust-engine-store.test.ts`
- `test/rust-http-session-owner-id.test.ts`
- `test/rust-managed-claim-fences.test.ts`
- `test/rust-managed-hold.test.ts`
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
- `test/rust-owner-client-http-gate.serial.test.ts`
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
- `test/rust-served-arg-scope.serial.test.ts`
- `test/rust-served-arm-peer.serial.test.ts`
- `test/rust-served-follower-apply.serial.test.ts`
- `test/rust-served-follower-serve.serial.test.ts`
- `test/rust-served-frame-access-wiring.test.ts`
- `test/rust-served-hand-reads.serial.test.ts`
- `test/rust-served-http-owner-gate.serial.test.ts`
- `test/rust-served-mcp.serial.test.ts`
- `test/rust-served-native-deadline.serial.test.ts`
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
- `test/serialized-transactions-guard.test.ts`
- `test/serialized-transactions-ts-sites.test.ts`
- `test/serialized-transactions.test.ts`
- `test/shadow-write-compare.test.ts`

</details>

<details><summary>X: 51 files</summary>

- `llms-full.txt`
- `scripts/core-world-reads-baseline.tsv`
- `scripts/e2e-matrix.ts`
- `scripts/e2e-weights.json`
- `scripts/engine-kind-branches-baseline.tsv`
- `scripts/engine-raw-sql-baseline.tsv`
- `scripts/module-size-limits.tsv`
- `scripts/persistence/validate.ts`
- `scripts/serial-files.tsv`
- `scripts/sharding.ts`
- `scripts/silent-read-catches-baseline.tsv`
- `scripts/structural-suites.tsv`
- `src/core/cli-flag-registry.generated.ts`
- `test/backup-rust-preflight.test.ts`
- `test/claim-pair-as-of.test.ts`
- `test/engine-parity/rust-managed-tally.tsv`
- `test/engine-parity/rust-tally.tsv`
- `test/fixtures/access-derivation-coverage/bad.ts`
- `test/fixtures/goldens/cli/engine-free-db-down.json`
- `test/fixtures/goldens/cli/tools-json.json`
- `test/fixtures/goldens/doctor/content-pglite-human.json`
- `test/fixtures/goldens/doctor/content-pglite-json.json`
- `test/fixtures/goldens/doctor/hot-checks-pglite-json.json`
- `test/fixtures/goldens/doctor/hot-checks-postgres-json.json`
- `test/fixtures/goldens/doctor/json-pglite-degraded.json`
- `test/fixtures/goldens/doctor/json-pglite-fast.json`
- `test/fixtures/goldens/doctor/json-pglite-fresh.json`
- `test/fixtures/goldens/doctor/json-postgres-fresh.json`
- `test/fixtures/goldens/doctor/json-postgres-unreachable-fast.json`
- `test/fixtures/goldens/doctor/json-postgres-unreachable.json`
- `test/fixtures/goldens/doctor/registry-build-checks.json`
- `test/fixtures/goldens/exports/error-codes.json`
- `test/fixtures/goldens/exports/runtime.json`
- `test/fixtures/goldens/exports/types.json`
- `test/fixtures/goldens/rls-scope-inventory.json`
- `test/managed-lock-callers.test.ts`
- `test/rust-access-derivation-coverage.test.ts`
- `test/rust-cli-parity.serial.test.ts`
- `test/rust-follower-napi.test.ts`
- `test/rust-owner-clients.test.ts`
- `test/rust-stop-pins/sync23-master-doctor.tsv`
- `test/scripts/ci-typecheck.test.ts`
- `test/scripts/data-safety-native-workflow.test.ts`
- `test/scripts/e2e-matrix.test.ts`
- `test/scripts/e2e-shard-budget.test.ts`
- `test/scripts/e2e-wiring.test.ts`
- `test/scripts/full-ci-workflow.test.ts`
- `test/scripts/gstack-generated-registry.test.ts`
- `test/scripts/native-only-workflow.test.ts`
- `test/scripts/run-rust-served-set.test.ts`
- `test/setup-brain-layout-personal.test.ts`

</details>

<details><summary>D: 107 files</summary>

- `.github/workflows/e2e.yml`
- `.github/workflows/persistence-validation.yml`
- `.github/workflows/rust-engine.yml`
- `.github/workflows/rust-multiuser-selfcheck.yml`
- `.github/workflows/test.yml`
- `.gitignore`
- `.gstack/generated.json`
- `.gstack/pregate.json`
- `CONTRIBUTING.md`
- `TODOS.md`
- `behavior-changes.d/agent_text_bidi_controls_escaped.md`
- `behavior-changes.d/agent_text_bidi_marks_escaped.md`
- `behavior-changes.d/agent_text_controls_and_whole_commands.md`
- `behavior-changes.d/managed_git_commit_holds.md`
- `behavior-changes.d/managed_git_exact_fix_commands.md`
- `behavior-changes.d/managed_git_pruned_upstream_pushes.md`
- `behavior-changes.d/policy_harness_hooks_gst4183.md`
- `behavior-changes.d/policy_hooks_kill_switch_gst4183.md`
- `behavior-changes.d/policy_setup_harness_gst4183.md`
- `behavior-changes.d/purge_approval_microseconds_gst4183.md`
- `behavior-changes.d/skillify_dry_run_no_folder_gst4184.md`
- `changelog.d/capy-fix-facts-drain-notice-leak.md`
- `changelog.d/capy-gst4183-policy-hooks-b1.md`
- `changelog.d/capy-gst4183-policy-hooks-b2.md`
- `changelog.d/capy-gst4399-ci-tail.md`
- `changelog.d/capy-gst4426-doctor-priority.md`
- `changelog.d/capy-gst4487-month-boundary-fixtures.md`
- `changelog.d/capy-skill-diff-hides-secrets.md`
- `changelog.d/effect-recovery-typed.md`
- `changelog.d/managed-git-commit-holds-4.md`
- `changelog.d/managed-git-commit-holds-5.md`
- `changelog.d/managed-git-commit-holds-6.md`
- `changelog.d/managed-git-commit-holds-7.md`
- `changelog.d/managed-git-commit-holds-8.md`
- `changelog.d/managed-git-commit-holds.md`
- `changelog.d/mu-scan-active-deleted.md`
- `changelog.d/onboard-propose-try-it-fixes.md`
- `changelog.d/rust-engine-mu-a1-guards.md`
- `changelog.d/rust-engine-mu-owner-client-gate.md`
- `changelog.d/rust-engine-mu-served-member-refusals.md`
- `changelog.d/rust-engine-serialized-transactions.md`
- `changelog.d/rust-engine-shadow-disable-settles-samples.md`
- `changelog.d/rust-engine-shadow-fact-check-invalidates.md`
- `changelog.d/skills-loop-v2-retire.md`
- `changelog.d/vorflux-row70-github-connector-sync-rust.md`
- `docs/ENGINES.md`
- `docs/TESTING.md`
- `docs/TOOL_CATALOG.md`
- `docs/architecture/canonical-writers.tsv`
- `docs/architecture/key-files/agent-contract.md`
- `docs/architecture/key-files/agent-policy.md`
- `docs/architecture/key-files/ci-health-and-test-guards.md`
- `docs/architecture/key-files/commands-3-continued.md`
- `docs/architecture/key-files/commands-3.md`
- `docs/architecture/key-files/core-decide.md`
- `docs/architecture/key-files/core-persistence-git.md`
- `docs/architecture/key-files/core-persistence.md`
- `docs/architecture/key-files/core-search-2.md`
- `docs/architecture/key-files/core-services-1.md`
- `docs/architecture/key-files/core-services-2.md`
- `docs/architecture/key-files/core-utilities-1.md`
- `docs/architecture/key-files/core-utilities-2.md`
- `docs/architecture/key-files/doctor-alert.md`
- `docs/architecture/key-files/engines-1.md`
- `docs/architecture/key-files/engines-2-continued-2.md`
- `docs/architecture/key-files/engines-2-more.md`
- `docs/architecture/key-files/engines-2-purge.md`
- `docs/architecture/key-files/engines-2-shadow.md`
- `docs/architecture/key-files/engines-2.md`
- `docs/architecture/key-files/skills-continued.md`
- `docs/architecture/key-files/tooling-and-tests.md`
- `docs/ci-event-parity.md`
- `docs/contracts/public-surface.json`
- `docs/designs/BELIEF_LEDGER.md`
- `docs/designs/RUST_ENGINE.md`
- `docs/designs/RUST_ENGINE_INTERFACES.md`
- `docs/designs/rust-engine/multi-user-server.md`
- `docs/designs/rust-engine/serialized-transactions-snapshot-notes.md`
- `docs/guides/access-designations.md`
- `docs/guides/action-ledger.md`
- `docs/guides/agent-policy.md`
- `docs/guides/ambient-writeback.md`
- `docs/guides/concurrent-writes.md`
- `docs/guides/engine-swap.md`
- `docs/guides/error-codes.md`
- `docs/guides/job-proposals.md`
- `docs/guides/shared-checkout-git.md`
- `docs/guides/skill-development.md`
- `docs/guides/skill-resolver.md`
- `docs/guides/troubleshooting.md`
- `docs/research/rust-engine/txn-rerun-audit.tsv`
- `docs/schemas/skill-saves.v1.json`
- `package.json`
- `plugin/README.md`
- `scripts/bench-rust-served.ts`
- `scripts/check-agent-contract.ts`
- `scripts/check-engine-sql-dynamic.ts`
- `scripts/e2e-weights.metadata.json`
- `scripts/postgres-arm-weights.json`
- `scripts/postgres-unit-arms.ts`
- `scripts/run-rust-served-set.sh`
- `scripts/serial-weights.json`
- `scripts/serial-weights.metadata.json`
- `scripts/test-weights.json`
- `scripts/test-weights.metadata.json`
- `scripts/trunk/trunk-push-gate.sh`
- `scripts/ubicloud/README.md`

</details>
