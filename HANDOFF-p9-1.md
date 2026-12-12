# HANDOFF p9-1: Rust engine part 9 (session ed1c86a1)

TL;DR: Part 9 is not READY. The branch is at a clean boundary. Gates show only the 3 verify reds that 7b owns, and the 9.4 test sweep is green after the drops. The owed items are listed below.

We learned that the 9.4 port carried many tests, docs and changelog notes written for the donor base, and they fail without the part 8 base. You should merge the next relayed part 8 checkpoint first, then re-port the dropped and reverted files (re-run `port-list.py`).

Reason for handoff: ruling H (4 compactions reached).

## Refs

| Ref | SHA |
|---|---|
| `vorflux/part9` (pushed) | `bfb1bcb72e` |
| 9.4 port commit | `0cd6877850` |
| must-fix 4 pin | `d940e72a35` |
| part 8 merge in part 9 | `7cc09f1efa` (merges part 8 `277a485413`) |
| `origin/vorflux/part8` now | `2ec10be9e7`. It moved after `277a485413`. Ember did not relay it as a checkpoint, so it is NOT merged (ruling G). |
| `origin/vorflux/part7b` | `a8594f470d` |
| `origin/master` | `b1ec662196` |
| donor | `origin/vorflux/part9-backup-0f9a2f55e2` (base `origin/vorflux/part8-backup-914f9cfd1b`) |

`bun scripts/check-master-preserved.ts --no-fetch --head bfb1bcb72e` = 0 (`master-preserved: PASS (0/7 ...)`).

## What `bfb1bcb72e` did (on top of the 9.4 port `0cd6877850`)

- Dropped 15 tests that are new in 9.4 and red on the Rust arm, plus their 8 rows in `test/postgres-unit-arms.txt` (the 9 other new rows pass and stay). One of the 15 is `test/rust-init-db-only.serial.test.ts`: it needs the database-only `--rust` init in `src/commands/init.ts`, which part 8 owns.
- Restored the `d940e72a35` version of 21 tests whose 9.4 edits need reverted or part 8 members. 20 pass on the Rust arm (`evidence/sw3-summary.tsv`). `test/scripts/sql-move-check.test.ts` stays red with 4 fails (code-traversal-cache origin). The same 4 fails show on part 8 `277a485413` (`evidence/sql-move-check-on-part8.log`), so the red is inherited from part 8. 7b `a8594f470d` is green.
- Restored to `d940e72a35`: `docs/ci-guards.md`, `docs/guides/troubleshooting.md`, `docs/reference/engines-internals.md`, `docs/ci-event-parity.md`, `scripts/guards-manifest.tsv`, `scripts/engine-kind-branches-baseline.tsv`, `scripts/function-size-baseline.tsv`, `.gstack/pregate.json`, `scripts/sharding.ts`, and the current-state design docs `internal/docs/designs/RUST_ENGINE.md`, `rust-engine/{multi-user-server.md,status.md,status-inputs.json}`. They named base-only files, checks or `write_protocol` 3 (HEAD has `WRITE_PROTOCOL = 2`).
- `scripts/run-verify-parallel.sh`: removed the `check:rust-raw-reads` registration (the script is base-only). Kept the donor's typecheck timeout change.
- Changelog: dropped 9 fragments whose fixes are absent and narrowed 13 to what the code does. The audit table with file:line evidence is `data/frag-audit-94.md`.
- Regenerated `llms-full.txt`, `test/engine-parity/coverage.tsv` and `scripts/structural-suites.tsv` through `postmerge.sh`.

Every drop and revert has one row in `data/dropped94.tsv` (50 rows) with what it waits on. `data/reverted94.txt` (80 rows) lists the src files the shrink step reverted. `evidence/part9-dropped-donor-tests.txt` lists the 36 tests dropped earlier.

## Gate results on `bfb1bcb72e` (worktree state equal to the commit)

| Gate | rc |
|---|---|
| postmerge (prune, regen:all, coverage, goldens, sqltext, plugin, orphan, raw-sql, body-readers, silent-reads, store-boundaries, guard tests, check:regen-all, typecheck) | all 0 (`evidence/pm3-postmerge.tsv`) |
| master-preserved, module-size, function-size, raw-sql-ratchet, rust-ci-evidence, store-boundary, store-boundary-tests, postgres-lanes | 0 |
| verify | 1: 3/112 fail, only the 7b-owned `check:test-isolation`, `check:newlines`, `check:engine-sql-brands` (`evidence/g3-verify-reds.txt`) |

Rust-arm sweeps (addon `/var/tmp/p9/addon-part9.node`, `GBRAIN_TEST_RUST_ARM=1`, Postgres db `gbrain_test_sw2`):
- sw2: 75 test files changed in 9.4 (74 ran; `rust-init-db-only` was already deleted). 35 red (`evidence/sw2-summary.tsv`). 39 green.
- sw3: the 21 restored files. 20 green, 1 inherited red (above).
- sw4: the 19 tests that read the reverted design docs. All green.
- The 15 dropped files are gone. No other 9.4 file changed since sw2, so the 39 green files were not re-run.

Not run this round: `cargo fmt`, `clippy` and cargo tests. No `rust/` file changed since the last green Rust build. Byte-identical PGLite/Postgres/Rust output was not re-checked for this commit.

## Owed before READY

1. Merge the next part 8 checkpoint that Ember relays (part 8 head is now `2ec10be9e7`, not relayed). Then re-run `scripts/port-list.py` and `scripts/applied.py`. Many files in `data/dropped94.tsv`, `data/reverted94.txt` and the 36 earlier dropped tests become portable after that merge.
2. 9.1-9.3 audit: `data/applied913.txt` classifies the 209-file cut list as 71 applied, 29 differs-new, 59 missing, 43 pending-clean, 7 pending-conflict. The non-applied files look consistent with deliberate decisions (`3d8366da20` write bar dropped, `f02e71b867` engine-swap moved, `f03e16e111` / `77df693cc4` tests dropped). This is NOT fully audited.
3. A1 revert-red proofs still owed: slot-ends `a1a1dd0852`, belief purge `daa3d33ceb`, init --rust `cd319d85db` (part 8 commit), doctor callers `ab4ec24395`, collation audit `30d9b8e8fd` and `33fccf83d3`.
4. Export goldens: regenerate and diff against the 48-entry list. Not done.
5. Census: `internal/docs/research/rust-census.{md,json}` is the donor's census, pinned to other SHAs. Regenerate on this tree with `bun scripts/rust-census/census.ts` (optional `GBRAIN_CENSUS_PG_URL`). Not done.
6. B1 line measurement: owed until the parts below part 9 land on master. Interim numbers, part 9 against part 8 `277a485413`: source (`src` + `rust/crates/**/*.rs`) 105 files, +4626 / -422; tests 110 files, +7420 / -295; whole diff 308 files, +47688 / -1178 (most of that is the `internal/docs/research` snapshots, about +32k). These are not B1 numbers.
7. `cargo fmt`, `clippy`, the affected cargo tests, and the byte-identity check on the final commit.

## Must-fix status

- 4 (doctor people-promotions): DONE. Pin test `test/engine-parity/people-promotions-doctor-served.test.ts` at `d940e72a35`. Red evidence: `evidence/mf4-red-m1.log`, `evidence/mf4-red-m2.log`. Green: `evidence/mf4-green.log`.
- 1, 2, 3, 5, 6, 7: part 8 owns them.

## Known reds and notes

- 7b owns 3 verify reds (above). Do not fix them and do not edit the check scripts.
- Inherited reds: shadow-off-cost; engine-swap-cli `take_horizons` from 7b `6851e9a28c`; sql-move-check (part 8).
- engine-swap-kill needs no `DATABASE_URL`. Run serial files without it.
- Doctor on a Rust brain falls back to filesystem-only on this base.
- Order: part 8 sibling candidate order is byte order (`slug COLLATE "C"`). Tie-only order differences are named the same way (ruling K).
- `init-env-detection` 9.4 edit expected the ci-red-2 near-miss fix in `findEnvKeyTypos`, which is absent. Sandbox keys such as `EXA_API_KEY` also trigger it. The old version passes.
- Kept on purpose: `docs/designs/RUST_REFLEX_READS.md` (design note, nothing built), `CLI_REFERENCE.md` and `public-surface.json` (`engine.swap.managed`), `INSTALL_FOR_AGENTS.md`, the `third-party` NOTICE files, and the `internal/docs/research` dated snapshots.

## Machine state

- Worktree `/code/garrytan/gbrain-part9` on `vorflux/part9` = `bfb1bcb72e`, clean.
- Postgres container `pg5441` (port 5441), databases `gbrain_test`, `gbrain_test_mf4`, `gbrain_test_sw2`.
- Addon `/var/tmp/p9/addon-part9.node`. The cargo target dir was cleaned.
- Scratch worktrees `/var/tmp/p9/wt-p8` and `/var/tmp/p9/wt-p7b` were removed. Recreate them with `git worktree add --detach` when you need inherited-red checks.
- Helper scripts: `handoff-p9-1/scripts/`. Typecheck only through `flock /var/tmp/p9/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck`.
