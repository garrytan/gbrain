# Multi-user Rust engine: landing plan for master

Cut against `rust-engine/multiuser` 83143fbb16. Master merge-base 97f2a31250. Last trunk sync merged into the branch: `rust-engine/main` 9063ea55b5.
This is the first cut. A recut follows against the synced head of the branch (the sync with master a75fb7c6ae or later).

## TL;DR

- The branch differs from master in 4,422 files. 3,577 of them (+324,401/-30,336, 28.78 MB of diff) are trunk content: they are byte-identical to `rust-engine/main` at the last sync or to master. They land with the trunk landings (rust-engine/main to master), not with this plan.
- The multi-user work is 845 files. This plan cuts it into 11 parts: 3 Rust parts, 4 TS layer parts, 2 test parts, one registry/fixture part and one docs/CI part. Each part was applied cumulatively on top of the last trunk sync and compiled by itself (`cargo check --locked --tests` for the Rust parts, `tsc --noEmit` for the TS parts).
- The TS side cannot be split by area (CLI, MCP, persistence, served client) without import cycles. It splits cleanly by dependency layer. The `BrainEngine` interface, its member fragments in `src/core/engine-members/` and the PGLite, Postgres and Rust engines must move in one part, because a new interface member breaks every engine that does not implement it yet. They land in part L3.
- The TS top layer (part L3, 233 source files) does not split further without a code change. A second fix pass with L3 cut in three by internal depth deferred every source file to the last of the three: the Rust engine shell imports the served client and store members, and every engine must implement each new `BrainEngine` member in the same part as the interface. L3 is over the 110-source-file cap; it is under the shared-TS cap (3,822 post-trunk) and the 2 MB diff cap (1.60 MB post-trunk). This needs a cap waiver or a code change (see part L3).
- No Rust-only part is stable at this head. Every Rust part holds files that the pending trunk sync changes, and R1 and R2 hold files that active multi-user lanes still edit. Part (b), the per-part ship receipts, waits for the recut.
- Every part needs the trunk on master first. Measured against the master merge-base, R1 is over the 40K Rust-line cap; measured against the trunk sync (what master will hold after the trunk lands) it fits.

## Base commits

| Name | Commit | Use |
|---|---|---|
| Multi-user head | `83143fbb16` | the cut; no newer multi-user head was pushed when this was written |
| Master merge-base | `97f2a31250` | line counts and "bytes vs MB" |
| Last trunk sync | `9063ea55b5` (`rust-engine/main`, merged in cb4105d503) | stream split, compile checks, "post-trunk" numbers |
| Master for "changed on master" | `9029c543f3` | the per-part count of files master changed after the merge-base |
| Master now | `b854dc9f49` | holds `2af5ef2a25` (PR 10668, landed 7:13 AM PST Sun Nov 29); the multi-user branch gets it through `rust-engine/main` sync 23, about 2 PM PST Mon Nov 30 |
| `rust-engine/main` | `c98d7f8f80` | the per-part count of files the next sync rewrites |

The Monday recut reruns the same scripts against the synced head and these bases, so it shows as a diff of this file.

## Method

1. Diff: `git diff --numstat 97f2a31250 83143fbb16` (master merge-base to head), no rename detection.
2. Stream per file: **trunk** when the head content equals `rust-engine/main` at the last sync (9063ea55b5) or master; **multi-user** otherwise. Only multi-user files are cut here.
3. Dependency graph: TS imports at the symbol level (an import of a file new since the sync, or of a name the sync does not export), plus test files that name a changed file by path. The graph is acyclic apart from one 2-file cycle (`src/core/rust-engine/served/session.ts` and `served/session-calls.ts`, kept in one part).
4. Parts: TS files by depth band in that graph; tests after the latest part they need. Then a fix pass: apply the parts cumulatively on a worktree at 9063ea55b5, run `tsc`, defer each file that fails to the next part and pull each needed later file forward, until every part compiles. Type-level dependencies (an interface that gains members) are found only by this pass.
5. Line counts per part come from the same numstat. Categories: Rust = `rust/**` source; Rust tests = `rust/**/tests` and `*_tests.rs`; shared TS = `src/**` outside `src/core/rust-engine*`; Rust-engine TS = `src/core/rust-engine*`; tests = `test/**` code; fixtures = `test/fixtures/**` and non-code test data.
6. Bytes = size of `git diff` for the part paths, against the merge-base (MB) and against the trunk sync (post-trunk).

## Caps used

Per landing: at most 110 source files, 6K added shared-TS lines (behaviour under about 2K, the rest proven moves), 40K Rust-engine lines, a review diff under 2 MB, and up to 3 neighbouring Rust heads per bundle. These are the caps the trunk landings use. The merge bot has not confirmed whether they still apply to this branch.

## Parts in order

Lines are added lines against the merge-base; the number in brackets is the multi-user delta (added lines against the trunk sync). "Post-trunk bytes" is the diff the reviewer reads once the trunk is on master.

| # | Part | Files (src) | Rust | Rust tests | Shared TS | Rust-engine TS | Tests | Fixtures | Other | Bytes vs MB | Post-trunk bytes | Needs | Status |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 1 | R1: Rust store crate | 117 (89) | 29,079 (21,713) | 12,266 (10,690) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 1.91 MB | 1.57 MB | trunk | late |
| 2 | R2: Rust addon and smoke cases | 28 (26) | 3,151 (2,185) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0.16 MB | 0.12 MB | R1 | late |
| 3 | R3: New Rust test crates and Rust docs | 27 (0) | 0 (0) | 14,475 (14,475) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 874 (516) | 0.68 MB | 0.63 MB | R1 | late |
| 4 | L0: TS layer 0 (leaf modules and the switch) | 91 (80) | 0 (0) | 0 (0) | 3,191 (913) | 3,281 (1,621) | 1,867 (1,466) | 72 (72) | 0 (0) | 0.87 MB | 0.40 MB | trunk | late |
| 5 | L1: TS layer 1 | 43 (40) | 0 (0) | 0 (0) | 3,973 (1,186) | 1,938 (865) | 270 (270) | 267 (267) | 0 (0) | 0.53 MB | 0.28 MB | L0 | late |
| 6 | L2: TS layer 2 and the tests that need only layers 0-2 | 60 (8) | 0 (0) | 0 (0) | 10 (10) | 924 (344) | 13,025 (3,672) | 6,957 (1,787) | 0 (0) | 2.18 MB | 0.66 MB | L0, L1 | late |
| 7 | L3: TS top layer: the BrainEngine interface, the three engines, the served client, CLI and MCP entry points | 256 (233) | 0 (0) | 0 (0) | 16,399 (3,822) | 11,253 (5,064) | 5,364 (2,924) | 0 (0) | 0 (0) | 4.34 MB | 1.60 MB | L0, L1, L2 | late |
| 8 | T1: Parity tests (test/engine-parity) | 64 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 14,577 (9,494) | 0 (0) | 0 (0) | 1.10 MB | 0.79 MB | L0, L1, L2, L3 | late |
| 9 | T2: Other tests | 83 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 16,819 (14,681) | 0 (0) | 56 (56) | 1.13 MB | 0.99 MB | L0, L1, L2, L3, T1 | late |
| 10 | X: Residual tests, fixtures and generated registries | 23 (1) | 0 (0) | 0 (0) | 8 (6) | 0 (0) | 428 (391) | 22,731 (405) | 459 (93) | 2.74 MB | 0.52 MB | T2 | late |
| 11 | D: Docs, CI workflows and scripts | 53 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 4,497 (2,509) | 1.44 MB | 0.68 MB | L3, X | late |

### Cap fit

| Part | Source files | Shared TS added (MB / post-trunk) | Rust-engine lines added (MB / post-trunk) | Diff (MB / post-trunk) | Fits after the trunk lands |
|---|---:|---:|---:|---:|---|
| R1 | 89 | 0 / 0 | 41,345 / 32,403 | 1.91 MB / 1.57 MB | yes |
| R2 | 26 | 0 / 0 | 3,151 / 2,185 | 0.16 MB / 0.12 MB | yes |
| R3 | 0 | 0 / 0 | 15,349 / 14,991 | 0.68 MB / 0.63 MB | yes |
| L0 | 80 | 3,191 / 913 | 3,281 / 1,621 | 0.87 MB / 0.40 MB | yes |
| L1 | 40 | 3,973 / 1,186 | 1,938 / 865 | 0.53 MB / 0.28 MB | yes |
| L2 | 8 | 10 / 10 | 924 / 344 | 2.18 MB / 0.66 MB | yes |
| L3 | 233 | 16,399 / 3,822 | 11,253 / 5,064 | 4.34 MB / 1.60 MB | no: source files |
| T1 | 0 | 0 / 0 | 0 / 0 | 1.10 MB / 0.79 MB | yes |
| T2 | 0 | 0 / 0 | 0 / 0 | 1.13 MB / 0.99 MB | yes |
| X | 1 | 8 / 6 | 0 / 0 | 2.74 MB / 0.52 MB | yes |
| D | 0 | 0 / 0 | 0 / 0 | 1.44 MB / 0.68 MB | yes |

Against the merge-base no TS part fits, because files the multi-user work changed also carry trunk changes. The caps can be met only after the trunk is on master. Parts that do not fit after the trunk lands need a second split (named in the part section) or a cap waiver.

## Part R1: Rust store crate

- Files: 117 (89 source, 42 new since the trunk sync). Paths: `rust/crates/gbrain-store/` (117). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): Rust +29,079 (21,713); Rust tests +12,266 (10,690). Total +41,345/-682 (+32,403/-924).
- Diff bytes: 1,908,416 vs merge-base; 1,572,839 post-trunk.
- Needs: the trunk only. Compile check: `cargo check --locked --tests -p gbrain-store` and the same with `--features sim` pass on the trunk sync plus R1.
- Default-off proof:
  - `rust/crates/gbrain-store/src/lib.rs:269`: `StoreOpenOptions::default()` has `multiuser: false`.
  - `rust/crates/gbrain-store/src/lib.rs:615-617, 630`: multi-user mode is on only by the open option or the brain config key; the sub-switches are read only when it is on.
  - Test `rust/crates/gbrain-store/src/clock_floor.rs:222` (`with_multi_user_mode_off_the_clock_and_the_records_are_untouched`).
  - Test `rust/crates/gbrain-store/src/persistence/claim_fence_tests.rs:595, 907` (`with_multiuser_off_and_no_fence_the_calls_are_what_they_were_and_write_no_lease_key`).
  - The Rust store is not reached on master unless `engine: rust` is set (`src/core/config.ts:756-758`). With multi-user mode off (the default open option), the in-crate tests above prove the clock, the records and the fence calls are unchanged. Run: `cargo test -p gbrain-store` (and the CI step with `GBRAIN_RUST_CONCURRENT_WRITES=1`).
- Status: **late**: 42 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 10 file(s) that active lanes edit: `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 1 file(s) that master changed after the merge-base.
- Cap: over 40K Rust lines against the merge-base (trunk lines in the same files), under it post-trunk. If the cap must hold against the merge-base, split the in-crate tests (`*_tests.rs`) into their own head.
- Content digest at this head: `8ff00c3a99bb4f20`.

## Part R2: Rust addon and smoke cases

- Files: 28 (26 source, 12 new since the trunk sync). Paths: `rust/crates/gbrain-napi/` (26), `rust/smoke/` (2). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): Rust +3,151 (2,185). Total +3,151/-108 (+2,185/-95).
- Diff bytes: 163,336 vs merge-base; 118,574 post-trunk.
- Needs: R1. Compile check: `cargo check --locked --tests --workspace` passes on the trunk sync plus R1 and R2.
- Default-off proof:
  - `rust/crates/gbrain-napi/src/store_binding.rs:89-90, 310`: `multiuser: Option<bool>`, `unwrap_or(false)`: an absent option opens the store as before.
  - The addon passes `multiuser` only when the caller sets it; an absent option keeps the old open. The TS caller that sets it (`src/core/rust-engine/store.ts:362`) lands in a later part, so with R2 alone nothing can turn the mode on.
- Status: **late**: 8 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 3 file(s) that active lanes edit: `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST).
- Content digest at this head: `79f7d79dc7de5e4e`.

## Part R3: New Rust test crates and Rust docs

- Files: 27 (0 source, 19 new since the trunk sync). Paths: `rust/crates/gbrain-store/` (17), `rust/docs/store/` (9), `rust/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): Rust tests +14,475 (14,475); docs, CI and scripts +874 (516). Total +15,349/-14 (+14,991/-11).
- Diff bytes: 680,645 vs merge-base; 632,199 post-trunk.
- Needs: R1. Compile check: `cargo check --locked --tests --workspace` passes on the trunk sync plus R1-R3.
- Default-off proof:
  - Test `rust/crates/gbrain-store/tests/commit_log.rs:512, 1053` (`the_switch_off_leaves_format_and_records_without_any_log_field`).
  - Test `rust/crates/gbrain-store/tests/fences.rs:1365, 1464` (`g6_with_the_mode_off_a_stamp_is_exactly_what_it_was`).
  - Test `rust/crates/gbrain-store/tests/id_reservation.rs:258` (`mode_off_keeps_the_old_numbering`).
  - Test `rust/crates/gbrain-store/tests/implicit_leases.rs:725` (`with_the_switch_off_an_unfenced_call_writes_nothing_under_the_lease_family`).
  - Test `rust/crates/gbrain-store/tests/lease_fences.rs:392` (`lf1_with_the_mode_off_a_notifier_write_does_not_read_the_lease`).
  - Test `rust/crates/gbrain-store/tests/replica_ack.rs:402` (`with_multi_user_mode_off_replica_acks_do_nothing`).
  - Test `rust/crates/gbrain-store/tests/takeover.rs:1171, 1376` (`the_single_writer_store_never_serves_as_primary_and_writes_no_lease`).
  - Test-only and docs. The new crates hold the off-mode tests listed above; they run in `cargo test -p gbrain-store`.
- Status: **late**: 7 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 1 file(s) that active lanes edit: `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 3 file(s) that master changed after the merge-base.
- Content digest at this head: `f6402053253ceb0f`.

## Part L0: TS layer 0 (leaf modules and the switch)

- Files: 91 (80 source, 29 new since the trunk sync). Paths: `src/core/rust-engine/` (25), `src/core/persistence/` (13), `src/core/engine-sql/` (7), `test/` (5), `src/commands/` (4), `test/engine-parity/` (4), `src/commands/doctor/` (3), `src/core/` (3), `src/shadow/` (3), `src/core/engine-swap/` (2), `src/core/ops/` (2), `src/core/repair/` (2) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +3,191 (913); Rust-engine TS +3,281 (1,621); tests +1,867 (1,466); fixtures +72 (72). Total +8,411/-794 (+4,072/-222).
- Diff bytes: 870,809 vs merge-base; 399,325 post-trunk.
- Needs: the trunk only. Compile check: `tsc --noEmit` passes on the trunk sync plus every part up to this one.
- Default-off proof:
  - `src/core/rust-engine/multiuser-switch.ts:14, 17, 25-27`: the switch: `GBRAIN_RUST_MULTIUSER` (on only when exactly `1`) and config key `engine.rust.multiuser`; default off.
  - `src/core/rust-engine/multiuser-switch.ts:64-66`: each sub-switch needs the store opened multi-user and its own variable set to `1`.
  - The shared-TS lines in this part (913 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 30 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 8 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 3:57 AM PST), `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/mu-owner-client-gate` (last commit Sun Nov 29 4:33 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 13 file(s) that master changed after the merge-base.
- Content digest at this head: `fd7656cb18ee268c`.

## Part L1: TS layer 1

- Files: 43 (40 source, 15 new since the trunk sync). Paths: `src/core/rust-engine/` (15), `src/core/engine-sql/` (13), `src/core/persistence/` (8), `test/` (2), `src/core/feedback/` (1), `src/core/minions/` (1), `src/core/ops/` (1), `src/core/` (1), `test/engine-parity/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +3,973 (1,186); Rust-engine TS +1,938 (865); tests +270 (270); fixtures +267 (267). Total +6,448/-157 (+2,588/-199).
- Diff bytes: 529,051 vs merge-base; 282,690 post-trunk.
- Needs: L0. Compile check: `tsc --noEmit` passes on the trunk sync plus every part up to this one.
- Default-off proof:
  - The shared-TS lines in this part (1,186 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 11 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 3 file(s) that active lanes edit: `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST); 7 file(s) that master changed after the merge-base.
- Content digest at this head: `5ab3247b7c953296`.

## Part L2: TS layer 2 and the tests that need only layers 0-2

- Files: 60 (8 source, 22 new since the trunk sync). Paths: `test/` (31), `test/engine-parity/` (9), `src/core/rust-engine/` (6), `test/helpers/` (5), `test/e2e/` (3), `test/rust-stop-pins/` (2), `src/core/` (1), `src/core/feedback/` (1), `test/fixtures/goldens/` (1), `test/fixtures/served-member-lists/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +10 (10); Rust-engine TS +924 (344); tests +13,025 (3,672); fixtures +6,957 (1,787). Total +20,916/-1,040 (+5,813/-354).
- Diff bytes: 2,183,771 vs merge-base; 663,638 post-trunk.
- Needs: L0, L1. Compile check: `tsc --noEmit` passes on the trunk sync plus every part up to this one.
- Default-off proof:
  - The shared-TS lines in this part (10 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 27 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 11 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 3:57 AM PST), `rust-engine/mu-close-l3` (last commit Fri Nov 27 7:38 PM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 13 file(s) that master changed after the merge-base.
- Content digest at this head: `328c9b96f1120ac9`.

## Part L3: TS top layer: the BrainEngine interface, the three engines, the served client, CLI and MCP entry points

- Files: 256 (233 source, 46 new since the trunk sync). Paths: `src/core/persistence/` (92), `src/core/rust-engine/` (67), `src/core/` (20), `test/` (13), `src/core/engine-swap/` (8), `src/commands/` (6), `src/core/engine-members/` (6), `src/core/minions/` (5), `test/helpers/` (5), `src/core/engine-sql/` (4), `src/core/facts/` (4), `src/mcp/` (3) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +16,399 (3,822); Rust-engine TS +11,253 (5,064); tests +5,364 (2,924). Total +33,016/-6,521 (+11,810/-1,708).
- Diff bytes: 4,338,569 vs merge-base; 1,598,029 post-trunk.
- Needs: L0, L1, L2. Compile check: `tsc --noEmit` passes on the trunk sync plus every part up to this one.
- Default-off proof:
  - `src/core/config.ts:756-758`: engine inference: with no `engine` key the engine is PGLite or Postgres; Rust runs only with an explicit `engine: rust`.
  - `src/core/engine-construct.ts:21`: `case 'rust'`: the only path that reaches the Rust engine and the served target.
  - `src/core/rust-engine/served/engine.ts:41`: `if (!rustMultiuserFromEnv(env)) return null;`: no served client without the switch.
  - `src/core/rust-engine/store.ts:362`: the store open passes `multiuser: true` only when the switch is on.
  - The shared-TS lines in this part (3,822 added post-trunk) are not behind the switch: they run on PGLite and Postgres on master. The proof that a master build behaves as master is the behaviour gates: the export, CLI and SQL-text goldens (`test/export-surface-golden.test.ts`, `test/cli-goldens.test.ts`, `test/fixtures/goldens/`) and the parity suite on PGLite and Postgres must pass unchanged, with no golden edit in the part. A golden or parity edit in this part is a behaviour change and needs its own review line.
- Status: **late**: 121 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 32 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 3:57 AM PST), `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/mu-close-l3` (last commit Fri Nov 27 7:38 PM PST), `rust-engine/mu-connector-admitted-rerun` (last commit Sat Nov 28 8:02 AM PST), `rust-engine/mu-owner-client-gate` (last commit Sun Nov 29 4:33 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 62 file(s) that master changed after the merge-base.
- Cap: 233 source files against a cap of 110. Under the shared-TS cap and the diff cap post-trunk. The fix pass could not split it: when the top layer was cut in three by internal depth, every source file failed `tsc` until the engine shell and the `BrainEngine` interface were present, so all of them moved back into one part. Options: (A) a source-file cap waiver for this one part; (B) a code change that lets the interface members arrive before the Rust engine shell (for example, optional members for one landing), which is a product-code change for its own lane. Recommended: (A).
- Content digest at this head: `c7549d9482b95697`.

## Part T1: Parity tests (test/engine-parity)

- Files: 64 (0 source, 45 new since the trunk sync). Paths: `test/engine-parity/` (63), `test/helpers/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): tests +14,577 (9,494). Total +14,577/-4 (+9,494/-190).
- Diff bytes: 1,100,819 vs merge-base; 789,006 post-trunk.
- Needs: L0, L1, L2, L3. Compile check: `tsc --noEmit` passes on the trunk sync plus every part up to this one.
- Default-off proof:
  - Test-only. These are the parity cases; they prove the PGLite and Postgres answers are unchanged and the Rust answers match them.
- Status: **late**: 17 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 4 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 3:57 AM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST).
- L3b input: the served remote read proofs (107 unproven reads, 26 new test files under `test/engine-parity/`, branch `rust-engine/mu-served-proofs`) join this part as they merge to the multi-user branch, last files by 6 PM PST Fri Dec 4. Status for those files: late but before the cut. They are test-only and add no default-on gap.
- Content digest at this head: `f60de273c937c269`.

## Part T2: Other tests

- Files: 83 (0 source, 65 new since the trunk sync). Paths: `test/` (79), `scripts/` (1), `test/helpers/` (1), `test/pathological/` (1), `test/scripts/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): tests +16,819 (14,681); docs, CI and scripts +56 (56). Total +16,875/-48 (+14,737/-56).
- Diff bytes: 1,125,130 vs merge-base; 988,884 post-trunk.
- Needs: L0, L1, L2, L3, T1. Compile check: `tsc --noEmit` passes on the trunk sync plus every part up to this one.
- Default-off proof:
  - Test `test/rust-multiuser-switch-callers.test.ts:41-42` (`environment-only reads of the switch appear only in the named files`).
  - Test `test/rust-multiuser-config-route-sites.serial.test.ts` (`every config route site reads the switch through the one helper`).
  - Test `test/rust-multiuser-single-host.test.ts:83` (`a single host with no fence: protected calls are unchanged`).
  - Test `test/rust-engine-construct.test.ts:170-171` (``storeCapabilities({ multiuser: false })` keeps the single-host capability set`).
  - Test-only.
- Status: **late**: 11 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 11 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 3:57 AM PST), `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/mu-connector-admitted-rerun` (last commit Sat Nov 28 8:02 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 2 file(s) that master changed after the merge-base.
- Content digest at this head: `16c903c487f3ba3d`.

## Part X: Residual tests, fixtures and generated registries

- Files: 23 (1 source, 5 new since the trunk sync). Paths: `scripts/` (7), `test/fixtures/goldens/` (4), `test/` (4), `test/engine-parity/` (2), `llms-full.txt` (1), `src/core/` (1), `test/fixtures/access-derivation-coverage/` (1), `test/fixtures/` (1), `test/rust-stop-pins/` (1), `test/scripts/` (1). Full list in the appendix.
- Added lines vs merge-base (multi-user delta): shared TS +8 (6); tests +428 (391); fixtures +22,731 (405); docs, CI and scripts +459 (93). Total +23,626/-2,617 (+895/-234).
- Diff bytes: 2,738,214 vs merge-base; 519,019 post-trunk.
- Needs: T2. Compile check: `tsc --noEmit` passes on the trunk sync plus every part up to this one.
- Default-off proof:
  - Registries, goldens and fixtures. A golden change here is a recorded behaviour change: each one must name the part whose code changed the output. Registries (module-size limits, serial files, baselines, tallies) are regenerated per part, not hand-split.
- Status: **late**: 17 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 8 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 3:57 AM PST), `rust-engine/mu-access-lift` (last commit Sun Nov 29 4:09 AM PST), `rust-engine/mu-owner-client-gate` (last commit Sun Nov 29 4:33 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 14 file(s) that master changed after the merge-base.
- Content digest at this head: `28eb40c821b8ce62`.

## Part D: Docs, CI workflows and scripts

- Files: 53 (0 source, 24 new since the trunk sync). Paths: `changelog.d/` (14), `docs/architecture/key-files/` (13), `behavior-changes.d/` (6), `docs/guides/` (5), `docs/designs/` (3), `.github/workflows/` (2), `docs/architecture/` (2), `scripts/` (2), `TODOS.md` (1), `docs/` (1), `docs/contracts/` (1), `docs/designs/rust-engine/` (1) .... Full list in the appendix.
- Added lines vs merge-base (multi-user delta): docs, CI and scripts +4,497 (2,509). Total +4,497/-332 (+2,509/-88).
- Diff bytes: 1,436,518 vs merge-base; 679,908 post-trunk.
- Needs: L3, X. Compile check: `tsc --noEmit` passes on the trunk sync plus every part up to this one.
- Default-off proof:
  - Docs, CI and scripts. CI adds the optimistic-store unit step (`GBRAIN_RUST_CONCURRENT_WRITES=1 cargo test -p gbrain-store`), replaces the managed-hold parity step with "Managed mode on a multi-user Rust brain" and adds `.github/workflows/rust-multiuser-selfcheck.yml`. None of these change master behaviour; they add test lanes.
- Status: **late**: 20 file(s) that `rust-engine/main` changed after the last sync (the pending sync rewrites them); 10 file(s) that active lanes edit: `rust-engine/mu-a1-guards` (last commit Sun Nov 29 3:57 AM PST), `rust-engine/mu-close-l3` (last commit Fri Nov 27 7:38 PM PST), `rust-engine/mu-owner-client-gate` (last commit Sun Nov 29 4:33 AM PST), `rust-engine/mu-served-reasons` (last commit Sat Nov 28 3:46 PM PST), `rust-engine/mu-served-set-full` (last commit Fri Nov 27 5:25 PM PST), `rust-engine/row70a-connectors` (last commit Sun Nov 29 3:37 AM PST), `vorflux/l5-followups` (last commit Sun Nov 29 3:48 AM PST), `vorflux/l5-swap-fence-mu` (last commit Sun Nov 29 2:24 AM PST); 18 file(s) that master changed after the merge-base.
- Content digest at this head: `8179b9b07909af5f`.

## Inputs from other lanes

- **Served remote read proofs (lane L3b).** Of 283 remote reads, 171 are proven byte-for-byte against the in-process answer, 107 are not proven yet, 4 are exclusion candidates (ruled by lane L3, group g1) and 1 is held (`readBeliefCoverageEvents`, waits on L3 g1). The 107 land as 26 new test files by 6 PM PST Fri Dec 4, ranked by privacy and wrong-answer risk: ranks 1-4 (pages policy, sources, access control, persistence journal; 29 reads) Mon Nov 30; ranks 5-10 (pages, raw data, page body, links, files, page versions; 55 total) Tue Dec 1; ranks 11-14 (78 total) Wed Dec 2; ranks 15-21 (101 total) Thu Dec 3; ranks 22-26 (107) noon Fri Dec 4. They ride with part T1.
- **The one condition that changes the cut:** a real difference between a remote and an in-process answer becomes a decision and only that file slips. A slip in ranks 1-10 (privacy) blocks default-on until it is fixed.
- **Guard rows for the 19 typed reads** come from lane L3 (a named list by Tue Dec 1). They are an L3 item, not part of the L3b files.

## Risks

1. **The trunk must land first.** Every part was compiled on top of the last trunk sync. Measured against master, each part also carries the trunk changes in the same files. Until the trunk landings (rust-engine/main to master) merge, no part can be reviewed at the post-trunk size.
2. **The TS parts are type-coupled.** The `BrainEngine` interface and its member fragments gain members that every engine must implement, so they move with the PGLite, Postgres and Rust engines in one part. A later change that adds an interface member reorders the cut.
3. **Shadow adapter version.** Earlier trunk parts each needed a shadow adapter version bump at merge. No bump is planned here; if a part needs one, it takes the highest version on any branch plus one (at least 41).
4. **Registries per part.** Module-size limits, serial files, structural suites, the Postgres unit arms, the SQL and read baselines, the Rust tallies, the coverage table, the export and SQL-text goldens, the served member lists, the CLI flag registry and `llms-full.txt` must be regenerated for each part, or a part fails CI on a row for a file it does not hold. Part X holds what is left.
5. **Each part must pass full CI by itself.** The compile checks above prove types and Rust builds only, not test results.
6. **Late lanes.** Files that active lanes still edit change the part digests. A receipt pinned to a head goes stale when a later Rust part it builds on changes (R2 and R3 build on R1).
7. **Shared code is not behind the switch.** Shared TS in the L parts runs on master's default engines. Its default-off proof is the golden and parity gates, not a switch.

## (b) Ship receipts for stable Rust-only parts

None yet. At this head no Rust-only part is stable: each holds files that the pending trunk sync rewrites, and R1 and R2 hold files that active lanes edit. The receipts follow the recut against the synced head, one batch at a time.

Dates: the deadline reads "before Thu Dec 6 PST". Dec 6 2026 is a Sunday; Thursday is Dec 3. This plan treats the earlier date, Thu Dec 3, as the deadline for the receipts until the maintainer says otherwise.

## (c) Shared-TS files outside `rust/` and the Rust-engine dirs

Every multi-user file outside `rust/` and `src/core/rust-engine*`, grouped by area. Trunk-content files are not listed: they ride the trunk landings. "MB" is against the master merge-base; "Multiuser" is against the last trunk sync.

| Area | Files | MB +/- | Multiuser +/- |
|---|---:|---:|---:|
| CLI | 8 | +204/-130 | +103/-24 |
| MCP | 8 | +118/-88 | +69/-31 |
| Core ops | 217 | +21,178/-6,608 | +5,016/-1,465 |
| Shadow and engine swap | 15 | +2,081/-88 | +749/-54 |
| Tests | 249 | +82,377/-2,297 | +35,429/-779 |
| CI workflows | 2 | +354/-30 | +126/-16 |
| Docs | 49 | +3,984/-322 | +2,198/-77 |
| Scripts and registries | 11 | +674/-1,552 | +334/-113 |
| **Total** | 559 | +110,970/-11,115 | +44,024/-2,559 |

#### CLI (8 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/commands/auth-rust-server-owner.ts` | +38/-0 | +38/-0 | L3 | access and privacy |
| `src/commands/auth.ts` | +73/-57 | +2/-0 | L3 | access and privacy |
| `src/commands/doctor/checks/owner-host-stale.ts` | +13/-7 | +7/-9 | L0 | doctor |
| `src/commands/doctor/checks/parked-effects.ts` | +5/-11 | +2/-1 | L0 | doctor |
| `src/commands/doctor/wave-checks.ts` | +11/-1 | +11/-1 | L0 | doctor |
| `src/commands/embed.ts` | +7/-5 | +4/-1 | L0 | sync, git and connectors |
| `src/commands/sources-git-gap.ts` | +37/-45 | +19/-8 | L0 | sync, git and connectors |
| `src/commands/sync/operator.ts` | +20/-4 | +20/-4 | L3 | sync, git and connectors |

#### MCP (8 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/commands/serve-http-mcp.ts` | +33/-50 | +6/-4 | L3 | MCP and HTTP |
| `src/commands/serve-http-registration.ts` | +16/-19 | +4/-0 | L0 | MCP and HTTP |
| `src/commands/serve-http.ts` | +4/-2 | +2/-1 | L3 | MCP and HTTP |
| `src/commands/serve.ts` | +6/-0 | +6/-0 | L3 | MCP and HTTP |
| `src/mcp/dispatch.ts` | +6/-1 | +7/-5 | L3 | MCP and HTTP |
| `src/mcp/engine-access-refusal.ts` | +0/-0 | +0/-17 | L3 | MCP and HTTP |
| `src/mcp/http-transport.ts` | +23/-16 | +14/-4 | L3 | MCP and HTTP |
| `src/mcp/session-dispatch.ts` | +30/-0 | +30/-0 | L0 | MCP and HTTP |

#### Core ops (217 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/core/access/policy-migrate.ts` | +12/-8 | +3/-1 | L0 | access and privacy |
| `src/core/access/policy.ts` | +52/-89 | +3/-2 | L3 | access and privacy |
| `src/core/consent.ts` | +14/-8 | +14/-8 | L3 | access and privacy |
| `src/core/eligibility/scan.ts` | +25/-45 | +2/-0 | L0 | access and privacy |
| `src/core/guests/admission.ts` | +18/-25 | +5/-8 | L3 | access and privacy |
| `src/core/member-claim.ts` | +63/-0 | +63/-0 | L0 | access and privacy |
| `src/core/secret-store/store.ts` | +39/-83 | +2/-0 | L0 | access and privacy |
| `src/core/trust/channel.ts` | +10/-7 | +6/-4 | L3 | access and privacy |
| `src/core/trust/page-handlers.ts` | +5/-5 | +2/-0 | L0 | access and privacy |
| `src/core/write-gate-recheck.ts` | +9/-5 | +9/-5 | L0 | access and privacy |
| `src/core/belief/backfill.ts` | +12/-9 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/belief/projection-point.ts` | +3/-0 | +3/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/belief/purge-mirror.ts` | +50/-27 | +18/-2 | L3 | brain ops (facts, pages, cycle) |
| `src/core/cycle/bookkeeping-gc.ts` | +3/-1 | +3/-1 | L0 | brain ops (facts, pages, cycle) |
| `src/core/cycle/extract-takes.ts` | +44/-24 | +25/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/cycle/phantom-redirect.ts` | +16/-52 | +5/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/backstop.ts` | +17/-4 | +16/-3 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/fence-write.ts` | +7/-12 | +5/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/forget.ts` | +26/-50 | +14/-5 | L3 | brain ops (facts, pages, cycle) |
| `src/core/facts/proposal-supersede.ts` | +11/-14 | +4/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/facts/unfenced-facts.ts` | +16/-40 | +5/-0 | L3 | brain ops (facts, pages, cycle) |
| `src/core/mentions/pass.ts` | +40/-138 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/page-body/projection.ts` | +29/-69 | +9/-3 | L3 | brain ops (facts, pages, cycle) |
| `src/core/page-body/rechunk.ts` | +16/-33 | +4/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/page-body/segmented-embedding.ts` | +21/-56 | +6/-3 | L3 | brain ops (facts, pages, cycle) |
| `src/core/page-state/guards.ts` | +4/-0 | +4/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/page-state/projections.ts` | +74/-178 | +7/-2 | L3 | brain ops (facts, pages, cycle) |
| `src/core/repair/keep-db-policy.ts` | +1/-0 | +1/-0 | L0 | brain ops (facts, pages, cycle) |
| `src/core/repair/label-write.ts` | +15/-5 | +14/-1 | L3 | brain ops (facts, pages, cycle) |
| `src/core/repair/secret-spans.ts` | +63/-61 | +6/-2 | L0 | brain ops (facts, pages, cycle) |
| `src/core/timeline-extract.ts` | +12/-24 | +3/-4 | L3 | brain ops (facts, pages, cycle) |
| `src/core/wakeshift/drain.ts` | +21/-101 | +9/-4 | L3 | brain ops (facts, pages, cycle) |
| `src/core/minions/claim-fences.ts` | +72/-0 | +72/-0 | L3 | jobs and leases |
| `src/core/minions/queue.ts` | +211/-1424 | +33/-22 | L3 | jobs and leases |
| `src/core/minions/types.ts` | +6/-0 | +6/-0 | L1 | jobs and leases |
| `src/core/minions/watchdog-attribution.ts` | +4/-44 | +2/-1 | L3 | jobs and leases |
| `src/core/minions/worker-fence.ts` | +97/-0 | +97/-0 | L3 | jobs and leases |
| `src/core/minions/worker.ts` | +39/-33 | +10/-2 | L3 | jobs and leases |
| `src/core/page-embedding-lease.ts` | +12/-12 | +7/-3 | L3 | jobs and leases |
| `src/core/agent-markers.ts` | +34/-4 | +34/-4 | L3 | op contract and agent output |
| `src/core/agent-output.ts` | +91/-16 | +85/-16 | L3 | op contract and agent output |
| `src/core/cli-flag-registry.generated.ts` | +8/-8 | +6/-6 | X | op contract and agent output |
| `src/core/error-registry.ts` | +27/-6 | +25/-4 | L3 | op contract and agent output |
| `src/core/operation-load.ts` | +31/-1 | +31/-1 | L3 | op contract and agent output |
| `src/core/ops/loops.ts` | +42/-33 | +3/-2 | L0 | op contract and agent output |
| `src/core/ops/request-tools.ts` | +28/-17 | +20/-3 | L0 | op contract and agent output |
| `src/core/ops/takes.ts` | +10/-24 | +3/-1 | L1 | op contract and agent output |
| `src/core/shell-quote.ts` | +30/-1 | +30/-1 | L3 | op contract and agent output |
| `src/core/verbs.ts` | +3/-1 | +3/-1 | L1 | op contract and agent output |
| `src/core/persistence/activation.ts` | +18/-17 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/authority.ts` | +24/-10 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/bounded-reads.ts` | +24/-5 | +4/-0 | L3 | persistence and managed sync |
| `src/core/persistence/checkpoint-validation-sql.ts` | +56/-0 | +25/-14 | L0 | persistence and managed sync |
| `src/core/persistence/concept-rebuild.ts` | +30/-98 | +1/-0 | L3 | persistence and managed sync |
| `src/core/persistence/config-snapshot.ts` | +3/-1 | +2/-1 | L3 | persistence and managed sync |
| `src/core/persistence/connector-checkpoint-migration.ts` | +41/-43 | +1/-0 | L0 | persistence and managed sync |
| `src/core/persistence/connector-kind-stop.ts` | +28/-0 | +28/-0 | L0 | persistence and managed sync |
| `src/core/persistence/connector-state.ts` | +11/-24 | +5/-9 | L3 | persistence and managed sync |
| `src/core/persistence/connector-sync.ts` | +75/-72 | +45/-49 | L3 | persistence and managed sync |
| `src/core/persistence/consumer-election.ts` | +43/-5 | +40/-2 | L3 | persistence and managed sync |
| `src/core/persistence/consumer-heartbeat.ts` | +23/-37 | +2/-1 | L3 | persistence and managed sync |
| `src/core/persistence/consumer.ts` | +73/-79 | +9/-2 | L3 | persistence and managed sync |
| `src/core/persistence/context.ts` | +26/-27 | +14/-2 | L3 | persistence and managed sync |
| `src/core/persistence/coordinator.ts` | +75/-32 | +22/-5 | L3 | persistence and managed sync |
| `src/core/persistence/deactivation.ts` | +27/-46 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/effect-facts.ts` | +14/-22 | +2/-1 | L3 | persistence and managed sync |
| `src/core/persistence/effect-git.ts` | +133/-48 | +133/-48 | L1 | persistence and managed sync |
| `src/core/persistence/effect-journal.ts` | +67/-110 | +26/-13 | L3 | persistence and managed sync |
| `src/core/persistence/effect-links.ts` | +14/-12 | +12/-8 | L3 | persistence and managed sync |
| `src/core/persistence/effect-model.ts` | +6/-1 | +6/-1 | L3 | persistence and managed sync |
| `src/core/persistence/effect-retry.ts` | +10/-14 | +5/-6 | L0 | persistence and managed sync |
| `src/core/persistence/effect-settle.ts` | +10/-5 | +10/-5 | L1 | persistence and managed sync |
| `src/core/persistence/effects.ts` | +49/-44 | +35/-13 | L3 | persistence and managed sync |
| `src/core/persistence/embedding-noop-settle.ts` | +8/-33 | +1/-0 | L0 | persistence and managed sync |
| `src/core/persistence/fenced-members.ts` | +70/-0 | +70/-0 | L1 | persistence and managed sync |
| `src/core/persistence/file-claims.ts` | +6/-38 | +6/-38 | L3 | persistence and managed sync |
| `src/core/persistence/git-commit-holds.ts` | +129/-0 | +129/-0 | L1 | persistence and managed sync |
| `src/core/persistence/git-conversion.ts` | +6/-2 | +6/-2 | L1 | persistence and managed sync |
| `src/core/persistence/git-diagnostic.ts` | +123/-0 | +123/-0 | L0 | persistence and managed sync |
| `src/core/persistence/git-door.ts` | +2/-2 | +2/-2 | L3 | persistence and managed sync |
| `src/core/persistence/git-durability-administration.ts` | +11/-19 | +8/-20 | L0 | persistence and managed sync |
| `src/core/persistence/git-push-holds.ts` | +8/-17 | +4/-1 | L1 | persistence and managed sync |
| `src/core/persistence/group-publish.ts` | +84/-63 | +33/-48 | L3 | persistence and managed sync |
| `src/core/persistence/head-blocker.ts` | +23/-50 | +2/-2 | L3 | persistence and managed sync |
| `src/core/persistence/host-fence.ts` | +169/-0 | +169/-0 | L3 | persistence and managed sync |
| `src/core/persistence/host-registration.ts` | +161/-0 | +161/-0 | L3 | persistence and managed sync |
| `src/core/persistence/housekeeping-turn.ts` | +10/-15 | +3/-2 | L3 | persistence and managed sync |
| `src/core/persistence/import-deferral.ts` | +3/-7 | +3/-7 | L3 | persistence and managed sync |
| `src/core/persistence/import-mutations.ts` | +7/-8 | +4/-8 | L3 | persistence and managed sync |
| `src/core/persistence/import-prepare.ts` | +1/-4 | +1/-4 | L3 | persistence and managed sync |
| `src/core/persistence/journal.ts` | +166/-318 | +39/-79 | L3 | persistence and managed sync |
| `src/core/persistence/landing-gaps.ts` | +4/-9 | +4/-9 | L3 | persistence and managed sync |
| `src/core/persistence/managed-lock.ts` | +189/-0 | +189/-0 | L3 | persistence and managed sync |
| `src/core/persistence/managed-operations.ts` | +114/-0 | +114/-0 | L3 | persistence and managed sync |
| `src/core/persistence/managed-registration.ts` | +63/-0 | +63/-0 | L3 | persistence and managed sync |
| `src/core/persistence/mirror-read-only.ts` | +11/-10 | +6/-3 | L3 | persistence and managed sync |
| `src/core/persistence/noop-kernel.ts` | +4/-9 | +4/-9 | L3 | persistence and managed sync |
| `src/core/persistence/owner-activity.ts` | +2/-15 | +2/-15 | L0 | persistence and managed sync |
| `src/core/persistence/ownership.ts` | +117/-90 | +17/-11 | L3 | persistence and managed sync |
| `src/core/persistence/page-mutations.ts` | +45/-26 | +9/-2 | L3 | persistence and managed sync |
| `src/core/persistence/page-prepare.ts` | +39/-30 | +26/-16 | L3 | persistence and managed sync |
| `src/core/persistence/pending-import.ts` | +1/-1 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/physical-root.ts` | +43/-33 | +10/-12 | L3 | persistence and managed sync |
| `src/core/persistence/pre-activation-release.ts` | +9/-13 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/purge-path-members.ts` | +245/-0 | +3/-3 | L3 | persistence and managed sync |
| `src/core/persistence/refresh-barrier.ts` | +23/-53 | +11/-22 | L3 | persistence and managed sync |
| `src/core/persistence/refresh-run.ts` | +4/-3 | +4/-3 | L3 | persistence and managed sync |
| `src/core/persistence/rows-behind.ts` | +4/-1 | +4/-1 | L0 | persistence and managed sync |
| `src/core/persistence/service.ts` | +33/-6 | +23/-5 | L3 | persistence and managed sync |
| `src/core/persistence/skill-activation.ts` | +32/-9 | +1/-1 | L3 | persistence and managed sync |
| `src/core/persistence/soak-counters.ts` | +19/-13 | +3/-4 | L3 | persistence and managed sync |
| `src/core/persistence/supersession-sql.ts` | +55/-0 | +55/-0 | L0 | persistence and managed sync |
| `src/core/persistence/sync-cursor-key.ts` | +9/-14 | +9/-14 | L3 | persistence and managed sync |
| `src/core/persistence/sync-delete-tombstones.ts` | +4/-13 | +2/-6 | L3 | persistence and managed sync |
| `src/core/persistence/sync-discovery.ts` | +7/-9 | +7/-9 | L3 | persistence and managed sync |
| `src/core/persistence/sync-drain.ts` | +5/-24 | +3/-10 | L3 | persistence and managed sync |
| `src/core/persistence/sync-dry-run-writer.ts` | +2/-2 | +2/-2 | L3 | persistence and managed sync |
| `src/core/persistence/sync-failures.ts` | +15/-56 | +5/-22 | L3 | persistence and managed sync |
| `src/core/persistence/sync-freshness.ts` | +20/-29 | +2/-23 | L3 | persistence and managed sync |
| `src/core/persistence/sync-ghosts.ts` | +4/-12 | +4/-12 | L3 | persistence and managed sync |
| `src/core/persistence/sync-group.ts` | +2/-2 | +2/-2 | L3 | persistence and managed sync |
| `src/core/persistence/sync-held-deletions.ts` | +2/-1 | +2/-1 | L3 | persistence and managed sync |
| `src/core/persistence/sync-holds.ts` | +131/-149 | +7/-9 | L3 | persistence and managed sync |
| `src/core/persistence/sync-idle-skips.ts` | +2/-4 | +2/-4 | L3 | persistence and managed sync |
| `src/core/persistence/sync-lanes.ts` | +2/-2 | +2/-2 | L3 | persistence and managed sync |
| `src/core/persistence/sync-lease.ts` | +35/-30 | +31/-13 | L3 | persistence and managed sync |
| `src/core/persistence/sync-markers.ts` | +10/-18 | +10/-18 | L3 | persistence and managed sync |
| `src/core/persistence/sync-origin.ts` | +3/-3 | +3/-3 | L3 | persistence and managed sync |
| `src/core/persistence/sync-page-fault.ts` | +11/-19 | +10/-18 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-apply.ts` | +10/-12 | +10/-12 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-batch.ts` | +17/-10 | +16/-9 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-carried.ts` | +3/-6 | +3/-6 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-confirm.ts` | +2/-0 | +2/-0 | L0 | persistence and managed sync |
| `src/core/persistence/sync-pass-episode.ts` | +3/-5 | +3/-5 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-fold.ts` | +7/-6 | +7/-6 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-readers.ts` | +2/-3 | +2/-3 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-run.ts` | +28/-26 | +15/-24 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass-status.ts` | +5/-13 | +4/-13 | L3 | persistence and managed sync |
| `src/core/persistence/sync-pass.ts` | +26/-82 | +14/-49 | L3 | persistence and managed sync |
| `src/core/persistence/sync-prepare.ts` | +42/-47 | +21/-28 | L3 | persistence and managed sync |
| `src/core/persistence/sync-prescreen.ts` | +3/-7 | +3/-7 | L3 | persistence and managed sync |
| `src/core/persistence/sync-run-sql.ts` | +41/-0 | +41/-0 | L1 | persistence and managed sync |
| `src/core/persistence/sync-run.ts` | +37/-31 | +33/-29 | L3 | persistence and managed sync |
| `src/core/persistence/sync-screen.ts` | +2/-1 | +2/-1 | L3 | persistence and managed sync |
| `src/core/persistence/sync-slices.ts` | +3/-5 | +3/-5 | L3 | persistence and managed sync |
| `src/core/persistence/sync-slug-mode.ts` | +4/-4 | +4/-4 | L3 | persistence and managed sync |
| `src/core/persistence/sync-status-sql.ts` | +62/-0 | +4/-2 | L0 | persistence and managed sync |
| `src/core/persistence/sync-status.ts` | +58/-72 | +49/-29 | L3 | persistence and managed sync |
| `src/core/persistence/sync-stop-class.ts` | +2/-2 | +2/-2 | L3 | persistence and managed sync |
| `src/core/persistence/sync-streamed.ts` | +2/-1 | +2/-1 | L3 | persistence and managed sync |
| `src/core/persistence/sync-tail-record.ts` | +4/-16 | +4/-16 | L3 | persistence and managed sync |
| `src/core/persistence/sync-tail.ts` | +3/-6 | +3/-6 | L3 | persistence and managed sync |
| `src/core/persistence/sync-waivers.ts` | +22/-26 | +22/-26 | L3 | persistence and managed sync |
| `src/core/persistence/sync-window.ts` | +3/-4 | +3/-4 | L3 | persistence and managed sync |
| `src/core/persistence/terminal-classify.ts` | +23/-69 | +2/-50 | L3 | persistence and managed sync |
| `src/core/persistence/topology-clone.ts` | +31/-26 | +29/-27 | L3 | persistence and managed sync |
| `src/core/persistence/topology-locks.ts` | +32/-41 | +8/-5 | L3 | persistence and managed sync |
| `src/core/persistence/topology-recovery.ts` | +28/-24 | +26/-26 | L1 | persistence and managed sync |
| `src/core/persistence/topology-stop.ts` | +65/-0 | +21/-10 | L0 | persistence and managed sync |
| `src/core/persistence/transient-retry.ts` | +5/-7 | +5/-7 | L3 | persistence and managed sync |
| `src/core/persistence/unbound-source.ts` | +23/-9 | +2/-3 | L3 | persistence and managed sync |
| `src/core/persistence/worktree-refresh.ts` | +75/-101 | +61/-83 | L3 | persistence and managed sync |
| `src/core/feedback/answer-id.ts` | +2/-0 | +2/-0 | L0 | retrieval |
| `src/core/feedback/rate.ts` | +5/-1 | +5/-1 | L2 | retrieval |
| `src/core/feedback/record.ts` | +119/-26 | +119/-26 | L1 | retrieval |
| `src/core/search/exact-scan.ts` | +22/-9 | +17/-2 | L0 | retrieval |
| `src/core/search/private-visibility.ts` | +52/-26 | +18/-1 | L3 | retrieval |
| `src/core/company-brain/runtime.ts` | +4/-0 | +4/-0 | L0 | shared skills |
| `src/core/shared-skills/publication.ts` | +80/-27 | +3/-0 | L3 | shared skills |
| `src/core/shared-skills/rust-publication.ts` | +84/-1 | +4/-0 | L3 | shared skills |
| `src/core/config.ts` | +6/-0 | +4/-0 | L3 | storage engines and parity |
| `src/core/db-lock.ts` | +25/-9 | +24/-9 | L3 | storage engines and parity |
| `src/core/engine-capabilities.ts` | +35/-2 | +33/-2 | L3 | storage engines and parity |
| `src/core/engine-construct.ts` | +16/-1 | +5/-0 | L3 | storage engines and parity |
| `src/core/engine-members/commit-log.ts` | +64/-0 | +64/-0 | L3 | storage engines and parity |
| `src/core/engine-members/facts-statements.ts` | +923/-5 | +3/-2 | L3 | storage engines and parity |
| `src/core/engine-members/jobs.ts` | +394/-2 | +17/-16 | L3 | storage engines and parity |
| `src/core/engine-members/persistence.ts` | +617/-6 | +33/-6 | L3 | storage engines and parity |
| `src/core/engine-members/read-statements.ts` | +536/-2 | +8/-0 | L3 | storage engines and parity |
| `src/core/engine-members/segmented-writes.ts` | +55/-0 | +2/-1 | L3 | storage engines and parity |
| `src/core/engine-sql/cli-reads-import.ts` | +194/-6 | +18/-1 | L3 | storage engines and parity |
| `src/core/engine-sql/cycle-locks.ts` | +54/-1 | +1/-1 | L1 | storage engines and parity |
| `src/core/engine-sql/doctor-persistence.ts` | +509/-0 | +18/-7 | L0 | storage engines and parity |
| `src/core/engine-sql/embedding-install.ts` | +6/-0 | +6/-0 | L1 | storage engines and parity |
| `src/core/engine-sql/facts.ts` | +116/-13 | +1/-0 | L0 | storage engines and parity |
| `src/core/engine-sql/file-claims.ts` | +54/-0 | +54/-0 | L0 | storage engines and parity |
| `src/core/engine-sql/git-durability.ts` | +132/-0 | +61/-0 | L0 | storage engines and parity |
| `src/core/engine-sql/git-effects.ts` | +82/-0 | +3/-2 | L1 | storage engines and parity |
| `src/core/engine-sql/group-publish-store.ts` | +211/-0 | +211/-0 | L1 | storage engines and parity |
| `src/core/engine-sql/jobs-wake.ts` | +449/-0 | +3/-2 | L1 | storage engines and parity |
| `src/core/engine-sql/jobs.ts` | +614/-0 | +3/-0 | L1 | storage engines and parity |
| `src/core/engine-sql/lease-token.ts` | +17/-0 | +17/-0 | L0 | storage engines and parity |
| `src/core/engine-sql/managed-connector-statements.ts` | +106/-0 | +106/-0 | L3 | storage engines and parity |
| `src/core/engine-sql/managed-sync-store.ts` | +449/-0 | +449/-0 | L3 | storage engines and parity |
| `src/core/engine-sql/notifier.ts` | +447/-0 | +9/-2 | L1 | storage engines and parity |
| `src/core/engine-sql/persistence-claims.ts` | +271/-3 | +146/-3 | L1 | storage engines and parity |
| `src/core/engine-sql/persistence-effect-worker.ts` | +159/-2 | +17/-3 | L1 | storage engines and parity |
| `src/core/engine-sql/persistence-housekeeping.ts` | +383/-1 | +2/-1 | L1 | storage engines and parity |
| `src/core/engine-sql/persistence-journal.ts` | +176/-1 | +5/-0 | L3 | storage engines and parity |
| `src/core/engine-sql/publication-journal.ts` | +151/-3 | +4/-3 | L1 | storage engines and parity |
| `src/core/engine-sql/refresh-store.ts` | +224/-0 | +224/-0 | L1 | storage engines and parity |
| `src/core/engine-sql/segmented-writes.ts` | +359/-0 | +7/-0 | L1 | storage engines and parity |
| `src/core/engine-sql/sync-status-reads.ts` | +210/-0 | +1/-1 | L0 | storage engines and parity |
| `src/core/engine-sql/topology-store.ts` | +432/-0 | +129/-0 | L0 | storage engines and parity |
| `src/core/engine.ts` | +1380/-271 | +20/-15 | L3 | storage engines and parity |
| `src/core/pglite-engine.ts` | +2622/-164 | +21/-0 | L3 | storage engines and parity |
| `src/core/postgres-engine.ts` | +2751/-218 | +22/-0 | L3 | storage engines and parity |
| `src/core/statement-deadline.ts` | +47/-11 | +1/-1 | L3 | storage engines and parity |
| `src/core/types.ts` | +25/-8 | +5/-0 | L3 | storage engines and parity |
| `src/core/cli-socket/identity.ts` | +12/-0 | +12/-0 | L0 | sync, git and connectors |
| `src/core/commit-notifier.ts` | +5/-4 | +5/-4 | L2 | sync, git and connectors |
| `src/core/connectors/item-holds-store.ts` | +39/-39 | +14/-27 | L3 | sync, git and connectors |
| `src/core/git/redact-finish.ts` | +17/-10 | +13/-7 | L0 | sync, git and connectors |
| `src/core/github-source.ts` | +5/-12 | +4/-8 | L3 | sync, git and connectors |
| `src/core/lost-commit-file.ts` | +23/-0 | +23/-0 | L0 | sync, git and connectors |
| `src/core/notifier/store.ts` | +39/-177 | +2/-1 | L3 | sync, git and connectors |
| `src/core/sync-anchor.ts` | +16/-52 | +2/-5 | L3 | sync, git and connectors |

#### Shadow and engine swap (15 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `src/commands/engine-shadow.ts` | +40/-5 | +11/-4 | L0 | engine swap and shadow |
| `src/commands/engine-swap.ts` | +331/-34 | +92/-4 | L3 | engine swap and shadow |
| `src/core/engine-swap/destination.ts` | +160/-0 | +160/-0 | L3 | engine swap and shadow |
| `src/core/engine-swap/failback-read.ts` | +350/-0 | +7/-2 | L0 | engine swap and shadow |
| `src/core/engine-swap/plan.ts` | +124/-17 | +73/-10 | L3 | engine swap and shadow |
| `src/core/engine-swap/probe-token.ts` | +68/-0 | +68/-0 | L3 | engine swap and shadow |
| `src/core/engine-swap/readiness.ts` | +55/-18 | +25/-7 | L3 | engine swap and shadow |
| `src/core/engine-swap/record.ts` | +145/-0 | +2/-2 | L3 | engine swap and shadow |
| `src/core/engine-swap/refusals.ts` | +37/-6 | +13/-6 | L0 | engine swap and shadow |
| `src/core/engine-swap/route.ts` | +122/-0 | +28/-5 | L3 | engine swap and shadow |
| `src/core/engine-swap/run.ts` | +233/-0 | +63/-6 | L3 | engine swap and shadow |
| `src/core/engine-swap/served-probe.ts` | +161/-0 | +161/-0 | L3 | engine swap and shadow |
| `src/shadow/evidence-epoch.ts` | +1/-1 | +1/-1 | L0 | engine swap and shadow |
| `src/shadow/store-identity.ts` | +35/-0 | +35/-0 | L0 | engine swap and shadow |
| `src/shadow/write-map.ts` | +219/-7 | +10/-7 | L0 | engine swap and shadow |

#### Tests (249 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `test/engine-swap-served-probe.test.ts` | +252/-0 | +252/-0 | T2 | Rust engine TS |
| `test/managed-multiuser-callers.test.ts` | +137/-0 | +137/-0 | T2 | Rust engine TS |
| `test/managed-multiuser-fairness.test.ts` | +113/-0 | +113/-0 | T2 | Rust engine TS |
| `test/persistence-refresh-writer-rust.test.ts` | +50/-0 | +13/-5 | T2 | Rust engine TS |
| `test/rust-access-derivation-coverage.test.ts` | +83/-0 | +83/-0 | X | Rust engine TS |
| `test/rust-access-derive.serial.test.ts` | +488/-0 | +488/-0 | T2 | Rust engine TS |
| `test/rust-access-record.serial.test.ts` | +139/-0 | +139/-0 | T2 | Rust engine TS |
| `test/rust-access-selfcheck-mode.serial.test.ts` | +65/-0 | +65/-0 | T2 | Rust engine TS |
| `test/rust-arm-harness.test.ts` | +264/-2 | +29/-0 | T2 | Rust engine TS |
| `test/rust-commit-log-engine.test.ts` | +153/-0 | +153/-0 | T2 | Rust engine TS |
| `test/rust-engine-construct.test.ts` | +74/-9 | +12/-7 | T2 | Rust engine TS |
| `test/rust-engine-lock-owner.serial.test.ts` | +67/-0 | +2/-1 | L2 | Rust engine TS |
| `test/rust-engine-multiuser-transactions.serial.test.ts` | +504/-0 | +504/-0 | T2 | Rust engine TS |
| `test/rust-engine-shadow.serial.test.ts` | +42/-12 | +39/-12 | L0 | Rust engine TS |
| `test/rust-engine-store.test.ts` | +678/-10 | +2/-1 | T2 | Rust engine TS |
| `test/rust-follower-napi.test.ts` | +145/-0 | +145/-0 | X | Rust engine TS |
| `test/rust-managed-claim-fences.test.ts` | +431/-0 | +431/-0 | T2 | Rust engine TS |
| `test/rust-managed-hold.test.ts` | +260/-0 | +179/-1 | T2 | Rust engine TS |
| `test/rust-managed-recovery-hold.test.ts` | +174/-0 | +174/-0 | T2 | Rust engine TS |
| `test/rust-managed-refresh-hold.test.ts` | +174/-0 | +174/-0 | T2 | Rust engine TS |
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
| `test/rust-owner-ipc-orphans.test.ts` | +324/-1 | +192/-1 | T2 | Rust engine TS |
| `test/rust-owner-ipc-read-classes.test.ts` | +639/-0 | +98/-16 | T2 | Rust engine TS |
| `test/rust-owner-ipc-remote-check.serial.test.ts` | +230/-0 | +230/-0 | T2 | Rust engine TS |
| `test/rust-owner-ipc-remote-mark-tools.test.ts` | +12/-7 | +4/-2 | L2 | Rust engine TS |
| `test/rust-owner-ipc-remote.test.ts` | +72/-2 | +70/-1 | L2 | Rust engine TS |
| `test/rust-owner-ipc.test.ts` | +503/-61 | +126/-6 | L3 | Rust engine TS |
| `test/rust-owner-whole-ops.serial.test.ts` | +105/-0 | +105/-0 | T2 | Rust engine TS |
| `test/rust-principal-session.serial.test.ts` | +230/-0 | +230/-0 | T2 | Rust engine TS |
| `test/rust-private-reads-policy.test.ts` | +88/-0 | +7/-3 | L2 | Rust engine TS |
| `test/rust-raw-sql-inventory.test.ts` | +112/-0 | +0/-1 | L2 | Rust engine TS |
| `test/rust-remote-dispatch-refusal.test.ts` | +0/-0 | +0/-12 | L2 | Rust engine TS |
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
| `test/fixtures/served-member-lists/a1-arg-guards.tsv` | +72/-0 | +72/-0 | L0 | Rust engine TS (served lists) |
| `test/fixtures/served-member-lists/local-only.tsv` | +1442/-0 | +1442/-0 | L2 | Rust engine TS (served lists) |
| `test/rust-stop-pins/l3-served-denies.tsv` | +4/-0 | +4/-0 | L2 | Rust engine TS (served lists) |
| `test/rust-stop-pins/l3-served-doctor.tsv` | +5/-0 | +5/-0 | L2 | Rust engine TS (served lists) |
| `test/rust-stop-pins/remote-access.tsv` | +6/-0 | +0/-2 | X | Rust engine TS (served lists) |
| `test/engine-sql-guest-delete-row.test.ts` | +107/-0 | +107/-0 | L3 | access and privacy |
| `test/fixtures/access-derivation-coverage/bad.ts` | +13/-0 | +13/-0 | X | access and privacy |
| `test/engine-swap-multi-host.test.ts` | +529/-0 | +529/-0 | T2 | engine swap and shadow |
| `test/engine-swap-run.serial.test.ts` | +392/-0 | +169/-0 | L3 | engine swap and shadow |
| `test/engine-swap-two-host-pg.serial.test.ts` | +324/-0 | +324/-0 | T2 | engine swap and shadow |
| `test/engine-swap-two-host.test.ts` | +78/-0 | +78/-0 | T2 | engine swap and shadow |
| `test/engine-swap-write-bar.test.ts` | +185/-0 | +24/-1 | L3 | engine swap and shadow |
| `test/shadow-evidence.test.ts` | +1/-1 | +1/-1 | L2 | engine swap and shadow |
| `test/fixtures/goldens/exports/error-codes.json` | +6/-0 | +6/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/exports/runtime.json` | +4237/-6 | +28/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/exports/types.json` | +8768/-121 | +147/-75 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/rls-scope-inventory.json` | +8572/-864 | +91/-0 | X | golden owners (export and SQL text pins) |
| `test/fixtures/goldens/sql-text/_classification.json` | +2335/-109 | +24/-8 | L2 | golden owners (export and SQL text pins) |
| `test/multi-writer-c18-claims.test.ts` | +97/-0 | +97/-0 | L2 | jobs and leases |
| `test/pathological/g2-fence-generations.test.ts` | +17/-0 | +17/-0 | T2 | jobs and leases |
| `test/engine-parity/access-tokens.test.ts` | +887/-0 | +5/-2 | T1 | parity harness |
| `test/engine-parity/arm-capabilities.ts` | +28/-10 | +16/-14 | L2 | parity harness |
| `test/engine-parity/c16-postgres.ts` | +125/-0 | +125/-0 | L2 | parity harness |
| `test/engine-parity/checkpoint-validation.test.ts` | +275/-0 | +20/-6 | T1 | parity harness |
| `test/engine-parity/cli-reads-import.test.ts` | +539/-0 | +21/-2 | T1 | parity harness |
| `test/engine-parity/collate-doctor-persistence.test.ts` | +489/-0 | +21/-8 | T1 | parity harness |
| `test/engine-parity/connector-kind-refusals.test.ts` | +150/-0 | +150/-0 | T1 | parity harness |
| `test/engine-parity/connector-retry-rerun.test.ts` | +190/-0 | +190/-0 | T1 | parity harness |
| `test/engine-parity/connector-statements-on-rust.test.ts` | +503/-0 | +503/-0 | T1 | parity harness |
| `test/engine-parity/coverage.test.ts` | +9/-4 | +6/-5 | T1 | parity harness |
| `test/engine-parity/coverage.ts` | +504/-98 | +48/-12 | L2 | parity harness |
| `test/engine-parity/coverage.tsv` | +2628/-438 | +261/-219 | L2 | parity harness |
| `test/engine-parity/cycle-txn-rerun.test.ts` | +237/-0 | +237/-0 | T1 | parity harness |
| `test/engine-parity/database-only-page-checks.test.ts` | +115/-0 | +115/-0 | T1 | parity harness |
| `test/engine-parity/doctor-persistence.test.ts` | +393/-0 | +9/-3 | L0 | parity harness |
| `test/engine-parity/fact-purge-rerun.test.ts` | +183/-0 | +183/-0 | T1 | parity harness |
| `test/engine-parity/facts-repair-sites.test.ts` | +580/-0 | +12/-5 | T1 | parity harness |
| `test/engine-parity/facts-txn-rerun.test.ts` | +209/-0 | +209/-0 | T1 | parity harness |
| `test/engine-parity/file-claims.test.ts` | +182/-0 | +182/-0 | T1 | parity harness |
| `test/engine-parity/fixtures/mw-writer.ts` | +97/-0 | +97/-0 | L3 | parity harness |
| `test/engine-parity/force-rerun.ts` | +95/-0 | +95/-0 | L2 | parity harness |
| `test/engine-parity/github-connector-sync-end-to-end.test.ts` | +145/-0 | +145/-0 | T1 | parity harness |
| `test/engine-parity/harness.ts` | +1213/-60 | +621/-21 | L3 | parity harness |
| `test/engine-parity/hot-memory-meta.test.ts` | +164/-0 | +9/-1 | T1 | parity harness |
| `test/engine-parity/journal-upkeep-steps.test.ts` | +261/-0 | +56/-13 | T1 | parity harness |
| `test/engine-parity/links-effect-rerun.test.ts` | +149/-0 | +149/-0 | T1 | parity harness |
| `test/engine-parity/managed-claims-on-rust.test.ts` | +315/-0 | +315/-0 | T1 | parity harness |
| `test/engine-parity/managed-git-commit-holds.test.ts` | +395/-0 | +395/-0 | T1 | parity harness |
| `test/engine-parity/managed-on-rust.test.ts` | +455/-0 | +133/-24 | T1 | parity harness |
| `test/engine-parity/managed-publication-rerun.test.ts` | +218/-0 | +218/-0 | T1 | parity harness |
| `test/engine-parity/managed-recovery-on-rust.test.ts` | +366/-0 | +366/-0 | T1 | parity harness |
| `test/engine-parity/managed-refresh-on-rust.test.ts` | +237/-0 | +237/-0 | T1 | parity harness |
| `test/engine-parity/managed-sync-on-rust.test.ts` | +154/-0 | +154/-0 | T1 | parity harness |
| `test/engine-parity/managed-sync-pass-on-rust.test.ts` | +341/-0 | +341/-0 | T1 | parity harness |
| `test/engine-parity/managed-sync-run-on-rust.test.ts` | +456/-0 | +456/-0 | T1 | parity harness |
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
| `test/engine-parity/page-mutation-reads.test.ts` | +216/-0 | +43/-30 | T1 | parity harness |
| `test/engine-parity/page-purge-rerun.test.ts` | +221/-0 | +221/-0 | T1 | parity harness |
| `test/engine-parity/read-shared-sources.test.ts` | +119/-0 | +4/-2 | T1 | parity harness |
| `test/engine-parity/remote-access-matrix.test.ts` | +354/-0 | +5/-44 | T1 | parity harness |
| `test/engine-parity/request-tools-persist.test.ts` | +93/-0 | +27/-5 | T1 | parity harness |
| `test/engine-parity/rust-arm.ts` | +385/-6 | +346/-3 | L3 | parity harness |
| `test/engine-parity/rust-managed-tally.tsv` | +541/-0 | +56/-12 | X | parity harness |
| `test/engine-parity/rust-managed.ts` | +38/-0 | +13/-8 | L3 | parity harness |
| `test/engine-parity/rust-served-set.tsv` | +267/-0 | +267/-0 | L1 | parity harness |
| `test/engine-parity/rust-tally.ts` | +155/-0 | +23/-5 | L2 | parity harness |
| `test/engine-parity/rust-tally.tsv` | +541/-0 | +62/-18 | X | parity harness |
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
| `test/engine-parity/topology-named-stop.test.ts` | +124/-0 | +4/-3 | T1 | parity harness |
| `test/engine-parity/worktree-terms.test.ts` | +218/-0 | +6/-5 | T1 | parity harness |
| `test/e2e/git-root-ahead-unknown-postgres.test.ts` | +3/-0 | +3/-0 | L2 | persistence and managed sync |
| `test/e2e/persistence-claim-committed-probe-7649-postgres.test.ts` | +15/-6 | +7/-6 | L3 | persistence and managed sync |
| `test/e2e/persistence-request-indexes-postgres.test.ts` | +62/-8 | +55/-1 | L2 | persistence and managed sync |
| `test/e2e/shadow-managed-gate.test.ts` | +9/-3 | +9/-3 | L2 | persistence and managed sync |
| `test/effect-git-secret-gate.test.ts` | +34/-0 | +34/-0 | T2 | persistence and managed sync |
| `test/engine-swap-managed-storage.test.ts` | +189/-14 | +189/-14 | L3 | persistence and managed sync |
| `test/git-canonical-conversion-g8a.test.ts` | +10/-0 | +10/-0 | T2 | persistence and managed sync |
| `test/git-canonical-conversion-progress.test.ts` | +11/-0 | +11/-0 | T2 | persistence and managed sync |
| `test/git-commit-holds.test.ts` | +437/-0 | +437/-0 | L2 | persistence and managed sync |
| `test/git-legacy-diagnostic-gch01a.test.ts` | +189/-0 | +189/-0 | T2 | persistence and managed sync |
| `test/git-root-ahead-unknown.test.ts` | +275/-0 | +275/-0 | L2 | persistence and managed sync |
| `test/managed-git-missing-identity.test.ts` | +95/-0 | +95/-0 | T2 | persistence and managed sync |
| `test/managed-lock-callers.test.ts` | +48/-0 | +48/-0 | X | persistence and managed sync |
| `test/managed-lock.test.ts` | +355/-0 | +355/-0 | T2 | persistence and managed sync |
| `test/persistence-claim-members.test.ts` | +75/-0 | +75/-0 | L3 | persistence and managed sync |
| `test/persistence-connector-retry.test.ts` | +39/-1 | +39/-1 | T2 | persistence and managed sync |
| `test/persistence-journal-statements.test.ts` | +773/-0 | +167/-5 | L3 | persistence and managed sync |
| `test/persistence-sync-checkpoint-validation.test.ts` | +95/-6 | +88/-1 | L2 | persistence and managed sync |
| `test/persistence-test-seams.test.ts` | +8/-1 | +8/-1 | L2 | persistence and managed sync |
| `test/persistence-topology-recovery.test.ts` | +5/-5 | +5/-5 | L2 | persistence and managed sync |
| `test/persistence-topology-stop-consumer.test.ts` | +96/-0 | +3/-2 | L2 | persistence and managed sync |
| `test/persistence-true-up-sites.test.ts` | +6/-6 | +1/-1 | L2 | persistence and managed sync |
| `test/refresh-barrier-state-audit.test.ts` | +22/-21 | +9/-14 | T2 | persistence and managed sync |
| `test/agent-output.test.ts` | +407/-3 | +388/-3 | L3 | test infra |
| `test/cli-socket.test.ts` | +7/-0 | +5/-0 | T2 | test infra |
| `test/consent.test.ts` | +54/-0 | +54/-0 | L2 | test infra |
| `test/doctor-catalog-probes.test.ts` | +207/-0 | +3/-2 | T2 | test infra |
| `test/doctor-topology-recovery-stopped.test.ts` | +82/-0 | +20/-9 | L2 | test infra |
| `test/engine-capabilities.test.ts` | +10/-1 | +10/-1 | L3 | test infra |
| `test/engine-sql-caller-raw-sql-pins.test.ts` | +5120/-0 | +3/-2 | L2 | test infra |
| `test/engine-surface-coverage.test.ts` | +618/-68 | +7/-3 | L2 | test infra |
| `test/feedback-record-context.test.ts` | +58/-0 | +58/-0 | L2 | test infra |
| `test/feedback-record-loss.test.ts` | +106/-0 | +106/-0 | L2 | test infra |
| `test/fixtures/fold-hook-noop-6712.json` | +47/-46 | +2/-2 | X | test infra |
| `test/helpers/config-reader-registry.ts` | +21/-0 | +3/-0 | L2 | test infra |
| `test/helpers/git-smart-http.ts` | +72/-0 | +72/-0 | T1 | test infra |
| `test/helpers/persistence-typed-seed.ts` | +100/-0 | +14/-5 | L3 | test infra |
| `test/helpers/postgres-engine-sql-cases.ts` | +2479/-249 | +17/-4 | L2 | test infra |
| `test/helpers/rust-host-fence.ts` | +56/-0 | +56/-0 | L3 | test infra |
| `test/helpers/rust-managed-multiuser.ts` | +63/-0 | +63/-0 | L3 | test infra |
| `test/helpers/rust-owner-child.ts` | +81/-0 | +9/-1 | L3 | test infra |
| `test/helpers/rust-owner-handoff-child.ts` | +46/-0 | +46/-0 | L3 | test infra |
| `test/helpers/served-arg-reads.ts` | +157/-0 | +157/-0 | L2 | test infra |
| `test/helpers/served-remote-brain.ts` | +105/-0 | +105/-0 | L2 | test infra |
| `test/helpers/shadow-write-compare-scenarios.ts` | +88/-6 | +6/-2 | L2 | test infra |
| `test/helpers/store-session-counter.ts` | +62/-0 | +62/-0 | T2 | test infra |
| `test/helpers/two-host-brain.ts` | +270/-0 | +270/-0 | L0 | test infra |
| `test/hybrid-arm-rethrow.test.ts` | +27/-4 | +6/-2 | L2 | test infra |
| `test/keep-checkout-publish-stderr.test.ts` | +153/-0 | +153/-0 | T2 | test infra |
| `test/loops-remote-scope-notice-7286.test.ts` | +1/-1 | +1/-1 | L2 | test infra |
| `test/loops-source-read-failure-8452.test.ts` | +1/-2 | +1/-1 | L2 | test infra |
| `test/multi-writer-bar.test.ts` | +460/-0 | +460/-0 | T2 | test infra |
| `test/multi-writer-cases.test.ts` | +394/-0 | +394/-0 | L2 | test infra |
| `test/multi-writer-harness.test.ts` | +784/-0 | +784/-0 | T2 | test infra |
| `test/optimistic-callback-rerun.test.ts` | +54/-0 | +54/-0 | L0 | test infra |
| `test/postgres-unit-arms.txt` | +543/-2 | +51/-0 | L2 | test infra |
| `test/provenance-drift-7891.test.ts` | +27/-0 | +27/-0 | L2 | test infra |
| `test/remote-read-floor.test.ts` | +19/-10 | +5/-8 | L0 | test infra |
| `test/scripts/ci-rust-multiuser-selfcheck.test.ts` | +127/-0 | +127/-0 | T2 | test infra |
| `test/scripts/run-rust-served-set.test.ts` | +113/-0 | +113/-0 | X | test infra |
| `test/search-exact.test.ts` | +23/-0 | +23/-0 | L2 | test infra |
| `test/typed-preparation-reads-sweep.test.ts` | +267/-0 | +35/-0 | L3 | test infra |
| `test/url-source-origin.test.ts` | +14/-9 | +14/-9 | L2 | test infra |

#### CI workflows (2 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `.github/workflows/rust-engine.yml` | +248/-30 | +20/-16 | D | CI |
| `.github/workflows/rust-multiuser-selfcheck.yml` | +106/-0 | +106/-0 | D | CI |

#### Docs (49 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `TODOS.md` | +231/-29 | +4/-0 | D | docs |
| `behavior-changes.d/agent_text_bidi_controls_escaped.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/agent_text_bidi_marks_escaped.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/agent_text_controls_and_whole_commands.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/managed_git_commit_holds.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/managed_git_exact_fix_commands.md` | +4/-0 | +4/-0 | D | docs |
| `behavior-changes.d/managed_git_pruned_upstream_pushes.md` | +4/-0 | +4/-0 | D | docs |
| `changelog.d/checkpoint-receipt-order.md` | +7/-0 | +7/-0 | D | docs |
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
| `docs/ENGINES.md` | +26/-15 | +8/-5 | D | docs |
| `docs/architecture/canonical-writers.tsv` | +79/-44 | +4/-2 | D | docs |
| `docs/architecture/key-files/agent-contract.md` | +1/-1 | +1/-1 | D | docs |
| `docs/architecture/key-files/canonical-reconciliation.md` | +3/-3 | +1/-1 | D | docs |
| `docs/architecture/key-files/commands-3-continued.md` | +3/-0 | +2/-0 | D | docs |
| `docs/architecture/key-files/commands-3.md` | +2/-3 | +1/-3 | D | docs |
| `docs/architecture/key-files/core-persistence-continued.md` | +1/-0 | +1/-0 | D | docs |
| `docs/architecture/key-files/core-persistence-git.md` | +3/-0 | +3/-1 | D | docs |
| `docs/architecture/key-files/core-persistence-request-indexes.md` | +1/-1 | +1/-1 | D | docs |
| `docs/architecture/key-files/core-persistence.md` | +3/-4 | +0/-1 | D | docs |
| `docs/architecture/key-files/core-services-1.md` | +4/-4 | +2/-2 | D | docs |
| `docs/architecture/key-files/core-services-2.md` | +4/-4 | +1/-1 | D | docs |
| `docs/architecture/key-files/core-utilities-2.md` | +1/-1 | +1/-1 | D | docs |
| `docs/architecture/key-files/engines-2-more-continued.md` | +34/-0 | +1/-1 | D | docs |
| `docs/architecture/key-files/engines-2-more.md` | +52/-0 | +1/-1 | D | docs |
| `docs/architecture/system-of-record.md` | +26/-46 | +1/-1 | D | docs |
| `docs/contracts/public-surface.json` | +6/-0 | +6/-0 | D | docs |
| `docs/designs/BELIEF_LEDGER.md` | +4/-1 | +4/-1 | D | docs |
| `docs/designs/RUST_ENGINE.md` | +151/-68 | +34/-22 | D | docs |
| `docs/designs/RUST_ENGINE_INTERFACES.md` | +943/-34 | +6/-0 | D | docs |
| `docs/designs/rust-engine/multi-user-server.md` | +952/-7 | +952/-7 | D | docs |
| `docs/guides/concurrent-writes.md` | +28/-0 | +28/-0 | D | docs |
| `docs/guides/engine-swap.md` | +307/-22 | +65/-13 | D | docs |
| `docs/guides/error-codes.md` | +81/-7 | +67/-5 | D | docs |
| `docs/guides/shared-checkout-git.md` | +19/-2 | +19/-2 | D | docs |
| `docs/guides/troubleshooting.md` | +9/-5 | +1/-0 | D | docs |
| `docs/research/rust-engine/txn-rerun-audit.tsv` | +816/-0 | +816/-0 | D | docs |
| `llms-full.txt` | +36/-21 | +9/-5 | X | docs |

#### Scripts and registries (11 files)

| File | MB +/- | Multiuser +/- | Part | Proposed reviewer area |
|---|---:|---:|---|---|
| `package.json` | +2/-1 | +1/-0 | D | CI guards and registries |
| `scripts/bench-rust-served.ts` | +144/-0 | +144/-0 | D | CI guards and registries |
| `scripts/ci-rust-multiuser-selfcheck.sh` | +56/-0 | +56/-0 | T2 | CI guards and registries |
| `scripts/core-world-reads-baseline.tsv` | +36/-2 | +21/-1 | X | CI guards and registries |
| `scripts/engine-kind-branches-baseline.tsv` | +10/-13 | +1/-1 | X | CI guards and registries |
| `scripts/engine-raw-sql-baseline.tsv` | +214/-903 | +19/-74 | X | CI guards and registries |
| `scripts/module-size-limits.tsv` | +32/-33 | +13/-13 | X | CI guards and registries |
| `scripts/run-rust-served-set.sh` | +49/-0 | +49/-0 | D | CI guards and registries |
| `scripts/serial-files.tsv` | +57/-0 | +28/-0 | X | CI guards and registries |
| `scripts/silent-read-catches-baseline.tsv` | +49/-589 | +0/-24 | X | CI guards and registries |
| `scripts/structural-suites.tsv` | +25/-11 | +2/-0 | X | CI guards and registries |



## Appendix: paths per part

<details><summary>R1: 117 files</summary>

- `rust/crates/gbrain-store/Cargo.toml`
- `rust/crates/gbrain-store/src/access_derive.rs`
- `rust/crates/gbrain-store/src/access_flag.rs`
- `rust/crates/gbrain-store/src/access_record.rs`
- `rust/crates/gbrain-store/src/call_context.rs`
- `rust/crates/gbrain-store/src/cli_reads/doctor_persistence.rs`
- `rust/crates/gbrain-store/src/clock_floor.rs`
- `rust/crates/gbrain-store/src/commit_log.rs`
- `rust/crates/gbrain-store/src/config.rs`
- `rust/crates/gbrain-store/src/consumers.rs`
- `rust/crates/gbrain-store/src/diverged_tail.rs`
- `rust/crates/gbrain-store/src/error.rs`
- `rust/crates/gbrain-store/src/eval_harness_catalog.rs`
- `rust/crates/gbrain-store/src/facts.rs`
- `rust/crates/gbrain-store/src/facts/entity_order.rs`
- `rust/crates/gbrain-store/src/facts/entity_order_tests.rs`
- `rust/crates/gbrain-store/src/fence.rs`
- `rust/crates/gbrain-store/src/file_claims.rs`
- `rust/crates/gbrain-store/src/follower.rs`
- `rust/crates/gbrain-store/src/format.rs`
- `rust/crates/gbrain-store/src/jobs.rs`
- `rust/crates/gbrain-store/src/jobs/drain_lease.rs`
- `rust/crates/gbrain-store/src/jobs/inbox.rs`
- `rust/crates/gbrain-store/src/jobs/mutations.rs`
- `rust/crates/gbrain-store/src/jobs/private_queues.rs`
- `rust/crates/gbrain-store/src/jobs/sweeps.rs`
- `rust/crates/gbrain-store/src/jobs/wake.rs`
- `rust/crates/gbrain-store/src/journal.rs`
- `rust/crates/gbrain-store/src/keys.rs`
- `rust/crates/gbrain-store/src/keyword.rs`
- `rust/crates/gbrain-store/src/keyword/index_build.rs`
- `rust/crates/gbrain-store/src/kv.rs`
- `rust/crates/gbrain-store/src/leases.rs`
- `rust/crates/gbrain-store/src/leases_tests.rs`
- `rust/crates/gbrain-store/src/lib.rs`
- `rust/crates/gbrain-store/src/occ_kv.rs`
- `rust/crates/gbrain-store/src/occ_kv_fairness_tests.rs`
- `rust/crates/gbrain-store/src/ontology.rs`
- `rust/crates/gbrain-store/src/page_body/purge_record.rs`
- `rust/crates/gbrain-store/src/page_body/segmented_embedding.rs`
- `rust/crates/gbrain-store/src/persistence.rs`
- `rust/crates/gbrain-store/src/persistence/checkpoint_validation.rs`
- `rust/crates/gbrain-store/src/persistence/claim_fence_tests.rs`
- `rust/crates/gbrain-store/src/persistence/effect_worker.rs`
- `rust/crates/gbrain-store/src/persistence/git_durability.rs`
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
- `rust/crates/gbrain-store/src/persistence/managed_sync_status.rs`
- `rust/crates/gbrain-store/src/persistence/managed_sync_store.rs`
- `rust/crates/gbrain-store/src/persistence/notifier.rs`
- `rust/crates/gbrain-store/src/persistence/op_checkpoint.rs`
- `rust/crates/gbrain-store/src/persistence/owner_scans.rs`
- `rust/crates/gbrain-store/src/persistence/projection_queue.rs`
- `rust/crates/gbrain-store/src/persistence/publication.rs`
- `rust/crates/gbrain-store/src/persistence/refresh_store.rs`
- `rust/crates/gbrain-store/src/persistence/topology_store.rs`
- `rust/crates/gbrain-store/src/persistence/worktree_admission.rs`
- `rust/crates/gbrain-store/src/persistence/worktree_claim_tests.rs`
- `rust/crates/gbrain-store/src/persistence/worktrees.rs`
- `rust/crates/gbrain-store/src/persistence/write_claim_terms.rs`
- `rust/crates/gbrain-store/src/persistence/writer_status_queue.rs`
- `rust/crates/gbrain-store/src/primary.rs`
- `rust/crates/gbrain-store/src/primary/tests.rs`
- `rust/crates/gbrain-store/src/redb_kv.rs`
- `rust/crates/gbrain-store/src/replica.rs`
- `rust/crates/gbrain-store/src/restore/tests.rs`
- `rust/crates/gbrain-store/src/scope.rs`
- `rust/crates/gbrain-store/src/scope/tests.rs`
- `rust/crates/gbrain-store/src/search.rs`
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
- `rust/crates/gbrain-store/tests/cli_reads_doctor_persistence.rs`
- `rust/crates/gbrain-store/tests/common/clock.rs`
- `rust/crates/gbrain-store/tests/common/format.rs`
- `rust/crates/gbrain-store/tests/common/logged.rs`
- `rust/crates/gbrain-store/tests/common/mod.rs`
- `rust/crates/gbrain-store/tests/common/mode.rs`
- `rust/crates/gbrain-store/tests/common/mu.rs`
- `rust/crates/gbrain-store/tests/concurrency.rs`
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
- `rust/crates/gbrain-store/tests/search.rs`
- `rust/crates/gbrain-store/tests/sim.rs`
- `rust/crates/gbrain-store/tests/takes_supersession_repair.rs`
- `rust/crates/gbrain-store/tests/worktrees.rs`

</details>

<details><summary>R2: 28 files</summary>

- `rust/crates/gbrain-napi/src/access_derive.rs`
- `rust/crates/gbrain-napi/src/binding.rs`
- `rust/crates/gbrain-napi/src/families/access_scope.rs`
- `rust/crates/gbrain-napi/src/families/cli_reads_doctor_persistence.rs`
- `rust/crates/gbrain-napi/src/families/commit_log.rs`
- `rust/crates/gbrain-napi/src/families/consumers.rs`
- `rust/crates/gbrain-napi/src/families/embedding_install.rs`
- `rust/crates/gbrain-napi/src/families/file_claims.rs`
- `rust/crates/gbrain-napi/src/families/follower.rs`
- `rust/crates/gbrain-napi/src/families/group_publish_store.rs`
- `rust/crates/gbrain-napi/src/families/jobs.rs`
- `rust/crates/gbrain-napi/src/families/jobs/ops.rs`
- `rust/crates/gbrain-napi/src/families/jobs/wake.rs`
- `rust/crates/gbrain-napi/src/families/journal.rs`
- `rust/crates/gbrain-napi/src/families/leases.rs`
- `rust/crates/gbrain-napi/src/families/managed_sync_store.rs`
- `rust/crates/gbrain-napi/src/families/mod.rs`
- `rust/crates/gbrain-napi/src/families/page_body.rs`
- `rust/crates/gbrain-napi/src/families/publication_journal.rs`
- `rust/crates/gbrain-napi/src/families/refresh_store.rs`
- `rust/crates/gbrain-napi/src/families/replica_acks.rs`
- `rust/crates/gbrain-napi/src/families/served_position.rs`
- `rust/crates/gbrain-napi/src/families/transactions.rs`
- `rust/crates/gbrain-napi/src/lib.rs`
- `rust/crates/gbrain-napi/src/pool.rs`
- `rust/crates/gbrain-napi/src/store_binding.rs`
- `rust/smoke/addon.ts`
- `rust/smoke/cases.ts`

</details>

<details><summary>R3: 27 files</summary>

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
- `rust/crates/gbrain-store/tests/managed_sync_store.rs`
- `rust/crates/gbrain-store/tests/multi_writer_log.rs`
- `rust/crates/gbrain-store/tests/multi_writer_props.rs`
- `rust/crates/gbrain-store/tests/multi_writer_sim.rs`
- `rust/crates/gbrain-store/tests/replica_ack.rs`
- `rust/crates/gbrain-store/tests/takeover.rs`
- `rust/docs/store/commit-log.md`
- `rust/docs/store/eval-harness-reads.md`
- `rust/docs/store/file-claims.md`
- `rust/docs/store/format.md`
- `rust/docs/store/jobs.md`
- `rust/docs/store/journal.md`
- `rust/docs/store/managed-mode.md`
- `rust/docs/store/persistence.md`
- `rust/docs/store/transactions.md`

</details>

<details><summary>L0: 91 files</summary>

- `src/commands/doctor/checks/owner-host-stale.ts`
- `src/commands/doctor/checks/parked-effects.ts`
- `src/commands/doctor/wave-checks.ts`
- `src/commands/embed.ts`
- `src/commands/engine-shadow.ts`
- `src/commands/serve-http-registration.ts`
- `src/commands/sources-git-gap.ts`
- `src/core/access/policy-migrate.ts`
- `src/core/belief/backfill.ts`
- `src/core/cli-socket/identity.ts`
- `src/core/company-brain/runtime.ts`
- `src/core/cycle/bookkeeping-gc.ts`
- `src/core/eligibility/scan.ts`
- `src/core/engine-sql/doctor-persistence.ts`
- `src/core/engine-sql/facts.ts`
- `src/core/engine-sql/file-claims.ts`
- `src/core/engine-sql/git-durability.ts`
- `src/core/engine-sql/lease-token.ts`
- `src/core/engine-sql/sync-status-reads.ts`
- `src/core/engine-sql/topology-store.ts`
- `src/core/engine-swap/failback-read.ts`
- `src/core/engine-swap/refusals.ts`
- `src/core/facts/proposal-supersede.ts`
- `src/core/feedback/answer-id.ts`
- `src/core/git/redact-finish.ts`
- `src/core/lost-commit-file.ts`
- `src/core/member-claim.ts`
- `src/core/mentions/pass.ts`
- `src/core/ops/loops.ts`
- `src/core/ops/request-tools.ts`
- `src/core/page-body/rechunk.ts`
- `src/core/page-state/guards.ts`
- `src/core/persistence/checkpoint-validation-sql.ts`
- `src/core/persistence/connector-checkpoint-migration.ts`
- `src/core/persistence/connector-kind-stop.ts`
- `src/core/persistence/effect-retry.ts`
- `src/core/persistence/embedding-noop-settle.ts`
- `src/core/persistence/git-diagnostic.ts`
- `src/core/persistence/git-durability-administration.ts`
- `src/core/persistence/owner-activity.ts`
- `src/core/persistence/rows-behind.ts`
- `src/core/persistence/supersession-sql.ts`
- `src/core/persistence/sync-pass-confirm.ts`
- `src/core/persistence/sync-status-sql.ts`
- `src/core/persistence/topology-stop.ts`
- `src/core/repair/keep-db-policy.ts`
- `src/core/repair/secret-spans.ts`
- `src/core/rust-engine/brain-multiuser.ts`
- `src/core/rust-engine/multiuser-switch.ts`
- `src/core/rust-engine/owner-ipc/codec.ts`
- `src/core/rust-engine/owner-ipc/forwarded-names.ts`
- `src/core/rust-engine/owner-ipc/frame-access.ts`
- `src/core/rust-engine/owner-ipc/protocol.ts`
- `src/core/rust-engine/owner-ipc/routes.ts`
- `src/core/rust-engine/owner-ipc/typed-member-classes.ts`
- `src/core/rust-engine/served/client-files.ts`
- `src/core/rust-engine/served/follower-frames.ts`
- `src/core/rust-engine/served/framing.ts`
- `src/core/rust-engine/served/remote-claim.ts`
- `src/core/rust-engine/served/remote-scan-guard.ts`
- `src/core/rust-engine/served/requests.ts`
- `src/core/rust-engine/served/store-returning.ts`
- `src/core/rust-engine/store-capabilities.ts`
- `src/core/rust-engine/store-members/common.ts`
- `src/core/rust-engine/store-members/doctor-persistence.ts`
- `src/core/rust-engine/store-members/effect-worker.ts`
- `src/core/rust-engine/store-members/git-durability.ts`
- `src/core/rust-engine/store-members/managed-hold.ts`
- `src/core/rust-engine/store-members/owner-scans.ts`
- `src/core/rust-engine/store-members/pages.ts`
- `src/core/rust-engine/store-members/topology-store.ts`
- `src/core/rust-engine/store-members/writer-status.ts`
- `src/core/search/exact-scan.ts`
- `src/core/secret-store/store.ts`
- `src/core/trust/page-handlers.ts`
- `src/core/write-gate-recheck.ts`
- `src/mcp/session-dispatch.ts`
- `src/shadow/evidence-epoch.ts`
- `src/shadow/store-identity.ts`
- `src/shadow/write-map.ts`
- `test/engine-parity/doctor-persistence.test.ts`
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

<details><summary>L1: 43 files</summary>

- `src/core/engine-sql/cycle-locks.ts`
- `src/core/engine-sql/embedding-install.ts`
- `src/core/engine-sql/git-effects.ts`
- `src/core/engine-sql/group-publish-store.ts`
- `src/core/engine-sql/jobs-wake.ts`
- `src/core/engine-sql/jobs.ts`
- `src/core/engine-sql/notifier.ts`
- `src/core/engine-sql/persistence-claims.ts`
- `src/core/engine-sql/persistence-effect-worker.ts`
- `src/core/engine-sql/persistence-housekeeping.ts`
- `src/core/engine-sql/publication-journal.ts`
- `src/core/engine-sql/refresh-store.ts`
- `src/core/engine-sql/segmented-writes.ts`
- `src/core/feedback/record.ts`
- `src/core/minions/types.ts`
- `src/core/ops/takes.ts`
- `src/core/persistence/effect-git.ts`
- `src/core/persistence/effect-settle.ts`
- `src/core/persistence/fenced-members.ts`
- `src/core/persistence/git-commit-holds.ts`
- `src/core/persistence/git-conversion.ts`
- `src/core/persistence/git-push-holds.ts`
- `src/core/persistence/sync-run-sql.ts`
- `src/core/persistence/topology-recovery.ts`
- `src/core/rust-engine/owner-ipc/held-row.ts`
- `src/core/rust-engine/served/follower-apply.ts`
- `src/core/rust-engine/served/positions.ts`
- `src/core/rust-engine/served/read-position.ts`
- `src/core/rust-engine/served/remote-whole-ops.ts`
- `src/core/rust-engine/served/retrieval-event-policy.ts`
- `src/core/rust-engine/store-members/file-claims.ts`
- `src/core/rust-engine/store-members/git-effects.ts`
- `src/core/rust-engine/store-members/housekeeping.ts`
- `src/core/rust-engine/store-members/jobs-queue.ts`
- `src/core/rust-engine/store-members/jobs-wake.ts`
- `src/core/rust-engine/store-members/jobs.ts`
- `src/core/rust-engine/store-members/notifier.ts`
- `src/core/rust-engine/store-members/publication-journal.ts`
- `src/core/rust-engine/store-members/sync-status-reads.ts`
- `src/core/verbs.ts`
- `test/engine-parity/rust-served-set.tsv`
- `test/rust-served-diverged-tail.test.ts`
- `test/rust-served-remote-whole-ops.test.ts`

</details>

<details><summary>L2: 60 files</summary>

- `src/core/commit-notifier.ts`
- `src/core/feedback/rate.ts`
- `src/core/rust-engine/served/remote-member-policy.ts`
- `src/core/rust-engine/store-members/embedding-install.ts`
- `src/core/rust-engine/store-members/group-publish-store.ts`
- `src/core/rust-engine/store-members/persistence.ts`
- `src/core/rust-engine/store-members/refresh-store.ts`
- `src/core/rust-engine/store-members/segmented-writes.ts`
- `test/consent.test.ts`
- `test/doctor-topology-recovery-stopped.test.ts`
- `test/e2e/git-root-ahead-unknown-postgres.test.ts`
- `test/e2e/persistence-request-indexes-postgres.test.ts`
- `test/e2e/shadow-managed-gate.test.ts`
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
- `test/helpers/shadow-write-compare-scenarios.ts`
- `test/hybrid-arm-rethrow.test.ts`
- `test/loops-remote-scope-notice-7286.test.ts`
- `test/loops-source-read-failure-8452.test.ts`
- `test/multi-writer-c18-claims.test.ts`
- `test/multi-writer-cases.test.ts`
- `test/persistence-sync-checkpoint-validation.test.ts`
- `test/persistence-test-seams.test.ts`
- `test/persistence-topology-recovery.test.ts`
- `test/persistence-topology-stop-consumer.test.ts`
- `test/persistence-true-up-sites.test.ts`
- `test/postgres-unit-arms.txt`
- `test/provenance-drift-7891.test.ts`
- `test/rust-engine-lock-owner.serial.test.ts`
- `test/rust-owner-ipc-remote-mark-tools.test.ts`
- `test/rust-owner-ipc-remote.test.ts`
- `test/rust-private-reads-policy.test.ts`
- `test/rust-raw-sql-inventory.test.ts`
- `test/rust-remote-dispatch-refusal.test.ts`
- `test/rust-served-cli.test.ts`
- `test/rust-served-member-lists.test.ts`
- `test/rust-stop-pins/l3-served-denies.tsv`
- `test/rust-stop-pins/l3-served-doctor.tsv`
- `test/search-exact.test.ts`
- `test/shadow-evidence.test.ts`
- `test/url-source-origin.test.ts`

</details>

<details><summary>L3: 256 files</summary>

- `src/commands/auth-rust-server-owner.ts`
- `src/commands/auth.ts`
- `src/commands/engine-swap.ts`
- `src/commands/serve-http-mcp.ts`
- `src/commands/serve-http.ts`
- `src/commands/serve.ts`
- `src/commands/sync/operator.ts`
- `src/core/access/policy.ts`
- `src/core/agent-markers.ts`
- `src/core/agent-output.ts`
- `src/core/belief/projection-point.ts`
- `src/core/belief/purge-mirror.ts`
- `src/core/config.ts`
- `src/core/connectors/item-holds-store.ts`
- `src/core/consent.ts`
- `src/core/cycle/extract-takes.ts`
- `src/core/cycle/phantom-redirect.ts`
- `src/core/db-lock.ts`
- `src/core/engine-capabilities.ts`
- `src/core/engine-construct.ts`
- `src/core/engine-members/commit-log.ts`
- `src/core/engine-members/facts-statements.ts`
- `src/core/engine-members/jobs.ts`
- `src/core/engine-members/persistence.ts`
- `src/core/engine-members/read-statements.ts`
- `src/core/engine-members/segmented-writes.ts`
- `src/core/engine-sql/cli-reads-import.ts`
- `src/core/engine-sql/managed-connector-statements.ts`
- `src/core/engine-sql/managed-sync-store.ts`
- `src/core/engine-sql/persistence-journal.ts`
- `src/core/engine-swap/destination.ts`
- `src/core/engine-swap/plan.ts`
- `src/core/engine-swap/probe-token.ts`
- `src/core/engine-swap/readiness.ts`
- `src/core/engine-swap/record.ts`
- `src/core/engine-swap/route.ts`
- `src/core/engine-swap/run.ts`
- `src/core/engine-swap/served-probe.ts`
- `src/core/engine.ts`
- `src/core/error-registry.ts`
- `src/core/facts/backstop.ts`
- `src/core/facts/fence-write.ts`
- `src/core/facts/forget.ts`
- `src/core/facts/unfenced-facts.ts`
- `src/core/github-source.ts`
- `src/core/guests/admission.ts`
- `src/core/minions/claim-fences.ts`
- `src/core/minions/queue.ts`
- `src/core/minions/watchdog-attribution.ts`
- `src/core/minions/worker-fence.ts`
- `src/core/minions/worker.ts`
- `src/core/notifier/store.ts`
- `src/core/operation-load.ts`
- `src/core/page-body/projection.ts`
- `src/core/page-body/segmented-embedding.ts`
- `src/core/page-embedding-lease.ts`
- `src/core/page-state/projections.ts`
- `src/core/persistence/activation.ts`
- `src/core/persistence/authority.ts`
- `src/core/persistence/bounded-reads.ts`
- `src/core/persistence/concept-rebuild.ts`
- `src/core/persistence/config-snapshot.ts`
- `src/core/persistence/connector-state.ts`
- `src/core/persistence/connector-sync.ts`
- `src/core/persistence/consumer-election.ts`
- `src/core/persistence/consumer-heartbeat.ts`
- `src/core/persistence/consumer.ts`
- `src/core/persistence/context.ts`
- `src/core/persistence/coordinator.ts`
- `src/core/persistence/deactivation.ts`
- `src/core/persistence/effect-facts.ts`
- `src/core/persistence/effect-journal.ts`
- `src/core/persistence/effect-links.ts`
- `src/core/persistence/effect-model.ts`
- `src/core/persistence/effects.ts`
- `src/core/persistence/file-claims.ts`
- `src/core/persistence/git-door.ts`
- `src/core/persistence/group-publish.ts`
- `src/core/persistence/head-blocker.ts`
- `src/core/persistence/host-fence.ts`
- `src/core/persistence/host-registration.ts`
- `src/core/persistence/housekeeping-turn.ts`
- `src/core/persistence/import-deferral.ts`
- `src/core/persistence/import-mutations.ts`
- `src/core/persistence/import-prepare.ts`
- `src/core/persistence/journal.ts`
- `src/core/persistence/landing-gaps.ts`
- `src/core/persistence/managed-lock.ts`
- `src/core/persistence/managed-operations.ts`
- `src/core/persistence/managed-registration.ts`
- `src/core/persistence/mirror-read-only.ts`
- `src/core/persistence/noop-kernel.ts`
- `src/core/persistence/ownership.ts`
- `src/core/persistence/page-mutations.ts`
- `src/core/persistence/page-prepare.ts`
- `src/core/persistence/pending-import.ts`
- `src/core/persistence/physical-root.ts`
- `src/core/persistence/pre-activation-release.ts`
- `src/core/persistence/purge-path-members.ts`
- `src/core/persistence/refresh-barrier.ts`
- `src/core/persistence/refresh-run.ts`
- `src/core/persistence/service.ts`
- `src/core/persistence/skill-activation.ts`
- `src/core/persistence/soak-counters.ts`
- `src/core/persistence/sync-cursor-key.ts`
- `src/core/persistence/sync-delete-tombstones.ts`
- `src/core/persistence/sync-discovery.ts`
- `src/core/persistence/sync-drain.ts`
- `src/core/persistence/sync-dry-run-writer.ts`
- `src/core/persistence/sync-failures.ts`
- `src/core/persistence/sync-freshness.ts`
- `src/core/persistence/sync-ghosts.ts`
- `src/core/persistence/sync-group.ts`
- `src/core/persistence/sync-held-deletions.ts`
- `src/core/persistence/sync-holds.ts`
- `src/core/persistence/sync-idle-skips.ts`
- `src/core/persistence/sync-lanes.ts`
- `src/core/persistence/sync-lease.ts`
- `src/core/persistence/sync-markers.ts`
- `src/core/persistence/sync-origin.ts`
- `src/core/persistence/sync-page-fault.ts`
- `src/core/persistence/sync-pass-apply.ts`
- `src/core/persistence/sync-pass-batch.ts`
- `src/core/persistence/sync-pass-carried.ts`
- `src/core/persistence/sync-pass-episode.ts`
- `src/core/persistence/sync-pass-fold.ts`
- `src/core/persistence/sync-pass-readers.ts`
- `src/core/persistence/sync-pass-run.ts`
- `src/core/persistence/sync-pass-status.ts`
- `src/core/persistence/sync-pass.ts`
- `src/core/persistence/sync-prepare.ts`
- `src/core/persistence/sync-prescreen.ts`
- `src/core/persistence/sync-run.ts`
- `src/core/persistence/sync-screen.ts`
- `src/core/persistence/sync-slices.ts`
- `src/core/persistence/sync-slug-mode.ts`
- `src/core/persistence/sync-status.ts`
- `src/core/persistence/sync-stop-class.ts`
- `src/core/persistence/sync-streamed.ts`
- `src/core/persistence/sync-tail-record.ts`
- `src/core/persistence/sync-tail.ts`
- `src/core/persistence/sync-waivers.ts`
- `src/core/persistence/sync-window.ts`
- `src/core/persistence/terminal-classify.ts`
- `src/core/persistence/topology-clone.ts`
- `src/core/persistence/topology-locks.ts`
- `src/core/persistence/transient-retry.ts`
- `src/core/persistence/unbound-source.ts`
- `src/core/persistence/worktree-refresh.ts`
- `src/core/pglite-engine.ts`
- `src/core/postgres-engine.ts`
- `src/core/repair/label-write.ts`
- `src/core/rust-engine.ts`
- `src/core/rust-engine/access-self-check.ts`
- `src/core/rust-engine/fence-dispatch.ts`
- `src/core/rust-engine/members/ledgers.ts`
- `src/core/rust-engine/members/pages.ts`
- `src/core/rust-engine/members/persistence.ts`
- `src/core/rust-engine/optimistic-transaction.ts`
- `src/core/rust-engine/owner-ipc/client.ts`
- `src/core/rust-engine/owner-ipc/owner-ops.ts`
- `src/core/rust-engine/owner-ipc/remote-check.ts`
- `src/core/rust-engine/owner-ipc/server.ts`
- `src/core/rust-engine/owner-ipc/whole-op.ts`
- `src/core/rust-engine/principal-session.ts`
- `src/core/rust-engine/served/auth.ts`
- `src/core/rust-engine/served/client.ts`
- `src/core/rust-engine/served/engine.ts`
- `src/core/rust-engine/served/errors.ts`
- `src/core/rust-engine/served/follower-serve.ts`
- `src/core/rust-engine/served/http-session.ts`
- `src/core/rust-engine/served/listener.ts`
- `src/core/rust-engine/served/owner-token.ts`
- `src/core/rust-engine/served/replica-gate.ts`
- `src/core/rust-engine/served/serve-listen.ts`
- `src/core/rust-engine/served/session-calls.ts`
- `src/core/rust-engine/served/session-replica.ts`
- `src/core/rust-engine/served/session.ts`
- `src/core/rust-engine/store-errors.ts`
- `src/core/rust-engine/store-members/access-policies.ts`
- `src/core/rust-engine/store-members/access-setup.ts`
- `src/core/rust-engine/store-members/belief-ledger.ts`
- `src/core/rust-engine/store-members/belief-purge-ledger.ts`
- `src/core/rust-engine/store-members/brief-reads.ts`
- `src/core/rust-engine/store-members/cli-reads-import.ts`
- `src/core/rust-engine/store-members/cli-sources.ts`
- `src/core/rust-engine/store-members/commit-log.ts`
- `src/core/rust-engine/store-members/concept-rebuild.ts`
- `src/core/rust-engine/store-members/dream-cycle.ts`
- `src/core/rust-engine/store-members/enforced-member-policy.ts`
- `src/core/rust-engine/store-members/entity-identities.ts`
- `src/core/rust-engine/store-members/fact-pool.ts`
- `src/core/rust-engine/store-members/fact-visibility.ts`
- `src/core/rust-engine/store-members/facts-cycle.ts`
- `src/core/rust-engine/store-members/facts-held.ts`
- `src/core/rust-engine/store-members/facts-purge.ts`
- `src/core/rust-engine/store-members/facts-rest.ts`
- `src/core/rust-engine/store-members/facts-trust.ts`
- `src/core/rust-engine/store-members/facts.ts`
- `src/core/rust-engine/store-members/git-gap-census.ts`
- `src/core/rust-engine/store-members/index.ts`
- `src/core/rust-engine/store-members/leases.ts`
- `src/core/rust-engine/store-members/link-temporal.ts`
- `src/core/rust-engine/store-members/list-reads.ts`
- `src/core/rust-engine/store-members/managed-sync-store.ts`
- `src/core/rust-engine/store-members/memory-mutation-reads.ts`
- `src/core/rust-engine/store-members/ontology.ts`
- `src/core/rust-engine/store-members/page-mutation-reads.ts`
- `src/core/rust-engine/store-members/page-visibility.ts`
- `src/core/rust-engine/store-members/private-provenance.ts`
- `src/core/rust-engine/store-members/projection-rebuild.ts`
- `src/core/rust-engine/store-members/remote-floor.ts`
- `src/core/rust-engine/store-members/remote-links.ts`
- `src/core/rust-engine/store-members/repair-page-scans.ts`
- `src/core/rust-engine/store-members/repair-plan-scans.ts`
- `src/core/rust-engine/store-members/transactions.ts`
- `src/core/rust-engine/store-members/trust-fence.ts`
- `src/core/rust-engine/store-members/trust-tier-reads.ts`
- `src/core/rust-engine/store-members/write-attribution.ts`
- `src/core/rust-engine/store.ts`
- `src/core/search/private-visibility.ts`
- `src/core/shared-skills/publication.ts`
- `src/core/shared-skills/rust-publication.ts`
- `src/core/shell-quote.ts`
- `src/core/statement-deadline.ts`
- `src/core/sync-anchor.ts`
- `src/core/timeline-extract.ts`
- `src/core/trust/channel.ts`
- `src/core/types.ts`
- `src/core/wakeshift/drain.ts`
- `src/mcp/dispatch.ts`
- `src/mcp/engine-access-refusal.ts`
- `src/mcp/http-transport.ts`
- `test/agent-output.test.ts`
- `test/e2e/persistence-claim-committed-probe-7649-postgres.test.ts`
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
- `test/helpers/rust-host-fence.ts`
- `test/helpers/rust-managed-multiuser.ts`
- `test/helpers/rust-owner-child.ts`
- `test/helpers/rust-owner-handoff-child.ts`
- `test/persistence-claim-members.test.ts`
- `test/persistence-journal-statements.test.ts`
- `test/rust-owner-ipc.test.ts`
- `test/rust-served-a1-lock.test.ts`
- `test/rust-served-owner-expiry.test.ts`
- `test/rust-served-replica-gate.test.ts`
- `test/typed-preparation-reads-sweep.test.ts`

</details>

<details><summary>T1: 64 files</summary>

- `test/engine-parity/access-tokens.test.ts`
- `test/engine-parity/checkpoint-validation.test.ts`
- `test/engine-parity/cli-reads-import.test.ts`
- `test/engine-parity/collate-doctor-persistence.test.ts`
- `test/engine-parity/connector-kind-refusals.test.ts`
- `test/engine-parity/connector-retry-rerun.test.ts`
- `test/engine-parity/connector-statements-on-rust.test.ts`
- `test/engine-parity/coverage.test.ts`
- `test/engine-parity/cycle-txn-rerun.test.ts`
- `test/engine-parity/database-only-page-checks.test.ts`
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
- `test/engine-parity/managed-refresh-on-rust.test.ts`
- `test/engine-parity/managed-sync-on-rust.test.ts`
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
- `test/engine-parity/read-shared-sources.test.ts`
- `test/engine-parity/remote-access-matrix.test.ts`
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
- `test/engine-parity/topology-named-stop.test.ts`
- `test/engine-parity/worktree-terms.test.ts`
- `test/helpers/git-smart-http.ts`

</details>

<details><summary>T2: 83 files</summary>

- `scripts/ci-rust-multiuser-selfcheck.sh`
- `test/cli-socket.test.ts`
- `test/doctor-catalog-probes.test.ts`
- `test/effect-git-secret-gate.test.ts`
- `test/engine-swap-multi-host.test.ts`
- `test/engine-swap-served-probe.test.ts`
- `test/engine-swap-two-host-pg.serial.test.ts`
- `test/engine-swap-two-host.test.ts`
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
- `test/persistence-refresh-writer-rust.test.ts`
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
- `test/rust-owner-failover.test.ts`
- `test/rust-owner-handoff.serial.test.ts`
- `test/rust-owner-ipc-frames.test.ts`
- `test/rust-owner-ipc-limits.test.ts`
- `test/rust-owner-ipc-orphans.test.ts`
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

<details><summary>X: 23 files</summary>

- `llms-full.txt`
- `scripts/core-world-reads-baseline.tsv`
- `scripts/engine-kind-branches-baseline.tsv`
- `scripts/engine-raw-sql-baseline.tsv`
- `scripts/module-size-limits.tsv`
- `scripts/serial-files.tsv`
- `scripts/silent-read-catches-baseline.tsv`
- `scripts/structural-suites.tsv`
- `src/core/cli-flag-registry.generated.ts`
- `test/engine-parity/rust-managed-tally.tsv`
- `test/engine-parity/rust-tally.tsv`
- `test/fixtures/access-derivation-coverage/bad.ts`
- `test/fixtures/fold-hook-noop-6712.json`
- `test/fixtures/goldens/exports/error-codes.json`
- `test/fixtures/goldens/exports/runtime.json`
- `test/fixtures/goldens/exports/types.json`
- `test/fixtures/goldens/rls-scope-inventory.json`
- `test/managed-lock-callers.test.ts`
- `test/rust-access-derivation-coverage.test.ts`
- `test/rust-follower-napi.test.ts`
- `test/rust-owner-clients.test.ts`
- `test/rust-stop-pins/remote-access.tsv`
- `test/scripts/run-rust-served-set.test.ts`

</details>

<details><summary>D: 53 files</summary>

- `.github/workflows/rust-engine.yml`
- `.github/workflows/rust-multiuser-selfcheck.yml`
- `TODOS.md`
- `behavior-changes.d/agent_text_bidi_controls_escaped.md`
- `behavior-changes.d/agent_text_bidi_marks_escaped.md`
- `behavior-changes.d/agent_text_controls_and_whole_commands.md`
- `behavior-changes.d/managed_git_commit_holds.md`
- `behavior-changes.d/managed_git_exact_fix_commands.md`
- `behavior-changes.d/managed_git_pruned_upstream_pushes.md`
- `changelog.d/checkpoint-receipt-order.md`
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
- `docs/architecture/key-files/commands-3-continued.md`
- `docs/architecture/key-files/commands-3.md`
- `docs/architecture/key-files/core-persistence-continued.md`
- `docs/architecture/key-files/core-persistence-git.md`
- `docs/architecture/key-files/core-persistence-request-indexes.md`
- `docs/architecture/key-files/core-persistence.md`
- `docs/architecture/key-files/core-services-1.md`
- `docs/architecture/key-files/core-services-2.md`
- `docs/architecture/key-files/core-utilities-2.md`
- `docs/architecture/key-files/engines-2-more-continued.md`
- `docs/architecture/key-files/engines-2-more.md`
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
- `scripts/run-rust-served-set.sh`

</details>
