# Part 7a handoff (round r153)

Throwaway branch. Never merge it. It holds logs and scripts only.

## State
- PR branch `vorflux/part7a-wip`, head `d728b0446bdeee4071bd888a85bb3947bce48efa` (pushed, fast-forward).
- Merged master: `db519b4c18767f7a13cef8d53a1fcde55992f021` (merge commit `019a51c1e0`, no conflicts, no hand resolution).
- Backup branch `vorflux/part7a-handoff` = `ab4e85cd9c` (previous start head).
- RS-02 mutant branch `vorflux/part7a-rs02-mutant` = `4684a95c39` (throwaway; `rs02-mutant.patch` here).

## Done MUST -> SHA
- Carbon r1 MUSTs 1-3, neon r1 MUSTs 1-7 -> `afd497ef49` (pre-merge fixes `1d4d07bc15`).
- CI coverage failure (postgres-unit-arms row, testBackends() harness, coverage.tsv) and the batch parity fix -> `557a5f4f74`.
- Store boundary doc import-site totals -> `d728b0446b`.

## New finding fixed in 557a5f4f74
The Rust embedding backfill batch dropped withdrawn stale candidates. Master returns them
with `not_withdrawn: false` and counts them toward the batch limit. Rust now matches.
Cargo unit test `batch_returns_a_withdrawn_candidate_flagged_and_counts_it_toward_the_limit`:
red on the old code (`cargo-eb-old.log`), green on the fix (`cargo-eb-new.log`).

## CI on d728b0446b (all green)
- Test 48584822879 (includes stress-changed-tests and cheap tier), Rust addon required 48584827290,
  Rust engine 48584823150 attempt 2 (smoke linux-x64-glibc + darwin-arm64, shadow seed PGLite + PostgreSQL,
  keyword goldens, no-Rust build, checks job 149309648970), Scale tier 48584822852,
  Rust master preservation 48584822836 / base 48584821927, Semgrep 48584827294,
  Doc deletion guard 48584822838, Fix-wave gate 48584821499, README quick start 48584966269,
  harness-check 48584822849.
- Rust engine attempt 1: the checks job hit its 25-minute job limit inside the bench cargo test
  (no failed test in the log). Rerun of failed jobs passed in 23m15s.

## RS-02 caught in CI
- https://github.com/garrytan/gbrain/actions/runs/48577562148/job/149268663820
  (`parity-part7-seeded-embedding-withdrawal failed`, both cases, Rust arm 0 equal). darwin-arm64 job 149268663927 also red.

## Open items
1. gstack /ship on `d728b0446b` (not started). gstack beea6d41 via `vorflux/install.sh`; codex-cli runner was READY.
   Read `/memory/knowledge/gstack/when-running-gstack-ship-on-vorflux.md` first. Local branch name must be `vorflux/part7a-wip`.
2. PR body Agent notes via REST PATCH (no `.pr-body.md`): MUST->SHA maps, MUST 2 / MUST 6 choices,
   mutant table with RS-02 at `embed_backfill.rs:143` and the CI link above, the /ship receipt, the batch parity note.
3. READY reply.

## Local checks on the merged head (logs here)
master-preserved PASS (`mp.log`), coverage with GBRAIN_TEST_RUST_ARM=1 11 pass (`cov.log`),
targeted 3-arm tests 96 pass (`targeted.log`), stress 1 pass (`stress.log`), regen-all fresh (`regen.log`),
typecheck rc=0 (`tc.log`), store boundaries 281 pass after the totals fix (`sb.log`).
First failure on push 1: store boundary totals (`ci-checks-fail.log`), fixed in d728b0446b.

## Rebuild on a new machine
- `bun install`; `CARGO_PROFILE_DEV_DEBUG=line-tables-only bun run rust:build`.
- `docker run -d --name gbrain-test-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=gbrain_test -p 5434:5432 --shm-size=1g pgvector/pgvector:pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f`
- Source size vs master (tests/fixtures excluded, brief's filter): about +4,416/-906; inherited 0.
