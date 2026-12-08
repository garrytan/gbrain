# L3b handoff

Evidence for the L3b privacy-fix round on `rust-engine/mu-a1-guards-g4`. This branch is an orphan commit with evidence files only. It holds no source changes.

## Branches (exact SHAs)

- `rust-engine/mu-a1-guards-g4` (origin): `dae64a0e9d6619317e24e97ee83b365b5abe1e09`, a fast-forward from base `a1f937bfb03a0906daf9c925d00f9c00ae8862df` (23 commits).
- Local `vorflux/l3b-privacy-musts`: the same commit, with a clean worktree.
- Trunk `rust-engine/multiuser`: untouched by this round (`e652169815` at the last check). The trunk merge of dae64a0e9d is owned by another session.

Commits in a1f937bfb0..dae64a0e9d:

| Commits | Fix |
|---|---|
| a064efb2d4, b6c32ab84d | O3b, O3a |
| 041891e628 | N-MUST-2 |
| 073ce505e7 | N-SHOULD-5 |
| 883860af77 | N-SHOULD-6 |
| bb2d8da8bb | N-MUST-1 |
| acebda844b | N-SHOULD-3 |
| 6ae42004a3 | REACH pin |
| bc50c7a572 | regen |
| df96fa1ac3 | D |
| 3b613f6cfe, 770c252fc0, 5770b60f13 | MUST-6 guards |
| ad0fc7a270, 69a66334e6 | SHOULD-1 |
| e2e9dcd2ea | NOTE-1 |
| 3791019f40, 9a217cf83a | MUST-4 |
| f5cc451b48 | MUST-6 function size |
| f41b4becbc | MUST-3 |
| 0ac427aff8 | MUST-5 |
| 48461adaf2 | size limits and a stale raw-SQL row |
| dae64a0e9d | seam fix (test-only, +59/-41) |

## Seam fix (dae64a0e9d)

- Cause: 1ff2ca8dbb added an admission readers check (`assertSubmittedDefaultSourceReaders` in `submissionAuthority`) before preparation. The race seams fired on the first member or rule read, which is now that admission check. The change committed first, and the write was correctly stored stamped.
- Fix: each seam fires on the preparation read (`readCredentialMemberId` read 7, `ADMISSION_MEMBER_READS = 6`; or rule read 2). Each test keeps one admission-window pass: the change commits first and the write stores `['member:bob-example']`. The admission pass asserts 9 member reads on every arm.
- A fifth test (Postgres-only commit-check race) had the same cause. Its seam now waits for member-writer read 3.

### Fail-first counts

- Preparation recheck (`folderReadersStillHold`, page-prepare.ts:1375) removed: all 4 moved seams fail on PGLite, rust and rust-mu, and on Postgres in 2 of 2 runs. Restored: all pass.
- At 48461adaf2: all 4 tests fail on PGLite and on Postgres.
- At dae64a0e9d: all 4 pass on PGLite, Postgres (5 of 5 runs), rust and rust-mu.
- Fifth test: fails at 48461adaf2 and passes 5 of 5 at dae64a0e9d. With the recheck removed it failed in only 1 of 2 Postgres runs (named limit).
- Outputs: `seam-fail-first/ff-*.txt` (first pass), `ff2-*.txt` (final tests, recheck removed), `old-pg.txt` (48461adaf2 on Postgres).

### Skip-two 120 s timeout

"Skip two" lands on rule read 3, which is `folderReadersStillHold` inside the write's own commit transaction (page-prepare.ts:1375 to pglite-engine.ts:1474). The seam's `proposeRevision` waits for that transaction, and the transaction waits for the seam. The test deadlocks itself; source does not hang.

### Reruns at dae64a0e9d

- Both files: PGLite 43/0, Postgres 57/0 in each of 5 runs, rust 43/0, rust-mu 43/0.
- rust-served-member-token, rust-served-member-trust-floor, rust-served-member-source-config: 24 of 24 runs pass each.
- Access-guard lane (`scripts/ci-rust-multiuser-access-guards.sh`): 41 of 41 files, 0 failed, 0 missing.
- `bun run verify`: 111 pass, 0 fail, 1 skip. `bun run typecheck`: exit 0.
- CI on the pushed head: run 48018351059 (Rust CLI parity), in progress at the last check. The access self-check workflow runs only on pushes to `rust-engine/multiuser`.

## Local-only work

- No unpushed commits.
- Local branches `vorflux/l3b-m1`, `-m3`, `-m4`, `-m5`, `-m6a`, `-m6b`, `-n45`, `-n6`, `-s12` remain, each fully contained in dae64a0e9d. Their worktrees are removed.
- `n-should-4-draft-src.patch`: the N-SHOULD-4 draft (over 30 lines, so a named limit).
- `repros/`: the MUST-3, MUST-4 and MUST-5 repro scripts.
- `ship/record.md`, `ship/lanes.sh`: the /ship record (not finished) and the lane commands. The Postgres URL in `lanes.sh` points at a local throwaway test container.

## Open items

- SHOULD-2: not fixed, a named limit. The `list_skills` cursor needs a binding to both revisions (about 20 to 40 lines) and a ruling. No defect found in `to_slug`.
- Shard failures at 48461adaf2: 12. Four were the seam bug, fixed in dae64a0e9d. Eight are inherited and fail the same way at a1f: cli-cold-start-registries (E), effect-git-secret-gate, the 2 doctor golden tests, doctor-facts-trust-sql (3 tests), entity-card-perf.
- Serial failures: doctor-hot-checks-golden and persistence-statement-budget #6007 fail at both a1f and head. The serial pregate (last at bc50c7a572) is incomplete; a machine restart killed it.
- Named limits:
  - E: access-self-check.ts stays inherited.
  - N-SHOULD-4 stays a limit.
  - Unbound (W) vs ungranted (U): an unbound legacy token gets `requester_scope_required`; an unbound client's not_found carries hints; `whoami` for D matches W.
  - MUST-5: a receipt-only list still leaves out approved `memory_propose` rows; cancel and `memory_write` receipts are unchanged.
  - Seam diff +59/-41 over the 30-line guide (accepted overshoot).
  - Fifth-test fail-first is weaker (1 of 2 Postgres runs).
- Still to do: rerun the serial pregate at dae64a0e9d, finish /ship, and confirm the trunk access self-check (shard 2) is green after the trunk merge.

## Environment (previous machine)

- Worktree: `/var/tmp/l3b`. CARGO_TARGET_DIR: `/home/ubuntu/.cache/cargo-target/l3b` (one subdirectory per worktree, never under /code).
- Rust addon: `/var/tmp/l3b/rust/target/addon/gbrain_engine.linux-x64-glibc.node`.
- Postgres: Docker container `l3b-ship-pg` (pgvector pg16) on 127.0.0.1:55438, databases `gbrain_test` and `gbrain_iso_test`.
- TMPDIR: `/var/tmp/l3b-tmp`.

## Next command

```
gh run view 48018351059 --repo garrytan/gbrain --json status,conclusion
```
