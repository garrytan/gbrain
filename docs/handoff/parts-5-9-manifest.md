# Rust engine landing: parts 5 to 9 manifest

This file is the split for the parallel part sessions. Each session cuts its PRs from it. It is generated from the trees named below; when a tree changes, regenerate it, do not hand-edit the file lists.

## 1. Refs and rules

- master: 8936f8b4b34071450d923bf095d2508aae67c42c. rust-engine/main: 6c3983265bbbfdfb6d05a411e030c2c6667ebc01.
- Gap tree: ba62d1f4fd, a clean merge of master 8936f8b4b3 into rust-engine/main (no rust/ or src/ change from the merge). "Gap" = `git diff -M 8936f8b4b3 ba62d1f4fd`: 3,760 files, +343,973 / -37,468. A1 (non-test source lines added under src/ and rust/) = 93,163.
- Every gap file is in exactly one PR below, with three named exceptions:
  1. Shared hub files (section 7, 84 files, A1 9,507): registration hubs, generated files and shared test tables. Each PR adds only the hunks that register or test its own members. They cannot be owned by one PR.
  2. rust/crates/gbrain-store/src/vectors.rs: in 8.2 (float32 score parity), and MF-1 changes it too (MF-1 is cut on master's copy, so 8.2 resolves one merge).
  3. Trunk-only files (section 7): scripts/trunk/ and its test. They stay on rust-engine/main; no master PR carries them.
- Order rule (checked by the generator, 0 violations): a file lands in the same PR as, or an earlier PR than, every gap file that imports it or names a symbol it adds to a file master already has. Rust napi exports count: a TypeScript file that calls a new napi function depends on the napi file, and the napi file on the store file it calls. Import cycles: none.
- How the split was made: the capability cut of the gap report (path keywords, 30 PRs), then each file moved to the earliest PR that imports it (136 files, A1 15,480 moved to an earlier part), then each PR split at 4,385 own A1 lines (4,900 with its share of the registration hubs, 11.74%). Result: 37 part PRs, all at or under 4,900 with the hub share.
- Cutting ahead: cut each PR as a branch on top of the branches of its direct depends-on PRs (stacked). A PR with no part dependency is cut on master. Two CI facts for stacked PRs: test.yml runs `pull_request` only into master, so a stacked PR gets no Test workflow until its base is master; rust-engine.yml runs on any `pull_request` that touches its paths. When a dependency lands (squash), merge master into the next branch (plain merge, no force-push), rerun the cheap tier, then it is ready for its slot.
- Every PR: its own tests from this list, parity tests on 3 arms in CI, `bun run verify`, `bun run typecheck`, byte-identical output, no new shadow features, about 5K source lines. Each PR that adds an addon test file adds its lane to rust-engine.yml and its weight to scripts/rust-engine-pool-weights.tsv in the same commit.
- Caveats: the cut is by file. `tsc` can still need a member from a later PR through a hub hunk (hub edges are not in the graph); then move that member's files earlier and record it here. Doc files that name a later file may fail a doc check; move the doc with the file it names.

## 2. PRs

Level = longest chain of part PRs under it (0 = needs nothing but master). Dates are the model in section 8 (best / worst landing).

| id | title | level | depends on | files | A1 (+hub) | test lines | must-fix | lands best / worst |
|---|---|---:|---|---:|---:|---:|---|---|
| 11064 | Page-twin parity test: same-millisecond write tie (test only; open, waiting for its slot) | 0 | - | 3 | 0 | 56 | - | 2026-12-05 / 2026-12-05 |
| PR-A | Backup round-trip test fix (test only) | 0 | - | 2 | 0 (0) | 11 | - | 2026-12-05 / 2026-12-05 |
| PR-B | Split the macOS Rust addon pool into two parallel cells (CI only) | 0 | - | 3 | 0 (0) | 399 | - | 2026-12-05 / 2026-12-05 |
| PR-8 | Doctor search skips purge-marked pages on every engine (nightly #8) | 0 | - | 5 | 58 (58) | 408 | - | 2026-12-05 / 2026-12-06 |
| 5.1 | Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate (1 of 2) | 0 | - | 109 | 4384 (4899) | 3073 | - | 2026-12-06 / 2026-12-08 |
| 5.2 | Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate (2 of 2) | 1 | 5.1 | 21 | 713 (797) | 0 | - | 2026-12-06 / 2026-12-09 |
| 5.3 | Rust engine page, list, chunk and segmented-write members (1 of 4) | 1 | 5.1 | 176 | 4375 (4889) | 9745 | - | 2026-12-06 / 2026-12-09 |
| 5.4 | Rust engine page, list, chunk and segmented-write members (2 of 4) | 2 | 5.3 | 64 | 665 (743) | 1 | - | 2026-12-07 / 2026-12-10 |
| 5.5 | Rust engine page, list, chunk and segmented-write members (3 of 4) | 2 | 5.3 | 33 | 4352 (4863) | 63 | - | 2026-12-07 / 2026-12-10 |
| 5.6 | Rust engine page, list, chunk and segmented-write members (4 of 4) | 3 | 5.5 | 72 | 2089 (2334) | 3025 | - | 2026-12-07 / 2026-12-11 |
| 5.7 | Rust engine access, grants, OAuth, secret store and private pages (1 of 2) | 3 | 5.5 | 164 | 3658 (4087) | 17151 | - | 2026-12-07 / 2026-12-12 |
| 5.8 | Rust engine access, grants, OAuth, secret store and private pages (2 of 2) | 4 | 5.7 | 99 | 3467 (3874) | 5170 | - | 2026-12-08 / 2026-12-13 |
| 5.9 | Rust engine chronicle ledgers, dream cycle and briefs (1 of 2) | 1 | 5.1 | 25 | 4308 (4814) | 73 | - | 2026-12-06 / 2026-12-09 |
| 5.10 | Rust engine chronicle ledgers, dream cycle and briefs (2 of 2) | 5 | 5.8, 5.9 | 100 | 1942 (2170) | 2577 | - | 2026-12-08 / 2026-12-14 |
| 6.1 | Rust engine links, mentions, backlinks and timeline reads (1 of 2) | 4 | 5.7 | 58 | 3591 (4013) | 3699 | - | 2026-12-08 / 2026-12-13 |
| 6.2 | Rust engine links, mentions, backlinks and timeline reads (2 of 2) | 5 | 6.1 | 61 | 1323 (1478) | 3341 | - | 2026-12-08 / 2026-12-14 |
| 6.3 | Rust engine job queue, telemetry, notifier and spend log (1 of 2) | 5 | 5.8, 5.9 | 82 | 4053 (4529) | 6592 | - | 2026-12-09 / 2026-12-14 |
| 6.4 | Rust engine job queue, telemetry, notifier and spend log (2 of 2) | 6 | 6.3 | 79 | 2369 (2647) | 3685 | - | 2026-12-09 / 2026-12-15 |
| 6.5 | Rust engine persistence: claims, effects, checkpoints and their callers (1 of 3) | 7 | 6.4 | 110 | 4296 (4800) | 5620 | yes | 2026-12-09 / 2026-12-16 |
| 6.6 | Rust engine persistence: claims, effects, checkpoints and their callers (2 of 3) | 8 | 6.2, 6.5 | 30 | 991 (1107) | 0 | yes | 2026-12-10 / 2026-12-17 |
| 6.7 | Rust engine persistence: claims, effects, checkpoints and their callers (3 of 3) | 8 | 6.5 | 263 | 3722 (4159) | 5504 | - | 2026-12-10 / 2026-12-18 |
| 6.8 | Rust engine doctor checks | 9 | 6.2, 6.7 | 238 | 4107 (4589) | 4924 | - | 2026-12-10 / 2026-12-19 |
| 7.1 | Rust engine facts, fences and fact embeddings (1 of 2) | 10 | 6.8 | 88 | 3224 (3602) | 10258 | - | 2026-12-11 / 2026-12-20 |
| 7.2 | Rust engine facts, fences and fact embeddings (2 of 2) | 11 | 7.1 | 100 | 3522 (3935) | 3557 | yes | 2026-12-11 / 2026-12-21 |
| 7.3 | Rust engine page, fact, belief and retention purge | 12 | 7.2 | 122 | 2170 (2425) | 10902 | - | 2026-12-12 / 2026-12-22 |
| 7.4 | Rust engine repair plans and repairs (1 of 2) | 10 | 6.8 | 51 | 914 (1021) | 5170 | - | 2026-12-11 / 2026-12-20 |
| 7.5 | Rust engine repair plans and repairs (2 of 2) | 12 | 7.2 | 103 | 1064 (1189) | 2943 | - | 2026-12-12 / 2026-12-22 |
| 7.6 | Rust engine write journal | 9 | 6.7 | 11 | 80 (89) | 539 | - | 2026-12-11 / 2026-12-19 |
| 8.1 | Rust engine derived generations and rebuilds | 13 | PR-8, 7.3 | 99 | 1788 (1998) | 4111 | - | 2026-12-12 / 2026-12-23 |
| 8.2 | Rust engine search, embeddings, slot history and eval harness | 11 | 7.1 | 159 | 1771 (1979) | 7378 | yes | 2026-12-11 / 2026-12-21 |
| 8.3 | Rust engine managed sync, sources and topology (1 of 2) | 13 | 7.5 | 169 | 2079 (2323) | 7195 | - | 2026-12-12 / 2026-12-23 |
| 8.4 | Rust engine managed sync, sources and topology (2 of 2) | 14 | 7.3, 8.2, 8.3 | 87 | 1675 (1872) | 3304 | - | 2026-12-13 / 2026-12-24 |
| 8.5 | Rust engine trust tiers, beliefs, contradictions, decide store and withdrawals | 15 | 7.4, 8.4 | 238 | 3482 (3891) | 15587 | yes | 2026-12-13 / 2026-12-25 |
| 8.6 | Rust engine takes reads and take proposals | 2 | 5.9 | 35 | 947 (1058) | 2142 | - | 2026-12-07 / 2026-12-11 |
| 8.7 | Rust engine shared skills and group publish | 16 | 7.6, 8.5 | 60 | 774 (865) | 3349 | - | 2026-12-13 / 2026-12-26 |
| 9.1 | Engine swap and shadow writes on the Rust engine (1 of 2) | 3 | 5.5, MF-1, MF-2 | 79 | 3817 (4265) | 2260 | yes | 2026-12-10 / 2026-12-13 |
| 9.2 | Engine swap and shadow writes on the Rust engine (2 of 2) | 17 | 8.6, 8.7, 9.1, MF-1, MF-2 | 50 | 491 (549) | 4487 | yes | 2026-12-14 / 2026-12-27 |
| 9.3 | Rust owner-process IPC, serve and CLI member enforcement | 12 | 8.2, 9.1 | 97 | 1024 (1144) | 8292 | - | 2026-12-12 / 2026-12-22 |
| 9.4 | Remaining Rust engine callers, the Rust census and research docs | 14 | 8.3 | 321 | 371 (415) | 4752 | - | 2026-12-13 / 2026-12-24 |
| C1-proof | Fresh `gbrain init --rust` proof test and its CI step (test and CI only) | last | the last fresh-init path PR | 1 + 3 hunks | 0 | 554 | - | after the last path PR |
| PS | Projection status read through a typed member, so Rust no longer refuses it silently | 14 | 8.1 | small | under 100 | new | - | after 8.1 |
| MF-1 | Rust vector search keeps memory bounded on a long run of equal distances | 0 | - (cut on master) | 1-2 | new work | new | is the must-fix | 2026-12-09 / 2026-12-11 |
| MF-2 | Rust page-body purge stops reading every manifest row once per purge chunk | 0 | - (cut on master) | 2-3 | new work | new | is the must-fix | 2026-12-09 / 2026-12-12 |

Totals: 37 part PRs + MF-1 + MF-2 + PR-A + PR-B + PR-8 + 11064 + C1-proof + PS = 45 PRs. A1 in part PRs: 83598.

C1-proof and PS are owned by the fresh-init session. C1-proof was taken out of 8.4 because in 8.4 its CI step would stay red on master until 8.5 and 8.7 land; no gap file imports the proof file (two test files and scripts/serial-files.tsv name it in comments or rows only). PS (src/core/page-state/projection-status.ts reads through executeRaw, which Rust refuses silently) is new work stacked on 8.1.

## 3. Must-fix and must-check items (full text)

### 3.1 MF-1: vector search memory on ties (must land before 9.1 and 9.2)

- Source: PR 10877 (part 1, merged) named deferral, outside voice 1: "When many chunks share one embedding, the Rust vector search loads every page in that tie group before it applies the result window, so a small result limit does not bound memory. Postgres sorts with a limit and does not have this cost. ... Fix: ... stores the chunk id in the vector index, with a fail-first test ... This must be fixed before any opt-in engine swap." Tracked open in internal/docs/designs/rust-engine/status.md:92.
- State today (read from the code, same on master and main; master's line numbers are 7 lower): ea51c826c3 (Intake E) already stops the page reads at the window: a tied run reads pages one at a time, only as far as the window takes them. What is still unbounded by the limit:
  - rust/crates/gbrain-store/src/vectors.rs:1123 (`window_walk`): `unresolved.extend(in_chunk_id_order(...))` takes the whole run of equal distances at once.
  - vectors.rs:1069-1090 (`in_chunk_id_order`): to order a run by chunk id it reads the chunk record of every vector in the run (`read.get(&keys::chunk(stored.id, stored.chunk_index))`, :1084), because the vector index holds (page id, chunk index), not the chunk id. A run of N tied vectors costs N chunk-record reads and N entries in memory before the first page is taken, whatever the limit.
- Failing input: one source with many chunks that share one embedding (for example 50,000 chunks with the same vector), `searchVector` with `limit: 1`. Expected: reads and memory bounded by the window (`offset + max(limit * 5, 100)`). Actual: every chunk record in the tie run is read and held.
- Fix (from the deferral): store the chunk id in the vector index (`VectorIndex.chunks`), so a run orders by id with no record reads, and take a run in window-sized slices (select the k smallest ids, not the whole run).
- Fail-first test: a Rust unit test in vectors.rs beside `the_window_takes_tied_chunks_by_chunk_id` (:2699), with a counter like `tests::note_retained`, asserting chunk-record reads and retained entries for a 10,000-vector tie with limit 1 stay under the window, red on master. Output must stay byte-identical (`bounded_scan_matches_full_scan_on_ties_nan_factors_and_offsets`, :2509, and the parity suite).
- No repro was run for this manifest; the first commit of MF-1 is the fail-first test.

### 3.2 MF-2: page-body purge memory (must land before 9.1 and 9.2)

- Source: PR 10877 named deferral, outside voice 3: "A purge on a large source reads every text record of the source, bodies included, into memory, and it does that again for each chunk it purges. Postgres reads 4096 rows from a cursor. ... Fix: lands on the Rust trunk with this part's fix commit (read from the cursor, stop early, same 4096-row and byte limits, and decode a text only when the row needs it). Two smaller reads in the same sweep, the named-text check and the live-record check, still read every manifest row (no bodies); they need an index by content hash and stay open. This must be fixed before any opt-in engine swap." Tracked open in status.md:93.
- State today (same file on master and main): the body half is fixed (cursor and 4096-row limit, tests `a_claim_sweep_chunk_reads_its_rows_not_the_whole_source` purge_sweep.rs:336 and `..._has_the_rows_order_and_cursor_of_the_whole_source_read` :365). Still open:
  - rust/crates/gbrain-store/src/page_body/purge_sweep.rs:50 `named_texts`: collects every manifest row of every page of every source into a HashSet.
  - purge_sweep.rs:58 `recorded_by_live`: collects every live staging's recorded texts.
  - Both run on every claim-sweep statement (`sweep_page_texts_for_claims`, :226, calls at :240 and :246), on every `delete_page_segment_texts` (:197, calls at :204-205), and in purge_probe.rs:79-80 and :113. So one page purge over a source with M manifest rows holds O(M) entries once per 4096-row chunk it sweeps.
- Failing input: a brain with a large segmented source (for example 100,000 manifest rows) and a page purge whose claim sweep needs several chunks. Expected: memory bounded by the 4096-row chunk. Actual: every manifest row is read and held once per chunk.
- Fix (from the deferral): an index keyed by (source, content hash) so the named check and the live check look up only the shas of the current chunk.
- Fail-first test: a Rust unit test with a manifest-row read counter (like `probe::TEXTS_READ`), asserting one sweep chunk reads manifest rows only for its own shas, red on master. No repro was run for this manifest.

### 3.3 Part 6 must-check: a backup under a symlinked temp folder on macOS

- Finding: test/backup-rust-roundtrip.test.ts fails 22 of 25 tests when TMPDIR is reached through a symlink, with `AgentInstallError: Refusing a symlink in managed path: <TMPDIR>` (from `makeHome` in the test fixture, thrown by the managed-path check in `privateWrite`; first frame `state.ts:79`, from `restoreRustBackup`). With a real TMPDIR, 25 of 25 pass.
- Why it matters: on macOS, /tmp is a symlink to /private/tmp, and the default TMPDIR is under /var/folders, reached through /var -> /private/var. A user's managed path there may hit the same refusal.
- Check, before part 6 opens: show whether a real macOS run (the darwin cells of rust-engine.yml) refuses a backup under the default TMPDIR and under /tmp. Owner: the trunk session. If it refuses, the fix is a must-fix of 6.6 (it carries src/core/backup/rust-snapshot.ts), not a note.

### 3.4 Part 8 must-fix gbra574: slot history on a Rust brain

- Finding: test/facts-slot-history-gbra574.test.ts fails 4 Rust tests on every run: "rust > an unbacked key: every value of the dimension, oldest first, with its window", "rust > a page-backed entity stops on the typed refusal of the unserved entity_ended arm", "rust > the same key in another source is another person", "rust > a failed history read keeps the block and marks its rows".
- Cause: `readEntityDatedFacts` (src/core/search/fact-relevance.ts:305, its `runBranch`) reads through `executeRaw`, which the Rust engine refuses (`engine_capability_missing`, reason `raw_sql`, thrown by `refuse` at src/core/rust-engine.ts:956), reached from `readSlotHistory` (src/core/search/slot-history.ts:1072 on main). The page-backed test expects detail `member=listFactsForRelevance (the history arm`.
- Known gap: it is already a `known-gap` row of scripts/rust-raw-reads-baseline.tsv (src/core/search/fact-relevance.ts, runBranch, executeRaw, c1=no, user_visible=yes), so the raw-reads check did not miss it.
- Fix: a typed member for the dated-fact relevance read (SQL once in src/core/engine-sql/, Rust store member, Rust store read), the baseline row removed, the gap row removed and the file given an addon lane, in 8.2 (or 7.2 if 7.2 has not landed).

### 3.5 Addon test files with no CI lane (named loss)

"14 Rust addon test files run in no CI job with the addon (10 need PostgreSQL, 4 are red); the push gate lists them and fails if the list grows." The rows live in scripts/trunk/addon-test-gaps.tsv on rust-engine/main, each with its reason. Plan: rust-owner-ipc and backup-rust-older-format get test-only fixes and lanes in the next main sync after sync 7; backup-rust-roundtrip waits for 3.3; facts-slot-history-gbra574 waits for 3.4; the 10 PostgreSQL-only files wait for a PostgreSQL-backed addon lane, targeted at the first main sync after part 5 lands.

## 4. Before part 5

- 11064: page-twin test fix (the 9d6ebbc3ff half of PR-A): test/engine-parity/page-twin.test.ts, the stampUpdatedAt fixture in test/engine-parity/harness.ts, a changelog.d fragment. Open; waits for its slot.
- PR-A: f9f9671207, the backup round-trip test fix (test/backup-rust-roundtrip.test.ts, test/helpers/rust-reopen.ts). Note: rust-reopen.ts is the helper whose output carries the `titles` field that test/backup-rust-older-format.test.ts does not expect; check both tests together.
- PR-B: CI pool split, 267d3da114 + 4ba7ad3221 (rust-engine.yml pool split, scripts/rust-engine-pool-split.ts, pool weights, two workflow tests). Sequence with open PR 10940 (same workflow).
- PR-8: cde9dc4e4f, nightly #8 doctor search (58 A1).

## 5. Open master PRs that overlap

- 10712 (engine swap run part 1) and main's src/core/engine-swap/* are two versions of the same files. Decide before 9.1 is cut: land 10712 and rebase 9.1/9.2 on it, or close it for 9.1/9.2.
- 10835 and 10840 change src/shadow/wrapper.ts, write-capture.ts and attach.ts, which 9.2 also changes.
- 10940 and PR-B both change rust-engine.yml.

## 6. Per-PR file lists

Columns: path, A1 lines added (source), test lines added. Files with neither are docs, scripts, fixtures or config.

### C1-proof: fresh-init proof test and CI step

Lands after the last PR of the fresh `gbrain init --rust` path. Files and hunks:

```
test/rust-fresh-init-e2e.serial.test.ts	554
```

Hunks it owns in shared files: in .github/workflows/rust-engine.yml, the step "A fresh gbrain init brain answers first-day commands the same on PGLite, PostgreSQL and Rust", the `require-executed-tests.ts ... rust-cli-fresh-init` line of the "Fail the ... lanes when no test ran" step (and that step's name), and the two `paths:` entries for the test file; in scripts/serial-files.tsv, the row for the test file.

### 11064: page-twin test fix (open)

```
test/engine-parity/page-twin.test.ts	45
```

### PR-A: Backup round-trip test fix (test only)

Depends on: master only. Files 2: source 0 (A1 0; Rust files also hold #[cfg(test)] lines), tests 2 (11 test lines), other 0. Pulled forward from a later topic: 0 files.

Tests:

```
test/backup-rust-roundtrip.test.ts	8
test/helpers/rust-reopen.ts	3
```

### PR-B: Split the macOS Rust addon pool into two parallel cells (CI only)

Depends on: master only. Files 3: source 0 (A1 0; Rust files also hold #[cfg(test)] lines), tests 2 (399 test lines), other 1. Pulled forward from a later topic: 0 files.

Tests:

```
test/scripts/ci-runner-routing.test.ts	4
test/scripts/rust-engine-addon-shards-workflow.test.ts	395
```

Other:

```
scripts/rust-engine-pool-split.ts	90
```

### PR-8: Doctor search skips purge-marked pages on every engine (nightly #8)

Depends on: master only. Files 5: source 2 (A1 58; Rust files also hold #[cfg(test)] lines), tests 2 (408 test lines), other 1. Pulled forward from a later topic: 0 files.

Source:

```
rust/crates/gbrain-store/src/cli_reads/doctor_search.rs	3
src/core/engine-sql/doctor-search.ts	55
```

Tests:

```
test/doctor.test.ts	61
test/engine-parity/doctor-search.test.ts	347
```

Other:

```
rust/docs/store/cli-reads-doctor-search.md	1
```

### 5.1: Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate (1 of 2)

Depends on: master only. Files 109: source 58 (A1 4384; Rust files also hold #[cfg(test)] lines), tests 51 (3073 test lines), other 0. Pulled forward from a later topic: 14 files.

Source:

```
src/commands/init-env-keys.ts	40
src/commands/init.ts	47
src/core/engine-sql/chunk-reads.ts	366
src/core/engine-sql/connect-gate.ts	11
src/core/engine-sql/embed-stale-work.ts	242
src/core/engine-sql/embedding-catalog.ts	283
src/core/engine-sql/engine-migration.ts	238
src/core/engine-sql/health.ts	56
src/core/engine-sql/persistence-embedding-noop-settle.ts	110
src/core/engine-sql/persistence-housekeeping.ts	296
src/core/engine-sql/retrieval-coverage.ts	213
src/core/engine-sql/schema-detect.ts	92
src/core/engine-sql/transaction-settings.ts	31
src/core/engine-sql/writer-versions.ts	48
src/core/facts/withdrawal-schema.ts	60
src/core/persistence/purge-path-members.ts	249
src/core/persistence/schema.ts	12
src/core/rust-engine/chunk-input.ts	22
src/core/rust-engine/errors.ts	90
src/core/rust-engine/owned-brains.ts	38
src/core/rust-engine/question-stops.ts	39
src/core/rust-engine/seeded-store.ts	24
src/core/rust-engine/store-capabilities.ts	34
src/core/rust-engine/store-codec.ts	96
src/core/rust-engine/store-members/catalog.ts	97
src/core/rust-engine/store-members/common.ts	34
src/core/rust-engine/store-members/constraint-errors.ts	35
src/core/rust-engine/store-members/coverage-pattern.ts	18
src/core/rust-engine/store-members/noop-settle.ts	33
src/core/rust-engine/store-members/owner-only-marks.ts	22
src/core/rust-engine/store-members/private-provenance.ts	676
src/core/rust-engine/store-members/remote-floor.ts	33
src/core/rust-engine/store-members/schema-detect.ts	26
src/core/rust-engine/store-members/stats.ts	72
src/core/rust-engine/store-members/transactions.ts	55
src/core/rust-engine/store-members/write-scope.ts	18
src/core/rust-engine/store.ts	83
src/core/schema-migrations/v350-byte-order-slug-indexes.ts	33
src/core/schema-migrations/v351-projection-jobs-byte-order-index.ts	31
src/core/schema-migrations/v352-pages-projection-waiting-haystack-trgm.ts	41
src/core/schema-migrations/v353-fact-fingerprint-v3.ts	106
src/core/schema-migrations/v354-repair-needs-rederive-source-id.ts	18
src/core/schema-pack/detect.ts	6
src/core/schema-pack/entity-types.ts	44
src/core/schema-pack/lint-rules.ts	5
src/core/schema-pack/page-to-alias.ts	1
src/core/schema-pack/page-to-link.ts	1
src/core/schema-pack/query-cache-invalidator.ts	12
src/core/schema-pack/retype.ts	1
src/core/schema-pack/review.ts	2
src/core/schema-pack/stats.ts	1
src/core/schema-pack/sync.ts	5
src/core/search/private-visibility.ts	34
src/core/search/projection-readiness.ts	29
src/core/search/retrieval-coverage.ts	22
src/core/search/safe-chunks.ts	12
src/core/sql-binds.ts	21
src/core/types.ts	20
```

Tests:

```
test/advisor-backup-coverage.serial.test.ts	25
test/backup-cli.serial.test.ts	10
test/backup-coverage.serial.test.ts	28
test/backup-pending-continuation.serial.test.ts	9
test/backup-verification.serial.test.ts	9
test/config-db-merge.test.ts	59
test/doctor-backup-coverage.serial.test.ts	26
test/doctor-catalog-probes.test.ts	207
test/e2e/projection-readiness-plan-postgres.test.ts	6
test/engine-migration-refusal.test.ts	10
test/engine-parity/checkpoint-validation.test.ts	275
test/engine-parity/connect-gate.test.ts	143
test/engine-parity/doctor-terminal.test.ts	204
test/engine-parity/migrate-engine-source.test.ts	187
test/engine-parity/owner-only-marks.test.ts	2
test/engine-parity/persistence-fixtures.ts	37
test/engine-parity/schema-detect.test.ts	105
test/engine-parity/transaction-settings.test.ts	309
test/fixtures/guards/check-rust-raw-reads.ts/bad-c1-cite/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-capability-comment/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite-comment/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-columns/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-flags/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-kind-lookalike/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-refusal-shape/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-rethrow/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-stale/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-unexplained/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/good-capability-code/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/good-kind-guards/src/core/rust-engine/members/foundation.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/rust-engine/members/foundation.ts	5
test/helpers/readiness-engine.ts	21
test/large-pages/projection-queue-byte-order-index.test.ts	89
test/mcp-backup-nag.serial.test.ts	34
test/migrate-engine-completeness.serial.test.ts	2
test/migrate-engine-page-copy-failure.serial.test.ts	4
test/migrate-engine-raw-include-deleted.test.ts	2
test/projection-readiness-postgres.test.ts	109
test/projection-readiness-repeatable-read-postgres.test.ts	91
test/projection-rebuild-sql-pin.test.ts	281
test/purge-cross-source-rederive-10924.test.ts	18
test/rust-embedding-vector-presence.test.ts	63
test/rust-engine-capability-classes.test.ts	43
test/rust-engine-construct.test.ts	70
test/rust-engine-store-errors.test.ts	72
test/rust-jsonb-key-order.serial.test.ts	186
test/rust-private-reads-policy.test.ts	193
test/schema-detect-sql-pin.test.ts	59
test/serve-http-health.test.ts	10
```

### 5.2: Rust engine groundwork: schema v350-v354, store errors, catalog and connect gate (2 of 2)

Depends on: 5.1. Files 21: source 20 (A1 713; Rust files also hold #[cfg(test)] lines), tests 0 (0 test lines), other 1. Pulled forward from a later topic: 0 files.

Source:

```
src/commands/doctor/checks/projection-readiness.ts	2
src/commands/init-embedding-plane.ts	1
src/commands/migrate-engine.ts	29
src/core/code-graph-readiness.ts	21
src/core/config-db-merge.ts	22
src/core/embedding-readiness.ts	26
src/core/engine-connect.ts	23
src/core/guardrails.ts	19
src/core/migration-orchestration-lock.ts	35
src/core/persistence/housekeeping-turn.ts	9
src/core/readiness.ts	27
src/core/rust-engine/clone-calls.ts	9
src/core/rust-engine/members/foundation.ts	29
src/core/rust-engine/receipt-stops.ts	32
src/core/rust-engine/store-errors.ts	106
src/core/rust-engine/store-members/config.ts	34
src/core/rust-engine/store-members/connect-gate.ts	43
src/core/rust-engine/store-members/engine-migration.ts	89
src/core/rust-engine/store-members/housekeeping.ts	121
src/core/rust-engine/store-members/init-schema.ts	36
```

Other:

```
changelog.d/projection-readiness-shared-server.md	9
```

### 5.3: Rust engine page, list, chunk and segmented-write members (1 of 4)

Depends on: 5.1. Files 176: source 47 (A1 4375; Rust files also hold #[cfg(test)] lines), tests 127 (9745 test lines), other 2. Pulled forward from a later topic: 17 files.

Source:

```
rust/crates/gbrain-napi/src/families/journal.rs	14
rust/crates/gbrain-store/src/journal.rs	59
src/core/engine-sql/alias-fanout-reads.ts	47
src/core/engine-sql/alias-orphans.ts	53
src/core/engine-sql/applied-watermark-reads.ts	111
src/core/engine-sql/atom-restore-reads.ts	50
src/core/engine-sql/belief-ledger.ts	178
src/core/engine-sql/chat-usage.ts	100
src/core/engine-sql/cli-reads-ops.ts	278
src/core/engine-sql/collate-store-reads.ts	9
src/core/engine-sql/content-setup.ts	24
src/core/engine-sql/export-reads.ts	44
src/core/engine-sql/graph-rank.ts	4
src/core/engine-sql/list-reads.ts	533
src/core/engine-sql/meeting-pages.ts	19
src/core/engine-sql/moved-page-reads.ts	51
src/core/engine-sql/overwrite-reads.ts	75
src/core/engine-sql/owned-content.ts	67
src/core/engine-sql/page-mutation-reads.ts	103
src/core/engine-sql/page-window-chunks.ts	53
src/core/engine-sql/purge-receipt.ts	71
src/core/engine-sql/relational-reads.ts	104
src/core/engine-sql/repair-plan-scans.ts	325
src/core/engine-sql/segmented-writes.ts	355
src/core/engine-sql/slug-spellings.ts	35
src/core/engine-sql/stale-atom-reads.ts	69
src/core/engine-sql/write-attribution.ts	131
src/core/output/slug-registry.ts	8
src/core/page-body/read-range.ts	8
src/core/page-body/segment-derive.ts	31
src/core/persistence/managed-atom-sql.ts	41
src/core/rust-engine/snapshot-overlay.ts	98
src/core/rust-engine/store-members/aliases.ts	50
src/core/rust-engine/store-members/chunk-queries.ts	297
src/core/rust-engine/store-members/chunks.ts	36
src/core/rust-engine/store-members/cli-reads-export.ts	91
src/core/rust-engine/store-members/cli-reads-ops.ts	90
src/core/rust-engine/store-members/collate-store-reads.ts	8
src/core/rust-engine/store-members/content-setup.ts	14
src/core/rust-engine/store-members/large-page.ts	22
src/core/rust-engine/store-members/list-reads.ts	222
src/core/rust-engine/store-members/page-body.ts	74
src/core/rust-engine/store-members/page-mutation-reads.ts	69
src/core/rust-engine/store-members/page-ops.ts	197
src/core/search/exact-scan.ts	6
src/core/search/long-page-sizes.ts	25
src/core/search/page-type-probe.ts	26
```

Tests:

```
test/append-page-operation-lists.test.ts	1
test/apple-contacts-write.test.ts	3
test/brain-writer-frontmatter-scan-head.test.ts	1
test/brain-writer-walk-prune.test.ts	1
test/canonical-writer-inventory.test.ts	11
test/cold-read-folded-statements.test.ts	6
test/content-setup-fresh.test.ts	29
test/derivation-sweep-sql-pin.test.ts	164
test/e2e/pooler-inherited-read-only-7183.test.ts	7
test/e2e/setupdb-owner-only-read-mode.test.ts	40
test/e2e/single-write-fast-path-postgres.test.ts	10
test/e2e/typed-preparation-reads-deadline-postgres.test.ts	99
test/e2e/typed-preparation-reads-guard-postgres.test.ts	7
test/enforced-member-store-refusals.test.ts	73
test/engine-landing-members-pages.test.ts	1
test/engine-parity/alias-fanout-reads.test.ts	144
test/engine-parity/attendance-pages.test.ts	92
test/engine-parity/bound-write.test.ts	197
test/engine-parity/caller-typed-reads.test.ts	517
test/engine-parity/chunk-reads.test.ts	667
test/engine-parity/chunks.test.ts	115
test/engine-parity/cli-reads-export.test.ts	213
test/engine-parity/cli-reads-ops.test.ts	640
test/engine-parity/content-setup.test.ts	35
test/engine-parity/core-page-member-reads.test.ts	193
test/engine-parity/delete-page-if-unchanged.test.ts	157
test/engine-parity/large-page.test.ts	34
test/engine-parity/list-reads.test.ts	119
test/engine-parity/local-writer-rotate.test.ts	394
test/engine-parity/mcp-get-tags.test.ts	61
test/engine-parity/owner-captured-record.test.ts	106
test/engine-parity/owner-only-reads.test.ts	203
test/engine-parity/page-delete-slug-stores.test.ts	83
test/engine-parity/page-id-draws.test.ts	86
test/engine-parity/page-lock-anchors.test.ts	73
test/engine-parity/page-mutation-reads.test.ts	244
test/engine-parity/page-read-options.test.ts	132
test/engine-parity/page-window-chunk-reads.test.ts	105
test/engine-parity/plain-member-reads.test.ts	103
test/engine-parity/plain-member-writes.test.ts	95
test/engine-parity/put-page-reason.test.ts	93
test/engine-parity/rechunk-chunk-ids.test.ts	116
test/engine-parity/request-tools-persist.test.ts	71
test/engine-parity/resolve-reads.test.ts	243
test/engine-parity/restriction-flag-reads.test.ts	118
test/engine-parity/segment-pending-stamp.test.ts	89
test/engine-parity/segment-regions.test.ts	125
test/engine-parity/slug-normalize.test.ts	150
test/engine-parity/stats-pages-by-type-ties.test.ts	44
test/engine-parity/surfaced-reads.test.ts	208
test/engine-parity/typed-config-reads.test.ts	107
test/engine-parity/unrestricted-caller-reads.test.ts	123
test/engine-parity/unrestricted-fact-list-reads.test.ts	138
test/engine-parity/unrestricted-member-page-reads.test.ts	73
test/engine-parity/valid-time-member-reads.test.ts	130
test/engine-parity/write-outcome-order.test.ts	70
test/engine-sql-page-awaits-rederive-golden.test.ts	61
test/fixtures/goldens/engine-sql/page-awaits-rederive.json	11
test/fixtures/goldens/migrations/records.json	159
test/fixtures/goldens/remote-reads/statements.json	182
test/fixtures/guards/check-rust-raw-reads.ts/bad-c1-cite/scripts/rust-raw-reads-baseline.tsv	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-c1-cite/src/core/ops/new-read.ts	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-capability-comment/scripts/rust-raw-reads-baseline.tsv	1
test/fixtures/guards/check-rust-raw-reads.ts/bad-capability-comment/src/core/ops/new-read.ts	23
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite-comment/scripts/rust-raw-reads-baseline.tsv	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite-comment/src/core/ops/new-read.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite/scripts/rust-raw-reads-baseline.tsv	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-cite/src/core/ops/new-read.ts	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-columns/scripts/rust-raw-reads-baseline.tsv	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-columns/src/core/ops/new-read.ts	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-flags/scripts/rust-raw-reads-baseline.tsv	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-flags/src/core/ops/new-read.ts	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-kind-lookalike/scripts/rust-raw-reads-baseline.tsv	1
test/fixtures/guards/check-rust-raw-reads.ts/bad-kind-lookalike/src/core/ops/new-read.ts	25
test/fixtures/guards/check-rust-raw-reads.ts/bad-rethrow/scripts/rust-raw-reads-baseline.tsv	1
test/fixtures/guards/check-rust-raw-reads.ts/bad-stale/scripts/rust-raw-reads-baseline.tsv	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-stale/src/core/ops/gone.ts	3
test/fixtures/guards/check-rust-raw-reads.ts/bad-unexplained/scripts/rust-raw-reads-baseline.tsv	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-unexplained/src/core/ops/new-read.ts	3
test/fixtures/guards/check-rust-raw-reads.ts/bad/scripts/rust-raw-reads-baseline.tsv	1
test/fixtures/guards/check-rust-raw-reads.ts/bad/src/core/ops/new-read.ts	3
test/fixtures/guards/check-rust-raw-reads.ts/good-capability-code/scripts/rust-raw-reads-baseline.tsv	1
test/fixtures/guards/check-rust-raw-reads.ts/good-kind-guards/scripts/rust-raw-reads-baseline.tsv	1
test/fixtures/guards/check-rust-raw-reads.ts/good-kind-guards/src/core/ops/kind-guards.ts	34
test/fixtures/guards/check-rust-raw-reads.ts/good/scripts/rust-raw-reads-baseline.tsv	5
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/explained.ts	3
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/gated.ts	5
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/open-gap.ts	3
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/pg-only.ts	6
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/swallowed.ts	4
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/typed.ts	4
test/held-row-page-reads-2891.test.ts	1
test/helpers/amends-link-postgres-cases.ts	41
test/helpers/byte-order.ts	23
test/helpers/list-reads-caller-sql.ts	534
test/helpers/postgres-write-executor-audit.ts	112
test/helpers/read-only-sql.ts	14
test/helpers/read-route-allowance.ts	17
test/helpers/synopsis-segment-hash-cases.ts	3
test/helpers/wanted-links-postgres-cases.ts	60
test/large-pages/second-write-deferred-retire.test.ts	1
test/legacy-token-grant-conversion.test.ts	2
test/list-pages-slug-total-order.test.ts	1
test/list-pages-updated-asc-total-order.test.ts	1
test/list-reads-sql-pin.test.ts	75
test/mcp-instructions-writeback.test.ts	8
test/n3-typed-read-guards.test.ts	6
test/ns-read-move-parity.test.ts	6
test/owner-flip-typed-reads.test.ts	61
test/page-row-deleters-guard-6712.test.ts	3
test/pathological/c5-writer-transfer-cancel.test.ts	3
test/postgres-write-read-only-retry.test.ts	197
test/pregate-allowlist-cache-keys.test.ts	36
test/read-route-allowance.test.ts	15
test/reason-scan-shared-reads.test.ts	42
test/refresh-write-barrier.test.ts	3
test/remote-read-floor.test.ts	24
test/remote-read-statements-golden.test.ts	97
test/rust-engine-capital-read.test.ts	45
test/rust-engine-legacy-spelling-write.test.ts	82
test/rust-list-reads-mixed-set.test.ts	57
test/rust-missing-store-read-commands.test.ts	277
test/scripts/rust-raw-reads.test.ts	132
test/st-write-move-parity.test.ts	3
test/typed-preparation-read-abort.test.ts	25
test/typed-preparation-read-members.test.ts	7
test/write-roundtrips-gbra156.test.ts	1
```

Other:

```
test/engine-sql-chunks-batched-write.serial.test.ts	0
test/large-pages/streamed-content-sanity.serial.test.ts	0
```

### 5.4: Rust engine page, list, chunk and segmented-write members (2 of 4)

Depends on: 5.3. Files 64: source 37 (A1 665; Rust files also hold #[cfg(test)] lines), tests 1 (1 test lines), other 26. Pulled forward from a later topic: 0 files.

Source:

```
src/commands/frontmatter-install-hook.ts	2
src/core/brain-writer.ts	7
src/core/chunkers/symbol-resolver.ts	1
src/core/code-chunks.ts	1
src/core/engine-sql/attendance-pages.ts	24
src/core/engine-sql/chunks.ts	7
src/core/engine-sql/frontmatter-ids.ts	18
src/core/engine-sql/page-body.ts	3
src/core/ghost-pages.ts	6
src/core/operation-load.ts	19
src/core/ops/attribution.ts	13
src/core/ops/get-page-body.ts	3
src/core/ops/known-as-of.ts	2
src/core/ops/page-upload.ts	1
src/core/ops/pages.ts	3
src/core/ops/request-tools.ts	8
src/core/ops/slug-params.ts	36
src/core/ops/storage-manifest.ts	2
src/core/ops/tags.ts	4
src/core/ops/usage.ts	10
src/core/ops/valid-time-read.ts	17
src/core/ops/whois.ts	3
src/core/output/writer.ts	11
src/core/page-body/body-tiling.ts	10
src/core/page-body/ingest.ts	6
src/core/page-body/limits.ts	6
src/core/page-body/rechunk.ts	12
src/core/page-body/schema.ts	1
src/core/page-body/segment-blocks.ts	3
src/core/page-body/segment-conversation.ts	7
src/core/page-body/segment-rewrite.ts	9
src/core/page-body/splice.ts	1
src/core/page-body/tail-digest.ts	3
src/core/page-body/types.ts	1
src/core/rust-engine/members/content.ts	330
src/core/rust-engine/store-members/alias-fanout-reads.ts	62
src/core/rust-engine/store-members/alias-orphans.ts	13
```

Tests:

```
rust/crates/gbrain-store/tests/multi_writer_conformance.rs	1
```

Other:

```
behavior-changes.d/engine_swap_write_count_marked.md	4
changelog.d/read-commands-missing-store-rust.md	5
changelog.d/rust-engine-page-delete-slug-stores.md	4
changelog.d/rust-engine-plain-member-reads.md	7
changelog.d/rust-engine-plain-member-writes.md	7
changelog.d/rust-engine-put-page-reason-rust.md	5
changelog.d/rust-engine-shared-content-rust-reads.md	4
changelog.d/rust-engine-slug-trigram.md	7
changelog.d/rust-lane-bound-write.md	5
changelog.d/rust-lane-getpage-policy-opts.md	4
changelog.d/rust-lane-owner-only-pages.md	4
changelog.d/rust-lane-page-refs-by-id.md	4
changelog.d/rust-lane-raw-read-call-sites.md	7
changelog.d/rust-page-mutation-reads.md	1
changelog.d/rust-page-window-chunk-reads.md	1
changelog.d/rust-writer-claim-release-gate.md	1
changelog.d/vorflux-rechunk-chunk-ids-rust.md	4
docs/architecture/canonical-writers.tsv	82
docs/architecture/coordinated-writes.tsv	2
docs/architecture/system-of-record.md	26
rust/docs/store/page-mutation-reads.md	2
scripts/check-rust-raw-reads.ts	307
scripts/core-world-reads-baseline.tsv	20
scripts/page-body-readers-baseline.tsv	273
scripts/rust-raw-reads-baseline.tsv	85
scripts/silent-read-catches-baseline.tsv	45
```

### 5.5: Rust engine page, list, chunk and segmented-write members (3 of 4)

Depends on: 5.3. Files 33: source 32 (A1 4352; Rust files also hold #[cfg(test)] lines), tests 1 (63 test lines), other 0. Pulled forward from a later topic: 14 files.

Source:

```
rust/crates/gbrain-napi/src/families/embedding_catalog.rs	42
rust/crates/gbrain-napi/src/families/tail_reads.rs	15
rust/crates/gbrain-store/src/facts/embed_backfill.rs	260
rust/crates/gbrain-store/src/tail_reads.rs	48
src/core/engine-sql/access-control.ts	144
src/core/engine-sql/access-credentials.ts	611
src/core/engine-sql/access-members.ts	210
src/core/engine-sql/fact-relink-writes.ts	88
src/core/engine-sql/facts-doctor.ts	316
src/core/engine-sql/facts-repair.ts	659
src/core/engine-sql/oauth-clients.ts	205
src/core/engine-sql/ontology-repair.ts	120
src/core/engine-sql/page-visibility.ts	75
src/core/engine-sql/pages.ts	87
src/core/engine-sql/persistence-journal.ts	164
src/core/engine-sql/purge-slug-stores.ts	99
src/core/engine-sql/purge-stores.ts	90
src/core/engine-sql/read-shared-sources.ts	34
src/core/engine-sql/rename-alias-rows.ts	47
src/core/engine-sql/segmented-mirror-effects.ts	58
src/core/engine-sql/sync-hold-op.ts	3
src/core/engine-sql/write-misc.ts	127
src/core/engine-sql/writer-release.ts	184
src/core/facts/withdrawal-overlay.ts	37
src/core/page-state/credential-reseal-hold.ts	16
src/core/page-state/credential-reseal.ts	9
src/core/page-state/snapshot.ts	64
src/core/rust-engine/members/records.ts	136
src/core/rust-engine/store-members/access-members.ts	218
src/core/rust-engine/store-members/jobs-oauth-clients.ts	78
src/core/rust-engine/store-members/managed-hold.ts	32
src/core/rust-engine/store-members/writer-release.ts	76
```

Tests:

```
test/helpers/segmented-writes-proxy.ts	10
```

### 5.6: Rust engine page, list, chunk and segmented-write members (4 of 4)

Depends on: 5.5. Files 72: source 33 (A1 2089; Rust files also hold #[cfg(test)] lines), tests 34 (3025 test lines), other 5. Pulled forward from a later topic: 1 files.

Source:

```
rust/crates/gbrain-store/src/page_body.rs	21
rust/crates/gbrain-store/src/page_mutation_reads.rs	15
rust/crates/gbrain-store/src/pages.rs	39
src/core/engine-members/segmented-writes.ts	54
src/core/engine-sql/admin-reads.ts	53
src/core/engine-sql/page-view-digests.ts	42
src/core/engine-sql/reflex-reads.ts	18
src/core/engine-sql/segment-derive-store.ts	6
src/core/engine-sql/tags.ts	2
src/core/engine-sql/write-guards.ts	117
src/core/engine-sql/writer-status.ts	111
src/core/facts/ontology-rekey.ts	11
src/core/page-snapshot-batch.ts	15
src/core/page-state/image-seal.ts	7
src/core/page-state/rename-alias.ts	17
src/core/page-state/revision-backfill-schema.ts	4
src/core/page-window/bounded-lead.ts	5
src/core/page-window/segmented.ts	9
src/core/review-lists.ts	3
src/core/rust-engine/members/pages.ts	528
src/core/rust-engine/store-members/page-view-digests.ts	19
src/core/rust-engine/store-members/pages.ts	130
src/core/rust-engine/store-members/reflex-reads.ts	40
src/core/rust-engine/store-members/segmented-writes.ts	158
src/core/rust-engine/store-members/tags.ts	11
src/core/rust-engine/store-members/tail-reads.ts	102
src/core/rust-engine/store-members/write-attribution.ts	69
src/core/rust-engine/store-members/write-guards.ts	110
src/core/rust-engine/store-members/write-misc.ts	309
src/core/rust-engine/store-members/writer-status.ts	57
src/core/skillpack/writer-guard.ts	1
src/core/slug-spelling-key.ts	2
src/core/write-through.ts	4
```

Tests:

```
rust/crates/gbrain-store/tests/tail_reads.rs	59
test/bounded-lead.test.ts	11
test/e2e/segmented-sync-replace-8729-postgres.test.ts	3
test/engine-parity/chunk-page-segmented.test.ts	25
test/engine-parity/doctor-checkpoints.test.ts	142
test/engine-parity/extract-all-segmented.test.ts	103
test/engine-parity/legacy-slug-spellings-doctor.test.ts	69
test/engine-parity/relational-reads.test.ts	238
test/engine-parity/segmented-body.test.ts	160
test/engine-parity/segmented-callers.test.ts	215
test/engine-parity/segmented-fence-staging.test.ts	73
test/engine-parity/segmented-ledger-reads.test.ts	120
test/engine-parity/segmented-mirror-effects.test.ts	129
test/engine-parity/segmented-rewrite.test.ts	180
test/engine-parity/stored-slug-spellings.test.ts	52
test/engine-parity/write-attribution.test.ts	386
test/engine-parity/write-guards.test.ts	248
test/engine-parity/writer-release.test.ts	199
test/engine-sql-segmented-writes.test.ts	184
test/large-pages/chunk-retirement-plan.test.ts	4
test/large-pages/gbra117-segmented-classes-window.test.ts	1
test/large-pages/publication-seal-bounded.test.ts	28
test/large-pages/restore-publication-statement-bound.test.ts	15
test/large-pages/segmented-evidence-pipelining.test.ts	6
test/large-pages/segmented-switch.test.ts	3
test/large-pages/segmented-typed-writes.test.ts	141
test/page-window-chunks-sql.test.ts	21
test/relational-reads-sql-pin.test.ts	98
test/schema-error-write-paths.test.ts	10
test/segmented-read-concurrent-publish.test.ts	3
test/shadow-retrieval-stamp-map.test.ts	72
test/slug-spelling-index.test.ts	11
test/write-attribution-legacy.test.ts	3
test/write-misc-sql-pin.test.ts	5
```

Other:

```
changelog.d/rust-lane-write-attribution-reads.md	6
changelog.d/rust-lane-writer-release.md	6
changelog.d/rust-writer-status-reads.md	2
changelog.d/vorflux-extract-all-segmented.md	4
rust/docs/store/tail_reads.md	1
```

### 5.7: Rust engine access, grants, OAuth, secret store and private pages (1 of 2)

Depends on: 5.5. Files 164: source 66 (A1 3658; Rust files also hold #[cfg(test)] lines), tests 73 (17151 test lines), other 25. Pulled forward from a later topic: 9 files.

Source:

```
src/commands/access-read-by-nobody.ts	5
src/commands/access-read-log.ts	6
src/commands/access-rules.ts	1
src/commands/access-team.ts	2
src/commands/access.ts	18
src/commands/agent-register.ts	46
src/commands/auth-client-rows.ts	28
src/commands/auth-read-shared.ts	2
src/commands/auth.ts	71
src/commands/code-scope.ts	7
src/commands/doctor/checks/derived-visibility.ts	5
src/commands/doctor/checks/provenance-stamp-drift.ts	2
src/core/access/actor.ts	19
src/core/access/attest-sources.ts	45
src/core/access/caller.ts	5
src/core/access/federation-exposure.ts	2
src/core/access/implicit-placement.ts	5
src/core/access/member-sources.ts	12
src/core/access/members.ts	38
src/core/access/open-pages.ts	29
src/core/access/owner.ts	1
src/core/access/policy-migrate.ts	10
src/core/access/policy.ts	50
src/core/access/read-log.ts	4
src/core/access/requester-scope.ts	8
src/core/access/token-binding.ts	4
src/core/access/token-member-status.ts	3
src/core/advisor/collect-mcp-client-fit.ts	7
src/core/apple-contacts/identity-match.ts	1
src/core/connectors/connector-hold-session.ts	6
src/core/context/session-state.ts	36
src/core/cycle/dream-provenance.ts	9
src/core/engine-sql/access-grants.ts	76
src/core/engine-sql/access-policy.ts	230
src/core/engine-sql/access-read-log.ts	86
src/core/engine-sql/access-setup.ts	161
src/core/engine-sql/access-tokens.ts	116
src/core/engine-sql/client-grants.ts	216
src/core/engine-sql/collate-guest-sources.ts	33
src/core/engine-sql/dream-cycle.ts	398
src/core/engine-sql/embedding-provenance.ts	37
src/core/engine-sql/federation-exposure.ts	34
src/core/engine-sql/persistence-claims.ts	262
src/core/engine-sql/persistence-state.ts	22
src/core/entities/identity-decisions.ts	2
src/core/entity-identity.ts	23
src/core/grants/legacy-token.ts	32
src/core/grants/model.ts	26
src/core/grants/read-shared.ts	42
src/core/grants/register-grant.ts	39
src/core/grants/rescope.ts	16
src/core/grants/service.ts	103
src/core/oauth-provider.ts	182
src/core/rust-engine/members/access.ts	78
src/core/rust-engine/store-members/access-grants.ts	69
src/core/rust-engine/store-members/access-policy.ts	84
src/core/rust-engine/store-members/access-read-log.ts	31
src/core/rust-engine/store-members/access-setup.ts	153
src/core/rust-engine/store-members/admin-reads.ts	17
src/core/rust-engine/store-members/coverage-scope.ts	16
src/core/rust-engine/store-members/fact-visibility.ts	83
src/core/rust-engine/store-members/facts-provenance.ts	16
src/core/rust-engine/store-members/persistence-admission.ts	29
src/core/rust-engine/store-members/persistence.ts	426
src/core/sql-query.ts	9
src/core/wakeshift/forget.ts	24
```

Tests:

```
test/access-archived-personal-source.serial.test.ts	79
test/access-archived-personal-source.test.ts	140
test/access-binding.test.ts	3
test/access-federated-member-writes.test.ts	9
test/access-members.test.ts	4
test/access-owner-protected-sections-gst3058.test.ts	4
test/access-read-log-refusals.test.ts	101
test/admin-grant-outcome.serial.test.ts	5
test/agent-register.test.ts	3
test/archived-source-grant-reads.test.ts	2
test/auth-list-member-status-gbra593.test.ts	3
test/backup-restore-sql-steps.test.ts	10
test/caller-access-preparation-deadline.test.ts	103
test/doctor-hidden-by-search-policy.test.ts	1
test/e2e/access-token-grants.test.ts	2
test/e2e/auth-permissions.test.ts	2
test/engine-parity/access-flag.test.ts	42
test/engine-parity/access-member-reads.test.ts	161
test/engine-parity/access-members.test.ts	782
test/engine-parity/access-migrate.test.ts	109
test/engine-parity/access-policy.test.ts	390
test/engine-parity/access-read-log.test.ts	188
test/engine-parity/access-setup.test.ts	161
test/engine-parity/access-sort-order.test.ts	173
test/engine-parity/access-tokens.test.ts	931
test/engine-parity/admin-http.test.ts	272
test/engine-parity/arm-capabilities.ts	22
test/engine-parity/attest-rights.test.ts	92
test/engine-parity/backlinks-hidden-target.test.ts	7
test/engine-parity/credential-grant-writes.test.ts	126
test/engine-parity/fact-keys-private-title.test.ts	97
test/engine-parity/fact-visibility-widening.test.ts	178
test/engine-parity/fact-widening-fixture.ts	60
test/engine-parity/guest-note-save.test.ts	110
test/engine-parity/guest-promote.test.ts	157
test/engine-parity/guests-grant-owner-clients.test.ts	90
test/engine-parity/oauth-dcr.test.ts	130
test/engine-parity/oauth-http.test.ts	273
test/engine-parity/open-pages.test.ts	177
test/engine-parity/owner-write-privacy.test.ts	173
test/engine-parity/private-page-reads.test.ts	611
test/engine-parity/private-reads-remote.test.ts	194
test/engine-parity/read-shared-revision.test.ts	87
test/engine-parity/reads-privacy.test.ts	9
test/engine-parity/remote-access-matrix.test.ts	354
test/engine-parity/search-privacy.test.ts	14
test/engine-parity/search-private-fence.test.ts	6
test/engine-parity/source-admin-writes.test.ts	162
test/engine-parity/source-federate-writes.test.ts	141
test/engine-parity/source-scope-reads.test.ts	208
test/engine-parity/unowned-refusal-sites.test.ts	95
test/engine-sql-client-grant-pins.test.ts	162
test/federation-exposure-warn.test.ts	4
test/fixtures/goldens/rls-scope-inventory.json	8802
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/ops/scoped-raw-read.ts	3
test/fixtures/oauth-token-response-bytes.json	14
test/helpers/rust-by-design-stop.ts	55
test/legacy-token-grant-missing-row.test.ts	40
test/list-pages-source-scope.test.ts	2
test/oauth.test.ts	22
test/persistence-sqlengine-member-views.test.ts	76
test/postgres-rls-scope-inventory.test.ts	2
test/qm-memory-tools.test.ts	3
test/qm-scope-writes.test.ts	23
test/request-meta-session.test.ts	3
test/rescope-target-old-schema.test.ts	63
test/rust-expected-divergence/managed_write_scope.tsv	3
test/rust-privacy-policy-field-names.test.ts	102
test/rust-seed-gap-gate-rederive-guest.test.ts	127
test/rust-stop-pins/remote-access.tsv	6
test/source-scope-resolver.test.ts	2
test/token-member-cli-parity.serial.test.ts	347
test/utc-jsonb-time.test.ts	37
```

Other:

```
behavior-changes.d/access_migrate_refuses_non_owner_32h.md	4
behavior-changes.d/session_cap_tiebreak_lane11.md	4
changelog.d/access-attest-pins.md	4
changelog.d/access-read-log-parity.md	4
changelog.d/client-grant-write-rust.md	4
changelog.d/remote-fact-keys-private-title.md	4
changelog.d/rescope-guests-rust.md	6
changelog.d/rust-engine-access-oauth-rust.md	4
changelog.d/rust-engine-auth-list-columns.md	4
changelog.d/rust-engine-lane11-session-cap-tiebreak.md	7
changelog.d/rust-engine-owner-write-privacy.md	9
changelog.d/rust-engine-token-safety-port.md	6
changelog.d/rust-engine-v053-client-owner-only.md	4
changelog.d/rust-lane-access-rule-writes.md	15
changelog.d/rust-lane-access-rules.md	5
changelog.d/rust-lane-get-tags-exclude-private.md	4
changelog.d/rust-lane-whois-exclude-private.md	4
changelog.d/vorflux-access-migrate-pins.md	9
changelog.d/vorflux-guest-note-save-rust.md	7
changelog.d/vorflux-guest-promote-rust.md	9
changelog.d/vorflux-l11-links-federate.md	6
changelog.d/vorflux-l11-source-scope-recut.md	6
rust/docs/store/guest_promotions.md	1
src/core/access/owner-only.ts	0
src/core/secret-store/marker-sql.ts	0
```

### 5.8: Rust engine access, grants, OAuth, secret store and private pages (2 of 2)

Depends on: 5.7. Files 99: source 63 (A1 3467; Rust files also hold #[cfg(test)] lines), tests 31 (5170 test lines), other 5. Pulled forward from a later topic: 12 files.

Source:

```
src/commands/guests.ts	1
src/commands/serve-http-admin-api.ts	41
src/core/config-snapshot.ts	6
src/core/engine-sql/doctor-acc.ts	554
src/core/engine-sql/guest-notes.ts	113
src/core/engine-sql/oauth-revocation.ts	79
src/core/engine-sql/persistence-owner-scans.ts	123
src/core/engine-sql/private-label-scans.ts	62
src/core/engine-sql/row-tier.ts	62
src/core/engine-sql/secret-spans-rows.ts	157
src/core/engine-sql/secret-store.ts	237
src/core/engine-sql/session-state.ts	182
src/core/engine-sql/sync-hold-store.ts	206
src/core/engine-sql/synopsis-tier.ts	39
src/core/engine-sql/visibility-scans.ts	63
src/core/grants/shared-exposure.ts	20
src/core/guests/admission.ts	10
src/core/guests/marker.ts	5
src/core/guests/owner-credentials.ts	2
src/core/guests/promote.ts	5
src/core/guests/sources.ts	20
src/core/guests/stamp-readable.ts	2
src/core/harness/client-setup.ts	5
src/core/identity/owner-entity-record.ts	2
src/core/identity/owner.ts	9
src/core/identity/speaker-owner.ts	1
src/core/oauth-grants.ts	115
src/core/ops/admin.ts	19
src/core/persistence/admin-lock.ts	38
src/core/persistence/administration.ts	21
src/core/persistence/git-durability-administration.ts	11
src/core/persistence/identity.ts	42
src/core/persistence/managed-mode.ts	16
src/core/persistence/page-visibility.ts	48
src/core/persistence/retention-purge-sql.ts	98
src/core/persistence/sync-administration.ts	1
src/core/persistence/sync-status-sql.ts	60
src/core/persistence/topology-stop.ts	65
src/core/persistence/transfer-administration.ts	3
src/core/persistence/unbound-source.ts	36
src/core/repair/dependents-sql.ts	92
src/core/repair/private-labels.ts	15
src/core/repair/provenance.ts	6
src/core/repair/visibility.ts	18
src/core/rust-engine/store-members/guest-notes.ts	58
src/core/rust-engine/store-members/guest-sources.ts	14
src/core/rust-engine/store-members/owner-scans.ts	50
src/core/rust-engine/store-members/page-visibility.ts	136
src/core/rust-engine/store-members/secret-store.ts	139
src/core/rust-engine/store-members/session-state.ts	33
src/core/rust-engine/store-members/synopsis-tier.ts	12
src/core/rust-engine/store-members/visibility-scans.ts	101
src/core/rust-engine/store-members/writer-admin.ts	54
src/core/secret-store/spool.ts	1
src/core/secret-store/store.ts	37
src/core/source-rows.ts	27
src/core/stored-embedding-identity.ts	12
src/core/sync-identity-downgrades.ts	35
src/core/sync-reconcile.ts	9
src/core/sync-rename-identity.ts	11
src/core/token-mint.ts	14
src/core/trust/provenance-drift.ts	10
src/core/verbs/entity-card-identity.ts	4
```

Tests:

```
test/delta-cursor-integrity.test.ts	25
test/doctor-atom-provenance-drift.test.ts	5
test/e2e/persistence-writer-admin-lock.test.ts	2
test/engine-parity/delegated-grant.test.ts	117
test/engine-parity/guest-sources.test.ts	148
test/engine-parity/keyword-visibility.test.ts	359
test/engine-parity/local-writer-admin.test.ts	215
test/engine-parity/managed-write-scope.test.ts	213
test/engine-parity/oauth-clients.test.ts	561
test/engine-parity/oauth-revocation.test.ts	159
test/engine-parity/page-visibility.test.ts	309
test/engine-parity/repair-visibility-default.test.ts	163
test/engine-parity/session-state-cap.test.ts	153
test/engine-parity/session-state.test.ts	230
test/engine-parity/sync-import-provenance.test.ts	86
test/engine-parity/write-misc.test.ts	1545
test/engine-parity/writer-admin.test.ts	216
test/oauth-revocation.test.ts	59
test/page-visibility-create-reads.test.ts	94
test/page-visibility-sql-pin.test.ts	115
test/persistence-admin-lock-typed-read.test.ts	116
test/persistence-administration.test.ts	2
test/persistence-writer-admin-lock.test.ts	27
test/rust-engine-owner-only-form-in.test.ts	26
test/rust-engine-shell.test.ts	77
test/rust-owner-read-policy.test.ts	63
test/rust-retirement-hop-policy.test.ts	57
test/secret-store-backup.test.ts	5
test/session-state-gc.test.ts	14
test/sync-provenance-writers-8089.test.ts	6
test/token-mint.test.ts	3
```

Other:

```
changelog.d/rust-engine-managed-write-scope.md	7
changelog.d/rust-engine-repair-visibility-apply-rust.md	6
changelog.d/vorflux-guest-sources-rust.md	8
scripts/chunk-visibility-baseline.tsv	6
src/core/engine-sql/writer-admin.ts	0
```

### 5.9: Rust engine chronicle ledgers, dream cycle and briefs (1 of 2)

Depends on: 5.1. Files 25: source 22 (A1 4308; Rust files also hold #[cfg(test)] lines), tests 3 (73 test lines), other 0. Pulled forward from a later topic: 15 files.

Source:

```
src/commands/sources-lifecycle.ts	6
src/core/belief/legacy-fingerprint.ts	45
src/core/context/proactive-brief.ts	59
src/core/engine-sql/belief-purge-ledger.ts	155
src/core/engine-sql/budget-ledger-writes.ts	108
src/core/engine-sql/chronicle-events.ts	171
src/core/engine-sql/chronicle-executor.ts	197
src/core/engine-sql/chronicle-reads.ts	93
src/core/engine-sql/cycle-locks.ts	54
src/core/engine-sql/derived-generations.ts	249
src/core/engine-sql/extract-bookkeeping.ts	104
src/core/engine-sql/git-gap-census.ts	125
src/core/engine-sql/jobs-queue.ts	937
src/core/engine-sql/jobs-wake.ts	455
src/core/engine-sql/jobs.ts	611
src/core/engine-sql/loop-mutes.ts	115
src/core/engine-sql/pinned-questions.ts	101
src/core/engine-sql/retrieval-feedback.ts	198
src/core/engine-sql/sweep-reads.ts	111
src/core/engine-sql/take-proposals.ts	253
src/core/engine-sql/volunteer-events.ts	71
src/core/rust-engine/store-members/jobs-wake.ts	90
```

Tests:

```
test/helpers/cli-spawn.ts	28
test/helpers/owner-identity-members.ts	18
test/helpers/take-proposal-members.ts	27
```

### 5.10: Rust engine chronicle ledgers, dream cycle and briefs (2 of 2)

Depends on: 5.8,5.9. Files 100: source 59 (A1 1942; Rust files also hold #[cfg(test)] lines), tests 35 (2577 test lines), other 6. Pulled forward from a later topic: 1 files.

Source:

```
src/commands/dream-retriage.ts	3
src/core/advisor/collect-chronicle.ts	6
src/core/budget/daily-ledger.ts	14
src/core/chronicle/backfill.ts	5
src/core/chronicle/campaign.ts	5
src/core/chronicle/event-identity.ts	1
src/core/chronicle/execute.ts	16
src/core/chronicle/ledger-stats.ts	6
src/core/chronicle/ledger.ts	16
src/core/chronicle/publish.ts	5
src/core/cycle.ts	8
src/core/cycle/bookkeeping-gc.ts	3
src/core/cycle/calibration-profile.ts	28
src/core/cycle/chronicle.ts	7
src/core/cycle/dream-breaker.ts	8
src/core/cycle/dream-taint.ts	3
src/core/cycle/dream-write-deferral.ts	4
src/core/cycle/filing-rules.ts	5
src/core/cycle/pattern-claim-sources.ts	1
src/core/cycle/patterns.ts	4
src/core/cycle/phantom-redirect-managed.ts	8
src/core/cycle/phantom-redirect.ts	11
src/core/cycle/phases/consolidate.ts	12
src/core/cycle/source-window.ts	8
src/core/cycle/synthesize-completion.ts	7
src/core/cycle/synthesize-postprocess.ts	6
src/core/cycle/synthesize-verify-epochs.ts	3
src/core/cycle/synthesize.ts	6
src/core/cycle/unindexed-files.ts	1
src/core/engine-members/cycle-reads.ts	14
src/core/engine-members/ledgers.ts	353
src/core/engine-sql/brief-reads.ts	119
src/core/engine-sql/chronicle-ledger.ts	138
src/core/engine-sql/cycle-reads.ts	53
src/core/engine-sql/open-loops.ts	2
src/core/google/loop-catchup.ts	8
src/core/google/loop-detect.ts	5
src/core/google/loops-enqueue.ts	4
src/core/grants/lifecycle.ts	9
src/core/guard-ledger-checks.ts	20
src/core/loops/loops-store.ts	13
src/core/mcp-request-log-retention.ts	12
src/core/minions/sync-queue-wake.ts	4
src/core/ops/chronicle.ts	1
src/core/ops/loops.ts	41
src/core/page-body/segment-ledger.ts	4
src/core/rust-engine/members/cycle.ts	68
src/core/rust-engine/members/ledgers.ts	238
src/core/rust-engine/store-members/brief-reads.ts	74
src/core/rust-engine/store-members/budget-ledger.ts	27
src/core/rust-engine/store-members/chronicle-events.ts	86
src/core/rust-engine/store-members/chronicle-ledger.ts	125
src/core/rust-engine/store-members/chronicle-reads.ts	25
src/core/rust-engine/store-members/cycle-reads.ts	19
src/core/rust-engine/store-members/dream-config.ts	29
src/core/rust-engine/store-members/dream-cycle.ts	150
src/core/rust-engine/store-members/loop-mutes.ts	42
src/core/rust-engine/store-members/open-loops.ts	21
src/core/trust/taint.ts	28
```

Tests:

```
test/brief-loop-rank-tiebreak.test.ts	29
test/calibration-profile.test.ts	38
test/chronicle-executor-sql-pin.test.ts	78
test/chronicle-reservations-prune.test.ts	51
test/cli-dispatch-lifecycle.serial.test.ts	2
test/cli-dream-engine-warn.test.ts	2
test/cycle-phase-deadline.test.ts	14
test/cycle/regression-pr-wave-r1-r2-r4.test.ts	2
test/dream-breaker.test.ts	1
test/dream-cycle-sites-sql-pin.test.ts	317
test/engine-open-lifecycle.test.ts	1
test/engine-parity/brief-reads.test.ts	236
test/engine-parity/budget-ledger-writes.test.ts	87
test/engine-parity/chronicle-backfill-done.test.ts	99
test/engine-parity/chronicle-backfill.test.ts	75
test/engine-parity/chronicle-coverage-gap.test.ts	63
test/engine-parity/chronicle-decision.test.ts	325
test/engine-parity/chronicle-executor.test.ts	111
test/engine-parity/chronicle-publish-parity.test.ts	213
test/engine-parity/chronicle-reservations.test.ts	59
test/engine-parity/cycle-locks.test.ts	45
test/engine-parity/cycle-reads.test.ts	93
test/engine-parity/cycle-source-window.test.ts	66
test/engine-parity/dream-config-members.test.ts	128
test/engine-parity/lifecycle.test.ts	15
test/engine-parity/loop-mutes.test.ts	217
test/engine-parity/oauth-lifecycle.test.ts	125
test/loops-noise-5012.test.ts	24
test/loops-remote-scope-notice-7286.test.ts	1
test/loops-source-read-failure-8452.test.ts	1
test/mcp-client-lifecycle.test.ts	1
test/ops-loops.test.ts	43
test/pathological/a24-phantom-redirect-cursor.test.ts	3
test/pathological/d9-dream-summary-overwrite.test.ts	6
test/pathological/dream-reverse-write-fixture.ts	6
```

Other:

```
behavior-changes.d/chronicle_day_utc_lane6.md	4
changelog.d/rust-chronicle-decision.md	1
changelog.d/rust-engine-chronicle-utc.md	6
docs/architecture/key-files/google-and-loops-continued.md	1
docs/architecture/key-files/google-and-loops.md	1
test/engine-parity/open-loops.test.ts	0
```

### 6.1: Rust engine links, mentions, backlinks and timeline reads (1 of 2)

Depends on: 5.7. Files 58: source 28 (A1 3591; Rust files also hold #[cfg(test)] lines), tests 27 (3699 test lines), other 3. Pulled forward from a later topic: 2 files.

Source:

```
src/commands/edges-backfill.ts	5
src/commands/graph-query.ts	6
src/core/by-mention.ts	5
src/core/engine-sql/code-edges.ts	13
src/core/engine-sql/entity-identities.ts	179
src/core/engine-sql/entity-reads.ts	735
src/core/engine-sql/link-reads.ts	312
src/core/engine-sql/link-slug-reads.ts	43
src/core/engine-sql/link-temporal.ts	500
src/core/engine-sql/mention-pass.ts	278
src/core/entities/resolve.ts	46
src/core/link-reconciliation.ts	27
src/core/link-relationship-notes.ts	11
src/core/link-relationships.ts	26
src/core/link-single-value.ts	2
src/core/link-temporal-apply.ts	18
src/core/mentions/referrers-sql.ts	180
src/core/page-body/segment-links.ts	19
src/core/rust-engine/store-members/cli-entities.ts	225
src/core/rust-engine/store-members/code-edges.ts	9
src/core/rust-engine/store-members/code-traversal-cache.ts	113
src/core/rust-engine/store-members/entity-identities.ts	119
src/core/rust-engine/store-members/graph.ts	32
src/core/rust-engine/store-members/link-queries.ts	342
src/core/rust-engine/store-members/link-refresh.ts	41
src/core/rust-engine/store-members/link-temporal-dates.ts	15
src/core/rust-engine/store-members/link-temporal.ts	262
src/core/rust-engine/store-members/wanted-links.ts	28
```

Tests:

```
test/auto-link-targeted-probe-2544.test.ts	3
test/e2e/amends-link-postgres.test.ts	2
test/e2e/link-temporal-apply-order-postgres.test.ts	73
test/edges-backfill-max-chunks.test.ts	1
test/engine-parity/attested-actor-link.test.ts	81
test/engine-parity/entity-basename.test.ts	110
test/engine-parity/entity-fuzzy.test.ts	119
test/engine-parity/entity-identities.test.ts	393
test/engine-parity/entity-reads.test.ts	388
test/engine-parity/link-read-options.test.ts	502
test/engine-parity/link-reads.test.ts	622
test/engine-parity/link-temporal.test.ts	723
test/engine-parity/put-page-missing-link.test.ts	84
test/engine-parity/tie-break-stale-orphan-edge-downgrade.test.ts	151
test/engine-parity/wedged-reservation.test.ts	100
test/entity-basename-sql.test.ts	34
test/entity-fuzzy-candidates-sql.test.ts	43
test/extraction-lag-statement-budget-10994.test.ts	7
test/helpers/entity-lookup-fault.ts	27
test/helpers/entity-names-parity.ts	10
test/helpers/entity-records-scenarios.ts	8
test/link-preparation-alias-race.test.ts	59
test/link-preparation-shared-index.test.ts	3
test/link-temporal-members.test.ts	99
test/rank-entities.test.ts	19
test/rust-store-entity-feature-coverage.test.ts	37
test/search-entity-resolve-concurrency.test.ts	1
```

Other:

```
changelog.d/rust-lane-graph-path-order.md	4
changelog.d/rust-lane-relink.md	7
changelog.d/vorflux-l11-ra1-r2-entities.md	4
```

### 6.2: Rust engine links, mentions, backlinks and timeline reads (2 of 2)

Depends on: 6.1. Files 61: source 34 (A1 1323; Rust files also hold #[cfg(test)] lines), tests 26 (3341 test lines), other 1. Pulled forward from a later topic: 1 files.

Source:

```
rust/crates/gbrain-store/src/timeline.rs	6
src/commands/reconcile-links.ts	1
src/core/engine-members/mentions.ts	87
src/core/engine-sql/links.ts	40
src/core/engine-sql/manual-links.ts	129
src/core/engine-sql/mention-reads.ts	119
src/core/engine-sql/remote-links.ts	12
src/core/engine-sql/timeline-reads.ts	20
src/core/engine-sql/timeline.ts	50
src/core/engine-sql/wanted-links.ts	22
src/core/link-validity.ts	2
src/core/mentions/coverage.ts	36
src/core/mentions/newer-mentions.ts	5
src/core/mentions/pass.ts	85
src/core/mentions/referrers.ts	31
src/core/mentions/siblings.ts	17
src/core/mentions/stale.ts	5
src/core/ops/backlinks-paged.ts	11
src/core/ops/graph-rank.ts	13
src/core/ops/links.ts	5
src/core/rust-engine/store-members/links.ts	47
src/core/rust-engine/store-members/manual-links.ts	50
src/core/rust-engine/store-members/mention-pass.ts	63
src/core/rust-engine/store-members/remote-links.ts	126
src/core/rust-engine/store-members/timeline-queries.ts	129
src/core/rust-engine/store-members/timeline.ts	25
src/core/search/entity-anchor.ts	18
src/core/search/graph-signals.ts	3
src/core/search/read-policy-sql.ts	17
src/core/verbs/entity-card.ts	45
src/core/verbs/entity-names.ts	7
src/core/verbs/entity-text-mentions.ts	5
src/core/verbs/entity-variants.ts	80
src/core/wanted-links-store.ts	12
```

Tests:

```
test/e2e/mentions-coverage-count-gap.test.ts	80
test/e2e/wanted-links-postgres.test.ts	2
test/engine-parity/entity-anchor-reads.test.ts	91
test/engine-parity/entity-card-option-reads.test.ts	404
test/engine-parity/entity-card-references.test.ts	126
test/engine-parity/entity-card-timeline.test.ts	104
test/engine-parity/entity-names-siblings.test.ts	45
test/engine-parity/entity-variants.test.ts	122
test/engine-parity/links.test.ts	504
test/engine-parity/mention-coverage-private.test.ts	200
test/engine-parity/mention-pass.test.ts	217
test/engine-parity/person-duplicates.test.ts	161
test/engine-parity/referrer-reads.test.ts	219
test/engine-parity/remote-links.test.ts	278
test/engine-parity/timeline-reads.test.ts	1
test/engine-parity/wanted-links.test.ts	8
test/entity-card-capability-refusal.test.ts	92
test/entity-card-name-variants.test.ts	14
test/entity-card-perf.slow.test.ts	7
test/extract-mentions-engines.serial.test.ts	227
test/helpers/mention-count-gap.ts	233
test/mentions-coverage-count-gap.test.ts	35
test/mentions-coverage-version.test.ts	16
test/rust-remote-links-writer-policy.test.ts	110
test/rust-writer-policy-shapes.test.ts	31
test/search/graph-signals.test.ts	14
```

Other:

```
changelog.d/vorflux-l11-entity-variants-recut.md	6
```

### 6.3: Rust engine job queue, telemetry, notifier and spend log (1 of 2)

Depends on: 5.8,5.9. Files 82: source 35 (A1 4053; Rust files also hold #[cfg(test)] lines), tests 39 (6592 test lines), other 8. Pulled forward from a later topic: 0 files.

Source:

```
src/core/advisor/collect-stalled-jobs.ts	7
src/core/ai/chat-usage.ts	5
src/core/content-drift-sweep.ts	1
src/core/context/volunteer-events.ts	3
src/core/context/volunteer.ts	7
src/core/engine-members/jobs.ts	397
src/core/engine-sql/jobs-checks.ts	319
src/core/engine-sql/jobs-health.ts	152
src/core/engine-sql/jobs-insight.ts	131
src/core/engine-sql/jobs-spend.ts	231
src/core/engine-sql/jobs-status.ts	300
src/core/engine-sql/jobs-subagent.ts	395
src/core/engine-sql/persistence-effect-worker.ts	160
src/core/engine-sql/persistence-idle-probe.ts	133
src/core/engine-sql/spend-log.ts	319
src/core/google/people-calendar-sweep.ts	9
src/core/minions/handlers/embed-backfill.ts	20
src/core/minions/handlers/subagent-oneshot.ts	26
src/core/minions/handlers/subagent.ts	14
src/core/minions/handlers/sync-job-drain.ts	19
src/core/minions/handlers/sync.ts	44
src/core/rust-engine/members/jobs.ts	236
src/core/rust-engine/store-members/effect-worker.ts	96
src/core/rust-engine/store-members/jobs-access-tokens.ts	176
src/core/rust-engine/store-members/jobs-checks.ts	62
src/core/rust-engine/store-members/jobs-client-grants.ts	65
src/core/rust-engine/store-members/jobs-health.ts	10
src/core/rust-engine/store-members/jobs-insight.ts	12
src/core/rust-engine/store-members/jobs-oauth-revocation.ts	40
src/core/rust-engine/store-members/jobs-queue.ts	222
src/core/rust-engine/store-members/jobs-spend-log.ts	41
src/core/rust-engine/store-members/jobs-spend.ts	40
src/core/rust-engine/store-members/jobs-status.ts	67
src/core/rust-engine/store-members/jobs-subagent.ts	70
src/core/rust-engine/store-members/jobs.ts	224
```

Tests:

```
test/chat-usage-pricing-overrides.test.ts	4
test/chat-usage-typed-members.test.ts	78
test/derivation-sweep-hooks.test.ts	69
test/e2e/retrieval-round-trip-budget.test.ts	10
test/engine-parity/backup-readiness-callers.test.ts	142
test/engine-parity/doctor-facts-trust.test.ts	248
test/engine-parity/dream-cycle-sites.test.ts	482
test/engine-parity/jobs-checks.test.ts	531
test/engine-parity/jobs-health.test.ts	379
test/engine-parity/jobs-insight.test.ts	194
test/engine-parity/jobs-queue.test.ts	1183
test/engine-parity/jobs-status.test.ts	514
test/engine-parity/jobs-wake.test.ts	820
test/engine-parity/jobs-worker-liveness.test.ts	332
test/engine-parity/jobs.test.ts	400
test/engine-parity/notifier-resident.test.ts	169
test/engine-parity/purge-dry-run.test.ts	185
test/engine-parity/segment-sweep-managed.test.ts	120
test/engine-parity/soak-counter-writes.test.ts	91
test/engine-sql-jobs.test.ts	97
test/fixtures/goldens/derivation-sweep-sql.json	96
test/get-job-stats-op.test.ts	3
test/helpers/managed-connector-job-contract.ts	6
test/minion-queue-renewlock-signal.test.ts	8
test/minions-legacy-coalesce.test.ts	3
test/queue-lock-retry.test.ts	10
test/queue-probe-cancellation.test.ts	1
test/rust-engine-spend-rollback.test.ts	91
test/subagent-handler.test.ts	3
test/subagent-required-writes.test.ts	3
test/submit-queue-state.test.ts	9
test/sync-legacy-sweep-gbra108.test.ts	2
test/typed-preparation-reads-sweep.test.ts	268
test/volunteer-context.test.ts	15
test/worker-configuration-release.test.ts	14
test/worker-conn-resilience-1720.test.ts	3
test/worker-postgres-refusing-9540.test.ts	3
test/worker-promote-reconnect.test.ts	3
test/worker-vanished-socket-9540.test.ts	3
```

Other:

```
behavior-changes.d/jobs_owner_writes_rust.md	4
changelog.d/jobs-owner-writes.md	7
changelog.d/rust-derivation-sweep.md	8
changelog.d/rust-engine-collate-sweep.md	8
changelog.d/rust-engine-effect-worker.md	6
changelog.d/vorflux-worker-liveness-rust.md	5
changelog.d/vorflux-worker-stall-count-rust.md	4
docs/architecture/key-files/core-minions-2.md	1
```

### 6.4: Rust engine job queue, telemetry, notifier and spend log (2 of 2)

Depends on: 6.3. Files 79: source 53 (A1 2369; Rust files also hold #[cfg(test)] lines), tests 24 (3685 test lines), other 2. Pulled forward from a later topic: 2 files.

Source:

```
src/commands/jobs-watch.ts	7
src/commands/jobs/stats.ts	7
src/commands/sweep.ts	1
src/core/engine-sql/managed-connector-statements.ts	106
src/core/engine-sql/managed-sync-store.ts	448
src/core/engine-sql/notifier.ts	339
src/core/engine-sql/page-spend.ts	22
src/core/engine-sql/salience.ts	3
src/core/engine-sql/soak-counters.ts	18
src/core/engine-sql/telemetry.ts	369
src/core/minions/admission.ts	1
src/core/minions/authorize-legacy.ts	1
src/core/minions/budget-meter.ts	41
src/core/minions/db-probe.ts	2
src/core/minions/delegated-admission.ts	9
src/core/minions/delegated-policy.ts	1
src/core/minions/delegated-spend.ts	1
src/core/minions/global-maintenance-stall.ts	1
src/core/minions/idempotency-coalesce.ts	9
src/core/minions/job-insight.ts	27
src/core/minions/job-list-page.ts	9
src/core/minions/lease-pressure-audit.ts	14
src/core/minions/no-worker.ts	2
src/core/minions/queue-families.ts	2
src/core/minions/queue.ts	200
src/core/minions/spend-authorization.ts	15
src/core/minions/submission-authority.ts	25
src/core/minions/terminal-hook.ts	1
src/core/minions/tools/read-budget.ts	1
src/core/minions/transcript.ts	4
src/core/minions/watchdog-attribution.ts	3
src/core/minions/worker.ts	31
src/core/notifier/nudge.ts	2
src/core/notifier/resident.ts	5
src/core/notifier/status.ts	4
src/core/notifier/store.ts	38
src/core/ops/jobs.ts	2
src/core/page-embedding-budget.ts	5
src/core/persistence/soak-counters.ts	19
src/core/persistence/supersession-sql.ts	68
src/core/persistence/sync-run-sql.ts	41
src/core/persistence/terminal-constants.ts	31
src/core/rust-engine/store-members/notifier.ts	138
src/core/rust-engine/store-members/page-embedding-budget.ts	60
src/core/rust-engine/store-members/page-spend.ts	21
src/core/rust-engine/store-members/salience.ts	17
src/core/rust-engine/store-members/sweep-reads.ts	28
src/core/rust-engine/store-members/telemetry.ts	117
src/core/rust-engine/store-members/volunteer-events.ts	24
src/core/search/telemetry.ts	6
src/core/spend-log.ts	7
src/core/sweep.ts	7
src/core/synopsis-sweep.ts	9
```

Tests:

```
test/db-probe-configuration.test.ts	5
test/engine-parity/code-eval-salience.test.ts	146
test/engine-parity/jobs-spend.test.ts	272
test/engine-parity/jobs-subagent.test.ts	577
test/engine-parity/notifier-freshness.test.ts	166
test/engine-parity/notifier.test.ts	157
test/engine-parity/page-embedding-budget.test.ts	296
test/engine-parity/source-last-commit.test.ts	106
test/engine-parity/spend-log.test.ts	387
test/engine-parity/stats.test.ts	128
test/engine-parity/sweep-reads.test.ts	202
test/engine-parity/sync-requests.test.ts	121
test/engine-parity/telemetry.test.ts	506
test/engine-parity/volunteer-events.test.ts	180
test/engine-parity/wanted-markers.test.ts	207
test/helpers/queue-engine-members.ts	88
test/minions-submission-authority.test.ts	26
test/rust-engine-admission-and-derived-links.test.ts	84
test/skillpack-brain-resident-locate-dotdot-folder.test.ts	2
test/skillpack-brain-resident-locate.test.ts	8
test/surface-audit.test.ts	8
test/sweep.test.ts	3
test/transcripts-archive-audience.test.ts	3
test/volunteer-events-delivery.test.ts	7
```

Other:

```
changelog.d/rust-engine-notifier.md	18
docs/architecture/key-files/commit-notifier.md	4
```

### 6.5: Rust engine persistence: claims, effects, checkpoints and their callers (1 of 3)

Depends on: 6.4. Files 110: source 40 (A1 4296; Rust files also hold #[cfg(test)] lines), tests 68 (5620 test lines), other 2. Pulled forward from a later topic: 23 files.

Must-fix / note: Carries test/backup-rust-older-format.test.ts, red today (gap row: unexpected `titles` field). Fixed test-only on rust-engine/main first; it lands here green, with its addon lane.

Source:

```
src/commands/doctor/checks/topology-recovery-stopped.ts	52
src/core/access/handover.ts	35
src/core/engine-sql/checkpoint-validation.ts	39
src/core/engine-sql/fence-holds.ts	70
src/core/engine-sql/fence-repair-records.ts	63
src/core/engine-sql/generation-activations.ts	106
src/core/engine-sql/generation-atom-reads.ts	64
src/core/engine-sql/generation-fence-evidence.ts	60
src/core/engine-sql/generation-fence-restore.ts	38
src/core/engine-sql/generation-ledger.ts	58
src/core/engine-sql/generation-page-rows.ts	74
src/core/engine-sql/generation-repair.ts	148
src/core/engine-sql/git-durability.ts	132
src/core/engine-sql/git-effects.ts	81
src/core/engine-sql/group-publish-store.ts	210
src/core/engine-sql/handover-reads.ts	76
src/core/engine-sql/head-blocker.ts	95
src/core/engine-sql/op-checkpoint.ts	112
src/core/engine-sql/persistence-declaration.ts	6
src/core/engine-sql/persistence-effect-scans.ts	101
src/core/engine-sql/persistence-upkeep.ts	203
src/core/engine-sql/refresh-store.ts	216
src/core/engine-sql/repair-page-scans.ts	263
src/core/engine-sql/sources.ts	606
src/core/engine-sql/sync-hold-reads.ts	61
src/core/engine-sql/sync-pass-pages.ts	70
src/core/engine-sql/sync-status-reads.ts	210
src/core/engine-sql/topology-store.ts	438
src/core/engine-sql/twin-merge-moves.ts	95
src/core/fence-repair/uncommitted-op.ts	7
src/core/op-checkpoint-purge-sql.ts	60
src/core/persistence/checkpoint-validation-sql.ts	56
src/core/persistence/sync-pass-pages-sql.ts	52
src/core/rust-engine/store-members/checkpoint-validation.ts	40
src/core/rust-engine/store-members/effect-scans.ts	63
src/core/rust-engine/store-members/git-durability.ts	41
src/core/rust-engine/store-members/handover-reads.ts	36
src/core/rust-engine/store-members/op-checkpoint.ts	112
src/core/rust-engine/store-members/persistence-identity.ts	4
src/core/rust-engine/store-members/persistence-upkeep.ts	43
```

Tests:

```
test/access-handover-count-refusals.test.ts	94
test/backup-rust-older-format.test.ts	74
test/config-request-snapshot.test.ts	2
test/e2e/persistence-claim-committed-probe-7649-postgres.test.ts	15
test/embedding-recovery.serial.test.ts	5
test/engine-parity/effect-scans.test.ts	121
test/engine-parity/git-durability-credential.test.ts	80
test/engine-parity/handover-reads.test.ts	91
test/engine-parity/managed-restore-federation.test.ts	128
test/engine-parity/op-checkpoint.test.ts	76
test/engine-parity/page-snapshot-alias.test.ts	68
test/engine-parity/persistence-binding-reads.test.ts	137
test/engine-parity/persistence-declaration.test.ts	345
test/engine-parity/persistence.test.ts	1988
test/engine-parity/rust-managed.ts	34
test/engine-parity/sync-restored-file-holds.test.ts	28
test/engine-parity/sync-status-reads.test.ts	392
test/fixtures/goldens/rust-older-format-backup/MANIFEST.json	14
test/fixtures/goldens/sql-text-extra/persistence-effect-worker.json	146
test/fixtures/goldens/sql-text-extra/persistence-embedding-noop-settle.json	73
test/fixtures/goldens/sql-text-extra/persistence-idle-probe.json	191
test/fixtures/managed-import-crash-worker.ts	11
test/get-status-snapshot-op.test.ts	8
test/handover-reads-sql-pin.test.ts	50
test/harness-recovery-errors.test.ts	4
test/helpers/consumer-rows-through-raw.ts	28
test/helpers/persistence-postgres.ts	25
test/helpers/persistence-typed-seed.ts	91
test/helpers/rust-older-format-fixture.ts	29
test/large-pages/restore-deferred-retire.test.ts	1
test/managed-sync-foreground-priority.test.ts	39
test/migration-persistence-foreground-committed-index.test.ts	7
test/persistence-binding-memos.test.ts	107
test/persistence-claim-members.test.ts	75
test/persistence-connector-retry.test.ts	39
test/persistence-consumer-election.test.ts	8
test/persistence-consumer-idle.test.ts	21
test/persistence-consumer-scheduling.test.ts	86
test/persistence-contextual-embedding.test.ts	7
test/persistence-diagnostics.test.ts	12
test/persistence-effect-claim-loss.test.ts	14
test/persistence-import-batch.test.ts	14
test/persistence-import-cycle.test.ts	24
test/persistence-index-lock-reclaim-6932.test.ts	1
test/persistence-local-writer-row-first.test.ts	55
test/persistence-maintenance-yield.test.ts	3
test/persistence-managed-sync.test.ts	8
test/persistence-mode-fail-closed-6482.test.ts	25
test/persistence-mode-reader-guard.test.ts	1
test/persistence-publication-deadline.test.ts	7
test/persistence-publication-native.serial.test.ts	1
test/persistence-reconcile.test.ts	7
test/persistence-recovery-scan-payload-10083.test.ts	19
test/persistence-refresh-writer-rust.test.ts	50
test/persistence-request-indexes.test.ts	2
test/persistence-status-reads-typed.test.ts	64
test/persistence-sync-company.serial.test.ts	6
test/persistence-sync-holds.test.ts	42
test/persistence-sync-options.serial.test.ts	71
test/persistence-transaction-refusals.test.ts	76
test/persistence-true-up-sites.test.ts	6
test/persistence-upkeep-rust-noop.test.ts	21
test/persistence-upkeep-sql-pin.test.ts	84
test/persistence-withdrawal-retry.test.ts	5
test/persistence-write-interrupted.test.ts	9
test/put-page-persistence.test.ts	7
test/rust-generation-fence-restore.test.ts	176
test/shadow-process-bookkeeping-map.test.ts	72
```

Other:

```
test/fixtures/goldens/rust-older-format-backup/format-7.gbrain-backup	0
test/persistence-crash-robot.serial.test.ts	0
```

### 6.6: Rust engine persistence: claims, effects, checkpoints and their callers (2 of 3)

Depends on: 6.2,6.5. Files 30: source 12 (A1 991; Rust files also hold #[cfg(test)] lines), tests 0 (0 test lines), other 18. Pulled forward from a later topic: 0 files.

Must-fix / note: Part 6 must-check (macOS backup symlink), see section 3.3. If a real macOS run refuses a backup, the fix is a must-fix of this PR (it carries src/core/backup/rust-snapshot.ts).

Source:

```
src/commands/access-handover.ts	2
src/core/backup/coverage.ts	3
src/core/backup/quarantine.ts	1
src/core/backup/rust-snapshot.ts	12
src/core/backup/snapshot.ts	1
src/core/engine-members/handover-reads.ts	24
src/core/engine-members/persistence.ts	578
src/core/generations/fence-restore.ts	4
src/core/minions/handlers/subagent-persistence.ts	42
src/core/op-checkpoint.ts	14
src/core/ops/persistence.ts	7
src/core/rust-engine/members/persistence.ts	303
```

Other:

```
.github/workflows/persistence-validation.yml	11
changelog.d/rust-engine-collate-persistence-rust.md	5
changelog.d/rust-engine-put-recovery.md	5
changelog.d/rust-engine-restore-older-format.md	5
changelog.d/rust-lane-op-checkpoints.md	6
changelog.d/rust-persistence-upkeep.md	1
docs/architecture/key-files/core-persistence-continued-2.md	1
docs/architecture/key-files/core-persistence-continued.md	1
docs/architecture/key-files/core-persistence-facts.md	4
docs/architecture/key-files/core-persistence-git.md	1
docs/architecture/key-files/core-persistence-graduation.md	3
docs/architecture/key-files/core-persistence-request-indexes.md	1
docs/architecture/key-files/core-persistence.md	3
docs/architecture/key-files/persistence-stalls-continued.md	1
docs/architecture/key-files/persistence-stalls.md	2
scripts/persistence/matrix-cases.ts	1
scripts/persistence/ops.ts	1
scripts/rust/build-older-format-backup-fixture.ts	60
```

### 6.7: Rust engine persistence: claims, effects, checkpoints and their callers (3 of 3)

Depends on: 6.5. Files 263: source 199 (A1 3722; Rust files also hold #[cfg(test)] lines), tests 57 (5504 test lines), other 7. Pulled forward from a later topic: 15 files.

Source:

```
src/core/connectors/item-holds-store.ts	39
src/core/engine-sql/concept-rebuild.ts	195
src/core/engine-sql/connector-attempts.ts	32
src/core/engine-sql/git-holds.ts	28
src/core/engine-sql/graduation-catalog.ts	57
src/core/engine-sql/managed-sync-orphans.ts	257
src/core/engine-sql/page-purge-journal.ts	114
src/core/engine-sql/repair-bookkeeping.ts	157
src/core/engine-sql/repair-page-reads.ts	167
src/core/engine-sql/unwithdrawn-restore.ts	22
src/core/page-body/segmented-embedding.ts	16
src/core/persistence/activation.ts	17
src/core/persistence/applied-watermark.ts	22
src/core/persistence/atom-maintenance.ts	9
src/core/persistence/authority.ts	25
src/core/persistence/blocking-effects.ts	18
src/core/persistence/bounded-reads.ts	35
src/core/persistence/canonical-projections.ts	25
src/core/persistence/capability-retry.ts	50
src/core/persistence/capacity-forecast.ts	5
src/core/persistence/capacity-snapshot.ts	3
src/core/persistence/capacity-view.ts	1
src/core/persistence/capture-scrub.ts	3
src/core/persistence/change-reason.ts	12
src/core/persistence/checkpoint-validation.ts	12
src/core/persistence/compaction-pass.ts	1
src/core/persistence/concept-rebuild.ts	29
src/core/persistence/config-snapshot.ts	3
src/core/persistence/connector-account-mismatch.ts	2
src/core/persistence/connector-checkpoint-migration.ts	40
src/core/persistence/connector-kind-stop.ts	28
src/core/persistence/connector-state.ts	11
src/core/persistence/connector-status.ts	26
src/core/persistence/connector-sync.ts	75
src/core/persistence/consumer-diagnostics.ts	3
src/core/persistence/consumer-election.ts	28
src/core/persistence/consumer-heartbeat.ts	22
src/core/persistence/consumer-lane.ts	12
src/core/persistence/consumer.ts	65
src/core/persistence/context.ts	19
src/core/persistence/control.ts	7
src/core/persistence/coordinator.ts	54
src/core/persistence/core-guard.ts	5
src/core/persistence/deactivation.ts	26
src/core/persistence/derived-retirement-hold.ts	1
src/core/persistence/detached-pages.ts	2
src/core/persistence/diagnostics.ts	13
src/core/persistence/drift-conflicts.ts	12
src/core/persistence/effect-catchup.ts	1
src/core/persistence/effect-facts.ts	13
src/core/persistence/effect-links.ts	2
src/core/persistence/effect-recovery-scan.ts	1
src/core/persistence/effect-retry.ts	8
src/core/persistence/effect-targets.ts	3
src/core/persistence/effects.ts	19
src/core/persistence/embedding-noop-settle.ts	7
src/core/persistence/embedding-settlement.ts	8
src/core/persistence/facts-maintenance.ts	1
src/core/persistence/filesystem-guard.ts	1
src/core/persistence/git-door.ts	2
src/core/persistence/git-durability-policy.ts	12
src/core/persistence/git-push-holds.ts	4
src/core/persistence/graduation-custody.ts	4
src/core/persistence/graduation-drain.ts	10
src/core/persistence/graduation-inventory.ts	20
src/core/persistence/graduation-schema.ts	16
src/core/persistence/graduation-target.ts	1
src/core/persistence/held-reads.ts	7
src/core/persistence/import-deferral.ts	2
src/core/persistence/import-mutations.ts	7
src/core/persistence/import-prepare.ts	1
src/core/persistence/import-reads.ts	15
src/core/persistence/intent-redaction.ts	23
src/core/persistence/journal.ts	130
src/core/persistence/landing-gaps.ts	4
src/core/persistence/large-page-guard.ts	2
src/core/persistence/legacy-locks.ts	17
src/core/persistence/limits.ts	7
src/core/persistence/links-preparation.ts	11
src/core/persistence/local-client.ts	8
src/core/persistence/loop-fact-retirement.ts	6
src/core/persistence/maintenance.ts	14
src/core/persistence/managed-sync-orphans.ts	69
src/core/persistence/manual-links.ts	13
src/core/persistence/memory-mutations.ts	11
src/core/persistence/memory-prepare.ts	14
src/core/persistence/memory-proposals.ts	21
src/core/persistence/mirror-read-only.ts	9
src/core/persistence/moved-pages.ts	13
src/core/persistence/noop-kernel.ts	4
src/core/persistence/onboarding.ts	1
src/core/persistence/origin-guard.ts	16
src/core/persistence/origin-index.ts	10
src/core/persistence/orphan-bindings.ts	16
src/core/persistence/overwritten-edits.ts	11
src/core/persistence/owner-activity.ts	2
src/core/persistence/owner-verification.ts	2
src/core/persistence/ownership.ts	50
src/core/persistence/page-append.ts	1
src/core/persistence/page-batch.ts	8
src/core/persistence/page-mutations.ts	46
src/core/persistence/page-prepare.ts	39
src/core/persistence/page-upload.ts	4
src/core/persistence/parked-groups.ts	2
src/core/persistence/pending-import.ts	1
src/core/persistence/physical-root.ts	21
src/core/persistence/pool-capacity.ts	2
src/core/persistence/pre-activation-release.ts	8
src/core/persistence/preadmit-cache.ts	32
src/core/persistence/prepared-maintenance.ts	1
src/core/persistence/preview-approval.ts	5
src/core/persistence/protocol.ts	15
src/core/persistence/provider.ts	22
src/core/persistence/public-category.ts	2
src/core/persistence/publication-failure.ts	21
src/core/persistence/rebuildable-cache.ts	8
src/core/persistence/receipt-true-up.ts	6
src/core/persistence/reconcile-audit.ts	1
src/core/persistence/reconcile-prepare.ts	1
src/core/persistence/recovery-resolve.ts	3
src/core/persistence/refresh-barrier.ts	23
src/core/persistence/refresh-retry-hint.ts	5
src/core/persistence/schema-admission.ts	5
src/core/persistence/searchable.ts	1
src/core/persistence/segmented-apply.ts	8
src/core/persistence/segmented-gate-hold.ts	1
src/core/persistence/segmented-mirror-gate.ts	1
src/core/persistence/semantic-pages.ts	5
src/core/persistence/service.ts	13
src/core/persistence/skill-activation.ts	47
src/core/persistence/source-lifecycle.ts	45
src/core/persistence/staging.ts	7
src/core/persistence/switches.ts	2
src/core/persistence/sync-admission-sql.ts	31
src/core/persistence/sync-admission.ts	11
src/core/persistence/sync-admitted.ts	2
src/core/persistence/sync-authority.ts	3
src/core/persistence/sync-blocked.ts	2
src/core/persistence/sync-concurrent-write.ts	3
src/core/persistence/sync-convergence.ts	4
src/core/persistence/sync-cursor-key.ts	8
src/core/persistence/sync-delete-tombstones.ts	4
src/core/persistence/sync-discovery.ts	7
src/core/persistence/sync-drain.ts	5
src/core/persistence/sync-dry-run-writer.ts	2
src/core/persistence/sync-failures.ts	15
src/core/persistence/sync-freshness.ts	20
src/core/persistence/sync-ghosts.ts	4
src/core/persistence/sync-group.ts	2
src/core/persistence/sync-holds-carried.ts	4
src/core/persistence/sync-holds.ts	131
src/core/persistence/sync-idle-skips.ts	2
src/core/persistence/sync-lanes.ts	2
src/core/persistence/sync-lease.ts	9
src/core/persistence/sync-markers.ts	10
src/core/persistence/sync-movement.ts	5
src/core/persistence/sync-origin.ts	3
src/core/persistence/sync-page-fault.ts	11
src/core/persistence/sync-pass-apply.ts	4
src/core/persistence/sync-pass-batch.ts	5
src/core/persistence/sync-pass-carried.ts	3
src/core/persistence/sync-pass-confirm.ts	2
src/core/persistence/sync-pass-episode.ts	3
src/core/persistence/sync-pass-fold.ts	7
src/core/persistence/sync-pass-readers.ts	2
src/core/persistence/sync-pass-row.ts	16
src/core/persistence/sync-pass-run.ts	28
src/core/persistence/sync-pass-status.ts	5
src/core/persistence/sync-pass.ts	26
src/core/persistence/sync-prepare.ts	41
src/core/persistence/sync-prescreen.ts	3
src/core/persistence/sync-run.ts	26
src/core/persistence/sync-screen.ts	2
src/core/persistence/sync-slices.ts	3
src/core/persistence/sync-slug-mode.ts	4
src/core/persistence/sync-status.ts	18
src/core/persistence/sync-stop-class.ts	2
src/core/persistence/sync-streamed.ts	2
src/core/persistence/sync-tail-record.ts	4
src/core/persistence/sync-tail.ts	4
src/core/persistence/sync-waivers.ts	15
src/core/persistence/sync-window.ts	3
src/core/persistence/takes-prepare.ts	10
src/core/persistence/terminal-classify.ts	23
src/core/persistence/terminal-failures.ts	20
src/core/persistence/topology-clone.ts	28
src/core/persistence/topology-locks.ts	25
src/core/persistence/topology-receipts.ts	27
src/core/persistence/topology-recovery.ts	28
src/core/persistence/topology-transaction.ts	1
src/core/persistence/transient-retry.ts	4
src/core/persistence/types.ts	2
src/core/persistence/valid-time-advisory.ts	1
src/core/persistence/worktree-refresh.ts	55
src/core/persistence/writer-versions.ts	4
src/core/restore-target.ts	7
src/core/secret-store/restore.ts	3
src/core/shared-skills/model.ts	9
src/core/shared-skills/rust-publication.ts	81
```

Tests:

```
test/applied-watermark-7190.test.ts	17
test/consumer-provably-dead-6650.test.ts	5
test/doctor-consumers-without-heartbeat-rust.test.ts	17
test/doctor-sync-freshness-skill-pack-6076.test.ts	7
test/doctor-topology-recovery-stopped.test.ts	82
test/e2e/persistence-request-indexes-postgres.test.ts	62
test/e2e/sync-status-pglite.test.ts	2
test/engine-parity/access-grants.test.ts	247
test/engine-parity/admin-counts.test.ts	153
test/engine-parity/connector-sync-stamp.test.ts	101
test/engine-parity/database-only-page-checks.test.ts	116
test/engine-parity/git-holds.test.ts	275
test/engine-parity/harness-consumer-stop.test.ts	80
test/engine-parity/hidden-exact-identity.test.ts	13
test/engine-parity/identity-auto-sweeps.test.ts	137
test/engine-parity/identity-finder.test.ts	189
test/engine-parity/journal-purge-terminal.test.ts	120
test/engine-parity/journal-upkeep-steps.test.ts	218
test/engine-parity/managed-claims-on-rust.test.ts	310
test/engine-parity/managed-recovery-on-rust.test.ts	366
test/engine-parity/managed-sync-pass-on-rust.test.ts	338
test/engine-parity/mirror-read-only-flag.test.ts	42
test/engine-parity/owner-recovery-scans.test.ts	164
test/engine-parity/publication-retry-limit.test.ts	132
test/engine-parity/shared-skill-adoption.test.ts	205
test/engine-parity/sync-checkpoint-callers.test.ts	84
test/engine-parity/sync-run.test.ts	105
test/engine-parity/sync-stamp.test.ts	132
test/engine-parity/takes-prepare.test.ts	155
test/engine-parity/topology-named-stop.test.ts	124
test/engine-parity/world-only-spelling-read.test.ts	169
test/engine-parity/write-request-cancel.test.ts	125
test/engine-parity/writer-registration.test.ts	79
test/engine-parity/writer-status.test.ts	207
test/guard-ownership-lock-order.test.ts	65
test/helpers/git-smart-http.ts	72
test/helpers/terminal-sql-compose.ts	61
test/managed-sync-lanes.test.ts	4
test/managed-sync-page-fault-holds.test.ts	9
test/persistence-receipt-operations.test.ts	21
test/persistence-receipt-true-up.test.ts	14
test/persistence-sync-checkpoint-validation.test.ts	96
test/persistence-topology-recovery-unmanaged.test.ts	78
test/persistence-topology-recovery.test.ts	5
test/persistence-topology-stop-consumer.test.ts	96
test/refresh-barrier-state-audit.test.ts	22
test/rust-managed-recovery-hold.test.ts	173
test/rust-stop-pins/sync21-hidden-exact-identity.tsv	2
test/shadow-adapter-identity.test.ts	2
test/single-consumer-second-process.serial.test.ts	127
test/sync-drain.test.ts	3
test/sync-holds-store.test.ts	8
test/sync-idle-skips-gbra133.test.ts	25
test/sync-movement.test.ts	3
test/terminal-failures-6650.test.ts	28
test/transcripts-archive-maintenance.test.ts	3
test/worktree-refresh-unexpected-throw.test.ts	9
```

Other:

```
changelog.d/checkpoint-validation-typed-members.md	4
changelog.d/vorflux-l11-sync-identity-share.md	19
changelog.d/vorflux-row70-connector-sync-loss.md	4
changelog.d/vorflux-row70-github-connector-sync-rust.md	6
docs/integrations/embedding-providers.md	1
test/sync-pass-live-6712.serial.test.ts	0
test/sync-waivers-chunk.test.ts	0
```

### 6.8: Rust engine doctor checks

Depends on: 6.2,6.7. Files 238: source 159 (A1 4107; Rust files also hold #[cfg(test)] lines), tests 67 (4924 test lines), other 12. Pulled forward from a later topic: 4 files.

Source:

```
rust/crates/gbrain-store/src/facts/doctor.rs	59
src/commands/doctor/budget.ts	17
src/commands/doctor/capacity-memo.ts	1
src/commands/doctor/checks/access-lineage.ts	2
src/commands/doctor/checks/access-pages-read-by-nobody.ts	10
src/commands/doctor/checks/access-reach.ts	1
src/commands/doctor/checks/agent-session-facts.ts	2
src/commands/doctor/checks/atom-body-recheck.ts	7
src/commands/doctor/checks/atom-fence-rows.ts	2
src/commands/doctor/checks/atom-retirements.ts	6
src/commands/doctor/checks/attest-read-access.ts	1
src/commands/doctor/checks/calibration.ts	32
src/commands/doctor/checks/captured-facts.ts	2
src/commands/doctor/checks/connectors.ts	2
src/commands/doctor/checks/consolidation-cycle.ts	1
src/commands/doctor/checks/content-quality.ts	38
src/commands/doctor/checks/conversation-outcomes.ts	5
src/commands/doctor/checks/coordination-lock.ts	1
src/commands/doctor/checks/core-health.ts	26
src/commands/doctor/checks/core-memory.ts	1
src/commands/doctor/checks/data-integrity.ts	5
src/commands/doctor/checks/database-encoding.ts	2
src/commands/doctor/checks/db-ahead-of-git.ts	2
src/commands/doctor/checks/db-connection.ts	1
src/commands/doctor/checks/default-source-path.ts	6
src/commands/doctor/checks/derivation-pricing.ts	1
src/commands/doctor/checks/derivation-purge-sweeps.ts	1
src/commands/doctor/checks/edge-validity.ts	5
src/commands/doctor/checks/embed-backfill-stalled.ts	4
src/commands/doctor/checks/embedding-health.ts	21
src/commands/doctor/checks/embedding-identity.ts	2
src/commands/doctor/checks/embedding-plane.ts	1
src/commands/doctor/checks/engine-fit.ts	25
src/commands/doctor/checks/entity-duplicates.ts	9
src/commands/doctor/checks/extraction-input.ts	2
src/commands/doctor/checks/extraction-sync.ts	13
src/commands/doctor/checks/extractor-facts.ts	2
src/commands/doctor/checks/facts-pages.ts	1
src/commands/doctor/checks/facts-redaction-marker.ts	1
src/commands/doctor/checks/fence-integrity.ts	3
src/commands/doctor/checks/folder-access.ts	4
src/commands/doctor/checks/foreign-writers.ts	2
src/commands/doctor/checks/frontmatter-hook.ts	1
src/commands/doctor/checks/frontmatter-keys.ts	2
src/commands/doctor/checks/function-search-path.ts	3
src/commands/doctor/checks/generations.ts	4
src/commands/doctor/checks/git-convergence.ts	3
src/commands/doctor/checks/git-holds.ts	9
src/commands/doctor/checks/git-index-lag.ts	1
src/commands/doctor/checks/global-maintenance-timeouts.ts	2
src/commands/doctor/checks/google-api-access.ts	1
src/commands/doctor/checks/google-calendar.ts	1
src/commands/doctor/checks/grant-new-ops.ts	2
src/commands/doctor/checks/graph-embedding.ts	10
src/commands/doctor/checks/graph-health.ts	6
src/commands/doctor/checks/guard-ledger-checks.ts	2
src/commands/doctor/checks/guest-source.ts	2
src/commands/doctor/checks/image-embedding-coverage.ts	2
src/commands/doctor/checks/knowledge-health.ts	8
src/commands/doctor/checks/landing-gaps.ts	1
src/commands/doctor/checks/legacy-job-authority.ts	10
src/commands/doctor/checks/legacy-token-grants.ts	1
src/commands/doctor/checks/local-audits.ts	2
src/commands/doctor/checks/local-edit-adoptions.ts	5
src/commands/doctor/checks/loop-facts.ts	2
src/commands/doctor/checks/maintenance-drift.ts	6
src/commands/doctor/checks/managed-guard.ts	3
src/commands/doctor/checks/managed-sync-convergence.ts	1
src/commands/doctor/checks/mcp-request-log.ts	5
src/commands/doctor/checks/member-access.ts	6
src/commands/doctor/checks/memory-writeback.ts	19
src/commands/doctor/checks/missing-recorded-files.ts	2
src/commands/doctor/checks/ontology-facts.ts	2
src/commands/doctor/checks/orphan-bindings.ts	6
src/commands/doctor/checks/outside-content-fences.ts	7
src/commands/doctor/checks/overwritten-edits.ts	2
src/commands/doctor/checks/owner-host-stale.ts	19
src/commands/doctor/checks/parked-effects.ts	3
src/commands/doctor/checks/persistence-capacity.ts	5
src/commands/doctor/checks/persistence-compaction.ts	2
src/commands/doctor/checks/persistence-consumers.ts	2
src/commands/doctor/checks/persistence-requests.ts	10
src/commands/doctor/checks/planner-stats.ts	2
src/commands/doctor/checks/privacy-label-ignored.ts	62
src/commands/doctor/checks/purge-mirror.ts	1
src/commands/doctor/checks/purged-page-facts.ts	2
src/commands/doctor/checks/queue-assets.ts	8
src/commands/doctor/checks/queue-jobs.ts	12
src/commands/doctor/checks/routing-federation.ts	12
src/commands/doctor/checks/rows-behind.ts	2
src/commands/doctor/checks/runtime-build-skew.ts	1
src/commands/doctor/checks/safe-index.ts	2
src/commands/doctor/checks/schema-function-bodies.ts	2
src/commands/doctor/checks/schema-health.ts	38
src/commands/doctor/checks/shared-agent-access.ts	14
src/commands/doctor/checks/slug-collisions.ts	1
src/commands/doctor/checks/slug-path-mismatch.ts	1
src/commands/doctor/checks/stale-embedding-effects.ts	2
src/commands/doctor/checks/storage-manifest.ts	2
src/commands/doctor/checks/strict-facts-outside-git.ts	1
src/commands/doctor/checks/supervisor-health.ts	10
src/commands/doctor/checks/sync-failures.ts	1
src/commands/doctor/checks/timeline-history.ts	1
src/commands/doctor/checks/transcript-archive.ts	2
src/commands/doctor/checks/transcript-secrets.ts	1
src/commands/doctor/checks/trust-release-unpreviewed.ts	1
src/commands/doctor/checks/trust-sources-unclaimed.ts	2
src/commands/doctor/checks/unbound-source.ts	1
src/commands/doctor/checks/uncommitted-sync-deletions.ts	2
src/commands/doctor/checks/unindexed-files.ts	1
src/commands/doctor/checks/unlinked-facts.ts	10
src/commands/doctor/checks/unscoped-multi-user-token.ts	2
src/commands/doctor/checks/unwithdrawn-facts.ts	2
src/commands/doctor/checks/vector-coverage.ts	4
src/commands/doctor/checks/verbs-reflex.ts	5
src/commands/doctor/checks/wakeshift.ts	7
src/commands/doctor/checks/writer-version.ts	1
src/commands/doctor/last-known.ts	3
src/commands/doctor/missing-brain.ts	59
src/commands/doctor/registry.ts	15
src/commands/doctor/report-remote.ts	33
src/commands/doctor/schema-pack-checks.ts	5
src/commands/doctor/skill-checks.ts	8
src/core/doctor-categories.ts	2
src/core/doctor-priority.ts	1
src/core/engine-members/doctor-tallies.ts	12
src/core/engine-members/doctor.ts	443
src/core/engine-sql/atom-backlog.ts	518
src/core/engine-sql/doctor-acc-members.ts	2
src/core/engine-sql/doctor-brain.ts	33
src/core/engine-sql/doctor-checkpoints.ts	3
src/core/engine-sql/doctor-derived.ts	206
src/core/engine-sql/doctor-facts-trust.ts	10
src/core/engine-sql/doctor-join.ts	50
src/core/engine-sql/doctor-pages.ts	61
src/core/engine-sql/doctor-persistence.ts	18
src/core/engine-sql/doctor-reads.ts	114
src/core/engine-sql/doctor-sources.ts	35
src/core/engine-sql/doctor-sync.ts	8
src/core/engine-sql/doctor-tallies.ts	51
src/core/engine-sql/doctor-terminal.ts	49
src/core/engine-sql/remediation-records.ts	58
src/core/engine-sql/slug-spelling-repair.ts	90
src/core/facts/conversation-memo.ts	24
src/core/rust-engine/members/doctor.ts	195
src/core/rust-engine/store-members/doctor-acc.ts	249
src/core/rust-engine/store-members/doctor-brain.ts	39
src/core/rust-engine/store-members/doctor-checkpoints.ts	58
src/core/rust-engine/store-members/doctor-derived.ts	161
src/core/rust-engine/store-members/doctor-facts-trust.ts	63
src/core/rust-engine/store-members/doctor-join.ts	83
src/core/rust-engine/store-members/doctor-pages.ts	95
src/core/rust-engine/store-members/doctor-persistence.ts	170
src/core/rust-engine/store-members/doctor-search.ts	62
src/core/rust-engine/store-members/doctor-sources.ts	129
src/core/rust-engine/store-members/doctor-sync.ts	18
src/core/rust-engine/store-members/doctor-tallies.ts	31
src/core/rust-engine/store-members/doctor-terminal.ts	48
src/core/rust-engine/store-members/facts-doctor.ts	68
```

Tests:

```
rust/crates/gbrain-store/tests/facts_doctor.rs	174
test/doctor-acc-sql.test.ts	174
test/doctor-bound-unknown-7145.test.ts	19
test/doctor-brain-sql.test.ts	34
test/doctor-early-stop-golden.serial.test.ts	10
test/doctor-embedding-backlog.test.ts	38
test/doctor-embedding-plane-disagreement.test.ts	1
test/doctor-engine-fit.serial.test.ts	15
test/doctor-entry-deadline-6803.test.ts	51
test/doctor-facts-trust-sql.test.ts	113
test/doctor-fix.test.ts	2
test/doctor-git-convergence-mirror-gst2634.test.ts	17
test/doctor-managed-sync-backlog-6763.test.ts	1
test/doctor-missing-brain-rust.test.ts	137
test/doctor-owner-only-triggers-role.test.ts	73
test/doctor-pages-sql.test.ts	142
test/doctor-persistence-sql.test.ts	78
test/doctor-probe-error-not-ok-9924.test.ts	3
test/doctor-reads-sql.test.ts	87
test/doctor-routing-skill-pack-source.test.ts	11
test/doctor-runtime-build-skew.test.ts	9
test/doctor-schema-error-predicates.test.ts	21
test/doctor-schema-pack-checks.test.ts	8
test/doctor-source-config-shape.test.ts	2
test/doctor-sources-sql.test.ts	118
test/doctor-status-set.test.ts	1
test/doctor-supervisor-singleton-pidfile.test.ts	26
test/doctor-sync-consolidation.test.ts	10
test/doctor-sync-policy.test.ts	8
test/doctor-sync-sql.test.ts	120
test/doctor-terminal-sql.test.ts	35
test/doctor-tier-6696.test.ts	14
test/doctor-trust-release-unpreviewed-fields.test.ts	2
test/doctor-typed-reads-deadline-pg.test.ts	75
test/doctor-typed-reads-deadline.test.ts	8
test/doctor-typed-reads-stall.test.ts	8
test/doctor-unknown-reads-7145.test.ts	25
test/doctor-volunteer-channels.test.ts	9
test/doctor-wedged-queue.test.ts	3
test/e2e/doctor-ops-tier-postgres.test.ts	8
test/engine-parity/doctor-acc.test.ts	347
test/engine-parity/doctor-brain.test.ts	120
test/engine-parity/doctor-derived.test.ts	355
test/engine-parity/doctor-join-checks.test.ts	295
test/engine-parity/doctor-pages.test.ts	410
test/engine-parity/doctor-persistence.test.ts	387
test/engine-parity/doctor-reads.test.ts	173
test/engine-parity/doctor-sources.test.ts	111
test/engine-parity/doctor-sync.test.ts	39
test/engine-parity/refusal-swallow-sites.test.ts	261
test/engine-parity/repair-page-reads.test.ts	119
test/extract-explain.test.ts	11
test/fixtures/goldens/doctor/content-pglite-human.json	1
test/fixtures/goldens/doctor/content-pglite-json.json	39
test/fixtures/goldens/doctor/hot-checks-pglite-json.json	78
test/fixtures/goldens/doctor/hot-checks-postgres-json.json	86
test/fixtures/goldens/doctor/json-pglite-degraded.json	19
test/fixtures/goldens/doctor/json-pglite-fresh.json	39
test/fixtures/goldens/doctor/json-postgres-fresh.json	43
test/fixtures/goldens/doctor/registry-build-checks.json	4
test/fixtures/guards/check-rust-raw-reads.ts/good/src/commands/doctor/checks/x.ts	3
test/helpers/config-reader-registry.ts	20
test/outside-content-fences-rust-counts.test.ts	41
test/rust-engine-member-families-unique.test.ts	42
test/rust-fence-generations.test.ts	178
test/rust-guest-source-row.test.ts	10
test/rust-stop-pins/sync23-master-doctor.tsv	3
```

Other:

```
behavior-changes.d/doctor_missing_store_rust.md	4
changelog.d/doctor-drift-rust.md	7
changelog.d/doctor-missing-store-rust.md	5
changelog.d/rust-engine-doctor-purge-losses-rust.md	2
changelog.d/rust-engine-doctor-purge-parity-rust.md	8
changelog.d/rust-engine-fence-generations.md	6
changelog.d/rust-engine-key-tag-registry.md	4
changelog.d/vorflux-l11-stamp-connectors.md	8
docs/architecture/key-files/doctor-alert.md	1
docs/architecture/key-files/generations.md	11
src/core/persistence/coordination-lock.ts	0
test/doctor-alert-cli-w4.serial.test.ts	0
```

### 7.1: Rust engine facts, fences and fact embeddings (1 of 2)

Depends on: 6.8. Files 88: source 33 (A1 3224; Rust files also hold #[cfg(test)] lines), tests 51 (10258 test lines), other 4. Pulled forward from a later topic: 1 files.

Source:

```
rust/crates/gbrain-napi/src/families/facts_trust.rs	13
rust/crates/gbrain-store/src/facts.rs	1
rust/crates/gbrain-store/src/facts/quote.rs	63
src/commands/extract-conversation-facts.ts	6
src/core/access/member-facts.ts	2
src/core/apple-contacts/person-facts.ts	3
src/core/cycle/extract-facts.ts	26
src/core/embed-facts.ts	30
src/core/engine-sql/fact-relink-attempts.ts	54
src/core/engine-sql/facts-backstop.ts	30
src/core/engine-sql/facts-conversation.ts	383
src/core/engine-sql/facts-cycle.ts	671
src/core/engine-sql/facts-recall.ts	224
src/core/engine-sql/facts-trust.ts	129
src/core/engine-sql/facts.ts	115
src/core/facts/derivation-inputs.ts	21
src/core/generations/adapters/extracted-facts.ts	5
src/core/generations/adapters/fact-rows.ts	10
src/core/rust-engine/members/facts.ts	561
src/core/rust-engine/store-members/fact-codec.ts	12
src/core/rust-engine/store-members/fact-pool.ts	32
src/core/rust-engine/store-members/fact-relink-attempts.ts	36
src/core/rust-engine/store-members/fact-relink-writes.ts	43
src/core/rust-engine/store-members/facts-backstop.ts	15
src/core/rust-engine/store-members/facts-conversation.ts	131
src/core/rust-engine/store-members/facts-cycle-fence.ts	50
src/core/rust-engine/store-members/facts-cycle.ts	90
src/core/rust-engine/store-members/facts-held.ts	75
src/core/rust-engine/store-members/facts-phantom.ts	63
src/core/rust-engine/store-members/facts-quoted.ts	23
src/core/rust-engine/store-members/facts-recall.ts	149
src/core/rust-engine/store-members/facts-rest.ts	55
src/core/rust-engine/store-members/facts.ts	103
```

Tests:

```
rust/crates/gbrain-store/tests/facts_quote.rs	67
test/conversation-facts-keyset-6500.test.ts	1
test/conversation-facts-managed.test.ts	6
test/engine-parity/captured-record-fact-reads.test.ts	510
test/engine-parity/fact-callers.ts	63
test/engine-parity/fact-future-order.test.ts	47
test/engine-parity/fact-insert-guard.test.ts	123
test/engine-parity/fact-page-delete.test.ts	78
test/engine-parity/fact-pool-widening.test.ts	86
test/engine-parity/fact-recall-pool-widening.test.ts	111
test/engine-parity/fact-relink-attempts.test.ts	91
test/engine-parity/fact-relink-writes.test.ts	195
test/engine-parity/fact-trajectory-widening.test.ts	86
test/engine-parity/fact-update-guard.test.ts	125
test/engine-parity/facts-conversation-sites.test.ts	708
test/engine-parity/facts-cycle-sites.test.ts	408
test/engine-parity/facts-cycle.test.ts	345
test/engine-parity/facts-purge.test.ts	952
test/engine-parity/facts-quoted.test.ts	291
test/engine-parity/facts-rest-sites.test.ts	1153
test/engine-parity/facts-unique-violation.test.ts	87
test/engine-parity/facts.test.ts	151
test/engine-parity/fence-overlay.test.ts	128
test/engine-parity/fence-row-trust.test.ts	160
test/engine-parity/folder-rule-fact-reads.test.ts	175
test/engine-parity/held-fact-folder-rule.test.ts	65
test/engine-parity/held-fence-cells.test.ts	220
test/engine-parity/hidden-refusals-2.test.ts	315
test/engine-parity/lineage-fact-reads.test.ts	424
test/engine-parity/owner-fact-reads.test.ts	215
test/engine-parity/owner-lineage-plain-fact-forms.test.ts	95
test/engine-parity/privacy-hold-reply.test.ts	80
test/engine-parity/rust-arm.ts	44
test/engine-parity/timeline.test.ts	849
test/engine-sql-fact-cache-watermark.test.ts	126
test/engine-sql-fact-relink-attempts.test.ts	90
test/engine-sql-fact-relink-writes.test.ts	58
test/extract-facts-fence-failure-health-8758.test.ts	4
test/fact-fence-adoption-exits.test.ts	1
test/facts-block-history-gbra574.test.ts	1
test/facts-conversation-sites-sql-pin.test.ts	211
test/facts-cycle-sites-sql-pin.test.ts	329
test/facts-meta-cache.test.ts	15
test/facts-rest-sites-sql-pin.test.ts	764
test/fence-hold-surfaces.test.ts	17
test/helpers/facts-conversation-base-sql.ts	127
test/pathological/g6-fence-only-writers.test.ts	1
test/rust-expected-divergence/trust_fence.tsv	2
test/sync-fence-trend-sequence-order.test.ts	49
test/sync-fenced-slices-gbra133.test.ts	7
test/trust-write-gate-drift.test.ts	2
```

Other:

```
changelog.d/lineage-fact-reads-rust.md	7
changelog.d/rust-lane-quote-tier-reads.md	4
docs/architecture/key-files/graph-and-facts.md	1
src/core/eligibility/fence-overlay.ts	0
```

### 7.2: Rust engine facts, fences and fact embeddings (2 of 2)

Depends on: 7.1. Files 100: source 73 (A1 3522; Rust files also hold #[cfg(test)] lines), tests 23 (3557 test lines), other 4. Pulled forward from a later topic: 4 files.

Must-fix / note: Carries src/core/search/fact-relevance.ts (readEntityDatedFacts). The gbra574 typed-member fix (section 3.4) changes this file if 7.2 has not landed; otherwise 8.2 carries the change.

Source:

```
src/core/engine-members/facts-statements.ts	844
src/core/engine-members/fence-projection.ts	34
src/core/engine-sql/derivation-trust.ts	82
src/core/engine-sql/fact-text-repair.ts	89
src/core/engine-sql/fence-census.ts	2
src/core/engine-sql/fence-projection.ts	122
src/core/engine-sql/label-door.ts	87
src/core/engine-sql/label-repair-reads.ts	64
src/core/engine-sql/lost-fence-reads.ts	72
src/core/engine-sql/open-facts-scans.ts	66
src/core/engine-sql/open-twins.ts	31
src/core/engine-sql/origin-holds.ts	77
src/core/engine-sql/page-purge-sweep.ts	130
src/core/engine-sql/page-purge.ts	190
src/core/engine-sql/repair-applies.ts	201
src/core/engine-sql/retention-purge.ts	136
src/core/engine-sql/trust-fence.ts	212
src/core/facts/absorb-log.ts	1
src/core/facts/backstop.ts	1
src/core/facts/bulk-days.ts	2
src/core/facts/capture-dedup.ts	5
src/core/facts/claim-conflicts.ts	3
src/core/facts/contested-claims.ts	5
src/core/facts/conversation-entity-hints.ts	3
src/core/facts/conversation-incremental.ts	1
src/core/facts/conversation-relink-carry.ts	5
src/core/facts/conversation-relink.ts	21
src/core/facts/dead-absorb-retry.ts	4
src/core/facts/drain.ts	4
src/core/facts/embedding-identity.ts	10
src/core/facts/facts-home.ts	5
src/core/facts/fence-fact-append.ts	7
src/core/facts/fence-write.ts	2
src/core/facts/file-body-guard.ts	1
src/core/facts/fts-index.ts	2
src/core/facts/gone-page-facts.ts	2
src/core/facts/held-fact-move.ts	36
src/core/facts/insert-guard-schema.ts	6
src/core/facts/meta-hook.ts	4
src/core/facts/owner-relink.ts	1
src/core/facts/proposal-review.ts	3
src/core/facts/question-recall.ts	1
src/core/facts/reconcile-watermark.ts	10
src/core/facts/relink-publish.ts	19
src/core/facts/relink.ts	6
src/core/facts/retire.ts	1
src/core/facts/similar-active.ts	3
src/core/facts/single-prepare.ts	18
src/core/facts/slot-tagging.ts	2
src/core/facts/subject-infer.ts	1
src/core/facts/unfenced-facts.ts	11
src/core/facts/write-single.ts	4
src/core/facts/writeback-audience.ts	7
src/core/facts/writeback-settings.ts	5
src/core/generations/fence-evidence.ts	5
src/core/generations/fence.ts	16
src/core/links-fence-projection.ts	13
src/core/ops/facts.ts	6
src/core/rust-engine/store-members/facts-trust-reads.ts	38
src/core/rust-engine/store-members/facts-trust.ts	133
src/core/rust-engine/store-members/facts-write-path.ts	95
src/core/rust-engine/store-members/fence-census.ts	72
src/core/rust-engine/store-members/fence-holds.ts	51
src/core/rust-engine/store-members/fence-projection.ts	96
src/core/rust-engine/store-members/lost-fence-reads.ts	61
src/core/rust-engine/store-members/trust-fence.ts	130
src/core/search/entity-facts.ts	10
src/core/search/fact-relevance.ts	38
src/core/search/facts-arm.ts	45
src/core/search/saved-facts-match.ts	17
src/core/search/transcript-quote.ts	10
src/core/trust/fence-append.ts	4
src/core/trust/fence-guard.ts	21
```

Tests:

```
test/claim-conflicts.test.ts	5
test/engine-parity/derivation-inputs.test.ts	128
test/engine-parity/doctor-fence-census.test.ts	181
test/engine-parity/fact-provenance.test.ts	78
test/engine-parity/facts-arm-query-strict.test.ts	120
test/engine-parity/facts-doctor.test.ts	413
test/engine-parity/facts-trust-owner.test.ts	282
test/engine-parity/facts-trust.test.ts	455
test/engine-parity/page-fence-writes.test.ts	237
test/engine-parity/trust-fence.test.ts	350
test/engine-parity/unfenced-facts.test.ts	469
test/engine-sql-held-take-rows-golden.test.ts	95
test/extract-takes-sql-pin.test.ts	121
test/facts-relink-attempts-probe.test.ts	67
test/facts-write-path-failures.test.ts	25
test/fence-census-sql.test.ts	131
test/query-facts-arm-refusal.test.ts	80
test/rust-fence-holds.test.ts	75
test/rust-generation-fence-evidence.test.ts	239
test/search-saved-facts-match.test.ts	1
test/search-transcript-quote-coverage.test.ts	2
test/search-transcript-quote-followups.test.ts	2
test/search/transcript-quote.test.ts	1
```

Other:

```
changelog.d/rust-engine-page-fence-writes.md	8
changelog.d/rust-lane-saved-facts-match.md	4
changelog.d/unfenced-facts-parity.md	4
rust/docs/store/facts.md	30
```

### 7.3: Rust engine page, fact, belief and retention purge

Depends on: 7.2. Files 122: source 46 (A1 2170; Rust files also hold #[cfg(test)] lines), tests 53 (10902 test lines), other 23. Pulled forward from a later topic: 0 files.

Source:

```
src/core/belief/purge-mirror.ts	32
src/core/belief/purge.ts	41
src/core/deletion-inventory.ts	119
src/core/destructive-guard.ts	32
src/core/engine-sql/belief-purge.ts	54
src/core/engine-sql/facts-purge-plan.ts	17
src/core/engine-sql/facts-purge.ts	4
src/core/engine-sql/purge-verify.ts	169
src/core/engine-sql/segmented-purge-writes.ts	50
src/core/facts/purge-overlay.ts	2
src/core/facts/purge-plan-statements.ts	2
src/core/facts/purge-reasons.ts	9
src/core/facts/purge-schema.ts	3
src/core/facts/purge-verify.ts	56
src/core/facts/purge.ts	57
src/core/ops/purge.ts	6
src/core/people/purge.ts	9
src/core/persistence/fact-purge-path-members.ts	179
src/core/persistence/page-purge.ts	65
src/core/persistence/purge-deleted.ts	15
src/core/persistence/purge-name-stores.ts	2
src/core/persistence/purge-parks.ts	14
src/core/persistence/purge-slug-stores.ts	14
src/core/persistence/purged-intent.ts	1
src/core/persistence/sync-held-deletions.ts	2
src/core/repair/purged-change-reasons.ts	9
src/core/repair/purged-page-facts.ts	6
src/core/rust-engine/store-members/belief-purge-ledger.ts	62
src/core/rust-engine/store-members/belief-purge.ts	41
src/core/rust-engine/store-members/facts-holding-purges.ts	14
src/core/rust-engine/store-members/facts-purge-journal.ts	17
src/core/rust-engine/store-members/facts-purge-probe.ts	16
src/core/rust-engine/store-members/facts-purge-receipt.ts	36
src/core/rust-engine/store-members/facts-purge-tx.ts	113
src/core/rust-engine/store-members/facts-purge.ts	236
src/core/rust-engine/store-members/page-purge-holds.ts	32
src/core/rust-engine/store-members/page-purge-journal.ts	41
src/core/rust-engine/store-members/page-purge-scrubs.ts	33
src/core/rust-engine/store-members/page-purge-sweep.ts	86
src/core/rust-engine/store-members/page-purge.ts	72
src/core/rust-engine/store-members/purge-absent-stores.ts	31
src/core/rust-engine/store-members/purge-effects.ts	21
src/core/rust-engine/store-members/purge-plan.ts	203
src/core/rust-engine/store-members/purge-receipt.ts	66
src/core/rust-engine/store-members/retention-purge.ts	79
src/core/uncommitted-deletions.ts	2
```

Tests:

```
test/belief-purge-ledger-sql-pin.test.ts	94
test/deletion-inventory.test.ts	44
test/e2e/function-search-path-postgres.test.ts	3
test/engine-parity/belief-purge-ledger.test.ts	297
test/engine-parity/belief-purge-probes.test.ts	214
test/engine-parity/delete-page.test.ts	173
test/engine-parity/derivation-purge-record.test.ts	195
test/engine-parity/derivation-sweep.test.ts	228
test/engine-parity/fact-purge-commit.test.ts	121
test/engine-parity/fact-purge-inventory-probes.test.ts	263
test/engine-parity/fact-purge-ledger.test.ts	165
test/engine-parity/fact-purge-members.test.ts	626
test/engine-parity/fact-purge-probes.test.ts	262
test/engine-parity/fact-purge-receipt-e2e.test.ts	205
test/engine-parity/fact-purge-sites.test.ts	761
test/engine-parity/facts-purge-sites.test.ts	783
test/engine-parity/fenced-import-purge.test.ts	92
test/engine-parity/holding-page-purges.test.ts	132
test/engine-parity/page-purge-holds.test.ts	147
test/engine-parity/page-purge-journal.test.ts	355
test/engine-parity/page-purge-probes.test.ts	364
test/engine-parity/page-purge-reads.test.ts	453
test/engine-parity/page-purge-scrubs.test.ts	108
test/engine-parity/page-purge-stores.test.ts	185
test/engine-parity/page-purge-sweep.test.ts	455
test/engine-parity/page-purge.test.ts	102
test/engine-parity/page-purges.test.ts	54
test/engine-parity/purge-gazetteer.test.ts	75
test/engine-parity/purge-plan.test.ts	314
test/engine-parity/purge-receipt-members.test.ts	66
test/engine-parity/purge-slug-stores.test.ts	242
test/engine-parity/purge-verify.test.ts	122
test/engine-parity/purge-writes.test.ts	145
test/engine-parity/retention-purge.test.ts	305
test/engine-parity/segmented-purge-writes.test.ts	252
test/engine-parity/take-purge-ledger.test.ts	154
test/engine-parity/take-purge-loop-mute-keys.test.ts	79
test/engine-parity/take-purge-overlay.test.ts	97
test/engine-parity/tie-purge-files-links-facts.test.ts	141
test/fact-purge-path-members.test.ts	328
test/fact-purge-sites-sql-pin.test.ts	360
test/facts-purge-sites-sql-pin.test.ts	442
test/guard-ledgers-fail-closed-7632.test.ts	7
test/page-purge-journal-timeout-6511.test.ts	4
test/page-purge-path-members.test.ts	271
test/page-purge-rust-refusal.test.ts	117
test/purge-plan-sql-pin.test.ts	164
test/purge-probe-statement-deadline.test.ts	89
test/purge-slug-stores-rust-secret-counts.test.ts	36
test/rust-engine-spelling-probe-purge.test.ts	93
test/rust-expected-divergence/page_purge.tsv	2
test/rust-purge-receipt-relations.test.ts	48
test/segmented-purge-writes-sql-pin.test.ts	68
```

Other:

```
behavior-changes.d/purge_receipt_items_byte_order.md	4
changelog.d/page-purge-refusal-by-name.md	1
changelog.d/rust-belief-purge.md	6
changelog.d/rust-derivation-purge-record.md	2
changelog.d/rust-engine-purge-epoch-reads-rust.md	2
changelog.d/rust-engine-purge-ledger-sites.md	5
changelog.d/rust-engine-purge-receipt-e2e.md	5
changelog.d/rust-fact-purge-receipt-probes.md	1
changelog.d/rust-fact-purge-receipt-stores.md	3
changelog.d/rust-fact-purge-stop-list.md	5
changelog.d/rust-lane-purge-sweep.md	9
changelog.d/rust-page-purge-holds.md	7
changelog.d/rust-page-purge-journal.md	7
changelog.d/rust-page-purge-reads.md	7
changelog.d/rust-page-purge-scrubs.md	7
changelog.d/rust-page-purge-sweep.md	7
changelog.d/rust-purge-receipt-probe-bounds.md	9
changelog.d/rust-purge-receipt-reads.md	7
changelog.d/rust-purge-receipt-store-probes.md	7
changelog.d/vorflux-purge-slug-holds-rust.md	5
docs/architecture/key-files/engines-2-purge.md	21
docs/architecture/key-files/memory-purge-continued.md	6
docs/architecture/key-files/memory-purge.md	14
```

### 7.4: Rust engine repair plans and repairs (1 of 2)

Depends on: 6.8. Files 51: source 24 (A1 914; Rust files also hold #[cfg(test)] lines), tests 24 (5170 test lines), other 3. Pulled forward from a later topic: 1 files.

Source:

```
src/core/attendance-repair.ts	7
src/core/fence-repair/attempts.ts	6
src/core/fence-repair/census-store.ts	17
src/core/fence-repair/census.ts	10
src/core/fence-repair/hold-fix.ts	14
src/core/fence-repair/import-step.ts	8
src/core/fence-repair/repair-io.ts	3
src/core/fence-repair/uncommitted.ts	6
src/core/generations/repair.ts	19
src/core/link-source-check-repair.ts	7
src/core/persistence/file-repair.ts	22
src/core/persistence/repair-busy.ts	6
src/core/remediation/context.ts	5
src/core/remediation/run.ts	22
src/core/remediation/types.ts	2
src/core/rust-engine/store-members/fact-text-repair.ts	66
src/core/rust-engine/store-members/facts-repair.ts	260
src/core/rust-engine/store-members/fence-repair-records.ts	54
src/core/rust-engine/store-members/label-line.ts	47
src/core/rust-engine/store-members/label-repair-reads.ts	34
src/core/rust-engine/store-members/ontology-repair.ts	86
src/core/rust-engine/store-members/remediation-records.ts	22
src/core/rust-engine/store-members/repair-applies.ts	92
src/core/rust-engine/store-members/repair-bookkeeping.ts	99
```

Tests:

```
test/attendance-repair.test.ts	2
test/doctor-purged-page-facts-count.test.ts	9
test/engine-parity/facts-repair-sites.test.ts	573
test/engine-parity/facts-repair.test.ts	696
test/engine-parity/ontology-repair-sites.test.ts	181
test/engine-parity/page-repair-writes.test.ts	167
test/engine-parity/repair-aliases.test.ts	87
test/engine-parity/repair-bookkeeping.test.ts	318
test/engine-parity/repair-facts-previews-2.test.ts	291
test/engine-parity/repair-facts-previews-3.test.ts	315
test/engine-parity/repair-facts-previews-4.test.ts	279
test/engine-parity/repair-facts-previews.test.ts	174
test/engine-parity/repair-fence-kinds.test.ts	158
test/engine-parity/repair-fence-records.test.ts	132
test/engine-parity/repair-history-kinds.test.ts	547
test/engine-parity/repair-hold-reads.test.ts	107
test/engine-parity/repair-owner-kinds.test.ts	182
test/engine-parity/repair-runner.test.ts	189
test/facts-repair-sites-sql-pin.test.ts	323
test/refusal-swallow-sites-sql-pin.test.ts	114
test/rust-generation-repair.test.ts	303
test/sync-fence-trend-open-9646.test.ts	4
test/sync-fence-trend-prefix-9646.test.ts	3
test/visibility-repair-scale.test.ts	16
```

Other:

```
changelog.d/rust-wedged-reservation-repair.md	1
docs/architecture/key-files/core-fence-repair.md	1
rust/docs/store/repair-fences.md	1
```

### 7.5: Rust engine repair plans and repairs (2 of 2)

Depends on: 7.2. Files 103: source 67 (A1 1064; Rust files also hold #[cfg(test)] lines), tests 31 (2943 test lines), other 5. Pulled forward from a later topic: 0 files.

Source:

```
src/commands/repair-jsonb.ts	6
src/commands/repair-propose.ts	5
src/core/engine-sql/repair-busy.ts	31
src/core/engine-sql/repair-fence-scans.ts	77
src/core/engine-sql/timeline-repair-reads.ts	117
src/core/repair/accepted-takes.ts	4
src/core/repair/access.ts	3
src/core/repair/agent-session-facts.ts	14
src/core/repair/aliases.ts	21
src/core/repair/atom-fence-rows.ts	3
src/core/repair/atoms-restore.ts	9
src/core/repair/attribution-backfill.ts	7
src/core/repair/captured-facts.ts	12
src/core/repair/connector-fences.ts	3
src/core/repair/consolidate-ties.ts	3
src/core/repair/contact-rows.ts	5
src/core/repair/content-receipt-root.ts	6
src/core/repair/contextual-mode.ts	1
src/core/repair/conversation-labels.ts	24
src/core/repair/core.ts	10
src/core/repair/duplicate-facts.ts	14
src/core/repair/extractor-facts.ts	22
src/core/repair/fact-claim-dates.ts	9
src/core/repair/facts-rehome.ts	4
src/core/repair/failed-writes.ts	13
src/core/repair/fences.ts	11
src/core/repair/file-drift-class.ts	2
src/core/repair/file-drift.ts	8
src/core/repair/frontmatter.ts	18
src/core/repair/ghost-pages.ts	1
src/core/repair/label-write.ts	1
src/core/repair/loop-facts.ts	2
src/core/repair/lost-fence-rows.ts	13
src/core/repair/moved-pages.ts	4
src/core/repair/ontology-facts.ts	7
src/core/repair/open-facts.ts	18
src/core/repair/origin-carry.ts	28
src/core/repair/orphan-children.ts	10
src/core/repair/overwritten-edits.ts	3
src/core/repair/receipt-compaction.ts	7
src/core/repair/redacted-facts.ts	9
src/core/repair/rename-identity.ts	3
src/core/repair/rotation.ts	5
src/core/repair/rows-behind.ts	2
src/core/repair/safe-chunks.ts	2
src/core/repair/secret-spans.ts	57
src/core/repair/segmented-mirror.ts	11
src/core/repair/segmented-tiling.ts	1
src/core/repair/settle.ts	14
src/core/repair/slug-conflicts.ts	9
src/core/repair/slug-spelling-guards.ts	15
src/core/repair/slug-spelling.ts	20
src/core/repair/split-facts.ts	2
src/core/repair/stale-atoms.ts	4
src/core/repair/take-supersession.ts	4
src/core/repair/timeline-comments.ts	7
src/core/repair/timeline-order.ts	6
src/core/repair/timeline.ts	2
src/core/repair/unwithdrawn-facts.ts	9
src/core/repair/url-clone-fences.ts	6
src/core/rust-engine/store-members/repair-fence-scans.ts	29
src/core/rust-engine/store-members/repair-page-reads.ts	49
src/core/rust-engine/store-members/repair-page-scans.ts	58
src/core/rust-engine/store-members/repair-plan-scans.ts	67
src/core/rust-engine/store-members/slug-spelling-repair.ts	31
src/core/rust-engine/store-members/timeline-repair-reads.ts	84
src/core/trust/marker-repair.ts	2
```

Tests:

```
test/attribution-backfill-history.test.ts	20
test/doctor-child-orphans.test.ts	12
test/doctor-derived-sql.test.ts	111
test/e2e/repair-orphan-children-plan-postgres.test.ts	4
test/engine-parity/receipt-compaction-step.test.ts	99
test/engine-parity/repair-busy.test.ts	90
test/engine-parity/repair-fence-scans.test.ts	159
test/engine-parity/repair-frontmatter-holds.test.ts	54
test/engine-parity/repair-page-scans.test.ts	220
test/engine-parity/repair-plan-scans.test.ts	143
test/engine-parity/repair-secret-spans.test.ts	732
test/engine-parity/repair-slug-spelling.test.ts	20
test/engine-parity/repair-takes-timeline.test.ts	304
test/engine-parity/slug-spelling-repair-reads.test.ts	89
test/engine-parity/timeline-add.test.ts	242
test/engine-parity/timeline-held-rows.test.ts	113
test/frontmatter-validate-slug-565.test.ts	2
test/large-pages/byte-order-slug-indexes.test.ts	184
test/oauth-sweep-rotations-engine.test.ts	65
test/pathological/c7-content-receipt-root.test.ts	15
test/pathological/s-51-rename-identity-unreadable.test.ts	2
test/repair-busy.test.ts	16
test/repair-file-drift-whole-class-reapply.test.ts	5
test/repair-orphan-children-5216.test.ts	9
test/repair-slug-conflicts-sync-screen.test.ts	47
test/repair-slug-spelling.test.ts	9
test/repair-timeline-order.test.ts	6
test/rust-receipt-compaction-refusal.test.ts	108
test/slug-spelling-read-failure.test.ts	7
test/terminal-classify-6696.test.ts	8
test/timeline-date-parity.test.ts	48
```

Other:

```
behavior-changes.d/derived_alias_frontmatter_row_lane6.md	4
changelog.d/vorflux-slug-spelling-doctor-rust.md	4
changelog.d/vorflux-slug-spelling-repair-rust.md	4
docs/architecture/key-files/access.md	5
rust/docs/store/slug-spelling-repair.md	1
```

### 7.6: Rust engine write journal

Depends on: 6.7. Files 11: source 3 (A1 80; Rust files also hold #[cfg(test)] lines), tests 5 (539 test lines), other 3. Pulled forward from a later topic: 0 files.

Source:

```
src/core/forecast-journal.ts	6
src/core/persistence/effect-journal.ts	41
src/core/rust-engine/store-members/dream-journal.ts	33
```

Tests:

```
rust/crates/gbrain-store/tests/journal.rs	72
test/engine-parity/journal-typed-sites.test.ts	299
test/engine-parity/write-request-reads.test.ts	148
test/held-read-signals.test.ts	16
test/persistence-journal.test.ts	4
```

Other:

```
changelog.d/rust-engine-journal-writer-2.md	9
changelog.d/rust-engine-journal-writer.md	6
rust/docs/store/journal.md	1
```

### 8.1: Rust engine derived generations and rebuilds

Depends on: PR-8,7.3. Files 99: source 52 (A1 1788; Rust files also hold #[cfg(test)] lines), tests 40 (4111 test lines), other 7. Pulled forward from a later topic: 0 files.

Source:

```
src/commands/extract-explain.ts	9
src/commands/extract-mentions-explain.ts	6
src/commands/extract-timeline-db.ts	2
src/commands/extract.ts	4
src/core/cycle/concept-redirects.ts	1
src/core/cycle/connector-atoms.ts	6
src/core/cycle/extract-atoms-input.ts	6
src/core/cycle/extract-atoms-stamp.ts	8
src/core/cycle/extract-atoms.ts	18
src/core/cycle/synthesize-concepts.ts	5
src/core/cycle/synthesize-generations.ts	1
src/core/engine-sql/atom-generation.ts	39
src/core/engine-sql/graduation-drain.ts	74
src/core/engine-sql/page-extraction-state.ts	89
src/core/engine-sql/projection-rebuild.ts	261
src/core/engine-sql/version-prune.ts	58
src/core/engine-sql/version-reasons.ts	85
src/core/extract-timeline-from-meetings.ts	1
src/core/extract/receipt-writer.ts	3
src/core/extract/rollup-writer.ts	10
src/core/extraction-lag.ts	4
src/core/extraction-watermark.ts	9
src/core/generations/adapters/atoms.ts	6
src/core/generations/adapters/chronicle-events.ts	18
src/core/generations/adapters/page.ts	13
src/core/generations/adapters/single-page.ts	2
src/core/generations/adapters/synthesis.ts	3
src/core/generations/ledger-scrub.ts	2
src/core/generations/managed.ts	8
src/core/generations/publish.ts	33
src/core/guests/derived.ts	1
src/core/link-extraction.ts	2
src/core/ops/extraction.ts	2
src/core/ops/get-page-projection.ts	1
src/core/page-body/projection.ts	23
src/core/page-state/projection-status.ts	2
src/core/page-state/projection-upgrade-notice.ts	1
src/core/page-state/projection-window.ts	10
src/core/page-state/projections.ts	39
src/core/page-state/versions.ts	11
src/core/rust-engine/store-members/concept-rebuild.ts	69
src/core/rust-engine/store-members/derived-generations.ts	218
src/core/rust-engine/store-members/extract-bookkeeping.ts	33
src/core/rust-engine/store-members/extraction.ts	17
src/core/rust-engine/store-members/graduation-catalog.ts	25
src/core/rust-engine/store-members/graduation-drain.ts	48
src/core/rust-engine/store-members/ontology.ts	28
src/core/rust-engine/store-members/page-extraction-state.ts	34
src/core/rust-engine/store-members/projection-rebuild.ts	181
src/core/rust-engine/store-members/refresh-store.ts	75
src/core/rust-engine/store-members/versions.ts	172
src/core/timeline-extract.ts	12
```

Tests:

```
test/agent-policy.test.ts	1
test/attendance-extraction-bounds.test.ts	3
test/concept-rebuild-purge-9653.test.ts	9
test/derived-origin-recheck-plan.test.ts	3
test/doctor-search-sql.test.ts	253
test/embedding-completion-atomic.serial.test.ts	1
test/engine-parity/concept-rebuild.test.ts	223
test/engine-parity/extract-bookkeeping.test.ts	79
test/engine-parity/extraction.test.ts	65
test/engine-parity/generation-page-rows-order.test.ts	70
test/engine-parity/graduation-catalog.test.ts	91
test/engine-parity/managed-import-sources-extract.test.ts	307
test/engine-parity/managed-refresh-on-rust.test.ts	237
test/engine-parity/ontology-propose.test.ts	201
test/engine-parity/page-extraction-state.test.ts	212
test/engine-parity/projection-drain-reads.test.ts	156
test/engine-parity/projection-rebuild-steps.test.ts	347
test/engine-parity/projection-reseal.test.ts	103
test/engine-parity/resident-projection.test.ts	71
test/engine-parity/version-preimage.test.ts	170
test/engine-parity/versions-raw.test.ts	414
test/engine-parity/writer-versions.test.ts	256
test/eval-synthesize-concepts-routing.test.ts	2
test/extract-facts-guard-rollup.test.ts	17
test/extract-receipt-sealed-7620.test.ts	5
test/extract-rollup-halt-reasons-5495.test.ts	19
test/extract-rollup-schema-diagnostics.test.ts	12
test/helpers/managed-atom-regressions.ts	17
test/helpers/synthetic-generation.ts	23
test/import-extract-links.test.ts	41
test/large-pages/projection-queue-order.test.ts	96
test/loops-extract-run.serial.test.ts	7
test/page-projection-origin.test.ts	7
test/pathological/d10-derived-atom-file-overwrite.test.ts	4
test/pathological/d11-derived-retired-atom-unlink.test.ts	4
test/pathological/h6-managed-atom-retirement-safety-10922.test.ts	2
test/persistence-writer-versions.test.ts	2
test/rust-derived-generations.test.ts	238
test/rust-engine-derived-links-on-clone.test.ts	170
test/rust-managed-refresh-hold.test.ts	173
```

Other:

```
changelog.d/rust-engine-concept-rebuild-rust.md	5
changelog.d/rust-engine-derived-generations.md	7
changelog.d/rust-engine-version-reason-rust.md	4
changelog.d/rust-lane-versions-exclude-private.md	4
changelog.d/vorflux-l11-sync-conversion.md	5
docs/architecture/derived-census.tsv	2
rust/docs/store/page_extraction_state.md	1
```

### 8.2: Rust engine search, embeddings, slot history and eval harness

Depends on: 7.1. Files 159: source 62 (A1 1771; Rust files also hold #[cfg(test)] lines), tests 78 (7378 test lines), other 19. Pulled forward from a later topic: 0 files.

Must-fix / note: Part 8 must-fix gbra574 (section 3.4): slot history on a Rust brain reads through executeRaw. Also carries rust/crates/gbrain-store/src/vectors.rs; MF-1 changes the same file (section 3.1).

Source:

```
rust/crates/gbrain-store/src/vectors.rs	33
src/commands/embed.ts	3
src/commands/embeddings.ts	10
src/commands/eval-whoknows.ts	11
src/commands/migrate-embeddings.ts	24
src/commands/recall.ts	1
src/commands/reindex-search-vector.ts	15
src/core/context/compile-view.ts	16
src/core/context/resolve-ipc.ts	1
src/core/context/retrieval-reflex.ts	3
src/core/core-memory.ts	20
src/core/embed-consent.ts	10
src/core/embed-stale.ts	12
src/core/embedding-dim-check.ts	34
src/core/embedding-invalidation.ts	9
src/core/embedding-migration-worst-case.ts	2
src/core/embedding-migration.ts	5
src/core/engine-members/embed-stale.ts	31
src/core/engine-sql/eval-harness-reads.ts	383
src/core/engine-sql/memory-mutation-reads.ts	135
src/core/engine-sql/query-cache-invalidate.ts	27
src/core/engine-sql/search-vector.ts	24
src/core/function-search-path.ts	1
src/core/held-embedding.ts	4
src/core/ops/context.ts	12
src/core/ops/qm-memory.ts	1
src/core/ops/search-exact.ts	4
src/core/ops/search-type-filter.ts	11
src/core/ops/search.ts	17
src/core/page-embedding-lease.ts	5
src/core/page-state/contextual-proof.ts	4
src/core/postgres-engine/keyword-statement-timeout.ts	5
src/core/rust-engine/store-members/embed-stale-work.ts	76
src/core/rust-engine/store-members/embedding-catalog.ts	124
src/core/rust-engine/store-members/embedding-install.ts	57
src/core/rust-engine/store-members/embeddings.ts	10
src/core/rust-engine/store-members/eval-capture.ts	9
src/core/rust-engine/store-members/eval-harness-reads.ts	70
src/core/rust-engine/store-members/keyword.ts	101
src/core/rust-engine/store-members/memory-mutation-reads.ts	134
src/core/rust-engine/store-members/search-filters.ts	78
src/core/rust-engine/store-members/vectors.ts	25
src/core/rust-engine/store-members/write-context.ts	46
src/core/search/alias-fanout.ts	1
src/core/search/dedup.ts	14
src/core/search/embedding-column.ts	4
src/core/search/evidence-date.ts	26
src/core/search/evidence-delivery.ts	16
src/core/search/explain-target.ts	5
src/core/search/frontmatter-where.ts	4
src/core/search/hybrid.ts	10
src/core/search/hybrid/rank.ts	5
src/core/search/image-vector-presence.ts	8
src/core/search/query-cache-gate.ts	3
src/core/search/query-cache.ts	35
src/core/search/read-enrichment.ts	6
src/core/search/relational-chain.ts	2
src/core/search/relational-recall.ts	12
src/core/search/slot-ends.ts	2
src/core/search/slot-history.ts	3
src/core/source-resolver.ts	11
src/eval/shared/embed-cache.ts	1
```

Tests:

```
rust/crates/gbrain-store/src/keyword/prefold/tests.rs	3
test/advisor-ranking-eval.test.ts	5
test/ambient-recall.test.ts	14
test/attendance-retrieval.test.ts	6
test/cli-socket-context.test.ts	6
test/config-embedding-disabled-planes.test.ts	1
test/core-memory.test.ts	8
test/dispatch-vector-incomplete.serial.test.ts	14
test/doctor-retrieval-reflex.test.ts	22
test/e2e/readiness-jit-postgres.test.ts	11
test/embed-consent-wrapper-estimate.test.ts	45
test/embed-stale-sql-pin.test.ts	67
test/embedding-dim-check-facts.test.ts	8
test/embedding-disabled-advice.test.ts	3
test/embedding-mismatch-rust-recipe.test.ts	38
test/embedding-readiness.test.ts	9
test/engine-parity/embed-stale-facts.test.ts	162
test/engine-parity/embed-stale-work.test.ts	332
test/engine-parity/embedding-catalog.test.ts	175
test/engine-parity/embedding-install.test.ts	105
test/engine-parity/eval-harness-reads.test.ts	717
test/engine-parity/hot-memory-meta.test.ts	156
test/engine-parity/hot-memory-watermark.test.ts	56
test/engine-parity/memory-mutation-reads.test.ts	293
test/engine-parity/memory-recall-dates.test.ts	340
test/engine-parity/migrate-embeddings-usage.test.ts	51
test/engine-parity/query-filters.test.ts	155
test/engine-parity/recall-members.test.ts	259
test/engine-parity/retrieval-coverage.test.ts	486
test/engine-parity/retrieval-reflex.test.ts	181
test/engine-parity/search-cjk.test.ts	161
test/engine-parity/search-reads.test.ts	83
test/engine-parity/search-space-separators.test.ts	114
test/engine-parity/search.test.ts	203
test/engine-parity/segmented-embedding.test.ts	174
test/engine-parity/slot-ends-callers.test.ts	97
test/engine-parity/slot-ends-refusal.test.ts	110
test/engine-parity/stats-vectors.test.ts	21
test/engine-parity/vector-candidate-window.test.ts	60
test/engine-parity/vector-options.test.ts	252
test/engine-parity/vector-score-order.test.ts	163
test/engine-parity/whoami-embedding-fix.test.ts	71
test/eval-harness-scan-sql.test.ts	215
test/eval-harness-sql-pin.test.ts	159
test/eval-longmemeval-cli-smoke.test.ts	2
test/evidence-date-header.test.ts	8
test/facts-slot-history-gbra574.test.ts	107
test/fixtures/goldens/search-c5/notices.json	12
test/fixtures/guards/check-rust-raw-reads.ts/good/src/core/pglite-engine/query.ts	3
test/helpers/embed-projection-mock.ts	21
test/init-cold-home-embedding.test.ts	2
test/memory-mutation-reads-sql-pin.test.ts	159
test/migrate-embeddings-status-identity.test.ts	71
test/migrate-search-path-best-effort.serial.test.ts	5
test/projection-readiness.test.ts	19
test/query-op-limit-mode-4356.serial.test.ts	2
test/recall-ranked-query-gst4039.test.ts	5
test/reindex-search-vector.serial.test.ts	15
test/rerank-degraded-notice.serial.test.ts	14
test/retrieval-reflex.test.ts	2
test/rust-embedding-effect.test.ts	105
test/rust-embedding-install-column.test.ts	139
test/rust-init-embedding-config.test.ts	90
test/rust-init-embedding-width.serial.test.ts	244
test/rust-vector-search-cli.serial.test.ts	150
test/search-during-upgrade-rebuild-9192.test.ts	2
test/search-post-rerank-concurrency.test.ts	2
test/search-response-meta-concurrency.test.ts	4
test/search/coverage-capped-count.serial.test.ts	85
test/search/post-fusion-concurrent-reads.test.ts	38
test/search/rebuild-progress-queue-first-10367.test.ts	10
test/search/rebuild-progress-steady-state.test.ts	11
test/surfaced-reads-sql-pin.test.ts	102
test/token-read-shared.test.ts	18
test/turn-context.test.ts	3
test/unowned-capability-refusal.test.ts	247
test/vector-embedding-parity.test.ts	38
test/write-context-sql-text.test.ts	25
```

Other:

```
changelog.d/memory-recall-dates-rust.md	9
changelog.d/rust-engine-embed-configured.md	13
changelog.d/rust-engine-eval-scan-parity.md	10
changelog.d/rust-engine-keyed-bench-fixed-rank.md	4
changelog.d/rust-engine-lean-keyword-writes.md	8
changelog.d/rust-engine-search-stamp-options.md	4
changelog.d/rust-engine-title-query-repeated-prefix.md	4
changelog.d/rust-engine-vector-parity-reds.md	4
changelog.d/rust-engine-vector-scan-speed.md	7
changelog.d/rust-lane-chunks-and-sql-query.md	7
changelog.d/rust-lane-query-search-rest.md	9
changelog.d/rust-lane-relational-recall.md	1
changelog.d/rust-lane-search-unsealed.md	5
changelog.d/rust-recall-slot-ends-refusal.md	1
changelog.d/vorflux-vector-candidate-window-rust.md	4
docs/architecture/key-files/core-memory.md	1
internal/docs/plans/rust-keyword-index.md	475
rust/docs/store/embed-stale-work.md	1
test/held-embedding-approval.serial.test.ts	0
```

### 8.3: Rust engine managed sync, sources and topology (1 of 2)

Depends on: 7.5. Files 169: source 50 (A1 2079; Rust files also hold #[cfg(test)] lines), tests 62 (7195 test lines), other 57. Pulled forward from a later topic: 0 files.

Source:

```
src/commands/doctor/checks/origin-twins.ts	1
src/commands/files.ts	19
src/commands/google.ts	6
src/commands/import-links.ts	3
src/commands/import.ts	9
src/core/access/open-twins.ts	4
src/core/apple-contacts/apple-contacts-source.ts	1
src/core/bootstrap/harness.ts	1
src/core/bootstrap/verify.ts	57
src/core/code-intel/recursive-walk.ts	14
src/core/code-intel/traversal-cache.ts	11
src/core/connectors/api-source.ts	4
src/core/connectors/db-cursor.ts	11
src/core/context/corpus-source.ts	1
src/core/engine-sql/calibration-profiles.ts	51
src/core/engine-sql/cli-reads-import.ts	161
src/core/engine-sql/connector-db-cursor.ts	30
src/core/engine-sql/file-claims.ts	54
src/core/engine-sql/files-ops.ts	262
src/core/engine-sql/files.ts	2
src/core/engine-sql/sync-dispatch.ts	32
src/core/git/redact-finish.ts	17
src/core/github-source.ts	5
src/core/google/counterparty.ts	2
src/core/google/file-modes.ts	3
src/core/google/google-source.ts	1
src/core/imessage/imessage-source.ts	1
src/core/import-chunk-reuse.ts	1
src/core/import-file.ts	10
src/core/meetings/meetings-source.ts	6
src/core/multi-source-drift.ts	4
src/core/onboard/checks.ts	63
src/core/onboard/impact-capture.ts	25
src/core/onboard/onboard-propose.ts	1
src/core/ops/files.ts	40
src/core/ops/put-page-revision-source.ts	5
src/core/rust-engine/store-members/calibration-profiles.ts	50
src/core/rust-engine/store-members/cli-reads-import.ts	71
src/core/rust-engine/store-members/cli-sources.ts	177
src/core/rust-engine/store-members/file-claims.ts	19
src/core/rust-engine/store-members/files-ops.ts	144
src/core/rust-engine/store-members/files-sources.ts	25
src/core/rust-engine/store-members/git-effects.ts	36
src/core/rust-engine/store-members/git-gap-census.ts	39
src/core/rust-engine/store-members/git-holds.ts	16
src/core/rust-engine/store-members/head-blocker.ts	38
src/core/rust-engine/store-members/import-members.ts	49
src/core/rust-engine/store-members/managed-sync-orphans.ts	449
src/core/rust-engine/store-members/managed-sync-store.ts	39
src/core/sync-concurrency.ts	9
```

Tests:

```
test/alias-source-cascade-5094.test.ts	3
test/apple-contacts-source.test.ts	2
test/archived-source-scoping.test.ts	10
test/automatic-sync-pull-policy.test.ts	11
test/engine-parity/calibration-profiles.test.ts	226
test/engine-parity/cli-reads-import.test.ts	520
test/engine-parity/connector-attempts.test.ts	94
test/engine-parity/connector-kind-refusals.test.ts	148
test/engine-parity/connector-retry-rerun.test.ts	170
test/engine-parity/connector-statements-on-rust.test.ts	496
test/engine-parity/duplicate-import.test.ts	26
test/engine-parity/enclosed-plain-root.test.ts	363
test/engine-parity/files-ops-sites.test.ts	368
test/engine-parity/github-connector-sync-end-to-end.test.ts	138
test/engine-parity/import-command.test.ts	2
test/engine-parity/import-folder-stamp.test.ts	141
test/engine-parity/import-members.test.ts	314
test/engine-parity/import-path.test.ts	1
test/engine-parity/import-writes.test.ts	175
test/engine-parity/managed-on-rust.test.ts	418
test/engine-parity/managed-sync-on-rust.test.ts	154
test/engine-parity/managed-sync-run-on-rust.test.ts	448
test/engine-parity/meeting-pages.test.ts	57
test/engine-parity/meetings-sync.test.ts	66
test/engine-parity/refusal-swallow-sources.test.ts	73
test/engine-parity/rust-managed-tally.tsv	549
test/engine-parity/source-order-callers.test.ts	120
test/engine-parity/source-verify-reads.test.ts	65
test/engine-parity/sources-add-json.test.ts	57
test/engine-parity/sync-aliases.test.ts	104
test/engine-parity/sync-route.test.ts	159
test/engine-parity/traversal-cache.test.ts	141
test/engine-parity/worktree-terms.test.ts	218
test/files-ops-sites-sql-pin.test.ts	243
test/files.test.ts	4
test/fixtures/guards/check-rust-raw-reads.ts/bad-rethrow/src/core/duplicate-import-check.ts	10
test/git-writer-safety-7381.serial.test.ts	2
test/head-blocker-store-member.test.ts	31
test/helpers/source-members-stub.ts	14
test/helpers/source-resolution-reads.ts	19
test/helpers/typed-source-reads.ts	30
test/imessage-source.test.ts	4
test/import-abort-error.test.ts	18
test/import-default-write-guard-once.test.ts	22
test/import-source-id-last-sync-at.test.ts	12
test/managed-commands-over-owner-socket.serial.test.ts	258
test/managed-connector-routing.serial.test.ts	4
test/managed-stores.test.ts	70
test/managed-sync-orphans-incarnation-6518.test.ts	4
test/mcp-default-write-advisory.test.ts	5
test/meetings-source.test.ts	4
test/pathological/a50-unmanaged-expired-sources.test.ts	4
test/rust-managed-hold.test.ts	258
test/rust-writer-failures-source-check.serial.test.ts	193
test/source-boundary-mutation-errors.test.ts	12
test/source-id-order-collation.test.ts	112
test/source-resolver-default-write-guard.test.ts	7
test/sources-add-default-search.test.ts	2
test/sources-push-cli.serial.test.ts	4
test/sync-all-parallel.test.ts	6
test/sync-handler-sync-enabled.test.ts	2
test/sync-inexact-rename-6729.test.ts	4
```

Other:

```
.gitleaksignore	12
changelog.d/adoption-keeps-skill-files.md	6
changelog.d/exclusive-source-lock-typed-member.md	1
changelog.d/managed-swap-losses.md	4
changelog.d/page-twin-parity-tie.md	4
changelog.d/rust-engine-source-order-callers.md	4
changelog.d/vorflux-l11-sync-edges.md	4
changelog.d/vorflux-l11-sync-stops.md	10
changelog.d/vorflux-row61-managed-prepare-rust.md	6
docs/architecture/key-files/agent-bootstrap-continued-more.md	5
docs/architecture/key-files/agent-bootstrap-continued.md	2
docs/architecture/key-files/ambient-capture.md	1
docs/architecture/key-files/canonical-reconciliation-continued.md	2
docs/architecture/key-files/canonical-reconciliation.md	3
docs/architecture/key-files/commands-1.md	2
docs/architecture/key-files/commands-2-more.md	1
docs/architecture/key-files/commands-2.md	1
docs/architecture/key-files/commands-3-continued.md	2
docs/architecture/key-files/commands-3.md	2
docs/architecture/key-files/commands-4-continued.md	1
docs/architecture/key-files/commands-4.md	2
docs/architecture/key-files/commands-5.md	2
docs/architecture/key-files/core-ai.md	1
docs/architecture/key-files/core-search-1-continued.md	1
docs/architecture/key-files/core-search-1.md	4
docs/architecture/key-files/core-search-2.md	2
docs/architecture/key-files/core-services-1.md	2
docs/architecture/key-files/core-services-2-continued.md	2
docs/architecture/key-files/core-services-2-more.md	4
docs/architecture/key-files/core-services-2.md	3
docs/architecture/key-files/core-utilities-1-continued.md	8
docs/architecture/key-files/core-utilities-1.md	5
docs/architecture/key-files/core-utilities-2-continued.md	4
docs/architecture/key-files/engines-1-continued.md	1
docs/architecture/key-files/engines-1.md	2
docs/architecture/key-files/engines-2-continued-2.md	27
docs/architecture/key-files/engines-2-continued.md	20
docs/architecture/key-files/engines-2-last.md	42
docs/architecture/key-files/engines-2-more-continued.md	37
docs/architecture/key-files/engines-2-more.md	48
docs/architecture/key-files/engines-2.md	10
docs/architecture/key-files/entity-recall.md	7
docs/architecture/key-files/entrypoints-and-docs.md	1
docs/architecture/key-files/files-and-sync-1-continued.md	9
docs/architecture/key-files/files-and-sync-1.md	3
docs/architecture/key-files/files-and-sync-2.md	3
docs/architecture/key-files/managed-sync-bookkeeping.md	5
docs/architecture/key-files/mcp.md	2
docs/architecture/key-files/page-history.md	3
docs/architecture/key-files/runtime.md	2
docs/architecture/key-files/schema-mutation.md	1
docs/architecture/key-files/security-continued.md	2
docs/architecture/key-files/security.md	4
docs/architecture/key-files/tooling-and-tests.md	1
docs/guides/live-sync.md	5
scripts/check-source-config-leak.sh	3
test/sync-waiver-unreadable-6712.test.ts	0
```

### 8.4: Rust engine managed sync, sources and topology (2 of 2)

Depends on: 7.3,8.2,8.3. Files 87: source 57 (A1 1675; Rust files also hold #[cfg(test)] lines), tests 27 (3304 test lines), other 3. Pulled forward from a later topic: 0 files.

Source:

```
src/commands/sources-add-next.ts	10
src/commands/sources-git-gap.ts	18
src/commands/sources-harden.ts	33
src/commands/sources.ts	61
src/commands/sync/full.ts	5
src/commands/sync/holds.ts	14
src/commands/sync/imports.ts	2
src/commands/sync/perform.ts	1
src/commands/sync/plain-directory.ts	2
src/commands/sync/preflight.ts	1
src/commands/sync/rename-reconcile.ts	3
src/core/engine-sql/source-archive.ts	110
src/core/engine-sql/source-cr-mode.ts	20
src/core/engine-sql/sync-admission.ts	34
src/core/engine-sql/sync-run-reads.ts	44
src/core/persistence/derived-origin-hold.ts	22
src/core/persistence/file-claims.ts	6
src/core/persistence/head-blocker.ts	21
src/core/persistence/origin-twins.ts	4
src/core/persistence/twin-merge.ts	28
src/core/repair/legacy-twins.ts	13
src/core/repair/origin-twins.ts	15
src/core/rust-engine/store-members/raw-files.ts	17
src/core/rust-engine/store-members/source-archive.ts	36
src/core/rust-engine/store-members/source-cr-mode.ts	10
src/core/rust-engine/store-members/source-movement.ts	18
src/core/rust-engine/store-members/sources.ts	53
src/core/rust-engine/store-members/sync-hold-store.ts	365
src/core/rust-engine/store-members/sync-run-reads.ts	33
src/core/rust-engine/store-members/sync-status-reads.ts	240
src/core/rust-engine/store-members/topology-store.ts	128
src/core/rust-engine/store-members/twin-merge.ts	41
src/core/rust-engine/store-members/worktree-claim.ts	55
src/core/search/two-pass.ts	16
src/core/slack/slack-source.ts	1
src/core/source-default-search.ts	4
src/core/source-delete.ts	9
src/core/source-health.ts	9
src/core/sources-load.ts	9
src/core/sources-not-readable.ts	10
src/core/sources-ops.ts	37
src/core/sync-anchor.ts	16
src/core/sync-applicability.ts	1
src/core/sync-attempt.ts	3
src/core/sync-config-keys.ts	1
src/core/sync-cost-gate.ts	13
src/core/sync-dispatch-read.ts	7
src/core/sync-git.ts	15
src/core/sync-pending.ts	11
src/core/sync-policy.ts	9
src/core/sync-status-report.ts	7
src/core/sync-upstream-rewrite.ts	3
src/core/sync-upstream.ts	4
src/core/sync.ts	1
src/core/transcripts/archive.ts	21
src/core/url-source-origin.ts	4
src/core/verbs/entity-source.ts	1
```

Tests:

```
test/destructive-guard.test.ts	34
test/doctor-checkpoints-sql.test.ts	57
test/engine-parity/file-claims.test.ts	182
test/engine-parity/read-shared-sources.test.ts	117
test/engine-parity/refusal-blocker-sites.test.ts	240
test/engine-parity/repair-source-reads.test.ts	100
test/engine-parity/repair-twin-merge.test.ts	364
test/engine-parity/source-archive.test.ts	227
test/engine-parity/source-delete.test.ts	221
test/engine-parity/source-resolver-reads.test.ts	604
test/engine-parity/sync-admission.test.ts	57
test/engine-parity/sync-swap-reads.test.ts	141
test/engine-parity/twin-merge-rows.test.ts	157
test/engine-parity/two-pass-symbol-order.test.ts	226
test/import-workers-engine-kind.test.ts	27
test/mcp-sources-not-readable.test.ts	3
test/postgres-source-lock-contention.test.ts	140
test/purge-scrub-followups-9068.test.ts	11
test/read-shared-sources-sql-pin.test.ts	36
test/slack-source.test.ts	4
test/source-resolver-sole-non-default.test.ts	30
test/sources.test.ts	102
test/sync-anchor-typed-writes.test.ts	61
test/sync-dispatch-read-gbra133.test.ts	15
test/sync-rename-reconcile.serial.test.ts	42
test/sync-swap-refusals.test.ts	92
test/url-source-origin.test.ts	14
```

Other:

```
changelog.d/rust-engine-source-delete.md	5
changelog.d/rust-lane-git-sync-anchor.md	11
changelog.d/vorflux-two-pass-symbol-order.md	5
```

### 8.5: Rust engine trust tiers, beliefs, contradictions, decide store and withdrawals

Depends on: 7.4,8.4. Files 238: source 103 (A1 3482; Rust files also hold #[cfg(test)] lines), tests 99 (15587 test lines), other 36. Pulled forward from a later topic: 0 files.

Must-fix / note: User-visible change: "On master today, a zero-hour receipt window counts receipts stamped at the read moment. After part 8 it shows nothing, on every engine." Put the line under "What changed", name b8b225257f as the behavior it reverses, and carry a fail-first zero-hour window test on all 3 arms.

Source:

```
rust/crates/gbrain-napi/src/families/trust_tier_reads.rs	4
rust/crates/gbrain-store/src/eval_capture/decide_store/receipts.rs	27
rust/crates/gbrain-store/src/trust/fingerprint.rs	24
rust/crates/gbrain-store/src/trust/tier_reads.rs	19
rust/crates/gbrain-store/src/trust/valid_time.rs	1
rust/crates/gbrain-store/src/trust/withdrawals.rs	29
src/commands/decide/proposals.ts	1
src/commands/edge-proposals.ts	14
src/commands/eval-suspected-contradictions.ts	2
src/commands/wakeshift.ts	6
src/core/access/labelled-only.ts	10
src/core/ai/decide/review-lane.ts	2
src/core/belief/append.ts	24
src/core/belief/backfill.ts	11
src/core/belief/changes.ts	1
src/core/belief/coverage-report.ts	7
src/core/belief/coverage.ts	12
src/core/belief/history.ts	6
src/core/belief/ledger.ts	1
src/core/belief/lifetimes.ts	9
src/core/belief/page-at-time.ts	1
src/core/belief/preimages.ts	3
src/core/belief/state.ts	28
src/core/belief/writers.ts	6
src/core/cycle/edge-contradictions.ts	21
src/core/eligibility/activation.ts	12
src/core/eligibility/explain.ts	11
src/core/eligibility/generation.ts	13
src/core/eligibility/scan.ts	23
src/core/eligibility/stamp.ts	9
src/core/engine-members/decide.ts	84
src/core/engine-members/governance.ts	141
src/core/engine-members/question-reads.ts	30
src/core/engine-sql/belief.ts	4
src/core/engine-sql/contradictions-cycle.ts	250
src/core/engine-sql/decide-store.ts	27
src/core/engine-sql/question-reads.ts	171
src/core/engine-sql/shared-skill-members.ts	271
src/core/engine-sql/trust-proposals.ts	76
src/core/engine-sql/trust-tier-reads.ts	72
src/core/engine-sql/trust-withdrawals.ts	154
src/core/engine-sql/trust-write-gate.ts	101
src/core/engine-sql/withdrawal-discovery.ts	45
src/core/engine-sql/withdrawal-fence.ts	6
src/core/engine-sql/withdrawal-pages.ts	3
src/core/env-trust.ts	13
src/core/eval-contradictions/cost-prompt.ts	1
src/core/eval-contradictions/scoped-read.ts	4
src/core/facts/forget.ts	12
src/core/facts/proposal-supersede.ts	7
src/core/facts/withdrawal-discovery.ts	7
src/core/facts/withdrawal-statements.ts	43
src/core/facts/withdrawal.ts	25
src/core/feedback/store.ts	24
src/core/ops/wakeshift.ts	21
src/core/persistence/forget-prepare.ts	8
src/core/questions/freshness.ts	13
src/core/questions/pages.ts	2
src/core/questions/receipt.ts	2
src/core/questions/refresh.ts	30
src/core/questions/service.ts	6
src/core/questions/store.ts	39
src/core/rust-engine/store-members/belief-ledger.ts	109
src/core/rust-engine/store-members/contradictions.ts	10
src/core/rust-engine/store-members/derivation-trust.ts	37
src/core/rust-engine/store-members/edge-proposals.ts	90
src/core/rust-engine/store-members/facts-forget.ts	30
src/core/rust-engine/store-members/facts-remember.ts	162
src/core/rust-engine/store-members/label-door.ts	36
src/core/rust-engine/store-members/pinned-questions.ts	23
src/core/rust-engine/store-members/question-reads.ts	20
src/core/rust-engine/store-members/retrieval-feedback.ts	35
src/core/rust-engine/store-members/trust-proposals.ts	65
src/core/rust-engine/store-members/trust-scan.ts	26
src/core/rust-engine/store-members/trust-tier-reads.ts	267
src/core/rust-engine/store-members/trust-withdrawals.ts	64
src/core/rust-engine/store-members/trust-write-gate.ts	88
src/core/rust-engine/store-members/withdrawal-commit.ts	66
src/core/rust-engine/store-members/withdrawal-discovery.ts	38
src/core/rust-engine/store-members/withdrawal-fence.ts	14
src/core/rust-engine/store-members/withdrawal-pages.ts	18
src/core/search/feedback-boost.ts	10
src/core/trust/allow-rules.ts	11
src/core/trust/backfill.ts	36
src/core/trust/channel.ts	6
src/core/trust/claim-notice.ts	2
src/core/trust/claim-state.ts	5
src/core/trust/claim.ts	8
src/core/trust/confirm.ts	15
src/core/trust/min-trust.ts	5
src/core/trust/owner-actions.ts	3
src/core/trust/page-handlers.ts	3
src/core/trust/page-write.ts	15
src/core/trust/privacy-hold-reply.ts	21
src/core/trust/proposals.ts	8
src/core/trust/refs.ts	2
src/core/trust/review.ts	22
src/core/trust/supersede-handlers.ts	8
src/core/trust/timeline-projection.ts	3
src/core/wakeshift/drain.ts	34
src/core/wakeshift/spool.ts	2
src/core/wakeshift/terms.ts	2
src/core/write-gate-store.ts	34
```

Tests:

```
rust/crates/gbrain-store/tests/decide_store.rs	2
rust/crates/gbrain-store/tests/trust_tier_reads.rs	31
test/access-labelled-only-fail-closed.test.ts	87
test/access-labelled-only-refusal.test.ts	50
test/belief-ledger-fingerprint-v3.test.ts	192
test/belief-ledger-purge-review.test.ts	7
test/belief-mention-disable-9548.test.ts	3
test/claim-head-deferred-decisions.test.ts	162
test/decide-read-request-abort.test.ts	9
test/edge-proposals-json-bigint.test.ts	5
test/edge-proposals-list-flags.test.ts	5
test/engine-parity/alias-trust.test.ts	273
test/engine-parity/belief-ledger.test.ts	491
test/engine-parity/count-pages-untrusted.test.ts	268
test/engine-parity/coverage.test.ts	8
test/engine-parity/decide-store.test.ts	125
test/engine-parity/edge-proposals-cli.test.ts	222
test/engine-parity/fact-fingerprint-ambiguous.test.ts	155
test/engine-parity/fact-fingerprint-corpus.test.ts	133
test/engine-parity/facts-superseded-claims.test.ts	69
test/engine-parity/forget-commit.test.ts	209
test/engine-parity/forget-fence-path.test.ts	132
test/engine-parity/forget-members.test.ts	161
test/engine-parity/forget-reach-reads.test.ts	357
test/engine-parity/forget-rebuild.test.ts	108
test/engine-parity/forget-remember.test.ts	126
test/engine-parity/forget-whole-cli.test.ts	97
test/engine-parity/forget-whole.test.ts	166
test/engine-parity/generation-output-parity.test.ts	581
test/engine-parity/generation-write-parity.test.ts	196
test/engine-parity/label-guard-tiers.test.ts	98
test/engine-parity/labelled-access-allowed.test.ts	176
test/engine-parity/labelled-only-floor-stops.test.ts	146
test/engine-parity/labelled-only-floors.test.ts	404
test/engine-parity/labelled-only-for.test.ts	38
test/engine-parity/labelled-only-policy.test.ts	339
test/engine-parity/labelled-only-reads.test.ts	510
test/engine-parity/memory-proposal-reads.test.ts	77
test/engine-parity/mention-coverage.test.ts	258
test/engine-parity/orphan-lifetimes.test.ts	73
test/engine-parity/page-withdrawal-overlay.test.ts	212
test/engine-parity/page-write-readers.test.ts	240
test/engine-parity/pages.test.ts	753
test/engine-parity/question-reads.test.ts	193
test/engine-parity/remember-members.test.ts	395
test/engine-parity/remember-meta.test.ts	145
test/engine-parity/remember-supersede.test.ts	152
test/engine-parity/remember-whole.test.ts	82
test/engine-parity/repair-generation-kinds.test.ts	247
test/engine-parity/search-feedback-and-date-headers.test.ts	85
test/engine-parity/snapshot-body-generation.test.ts	120
test/engine-parity/sync20-trust-a.test.ts	89
test/engine-parity/trust-backfill.test.ts	71
test/engine-parity/trust-keep-ports-sync20.test.ts	94
test/engine-parity/trust-proposals.test.ts	192
test/engine-parity/trust-reads.test.ts	653
test/engine-parity/trust-tier-reads.test.ts	1048
test/engine-parity/trust-withdrawals.test.ts	215
test/engine-parity/trust-write-gate.test.ts	248
test/engine-parity/withdrawal-discovery-reads.test.ts	103
test/engine-parity/withdrawal-fence.test.ts	117
test/engine-parity/withdrawal-forget.test.ts	181
test/engine-sql-page-trust-rows-golden.test.ts	98
test/env-trust.test.ts	19
test/eval-contradictions/no-valid-until-write.test.ts	13
test/fact-embedding-withdrawal-antijoin-6960.test.ts	1
test/fact-fingerprint-corpus.test.ts	14
test/fact-fingerprint-v3-encoding.test.ts	51
test/fact-fingerprint-v3.test.ts	187
test/feedback-boost.test.ts	18
test/fence-repair-receipts.test.ts	24
test/fixtures/goldens/engine-sql/page-trust-rows.json	62
test/forget-expiry-zone.test.ts	122
test/labelled-only-fail-closed.test.ts	21
test/labelled-only-owner-snapshot.test.ts	48
test/mention-coverage-members.test.ts	103
test/onboard-coverage-invariants.test.ts	17
test/pathological/a12-withdrawal-mirror-gate.test.ts	17
test/pathological/a68-memory-proposal-upkeep.test.ts	5
test/question-reads-sql-pin.test.ts	123
test/questions-rust-stops.test.ts	151
test/recall-question.test.ts	3
test/receipt-coverage.test.ts	1
test/rust-engine-store.test.ts	906
test/rust-generation-managed.test.ts	246
test/rust-generation-publish.test.ts	256
test/rust-generation-scrub.test.ts	209
test/rust-mcp-receipts.serial.test.ts	174
test/rust-remember-embedding-config.serial.test.ts	257
test/rust-stop-pins/labelled-only-floors.tsv	1
test/rust-withdrawal-effects.test.ts	92
test/shadow-follow-fingerprint-durability.test.ts	1
test/slug-move-keeps-trust-9735.test.ts	4
test/trust-cache-invalidation.test.ts	2
test/trust-claim.test.ts	3
test/wakeshift-pr2.serial.test.ts	8
test/withdrawal-commit-sql-pin.test.ts	89
test/withdrawal-discovery-reads-sql-pin.test.ts	54
test/withdrawal-fence-sql-pin.test.ts	3
```

Other:

```
behavior-changes.d/remote_coverage_private_pages.md	4
behavior-changes.d/search_coverage_exact_capped_count.md	4
changelog.d/fact-fingerprint-v3.md	4
changelog.d/labelled-only-create-rust.md	6
changelog.d/labelled-only-member-put-rust.md	7
changelog.d/labelled-only-policy-rust.md	9
changelog.d/labelled-only-reads-rust.md	9
changelog.d/remote-mention-coverage-private.md	6
changelog.d/rust-delete-page-labels.md	11
changelog.d/rust-engine-decide-writer-tiebreaks.md	9
changelog.d/rust-engine-decide-zero-window.md	4
changelog.d/rust-engine-delta-labels.md	5
changelog.d/rust-engine-eval-trust-gaps.md	10
changelog.d/rust-engine-eval-trust-members.md	9
changelog.d/rust-engine-fact-fingerprint-ambiguous-rust.md	4
changelog.d/rust-engine-fingerprint-proptest.md	9
changelog.d/rust-engine-generation-parity.md	17
changelog.d/rust-engine-generation-publish.md	6
changelog.d/rust-engine-generation-rest.md	11
changelog.d/rust-engine-generation-writes.md	9
changelog.d/rust-engine-red33-coverage-us.md	5
changelog.d/rust-engine-red34-coverage-margin.md	11
changelog.d/rust-engine-trust-scan-cursor.md	7
changelog.d/rust-lane-trust-review.md	9
changelog.d/rust-lane-trust-tier.md	5
changelog.d/rust-lane-trust.md	7
changelog.d/rust-remote-fact-floors-labelled-only.md	10
changelog.d/vorflux-lane9-countuntrusted.md	4
changelog.d/vorflux-snapshot-body-generation.md	7
docs/architecture/key-files/belief-ledger.md	2
docs/architecture/key-files/core-decide.md	1
rust/docs/store/decide-store.md	5
rust/docs/store/pages.md	1
rust/docs/store/trust.md	2
test/belief-ledger-restore.serial.test.ts	0
test/cli-page-writes.serial.test.ts	0
```

### 8.6: Rust engine takes reads and take proposals

Depends on: 5.9. Files 35: source 14 (A1 947; Rust files also hold #[cfg(test)] lines), tests 20 (2142 test lines), other 1. Pulled forward from a later topic: 0 files.

Source:

```
src/commands/takes.ts	7
src/core/cycle/extract-takes.ts	19
src/core/cycle/grade-takes.ts	8
src/core/cycle/propose-takes-failures.ts	8
src/core/cycle/propose-takes.ts	17
src/core/engine-sql/takes-reads.ts	336
src/core/engine-sql/takes.ts	26
src/core/generations/adapters/take-rows.ts	5
src/core/ops/takes.ts	7
src/core/rust-engine/store-members/take-proposals.ts	110
src/core/rust-engine/store-members/takes-reads.ts	331
src/core/rust-engine/store-members/takes.ts	43
src/core/take-proposals.ts	19
src/core/takes-horizon.ts	11
```

Tests:

```
test/calibration-owner-holder.test.ts	3
test/engine-parity/extract-takes-reads.test.ts	241
test/engine-parity/extract-takes.test.ts	133
test/engine-parity/take-held-rows.test.ts	118
test/engine-parity/take-proposals.test.ts	479
test/engine-parity/take-trust-fields.test.ts	221
test/engine-parity/take-trust-reads.test.ts	118
test/engine-parity/take-vector-search.test.ts	180
test/engine-parity/takes.test.ts	447
test/engine-parity/think-gather-takes.test.ts	84
test/engine-sql-takes-reads.test.ts	51
test/fixtures/goldens/engine-sql/held-take-rows.json	20
test/grade-takes-ensemble.test.ts	6
test/grade-takes.test.ts	6
test/propose-takes-config-max-tokens.test.ts	3
test/propose-takes-empty-outcome-6782.test.ts	3
test/propose-takes-served-model.test.ts	3
test/propose-takes-truncation.test.ts	3
test/propose-takes.test.ts	5
test/take-proposals.test.ts	18
```

Other:

```
changelog.d/rust-list-take-nudges.md	1
```

### 8.7: Rust engine shared skills and group publish

Depends on: 7.6,8.5. Files 60: source 25 (A1 774; Rust files also hold #[cfg(test)] lines), tests 25 (3349 test lines), other 10. Pulled forward from a later topic: 0 files.

Source:

```
src/commands/doctor/checks/shared-skills.ts	2
src/core/engine-sql/publication-journal.ts	44
src/core/facts/conversation-publication.ts	35
src/core/ops/skills-catalog.ts	7
src/core/persistence/group-publish.ts	72
src/core/rust-engine/store-members/group-publish-store.ts	57
src/core/rust-engine/store-members/publication-journal.ts	59
src/core/rust-engine/store-members/shared-skill-members.ts	149
src/core/shared-skills/adopted-packs.ts	4
src/core/shared-skills/catalog.ts	6
src/core/shared-skills/content-freshness.ts	2
src/core/shared-skills/knowledge-guard.ts	14
src/core/shared-skills/membership-authority.ts	14
src/core/shared-skills/membership.ts	26
src/core/shared-skills/migration-host-work.ts	2
src/core/shared-skills/migration-members.ts	1
src/core/shared-skills/migration.ts	107
src/core/shared-skills/policy.ts	31
src/core/shared-skills/publication.ts	91
src/core/shared-skills/restore.ts	1
src/core/shared-skills/retention.ts	3
src/core/shared-skills/rust-canonical-files.ts	38
src/core/shared-skills/setup-source-policy.ts	3
src/core/shared-skills/setup.ts	2
src/core/shared-skills/source-opt-out.ts	4
```

Tests:

```
test/apply-migrations-orchestration-lock.test.ts	25
test/apply-migrations-rust-client-conflict.serial.test.ts	178
test/apply-migrations-rust-owner.serial.test.ts	199
test/apply-migrations-rust-skill-adoption.serial.test.ts	183
test/apply-migrations-rust-swap.serial.test.ts	125
test/e2e/put-pages-group-postgres.test.ts	6
test/engine-parity/doctor-raw-sites.test.ts	197
test/engine-parity/publication-source-lock.test.ts	136
test/engine-parity/shared-skill-members.test.ts	576
test/engine-parity/skill-pack-roots.test.ts	173
test/explicit-skills-dir-readonly.test.ts	3
test/hold-page-id-migration.test.ts	3
test/migration-host-work-owed.test.ts	7
test/migrations-above-master-v334.test.ts	71
test/migrations-golden.test.ts	11
test/needs-rederive-migration-order.test.ts	148
test/persistence-journal-statements.test.ts	773
test/publication-concurrency-engine-kind.test.ts	30
test/rust-engine-transaction-lifetime.test.ts	57
test/rust-init-first-run-migrations.serial.test.ts	148
test/rust-skill-activation-serialized.test.ts	121
test/shared-skills-catalog.test.ts	2
test/shared-skills-packaged-key-7734.test.ts	3
test/shared-skills-setup.test.ts	165
test/token-mint-shared-skills.test.ts	9
```

Other:

```
changelog.d/doctor-adopted-packs-rust.md	4
changelog.d/rust-engine-apply-migrations-rust-owner.md	5
changelog.d/rust-engine-publication-effects.md	5
changelog.d/rust-engine-v053-rust-skill-adoption.md	6
changelog.d/rust-publication-retry-limit.md	1
changelog.d/skill-pack-roots-rust.md	4
docs/architecture/key-files/shared-skills.md	1
docs/architecture/key-files/skills-continued.md	2
docs/guides/shared-brain-skills.md	20
src/core/shared-skills/receipt-root.ts	0
```

### 9.1: Engine swap and shadow writes on the Rust engine (1 of 2)

Depends on: 5.5. Files 79: source 25 (A1 3817; Rust files also hold #[cfg(test)] lines), tests 40 (2260 test lines), other 14. Pulled forward from a later topic: 0 files.

Must-fix / note: Must land after MF-1 and MF-2 ("before any opt-in engine swap"). Decide open PRs 10712, 10835 and 10840 first (same files, section 5).

Source:

```
src/commands/engine-shadow-replay.ts	1
src/commands/engine-shadow.ts	37
src/commands/engine-swap-failback.ts	175
src/commands/engine-swap.ts	426
src/core/engine-swap/capability.ts	75
src/core/engine-swap/checkpoint.ts	76
src/core/engine-swap/collation-report.ts	115
src/core/engine-swap/failback-copy.ts	283
src/core/engine-swap/failback-read.ts	345
src/core/engine-swap/failback.ts	285
src/core/engine-swap/fence.ts	100
src/core/engine-swap/gates.ts	76
src/core/engine-swap/pg-checkpoint.ts	191
src/core/engine-swap/plan.ts	218
src/core/engine-swap/readiness.ts	94
src/core/engine-swap/record.ts	156
src/core/engine-swap/refusals.ts	167
src/core/engine-swap/route.ts	111
src/core/engine-swap/run.ts	331
src/core/engine-swap/seed-gap-recheck.ts	97
src/core/engine-swap/source.ts	15
src/core/engine-swap/verify.ts	167
src/core/rust-engine/swap-fence-op.ts	33
src/shadow/state.ts	11
src/shadow/write-bar.ts	232
```

Tests:

```
test/capability-refusal-passthrough.test.ts	27
test/capability-refusal-run-scoped.test.ts	84
test/doctor-capability-refusal.test.ts	75
test/e2e/shadow-lane-write-count.test.ts	116
test/e2e/shadow-off-cost.test.ts	2
test/e2e/shadow-seed.test.ts	11
test/engine-parity/sync-checkpoint.test.ts	108
test/engine-swap-collation-report.test.ts	96
test/engine-swap-failback-cli.test.ts	104
test/engine-swap-policy-dec3.test.ts	117
test/engine-swap-policy-freeze.test.ts	24
test/engine-swap-readiness.test.ts	10
test/engine-swap-refusals-s5b.test.ts	222
test/fixtures/engine-swap/plan-before-seed-block.json	567
test/fixtures/guards/check-rust-raw-reads.ts/good-capability-code/src/core/ops/capability-code.ts	16
test/helpers/failback-world.ts	170
test/helpers/shadow-checks-scenarios.ts	1
test/helpers/shadow-drill-fixtures.ts	1
test/helpers/shadow-follow-scenarios.ts	4
test/helpers/shadow-off-cost.ts	2
test/helpers/shadow-seed-fixture.ts	32
test/helpers/shadow-stable-harness.ts	1
test/helpers/swap-ready-status.ts	29
test/import-capability-refusal.test.ts	20
test/rust-engine-shadow.serial.test.ts	5
test/rust-engine-shadow.test.ts	2
test/scripts/capability-refusal-rule.test.ts	38
test/shadow-bench.test.ts	3
test/shadow-epoch-running-build.test.ts	4
test/shadow-follow-producer.test.ts	46
test/shadow-follow-seal.test.ts	12
test/shadow-follow-units.test.ts	4
test/shadow-owed-window.test.ts	3
test/shadow-recall.test.ts	10
test/shadow-rechunk-chunk-ids.test.ts	74
test/shadow-rerun.test.ts	11
test/shadow-seed-pieces.test.ts	5
test/shadow-seed.test.ts	56
test/shadow-write-compare.test.ts	1
test/telemetry-capability-refusal.test.ts	147
```

Other:

```
changelog.d/checkpoint-receipt-order.md	7
changelog.d/fix-shadow-test-flakes.md	5
changelog.d/rust-engine-swap-refuse-managed.md	12
changelog.d/rust-lane-checkpoint-purge.md	24
changelog.d/rust-shadow-seed-exact-jsonb-numbers.md	8
changelog.d/shadow-lane-write-count.md	8
changelog.d/shadow-ledger-append-fault.md	4
changelog.d/vorflux-engine-swap-postgres.md	6
changelog.d/vorflux-engine-swap-run.md	11
changelog.d/vorflux-l11-sync-checkpoint.md	4
docs/architecture/key-files/engines-2-shadow.md	10
docs/architecture/key-files/shadow-seed.md	1
docs/guides/engine-swap.md	422
scripts/capability-refusal-rule.ts	95
```

### 9.2: Engine swap and shadow writes on the Rust engine (2 of 2)

Depends on: 8.6,8.7,9.1. Files 50: source 16 (A1 491; Rust files also hold #[cfg(test)] lines), tests 32 (4487 test lines), other 2. Pulled forward from a later topic: 0 files.

Must-fix / note: Must land after MF-1 and MF-2. Carries test/engine-swap-run.serial.test.ts and the 22cfb6f191 lane split.

Source:

```
src/core/engine-swap/policy.ts	22
src/shadow/adapter-files.ts	3
src/shadow/attach.ts	10
src/shadow/child.ts	20
src/shadow/config-held.ts	4
src/shadow/eligibility.ts	10
src/shadow/evidence.ts	1
src/shadow/follow-child.ts	13
src/shadow/follow-status.ts	4
src/shadow/ledger.ts	8
src/shadow/report.ts	2
src/shadow/seed-gaps.ts	21
src/shadow/wrapper.ts	31
src/shadow/write-capture.ts	48
src/shadow/write-map.ts	254
src/shadow/writer-observations.ts	40
```

Tests:

```
test/e2e/shadow-managed-gate.test.ts	9
test/e2e/shadow-writer-eligibility.test.ts	111
test/engine-parity/hidden-refusals.test.ts	126
test/engine-parity/rust-refusals.ts	112
test/engine-parity/search-caller-refusals.test.ts	193
test/engine-swap-cli.test.ts	157
test/engine-swap-failback.test.ts	172
test/engine-swap-kill.serial.test.ts	172
test/engine-swap-managed-storage.test.ts	527
test/engine-swap-pg-fence.test.ts	203
test/engine-swap-pg-source.test.ts	149
test/engine-swap-run-postgres.serial.test.ts	266
test/engine-swap-run.serial.test.ts	633
test/engine-swap-seed-block.test.ts	126
test/engine-swap-store-fence-owner.test.ts	105
test/engine-swap-write-bar.test.ts	518
test/fixtures/engine-swap-kill/child.ts	122
test/helpers/shadow-write-compare-scenarios.ts	87
test/query-image-date-readiness.serial.test.ts	7
test/readiness-embedding-enablement.serial.test.ts	3
test/readiness-http-cost.test.ts	3
test/readiness.test.ts	7
test/rust-cli-parity.serial.test.ts	331
test/rust-engine-private-reads.test.ts	60
test/rust-engine-readiness-fix.test.ts	33
test/rust-engine-shadow-managed-gate.serial.test.ts	33
test/rust-engine-snapshot-overlay.test.ts	82
test/rust-owner-ipc-codec.test.ts	35
test/shadow-eligibility-readiness.test.ts	36
test/shadow-seed-gaps.test.ts	15
test/shadow-writer-eligibility.test.ts	1
test/surfaced-reads-refusals.test.ts	53
```

Other:

```
changelog.d/rust-engine-loud-refusals-search.md	9
docs/guides/write-refusals.md	1
```

### 9.3: Rust owner-process IPC, serve and CLI member enforcement

Depends on: 8.2,9.1. Files 97: source 29 (A1 1024; Rust files also hold #[cfg(test)] lines), tests 58 (8292 test lines), other 10. Pulled forward from a later topic: 0 files.

Source:

```
src/cli/enforced-member.ts	43
src/cli/main.ts	12
src/cli/top-help.ts	1
src/commands/access-serves.ts	17
src/commands/serve-health.ts	7
src/commands/serve-http-access.ts	4
src/commands/serve-http-api-keys.ts	7
src/commands/serve-http-clients.ts	3
src/commands/serve-http-mcp.ts	27
src/commands/serve-http-metrics.ts	2
src/commands/serve-http-registration.ts	12
src/commands/serve-http-webhooks.ts	8
src/commands/serve-http.ts	2
src/core/access/serves.ts	4
src/core/persistence/refusal-breaker.ts	2
src/core/rust-engine/owner-ipc/client.ts	10
src/core/rust-engine/owner-ipc/confirming-reads.ts	15
src/core/rust-engine/owner-ipc/election.ts	30
src/core/rust-engine/owner-ipc/forward-settings.ts	137
src/core/rust-engine/owner-ipc/owner-ops.ts	133
src/core/rust-engine/owner-ipc/protocol.ts	5
src/core/rust-engine/owner-ipc/routes.ts	37
src/core/rust-engine/owner-ipc/server.ts	143
src/core/rust-engine/owner-ipc/whole-op.ts	297
src/core/rust-engine/store-members/facts-trust-owner.ts	35
src/core/serve-sync-runner.ts	14
src/mcp/http-transport.ts	9
src/mcp/server.ts	4
src/mcp/source-preflight.ts	4
```

Tests:

```
test/bench-rust-owner-cleanup.test.ts	60
test/doctor-rust-owner-client.serial.test.ts	172
test/doctor-serve-build-drift.test.ts	2
test/enforced-member-folder-view.test.ts	62
test/engine-parity/access-serves-rust-refusal.test.ts	148
test/engine-parity/admin-unowned-http.test.ts	321
test/engine-parity/enforced-member-reads.test.ts	231
test/engine-parity/input-refusal.ts	22
test/engine-parity/refusal-swallow-extract.test.ts	110
test/engine-parity/refusal-swallow-paths.test.ts	152
test/engine-parity/refusal-swallows-lane4.test.ts	88
test/engine-parity/search-refusal-swallows.test.ts	93
test/engine-parity/sync-admission-effects.test.ts	202
test/engine-parity/sync-pass-pages.test.ts	148
test/engine-parity/sync-run-reads.test.ts	157
test/fact-observed-date-read-policy.test.ts	4
test/fixtures/guards/check-rust-raw-reads.ts/bad-refusal-shape/scripts/rust-raw-reads-baseline.tsv	2
test/fixtures/guards/check-rust-raw-reads.ts/bad-refusal-shape/src/core/ops/new-read.ts	3
test/google-status-linked-sources-refusal.serial.test.ts	70
test/helpers/live-mcp-servers.ts	3
test/helpers/openclaw-skill-plugin-fixture.ts	211
test/helpers/owner-ipc-child.ts	2
test/helpers/rust-owner-bench.ts	99
test/helpers/rust-owner-child.ts	102
test/http-transport.test.ts	46
test/mcp-stdio-source-preflight.test.ts	7
test/openclaw-compact-node-loadable.test.ts	5
test/openclaw-skill-plugin-session-classes.serial.test.ts	607
test/openclaw-skill-plugin-session-state.serial.test.ts	452
test/openclaw-skill-plugin.serial.test.ts	10
test/page-trust-stamp-refusal.test.ts	82
test/refusal-swallow-self-upgrade.test.ts	86
test/repair-refusal-swallow.test.ts	68
test/row-trust-stamp-refusal.test.ts	43
test/rust-cli-put.test.ts	265
test/rust-cli-register-client.serial.test.ts	117
test/rust-cli-source-target.test.ts	138
test/rust-export.serial.test.ts	190
test/rust-owner-client-writes.serial.test.ts	434
test/rust-owner-clients.test.ts	38
test/rust-owner-failover.test.ts	159
test/rust-owner-forwarded-writes.test.ts	822
test/rust-owner-ipc-confirming-reads.test.ts	38
test/rust-owner-ipc-orphans.test.ts	324
test/rust-owner-ipc-read-classes.test.ts	591
test/rust-owner-ipc-remote-mark-tools.test.ts	9
test/rust-owner-ipc-remote.test.ts	14
test/rust-owner-ipc.test.ts	405
test/rust-owner-notsent-rerun.serial.test.ts	174
test/rust-raw-read-refusal.serial.test.ts	113
test/rust-refusal-swallow-lane14.test.ts	174
test/rust-stop-pins/ec05-enforced-member.tsv	2
test/rust-store-newer-format-refusal.test.ts	88
test/scripts/rust-cli-parity-workflow.test.ts	70
test/search-refusal-swallows.test.ts	64
test/serve-http-admin-tie-breaks.test.ts	125
test/serve-sync-runner.serial.test.ts	8
test/serve-transport-application-name.test.ts	60
```

Other:

```
.github/workflows/rust-cli-parity.yml	127
changelog.d/ci-rust-cli-parity.md	5
changelog.d/enforced-member-put-rust.md	6
changelog.d/refusal-swallow-minions.md	7
changelog.d/refusal-swallow-ops.md	5
changelog.d/rust-owner-socket-confirming-reads-fix.md	1
changelog.d/rust-owner-socket-refuse-store-getters.md	1
changelog.d/vorflux-refusal-swallow-sites.md	10
scripts/bench-rust-owner.ts	36
test/engine-gateway.serial.test.ts	0
```

### 9.4: Remaining Rust engine callers, the Rust census and research docs

Depends on: 8.3. Files 321: source 68 (A1 371; Rust files also hold #[cfg(test)] lines), tests 161 (4752 test lines), other 92. Pulled forward from a later topic: 0 files.

Source:

```
src/commands/autopilot-daemon.ts	14
src/commands/autopilot-dispatch.ts	4
src/commands/autopilot-fanout.ts	14
src/commands/autopilot.ts	15
src/commands/calibration.ts	10
src/commands/call.ts	4
src/commands/code-def.ts	8
src/commands/code-refs.ts	1
src/commands/config.ts	7
src/commands/core.ts	4
src/commands/diag.ts	2
src/commands/engine-status.ts	4
src/commands/enrich.ts	6
src/commands/export.ts	2
src/commands/integrity.ts	13
src/commands/mcp-provision.ts	10
src/commands/migrate-needs-rederive.ts	3
src/commands/migrations/v0_14_0.ts	12
src/commands/migrations/v0_28_0.ts	10
src/commands/migrations/v0_32_2.ts	1
src/commands/orphans.ts	5
src/commands/quarantine.ts	1
src/commands/status.ts	14
src/commands/upgrade-restart.ts	4
src/commands/upgrade.ts	12
src/core/agent-output.ts	6
src/core/backfill-base.ts	12
src/core/backfill-effective-date.ts	6
src/core/behavior-change-notice.ts	3
src/core/brainstorm/orchestrator.ts	7
src/core/calibration/undo-wave.ts	8
src/core/cli-socket/peer-cred.ts	2
src/core/company-brain/evidence.ts	1
src/core/company-brain/status.ts	1
src/core/config-runtime-keys.ts	1
src/core/config.ts	2
src/core/db-lock.ts	2
src/core/engine-capabilities.ts	9
src/core/engine-construct.ts	11
src/core/engine-sql/config.ts	7
src/core/engine-sql/field-usage.ts	1
src/core/enrichment-service.ts	3
src/core/error-registry.ts	2
src/core/export-publish.ts	1
src/core/export-snapshot.ts	6
src/core/health-memo.ts	2
src/core/household/placement.ts	2
src/core/household/team.ts	1
src/core/ingestion/applied-captures.ts	6
src/core/item-failure.ts	1
src/core/last-retrieved.ts	3
src/core/maintenance/status.ts	2
src/core/mcp-usage.ts	7
src/core/owned-folder/remove.ts	6
src/core/people/synthesize.ts	1
src/core/planner-stats.ts	5
src/core/policy/store.ts	2
src/core/progress.ts	11
src/core/quarantine.ts	2
src/core/reason-trailers.ts	5
src/core/reindex-consent.ts	5
src/core/schema-missing-tables.ts	6
src/core/statement-deadline.ts	11
src/core/storage-manifest/adopt.ts	1
src/core/storage-manifest/door.ts	3
src/core/storage-manifest/find.ts	7
src/core/surface-audit.ts	5
src/core/url-clone.ts	6
```

Tests:

```
test/advisor-cli.test.ts	5
test/advisor-core.test.ts	3
test/advisor-op-gate.test.ts	1
test/agent-journey-tier2.serial.test.ts	10
test/agent-output.test.ts	19
test/ai/unparseable-success-response-9466.test.ts	1
test/autopilot-fanout.test.ts	2
test/backfill-base.test.ts	8
test/behavior-change-notice.test.ts	3
test/brain-audience-people.test.ts	16
test/calibration-cli.test.ts	21
test/check-resolvable-cli.test.ts	2
test/claw-test.slow.test.ts	10
test/cli-contract.test.ts	8
test/cli-flag-validation.test.ts	3
test/cli-options.test.ts	8
test/cli-pipe-truncation.test.ts	2
test/cli-socket.test.ts	3
test/community-wave-2026-11-30-core.test.ts	2
test/community-wave-2026-12-01.test.ts	4
test/config-set.test.ts	4
test/config-values-for-share.test.ts	125
test/connect-bearer.test.ts	7
test/contacts-phone-only-groups-6324.test.ts	2
test/corrective-containment.test.ts	11
test/cycle-synthesize-slug-collection.test.ts	1
test/dispatch-response-meta.serial.test.ts	14
test/doctor-calibration-checks.test.ts	24
test/e2e/helpers.ts	6
test/engine-guard-wiring.test.ts	56
test/engine-keyed-caches.test.ts	2
test/engine-parity-reset.test.ts	48
test/engine-parity/bench-save-repro.test.ts	125
test/engine-parity/cli-capabilities.test.ts	60
test/engine-parity/config-ingest.test.ts	29
test/engine-parity/effect-claim-upkeep.test.ts	117
test/engine-parity/export-bytes.test.ts	128
test/engine-parity/field-usage.test.ts	9
test/engine-parity/first-due.test.ts	85
test/engine-parity/floor-folder-rule.test.ts	69
test/engine-parity/fts-german.test.ts	105
test/engine-parity/hard-delete-holds.test.ts	162
test/engine-parity/mixed-set-forwarding.test.ts	92
test/engine-parity/owner-only-row-delete-marks.test.ts	110
test/engine-parity/raw-sql.test.ts	22
test/engine-parity/reason-tombstones.test.ts	137
test/engine-parity/refusal-swallow-health.test.ts	142
test/engine-parity/remote-policy.test.ts	67
test/engine-parity/request-index-states.test.ts	37
test/engine-parity/transfer-git-durability.test.ts	118
test/engine-parity/unbound-claim.test.ts	122
test/engine-status.test.ts	16
test/enrich-background-consent.test.ts	5
test/enrich/evidence-refusal-no-raw-sql.test.ts	37
test/error-registry-brain-missing.test.ts	9
test/evidence-long-page.test.ts	3
test/file-upload-fail-closed.test.ts	13
test/fix-wave-4-integration.test.ts	5
test/fix-wave-4-journeys.test.ts	3
test/fix-wave-structural.test.ts	2
test/fixtures/fold-hook-noop-6712.json	38
test/fixtures/goldens/catalog/pglite-engine-init-default.json	13
test/fixtures/goldens/catalog/pglite-engine-init-fts-portuguese.json	13
test/fixtures/goldens/catalog/pglite-engine-init-high-dims.json	13
test/fixtures/goldens/catalog/pglite-schema-blob-default.json	1
test/fixtures/goldens/catalog/pglite-schema-blob-fts-portuguese.json	1
test/fixtures/goldens/catalog/pglite-schema-blob-high-dims.json	1
test/fixtures/goldens/catalog/postgres-engine-init-default.json	13
test/fixtures/goldens/catalog/postgres-engine-init-fts-portuguese.json	13
test/fixtures/goldens/catalog/postgres-engine-init-high-dims.json	13
test/fixtures/goldens/cli/help-and-errors.json	3
test/fixtures/goldens/pglite-upgrade-replay/catalog-after-boot.json	13
test/fixtures/goldens/postgres-engine-gauge/acquires-by-case.json	112
test/fold-hook-noop-6712.test.ts	22
test/held-move-plan-typed-deadline.test.ts	75
test/helpers/cli-spawn.test.ts	22
test/helpers/effect-pass-process.ts	22
test/helpers/engine-sql-rollback-cases.ts	20
test/helpers/follow-rig.ts	8
test/helpers/hold-forwarded-settings-preload.ts	45
test/helpers/legacy-coalesce-matrix.ts	4
test/helpers/refusing-engine.ts	31
test/helpers/shadow-evidence-scenarios.ts	6
test/hybrid-arm-rethrow.test.ts	20
test/init-env-detection.test.ts	12
test/last-retrieved.test.ts	12
test/lock-keys.test.ts	18
test/minions/refusal-swallow-oneshot.test.ts	210
test/minions/refusal-swallow-worker.test.ts	245
test/openclaw-route.test.ts	2
test/ops-error-fixes-g3.test.ts	2
test/outside-wave-1e-small-fixes.test.ts	2
test/owner-widening-census-gst3058.test.ts	3
test/pathological/s-70-classifier-origin.test.ts	8
test/pathological/s-classic-byte-paths.test.ts	1
test/policy-carried-notes.test.ts	7
test/policy-enforcement.test.ts	12
test/postgres-engine-gauge-golden.test.ts	1
test/preparation-config-view.test.ts	36
test/progress.test.ts	24
test/publish-redact-unpushed-gst2988.test.ts	1
test/raw-sql-skip.test.ts	11
test/reason-trailers-gbra217.test.ts	23
test/reconcile-links-cli-reachability.test.ts	2
test/refusal-swallow-autopilot.test.ts	142
test/refusal-swallow-ops.test.ts	107
test/response-deferral.test.ts	1
test/rust-brain-migrate-commands.serial.test.ts	84
test/rust-census-first-diff.test.ts	65
test/rust-census-member-pass.test.ts	62
test/rust-census-normalize.test.ts	67
test/rust-engine-differential.test.ts	7
test/rust-engine-lock-owner.serial.test.ts	66
test/rust-engine-withdrawn-lead.test.ts	13
test/rust-init-db-only.serial.test.ts	123
test/rust-parity-tally.test.ts	77
test/rust-permanent-losses.test.ts	60
test/rust-raw-sql-inventory.test.ts	112
test/rust-stop-pins/batch12-lanes.tsv	2
test/rust-stop-pins/lane-1.tsv	22
test/rust-stop-pins/lane-10.tsv	5
test/rust-stop-pins/lane-11.tsv	5
test/rust-stop-pins/lane-12.tsv	5
test/rust-stop-pins/lane-13.tsv	5
test/rust-stop-pins/lane-19.tsv	1
test/rust-stop-pins/lane-2.tsv	6
test/rust-stop-pins/lane-3.tsv	5
test/rust-stop-pins/lane-4.tsv	7
test/rust-stop-pins/lane-5.tsv	5
test/rust-stop-pins/lane-6.tsv	5
test/rust-stop-pins/lane-7.tsv	6
test/rust-stop-pins/lane-8.tsv	5
test/rust-stop-pins/lane-9.tsv	6
test/rust-zone-transitions-current.test.ts	16
test/schema-pack-type-conformance.test.ts	2
test/schema-pack/suggest.test.ts	7
test/scripts/run-verify-parallel.test.ts	59
test/scripts/sql-move-check.test.ts	7
test/setup-brain-layout-personal.test.ts	2
test/setup-verify-hardening.test.ts	3
test/shadow-evidence-child.test.ts	74
test/shared-exposure-routes.test.ts	2
test/shared-exposure-serves.test.ts	2
test/shared-skills-notice-fresh-brain.test.ts	8
test/skill-resolver-cli.test.ts	2
test/skill-resolver-packaging.test.ts	2
test/skillpack-flow.test.ts	10
test/skillpack-reference-strict-args.test.ts	2
test/skillpack-safe-update.test.ts	2
test/skillpack-scaffold-harness.test.ts	5
test/skillpack-sync-register-4831.test.ts	2
test/stats-request-abort.test.ts	2
test/stored-root-followups-7646.test.ts	7
test/supervisor.test.ts	3
test/sync-timeout-cli-dispatch.test.ts	2
test/terminal-failure-metrics-6650.test.ts	3
test/tty-agent-suppression.test.ts	1
test/undo-wave.test.ts	27
test/unmanaged-push-every-site-gst2456.serial.test.ts	2
test/upgrade-restart-supervisors-8840-9483-9725.test.ts	6
test/value-card.test.ts	2
```

Other:

```
.gstack/pregate.json	12
CONTRIBUTING.md	1
INSTALL_FOR_AGENTS.md	1
behavior-changes.d/engine_swap_run_s5b.md	4
behavior-changes.d/read_commands_missing_store_rust.md	4
changelog.d/core-remove-without-raw-sql.md	6
changelog.d/mixed-set-forwarding-rust.md	8
changelog.d/pg-arms-32-shards-main-join.md	4
changelog.d/refusal-swallow-autopilot.md	6
changelog.d/rust-engine-capped-count-exact.md	10
changelog.d/rust-engine-ci-red-2.md	5
changelog.d/rust-engine-collate-outputs-parity-rust.md	2
changelog.d/rust-engine-d21-parity-first.md	2
changelog.d/rust-engine-drop-legacy-word-index.md	7
changelog.d/rust-engine-effect-claim.md	8
changelog.d/rust-engine-failed-upgrade-faults.md	4
changelog.d/rust-engine-keyed-lookups-2.md	5
changelog.d/rust-engine-keyed-lookups.md	6
changelog.d/rust-engine-lane6-output-gaps.md	10
changelog.d/rust-engine-migrate-status-rust.md	5
changelog.d/rust-engine-parity-space-harddelete.md	8
changelog.d/rust-engine-row40-rebuild-clock.md	4
changelog.d/rust-engine-sequence-order.md	9
changelog.d/rust-engine-tally-residuals.md	9
changelog.d/rust-engine-test-seed-stops-rust.md	7
changelog.d/rust-lane-hybrid-options.md	5
changelog.d/rust-lane-rebuild-path.md	12
changelog.d/rust-lane-small-options.md	9
changelog.d/rust-trunk-parity-fixes-ff4.md	13
changelog.d/vorflux-hard-delete-holds-rust.md	4
changelog.d/vorflux-l11-folder-stamp.md	5
changelog.d/vorflux-l11-owner-only-row-marks.md	7
changelog.d/vorflux-l11-ra1-confidence.md	4
changelog.d/vorflux-l11-stamp-callers.md	5
changelog.d/vorflux-lane-e-put-get.md	31
changelog.d/vorflux-row64-mirror-retype-rust.md	5
changelog.d/vorflux-rust-fold-prefold.md	8
changelog.d/vorflux-stored-spellings-rust.md	4
changelog.d/vorflux-swap-gap-recheck.md	10
docs/CLI_REFERENCE.md	5
docs/architecture/key-files/core-search-evidence.md	2
docs/ci-event-parity.md	1
docs/ci-guards.md	92
docs/contracts/public-surface.json	2
docs/designs/RUST_REFLEX_READS.md	127
docs/guides/error-codes.md	62
docs/guides/troubleshooting.md	8
docs/reference/engines-internals.md	51
docs/reference/error-codes-catalog.md	24
internal/archive/TODOS.md	228
internal/docs/designs/RUST_ENGINE.md	175
internal/docs/designs/rust-engine/multi-user-server.md	2
internal/docs/designs/rust-engine/status-inputs.json	4
internal/docs/designs/rust-engine/status.md	42
internal/docs/research/README.md	5
internal/docs/research/rust-census.json	23074
internal/docs/research/rust-census.md	702
internal/docs/research/rust-cli-executeraw-map.md	24
internal/docs/research/rust-concurrency.md	481
internal/docs/research/rust-engine-raw-sql-gaps.md	1554
internal/docs/research/rust-engine/brain-engine.md	1
internal/docs/research/rust-engine/cli.md	4
internal/docs/research/rust-engine/data/raw-sql-gaps.tsv	4725
internal/docs/research/rust-engine/master-gaps-2026-11-18.md	162
internal/docs/research/rust-git-sync-refusals.md	325
internal/docs/research/rust-put-get-member-trace.md	181
internal/docs/research/rust-put-write-path.md	330
internal/docs/research/rust-refusal-swallow-triage.md	317
internal/docs/research/rust-refusal-swallow-triage.tsv	353
internal/docs/research/rust-repair-swap-report.md	147
rust/smoke/addon.ts	1
scripts/build-pglite-fresh-schema.ts	3
scripts/check-engine-sql-dynamic.ts	161
scripts/check-orphan-modules.mjs	0
scripts/check-schema-error-predicates.ts	0
scripts/engine-kind-branches-baseline.tsv	10
scripts/engine-raw-sql-baseline.tsv	221
scripts/function-size-baseline.tsv	2
scripts/guards-manifest.tsv	1
scripts/module-size-limits.tsv	24
scripts/run-verify-parallel.sh	22
scripts/rust-census/cases.ts	359
scripts/rust-census/census.ts	723
scripts/rust-census/member-pass.ts	122
scripts/rust-census/normalize.ts	103
scripts/rust-census/packages.ts	188
scripts/rust-census/trace-preload.ts	92
scripts/sharding.ts	3
test/autopilot-git-pull-optout-6451.test.ts	0
test/engine-open.serial.test.ts	0
third-party/postgresql/NOTICE.md	1
third-party/snowball/NOTICE.md	16
```

## 7. Shared hub files (by hunk) and trunk-only files

Each PR adds only its own hunks to these files. Rule per file in the third column.

```
.github/workflows/rust-engine.yml	A1 0	test 0	lane list: PR-B takes the pool split; each PR adds the lanes of its own test files (sync 7 lanes included)
docs/TESTING.md	A1 0	test 0	each PR documents its own lanes
llms-full.txt	A1 0	test 0	regenerated per PR (bun run build:llms)
package.json	A1 0	test 0	each PR adds its own scripts
scripts/rust-engine-pool-weights.tsv	A1 0	test 0	one weight per lane: each PR adds the weights of the lanes it adds
scripts/serial-files.tsv	A1 0	test 0	each PR adds its own .serial files
scripts/structural-suites.tsv	A1 0	test 0	regenerated per PR
src/core/cli-flag-registry.generated.ts	A1 0	test 0	generated: regenerate in each PR
src/core/engine-members/list-reads.ts	A1 80	test 0	registration hub: each PR adds the hunks that register its own members
src/core/engine-members/read-statements.ts	A1 526	test 0	registration hub: each PR adds the hunks that register its own members
src/core/engine-members/surfaced-reads.ts	A1 33	test 0	registration hub: each PR adds the hunks that register its own members
src/core/engine.ts	A1 1366	test 0	registration hub: each PR adds the hunks that register its own members
src/core/pglite-engine.ts	A1 2551	test 0	registration hub: each PR adds the hunks that register its own members
src/core/pglite-fresh-schema.generated.ts	A1 0	test 0	generated: regenerate in each PR
src/core/pglite-schema.generated.ts	A1 0	test 0	generated: regenerate in each PR
src/core/postgres-engine.ts	A1 2693	test 0	registration hub: each PR adds the hunks that register its own members
src/core/rust-engine.ts	A1 168	test 0	registration hub: each PR adds the hunks that register its own members
src/core/rust-engine/member-access.ts	A1 613	test 0	registration hub: each PR adds the hunks that register its own members
src/core/rust-engine/members.ts	A1 6	test 0	registration hub: each PR adds the hunks that register its own members
src/core/rust-engine/owner-ipc/typed-member-classes.ts	A1 1057	test 0	registration hub: each PR adds the hunks that register its own members
src/core/rust-engine/store-members/index.ts	A1 414	test 0	registration hub: each PR adds the hunks that register its own members
src/core/schema-migrations/latest.generated.ts	A1 0	test 0	generated: regenerate in each PR
src/core/schema-migrations/registry.generated.ts	A1 0	test 0	generated: regenerate in each PR
src/shadow/adapter-digests.generated.ts	A1 0	test 0	generated: regenerate in each PR
test/collate-agent-session-takes.test.ts	A1 0	test 62	shared test hub: each PR adds its own slice
test/collate-body-tiling.test.ts	A1 0	test 56	shared test hub: each PR adds its own slice
test/collate-core-memory.test.ts	A1 0	test 58	shared test hub: each PR adds its own slice
test/collate-facts-pages.test.ts	A1 0	test 52	shared test hub: each PR adds its own slice
test/collate-forecast-journal.test.ts	A1 0	test 61	shared test hub: each PR adds its own slice
test/collate-git-holds.test.ts	A1 0	test 50	shared test hub: each PR adds its own slice
test/collate-marker-repair.test.ts	A1 0	test 75	shared test hub: each PR adds its own slice
test/collate-repair-propose.test.ts	A1 0	test 116	shared test hub: each PR adds its own slice
test/engine-parity/collate-aggregated-lists.test.ts	A1 0	test 81	shared test hub: each PR adds its own slice
test/engine-parity/collate-belief-cycle-walks.test.ts	A1 0	test 130	shared test hub: each PR adds its own slice
test/engine-parity/collate-command-listings.test.ts	A1 0	test 189	shared test hub: each PR adds its own slice
test/engine-parity/collate-core-page-lists.test.ts	A1 0	test 322	shared test hub: each PR adds its own slice
test/engine-parity/collate-doctor-access.test.ts	A1 0	test 279	shared test hub: each PR adds its own slice
test/engine-parity/collate-doctor-persistence.test.ts	A1 0	test 489	shared test hub: each PR adds its own slice
test/engine-parity/collate-doctor.test.ts	A1 0	test 257	shared test hub: each PR adds its own slice
test/engine-parity/collate-engine-sql.test.ts	A1 0	test 594	shared test hub: each PR adds its own slice
test/engine-parity/collate-facts-home.test.ts	A1 0	test 34	shared test hub: each PR adds its own slice
test/engine-parity/collate-ontology-config.test.ts	A1 0	test 84	shared test hub: each PR adds its own slice
test/engine-parity/collate-outputs.test.ts	A1 0	test 200	shared test hub: each PR adds its own slice
test/engine-parity/collate-persistence-a.test.ts	A1 0	test 656	shared test hub: each PR adds its own slice
test/engine-parity/collate-persistence-b.test.ts	A1 0	test 679	shared test hub: each PR adds its own slice
test/engine-parity/collate-referrer-ties.test.ts	A1 0	test 90	shared test hub: each PR adds its own slice
test/engine-parity/collate-repair-scans.test.ts	A1 0	test 89	shared test hub: each PR adds its own slice
test/engine-parity/collate-rust-stops.md	A1 0	test 70	shared test hub: each PR adds its own slice
test/engine-parity/collate-schema-pack-samples.test.ts	A1 0	test 81	shared test hub: each PR adds its own slice
test/engine-parity/collate-slug-sources.test.ts	A1 0	test 151	shared test hub: each PR adds its own slice
test/engine-parity/collate-store-listings.test.ts	A1 0	test 451	shared test hub: each PR adds its own slice
test/engine-parity/collate-ties.test.ts	A1 0	test 56	shared test hub: each PR adds its own slice
test/engine-parity/coverage.ts	A1 0	test 468	shared test hub: each PR adds its own slice
test/engine-parity/coverage.tsv	A1 0	test 2659	regenerated per PR
test/engine-parity/family-tail-sites.test.ts	A1 0	test 589	shared test hub: each PR adds its own slice
test/engine-parity/harness.ts	A1 0	test 597	each PR adds the helpers its tests use (PR-A takes stampUpdatedAt)
test/engine-parity/rust-tally.ts	A1 0	test 137	shared test hub: each PR adds its own slice
test/engine-parity/rust-tally.tsv	A1 0	test 551	each PR adds its own rows
test/engine-sql-caller-raw-sql-pins.test.ts	A1 0	test 5330	each PR moves the pins of its own callers
test/engine-sql-dynamic-pins-a.test.ts	A1 0	test 288	shared test hub: each PR adds its own slice
test/engine-sql-dynamic-pins-b.test.ts	A1 0	test 267	shared test hub: each PR adds its own slice
test/engine-surface-coverage.test.ts	A1 0	test 626	shared test hub: each PR adds its own slice
test/family-tail-sites-sql-pin.test.ts	A1 0	test 469	shared test hub: each PR adds its own slice
test/fixtures/goldens/exports/error-codes.json	A1 0	test 1	shared test hub: each PR adds its own slice
test/fixtures/goldens/exports/runtime.json	A1 0	test 4094	shared test hub: each PR adds its own slice
test/fixtures/goldens/exports/types.json	A1 0	test 8303	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/_classification.json	A1 0	test 2275	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/_driver.json	A1 0	test 657	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/chunks.json	A1 0	test 166	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/code-edges.json	A1 0	test 28	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/fact-cache-watermark.json	A1 0	test 9	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/facts.json	A1 0	test 16	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/files.json	A1 0	test 4	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/links.json	A1 0	test 44	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/pages.json	A1 0	test 76	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/salience.json	A1 0	test 28	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/sources.json	A1 0	test 526	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/tags.json	A1 0	test 6	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/takes.json	A1 0	test 21	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/timeline.json	A1 0	test 20	shared test hub: each PR adds its own slice
test/fixtures/goldens/sql-text/trust-generation.json	A1 0	test 7	shared test hub: each PR adds its own slice
test/helpers/postgres-engine-sql-cases.ts	A1 0	test 2547	shared test hub: each PR adds its own slice
test/postgres-unit-arms.txt	A1 0	test 548	each PR adds its own rows
test/rust-arm-harness.test.ts	A1 0	test 235	shared test hub: each PR adds its own slice
```

Trunk-only (rust-engine/main, no master PR):

```
scripts/trunk/README.md
scripts/trunk/addon-job-census.ts
scripts/trunk/addon-test-gaps.tsv
scripts/trunk/full-e2e-ci.sh
scripts/trunk/full-test-ci.sh
scripts/trunk/keys-unique.sh
scripts/trunk/marker.sh
scripts/trunk/rust-ci-green.sh
scripts/trunk/trunk-docs-gate.sh
scripts/trunk/trunk-push-gate.sh
test/scripts/trunk-addon-job-census.test.ts
```

## 8. Landing model

Model (sim.py): slots per day at fixed hours, weekends count; a PR lands only after its direct depends-on PRs landed at least N slots earlier (merge master + cheap tier + full CI); part PRs ready from Sun Dec 6, MF-1 and MF-2 code ready Wed Dec 9; 9.1 and 9.2 wait for MF-1 and MF-2. It assumes up to 8 open PRs are enough to keep every slot fed (stacked branches).

- Best: 5 landings a day, a dependent 2 slots after its dependency, no extra review or CI round.
- Worst: 3 landings a day, a dependent 3 slots after, and every PR 2 days late (one review round plus one CI or flake round).

## 9. Gap report (rust-engine/main 83708b45d0 vs master 5c655c0417, Sat Dec 5 2026)

Kept here because the scratch disk is not durable. The PR ids in it are the first capability cut (30 PRs); section 2 above supersedes them.

# Rust engine: what rust-engine/main has that master lacks (landing parts 5 to 9 of 9)

Read-only analysis, 2026-12-05 (Sat Dec 5 2026 PST). No build, no cargo, no bun test, no commit, no push. Scratch files were on a non-durable disk.

TL;DR

- Main has 93,253 A1 source lines (src/ 92,445 + rust/ 808 non-test) that master lacks, in 1,757 source files. With tests, scripts, CI, docs and other files: 3,756 files, +343,923 / -36,527 lines.
- The Rust half is nearly done: only 808 non-test Rust lines are left. The rest is TypeScript: engine-sql statements, Rust store-member adapters, member wiring and the callers that move off raw SQL.
- Plan: 30 master PRs for parts 5 to 9 (6, 7, 6, 7, 4), each at or under 4,900 A1 lines, one capability per PR. Add 2 must-fix PRs (new work), 2 test-only/CI PRs now, and the nightly #8 PR. Total 35.
- Date: with 4 open PR slots and 1 landing per slot per working day from Mon Dec 7, part 9 ends Tue Dec 22 2026 PST. If each part loses 1 day to a review or CI round, the end is Thu Dec 31 2026 PST.
- All 11 named trunk commits are NOT on master (content check). The two addon-job-drift commits are trunk-only tooling (scripts/trunk/ does not exist on master). They go to rust-engine/main, not to a master part.
- Both open must-fix items (vector search memory on ties, page-body purge memory) are still open on master AND on main. Neither is in the gap. They are new work, and must land before part 9 (engine swap).

We learned the remaining gap is 23% smaller than the Dec 2-3 count (93,253 vs 121,234 A1 lines), and almost all TypeScript. You should cut parts 5 to 9 as 30 capability PRs from main after main merges master 5c655c0417 (54 conflicted paths).

## 1. Method and refs

Repo: a read-only clone. Refs:

- origin/master = 5c655c04178aa14ab0c4b172fe79652c0e890681 (squash of PR 10934, parts 2 to 4). Tree c2f4fc39f5 = tree of a19b00dea1 (checked).
- origin/rust-engine/main = 83708b45d0a4d71c9a747d48de56a3bf61885e48.
- Merge base = 4caeb7a3a35433075c1a3662e4c75951ad5b14b5. Master since the base: 5650f7419d, 754180980e, 5c655c0417.

Commands (all read-only; merge-tree writes only loose objects):

```
git merge-tree --write-tree --name-only origin/master origin/rust-engine/main   # M2 = fa9f48c0f4, rc=1
git merge-tree --write-tree --name-only origin/rust-engine/main 754180980e      # M1 = 06c5585999, rc=1 (cross-check)
python3 -I scratch/gap.py <clone> origin/master <M2> scratch/files-m2.tsv
   # = git diff -M --numstat origin/master M2, per file; rust .rs split into test / non-test:
   #   test = files under tests/ or benches/, *_tests.rs, tests.rs, plus added lines inside #[cfg(test)] blocks (brace match)
python3 -I scratch/classify.py scratch/files-m2.tsv scratch/cls   # path-keyword capability classifier
python3 -I scratch/pack.py                                        # pack each capability into PRs <= 4,900 A1
bash scratch/named.sh <commits>      # reverse/forward git apply --cached --check on a private index of master, blob compare
python3 -I scratch/lines.py <commits> # share of each commit's added lines present in master's file
```

Rules used:

- "Main has, master lacks" = the added side of `git diff origin/master M2`. M2 applies main's change since the base onto master, so master-only content (5650f7419d, 754180980e and the squash) is kept and not counted.
- M2 has 54 conflicted paths (39 content, 15 add/add), not about 190. In those 54 files the added count includes main's side and the conflict markers (+36,929 lines, of which A1 3,213). The M1 cross-check gives A1 93,163 (M2: 93,253). Difference: 0.1%.
- A1 = added non-test lines under src/ and rust/. Excluded: src/**/*.generated.ts (6 files, 567 lines), rust tests, rust/docs, rust/smoke. Deleted lines are not counted (src/ has -26,674; a GitHub PR shows those too).
- The 54 conflicts are master content that main lacks. Example: c7eb986472 (seed keeps chronicle ledger rows of a deleted page) is on master, but main still has the old lines (28 of 28). Main must merge master 5c655c0417 and resolve the 54 paths before the first part-5 branch is cut.

## 2. Totals (main has, master lacks; origin/master vs M2)

| Area | Files | Added | Deleted | A1 | Test lines |
|---|---:|---:|---:|---:|---:|
| src/ (hand-written) | 1,741 | 92,445 | 26,674 | 92,445 | 0 |
| src/ generated | 6 | 567 | 78 | 0 | 0 |
| rust/ | 31 | 1,325 | 101 | 808 | 516 |
| test/ (incl. 1 binary fixture) | 1,568 | 208,794 | 7,144 | 0 | 208,794 |
| scripts/ | 41 | 3,747 | 1,887 | 0 | 0 |
| .github/ | 3 | 777 | 137 | 0 | 0 |
| docs (docs/, internal/docs/, rust/docs/, llms-full.txt) | 129 | 34,588 | 475 | 0 | 0 |
| other (changelog.d 219, behavior-changes.d 12, internal/archive/TODOS.md, third-party, .gstack, .gitleaksignore, package.json) | 237 | 1,680 | 31 | 0 | 0 |
| Total | 3,756 | 343,923 | 36,527 | 93,253 | 209,310 |

- A1 source = 93,253 lines in 1,757 files (1,736 src + 21 rust). Rust A1 is 808 lines in 21 files. 5 more src files have deletions only.
- src/ by layer: engine-sql 35,849 (265 files); rust-engine 27,018 (297 files; store-members 21,117); src/core top-level 8,540 (engine.ts 1,375, postgres-engine.ts 2,693, pglite-engine.ts 2,551); persistence 4,079; engine-members 3,765; engine-swap 2,924; src/commands 2,467.
- Schema: main has migrations v350 to v354 (LATEST_SCHEMA_VERSION 354; master 348; no v349 on either ref).
- Docs: 33,084 of 34,588 lines are internal/docs research (rust-census.json alone is 23,074 lines, generated).
- Old cut plan (Dec 2-3, older head): A1 121,234 (TS 118,265 + Rust 2,969). Now 93,253 (TS 92,445 + Rust 808). I did not reconcile the TS drop; the old count used a different subtraction (10934 head 345113728f) on an older head.

## 3. Named commits

Proof columns: "added on master" = share of the commit's added lines (12+ chars, stripped) found in master's copy of the file; "old still on master" = share of its removed lines still on master. All 11 trunk commits are ancestors of origin/rust-engine/main. Reverse apply on master failed for all 13.

| Commit | What | On master? | Proof | Carrier |
|---|---|---|---|---|
| 9d6ebbc3ff | page-twin parity test fix | no | 0/35 added, 6/6 old still, forward apply OK | PR A (test-only, now). The twin-read source is already on master (10934 "known loss") |
| 10c5ee872a | backlinks paging + stampUpdatedAt fixture | no | src/core/mentions/referrers-sql.ts and referrer-reads.test.ts absent; harness.ts 5/11 | Part 6, links2 (referrers-sql.ts); harness fixture rides with it |
| bcac1512c7 | trust-write-gate-drift EXEMPT drop | no | the embed-facts.ts EXEMPT line is still on master (1/1) | Part 7, facts1 (the PR that changes src/core/embed-facts.ts); needs part 6 doctor (installFactEmbeddings in engine-sql/facts-doctor.ts) first |
| f9f9671207 | backup round-trip test fix | no | 0/11 added, forward apply OK; commit says red on master 9b31df3206 | PR A (test-only, now) |
| cde9dc4e4f | nightly #8 doctor-search (purge-marked pages) | no | 0/4 TS added, 4/4 old still; parity test file absent | Its own #8 master PR (120 A1 lines: 55 TS SQL, 62 TS member, 3 Rust). If #8 has not landed, part 6 doctor carries it |
| 267d3da114 | macOS small parity files batched | no | 0/48 workflow lines; addon-shards test absent | PR B (CI capacity, before part 5) |
| 4ba7ad3221 | macOS two parallel jobs, one addon build | no | 79/185 workflow lines are generic lines that exist; pool-split.ts and pool-weights.tsv absent | PR B |
| 22cfb6f191 | engine-swap-run split in 3 macOS lanes | no | 0/5 workflow, test/engine-swap-run.serial.test.ts absent | Part 9, swap2 (the lane needs the swap-run test file, which lands with swap) |
| 5435893398 | unfenced-facts parity test | no | unfenced-facts.test.ts absent (0/392) | Part 7, facts2 |
| b8f1f2a3bb | fresh-init multisource lane | no | rust-fresh-init-e2e.serial.test.ts absent (0/151) | Part 8, sync2 (second source, unscoped reads, named syncs) |
| aea5cc1052 | coverage.tsv / structural-suites.tsv regen | no | 0/8 rows | No single carrier: each PR regenerates its own rows; the last part-9 PR ends at main's files |
| d71e9be375 | addon-job census in push gate | no (not on main either) | all 5 files absent on master; scripts/trunk/ absent on master | rust-engine/main only (see section 5) |
| 0d892ebdd1 | census reads YAML parser from checked repo | no (not on main either) | scripts/trunk/addon-job-census.ts absent | rust-engine/main only |

Open master PRs that carry Rust-trunk content (not landed; overlap with the gap):

| PR | Head | Files | Overlap |
|---|---|---:|---|
| 10954 nightly fresh-init check | 98a8a0bdcf | 7 | 1 gap file (docs/ci-event-parity.md). Same purpose as b8f1f2a3bb (part 8). Different files |
| 10940 stress checker | adfaeaa992 | 14 | rust-engine.yml (+363) and structural-suites.tsv. Conflicts with PR B |
| 10835 shadow compare chunks/tags/aliases | b25114dc20 | 18 | 13 gap files: engine-swap/readiness.ts, shadow/follow-status.ts, wrapper.ts, write-capture.ts. Part 9 swap |
| 10840 Postgres one-shot write capture | 4b2d288847 | 17 | 8 gap files: shadow/attach.ts, wrapper.ts, write-capture.ts. Part 9 swap |
| 10712 engine swap run part 1 | ed7cdf7541 | 68 | 55 gap files (engine-swap/*, shadow/*); 58 files differ from main, 3 equal. Part 9 swap1/swap2 |

None of these 5 heads is a subset of main (0 to 3 files equal main's blob). PR file lists came from `gh api .../pulls/<n>/files` (read-only).

## 4. Parts 5 to 9

How the PR lists were made:

- Capability = a path-keyword classifier (scratch/classify.py). Each engine-sql/<x>.ts file goes with its store-members/<x>.ts and its callers. The boundaries are approximate. When `tsc` needs a member from a later PR, files move and a PR can split. Expect 30 to about 34 PRs.
- The 11 registration hubs (postgres-engine.ts, pglite-engine.ts, engine.ts, typed-member-classes.ts, member-access.ts, read-statements.ts, store-members/index.ts, rust-engine.ts, list-reads.ts, surfaced-reads.ts, members.ts: 9,522 lines) are spread pro rata (11.75%) over member PRs. So each member PR holds at most 4,385 own lines + its hub slice.
- Each PR carries the parity tests, caller tests, goldens and docs of its files. Master's rust-engine.yml addon job runs `test/engine-parity/*.test.ts` by glob, so new parity files run in CI with no workflow change. PR B keeps the macOS pool inside its time limit.
- Shared test hubs (37,292 lines in 60 files: goldens/exports types.json and runtime.json, sql-text goldens, engine-sql-caller-raw-sql-pins.test.ts, coverage.tsv/coverage.ts, postgres-engine-sql-cases.ts, rust-tally.tsv, harness.ts) change in every PR, a slice each.

Before part 5 (not a numbered part; 0 A1 lines except #8):

- PR A: test-only fixes 9d6ebbc3ff + f9f9671207 (4 files). They fix tests for code already on master.
- PR B: CI capacity: 267d3da114 + 4ba7ad3221 (rust-engine.yml pool split, scripts/rust-engine-pool-split.ts, rust-engine-pool-weights.tsv, test/scripts/rust-engine-addon-shards-workflow.test.ts). Sequence it with 10940 (same workflow).
- PR #8: cde9dc4e4f (nightly #8 doctor-search), 120 A1 lines.

### Part 5: foundation, pages and records, access, chronicle

- Areas: schema v350 to v354, store errors and codec, engine-migration, init-schema, housekeeping, catalog, transactions, raw-read guard scripts; page, list, chunk, CLI and segmented-write members; access, grants, OAuth, secret store, provenance, page visibility, guest notes; chronicle ledgers, dream cycle, briefs.
- A1: 22,702 (own 20,598 in 365 files, of which Rust 166 in 5 files; hub slice 2,104). Test lines: 44,348 in 348 files.
- Non-A1 that rides here: scripts/check-rust-raw-reads.ts + rust-raw-reads-baseline.tsv, check-engine-sql-dynamic.ts, the generated schema files, test/engine-parity/rust-tally.tsv (new on master).

| # | PR | A1 | Main contents |
|---|---|---:|---|
| 5.1 | foundation | 2,690 | engine-migration, persistence-housekeeping, schema-detect, store-errors, schema-migrations v350-v354, catalog, init-schema, connect-gate |
| 5.2 | pages1 | 4,092 | list-reads, cli-reads, chunk-reads, content, chunk-queries, page-ops, page-mutation |
| 5.3 | pages2 | 4,021 | pages, segmented-writes, write-misc, writer-release, write-guards, write-attribution, writer-status; Rust tail_reads, page_mutation_reads, pages.rs, page_body.rs |
| 5.4 | access1 | 3,958 | access-credentials, access-members, access-policy, access-setup, client-grants, access-grants |
| 5.5 | access2 | 3,851 | private-provenance, secret-store, session-state, page-visibility, oauth-clients, oauth-provider, guest-notes |
| 5.6 | chron | 4,090 | ledgers, dream-cycle, jobs-wake, chronicle-ledger, chronicle-events, chronicle-executor, brief-reads |

- Order: 5.1 first. Then 5.2, 5.4, 5.6 together. Then 5.3 after 5.2 and 5.5 after 5.4.
- Must-fix (A1): none.
- Date: Mon Dec 7 (5.1 + PR A + PR B + #8), Tue Dec 8 (5.2, 5.4, 5.6), Wed Dec 9 (5.3, 5.5). Part 5 done Wed Dec 9 2026 PST.

### Part 6: links and timeline, jobs, persistence, doctor

- Areas: link temporal reads, entities, mentions and referrers (10c5ee872a), manual and remote links, timeline queries; job queue, job checks, telemetry, notifier, spend log, subagent jobs; persistence claims, effects, upkeep, op checkpoints, git durability, handover reads, and about 190 small persistence callers; doctor members (access, derived, persistence, sources, pages, facts-doctor).
- A1: 25,357 (own 22,690 in 540 files, Rust 68 in 3 files; hub slice 2,667). Test lines: 30,108 in 266 files.
- Non-A1 that rides here: .github/workflows/persistence-validation.yml (+11/-5), scripts/persistence/*.

| # | PR | A1 | Main contents |
|---|---|---:|---|
| 6.1 | links1 | 3,281 | link-temporal, entity-reads, link-queries, link-reads, entity-identities, cli-entities |
| 6.2 | links2 | 2,024 | mention-pass, mentions/referrers-sql.ts (10c5ee872a), manual-links, remote-links, timeline-queries, mention-reads |
| 6.3 | jobs1 | 4,496 | jobs, jobs-queue, jobs-checks, jobs-access, jobs-health, jobs-insight, jobs-oauth |
| 6.4 | jobs2 | 3,710 | telemetry, notifier, jobs-subagent, jobs-status, spend-log, jobs-spend, minions/queue.ts |
| 6.5 | persist1 | 3,706 | persistence, persistence-claims, persistence-effect, persistence-upkeep, op-checkpoint, git-durability, handover-reads |
| 6.6 | persist2 | 3,284 | src/core/persistence/* callers (197 files: sync-pass, sync-holds, sync-status, connector-sync, managed-sync, checkpoint-validation) |
| 6.7 | doctor | 4,856 | doctor-access, doctor, facts-doctor (installFactEmbeddings), doctor-derived, doctor-persistence, doctor-sources, doctor-pages; src/commands/doctor/* (128 files). Includes #8 if #8 has not landed |

- Order: 6.1, 6.3, 6.5 together; then 6.2, 6.4, 6.6; then 6.7 last (doctor reads every domain). 6.7 is at 4,856, close to the cap. If #8 rides here, it goes to 4,976: then move the doctor-pages slice (156) to 6.2.
- Must-fix (A1): none.
- Date: Thu Dec 10, Fri Dec 11, Mon Dec 14. Part 6 done Mon Dec 14 2026 PST.

### Part 7: facts, purge, repair, journal

- Areas: facts statements, cycle, conversation, recall, relink, fences and fence projection, facts-trust, embed backfill (Rust embed_backfill.rs, quote.rs); page, facts, belief and retention purge, purge plan; facts repair, repair plan and applies, ontology, generation and timeline repair, slug spelling; persistence journal, dream journal.
- A1: 16,343 (own 14,624 in 271 files, Rust 419 in 6 files; hub slice 1,719). Test lines: 32,074 in 176 files.

| # | PR | A1 | Main contents |
|---|---|---:|---|
| 7.1 | facts1 | 4,395 | facts-statements, facts-cycle, facts, facts-conversation, facts-recall, fact-relink; src/core/embed-facts.ts + bcac1512c7 |
| 7.2 | facts2 | 2,512 | trust-fence, facts-trust, Rust facts/embed_backfill.rs, fence-projection, lost-fence, fence-holds; 5435893398 unfenced-facts parity |
| 7.3 | purge | 3,981 | page-purge, facts-purge, belief-purge, persistence/purge-path, retention-purge, purge-plan |
| 7.4 | repair1 | 2,719 | facts-repair, repair-applies, repair-bookkeeping, ontology-repair, fact-text, generation-repair, fence-repair |
| 7.5 | repair2 | 2,236 | repair-page, repair-plan, timeline-repair, slug-spelling, repair-fence |
| 7.6 | journal | 500 | persistence-journal, persistence/journal, Rust journal.rs, effect-journal, dream-journal |
| 7.7 | MF-2 (new work) | not measured | Rust page-body purge memory fix (rust/crates/gbrain-store/src/page_body/purge_*.rs) |

- Order: 7.1, 7.3, 7.4, 7.6 together; then 7.2, 7.5, 7.7. 7.6 is small: it can join 7.5 as a tail PR (2,736) if a mixed PR is acceptable.
- Must-fix (A1): MF-2 "Page-body purge memory: a purge reads every text record of a source into memory, once per purged chunk" (PR 10877 deferral; status.md says "before any opt-in engine swap", "open on master"). It is also open on main. No fix exists on either ref.
- Date: Tue Dec 15, Wed Dec 16. Part 7 done Wed Dec 16 2026 PST (if MF-2 code is ready by Tue Dec 15).

### Part 8: generation, search, takes, trust, sync, shared skills

- Areas: atom backlog, derived generations, projection and concept rebuild, refresh store; eval harness, embedding catalog, embed-stale, memory mutation, retrieval coverage, keyword, search filters, Rust vectors.rs (float32 sum parity) and embedding_catalog; takes reads, take proposals; trust tier, belief ledger, contradictions, retrieval feedback, questions, withdrawals, write gate; managed sync, files ops, sources, sync hold, topology store, sync status, twin merge; shared skills and group publish.
- A1: 22,283 (own 19,941 in 427 files, Rust 155 in 7 files; hub slice 2,342). Test lines: 40,707 in 354 files.

| # | PR | A1 | Main contents |
|---|---|---:|---|
| 8.1 | gen | 4,008 | atom-backlog, derived-generations, projection-rebuild, refresh-store, concept-rebuild, versions |
| 8.2 | search | 2,987 | eval-harness, embedding-catalog, embed-stale, memory-mutation, retrieval-coverage, keyword; Rust vectors.rs, embedding_catalog.rs |
| 8.3 | sync1 | 3,938 | managed-sync, files-ops, cli-reads (sources), cli-sources, git-gap, head-blocker, git-effects |
| 8.4 | sync2 | 3,930 | sources, sync-hold, topology-store, sync-status, source-archive, twin-merge; b8f1f2a3bb fresh-init lane |
| 8.5 | trust | 4,553 | trust-tier, belief-ledger, contradictions-cycle, retrieval-feedback, question-reads, trust-withdrawals, trust-write; Rust trust/*.rs |
| 8.6 | takes | 1,341 | takes-reads, take-proposals |
| 8.7 | skills | 1,526 | shared-skill members, group-publish, shared-skills/* callers |
| 8.8 | MF-1 (new work) | not measured | Rust vector search memory on ties (rust/crates/gbrain-store/src/vectors.rs, bounded_scan) |

- Order: 8.1, 8.2, 8.3, 8.5 together; then 8.4, 8.6, 8.7, 8.8. 8.6 and 8.7 can join as one tail PR (2,867) if a mixed PR is acceptable.
- Must-fix (A1): MF-1 "Vector search memory on ties: a small result limit does not bound memory when many chunks share one embedding" (PR 10877 deferral; "before any opt-in engine swap"; open on master and on main).
- User-visible change: "On master today, a zero-hour receipt window counts receipts stamped at the read moment. After part 8 it shows nothing, on every engine." The decide-store PR (8.5 trust) names b8b225257f as the behavior it reverses and carries a fail-first zero-hour window test on all 3 arms.
- Date: Thu Dec 17, Fri Dec 18. Part 8 done Fri Dec 18 2026 PST (if MF-1 code is ready by Thu Dec 17).

### Part 9: engine swap and shadow, owner IPC, CLI and MCP refusal, census, research

- Areas: src/core/engine-swap/* (run, failback, failback-read/copy, plan, pg-checkpoint, collation report, refusals, verify, record, route, fence, gates), src/shadow/* (write-map, write-bar, wrapper, write-capture), commands engine-swap/engine-shadow; owner-ipc (whole-op, server, forward-settings, owner-ops, routes, election), serve-http, cli enforced-member, openclaw; the small unclassified caller tail (autopilot, status, integrity, upgrade, migrations); rust census and research.
- A1: 6,568 (own 5,878 in 142 files, no Rust; hub slice 690). Test lines: 24,781 in 362 files.
- Non-A1 that rides here: .github/workflows/rust-cli-parity.yml (new, 127) with ipc; the rest of rust-engine.yml with 22cfb6f191 in swap2; scripts/rust-census/* (1,587), scripts/capability-refusal-rule.ts, internal/docs/research/* (33,084, of which rust-census.json 23,074 is one generated file).

| # | PR | A1 | Main contents |
|---|---|---:|---|
| 9.1 | swap1 | 2,685 | commands/engine-swap, engine-shadow, failback-read, failback, failback-copy, plan, pg-checkpoint, collation-report |
| 9.2 | swap2 | 2,269 | engine-swap/run, shadow/write-map, write-bar, refusals, verify, record, route; 22cfb6f191 lane |
| 9.3 | ipc | 1,193 | owner-ipc/*, serve-http, cli enforced-member; rust-cli-parity.yml |
| 9.4 | tail + census | 421 | small caller tail (69 files); rust-census scripts and research docs |

- Order: 9.1, 9.3, 9.4 together; then 9.2. Decide 10712, 10835 and 10840 before 9.1 (see section 6).
- Must-fix (A1): none in this part. MF-1 and MF-2 must land before 9.1 and 9.2 ("before any opt-in engine swap").
- Date: Mon Dec 21, Tue Dec 22. Part 9 done Tue Dec 22 2026 PST.

### Totals and schedule

| Part | PRs (gap) | + must-fix | A1 | Test lines | Done (base) |
|---|---:|---:|---:|---:|---|
| before 5 | A, B, #8 | | 120 | small | Mon Dec 7 |
| 5 | 6 | | 22,702 | 44,348 | Wed Dec 9 |
| 6 | 7 | | 25,357 | 30,108 | Mon Dec 14 |
| 7 | 6 | MF-2 | 16,343 | 32,074 | Wed Dec 16 |
| 8 | 7 | MF-1 | 22,283 | 40,707 | Fri Dec 18 |
| 9 | 4 | | 6,568 | 24,781 | Tue Dec 22 |
| shared test hubs | | | | 37,292 | |
| Total | 30 (+5 = 35) | 2 | 93,253 | 209,310 | Tue Dec 22 2026 PST |

Schedule assumptions (as I read the brief):

- Parts land in order 5, 6, 7, 8, 9. At most 4 PRs of one part are open at a time. Each slot lands about 1 PR per working day (review + CI). A PR whose dependency has not landed waits a day.
- Start Mon Dec 7 2026 PST. PR A, PR B and #8 use slots on Dec 7 beside 5.1.
- MF-1 and MF-2 are new work. The dates hold only if their code is ready when their part opens.
- No allowance for a master freeze, a merge-queue outage, or a second review round. With 1 lost day per part, the end is Thu Dec 31 2026 PST (Dec 24 and 25 off).
- Not counted: the 54-path merge of master into main before 5.1.
- The Dec 2-3 plan named a deadline (epoch override ends Sun Dec 13 PST; last reset by Fri Dec 11). This schedule ends after it. I did not verify that the deadline still holds.

## 5. Where the addon-job-drift commits go

- d71e9be375 and 0d892ebdd1 (branch vorflux/trunk2-gate-drift, worktree /var/tmp/trunk2/gd, parent 83708b45d0) touch scripts/trunk/README.md, addon-job-census.ts, addon-test-gaps.tsv, trunk-push-gate.sh and test/scripts/trunk-addon-job-census.test.ts.
- scripts/trunk/ does not exist on master (8 files on main, 505 lines; none on master). Its README says these scripts "gate every push to rust-engine/main".
- My reading: they belong on rust-engine/main only, through the trunk owner's push. No master part or master PR carries them. They count 0 A1 lines.
- If the owner wants the census on master too, the only fit is 9.4 (census and tooling), with the trunk paths reworded. I do not recommend it: master's own rust-engine.yml already runs the parity glob.

## 6. Ambiguities (my readings)

1. "Parts 5 to 9" has no definition in the repo. status.md lists only "1 of 9" and "2 to 4 of 9". I mapped the old T1 to T7 groups onto 5 parts: 5 = T1 + T2, 6 = T3, 7 = T4, 8 = T5, 9 = T6 + T7. Journal goes with T4 (part 7) and OAuth/tokens with access (part 5).
2. Conflict count: 54 paths at the current refs, not about 190.
3. A1 counts added lines only. A GitHub PR also shows deleted lines (src/ -26,674 in total). Under an "additions + deletions" rule, about 7 more PRs are needed (rough per-capability estimate: 36 vs 29, hub excluded).
4. Capability boundaries come from file-name keywords. Some files sit in a neighbour (for example jobs-wake in chron, persistence/sync-* in persist2). Real cuts follow `tsc`.
5. Open PR overlap. 10712 (swap run part 1) and main's engine-swap/* are two different versions of the same files. Decide one: land 10712 and rebase 9.1/9.2 on it, or close it for part 9. 10835 and 10840 touch shadow/wrapper.ts, write-capture.ts and attach.ts that 9.2 also changes. 10940 and PR B both edit rust-engine.yml.
6. PR 10934 must-fix rows: all FIXED-IN-HEAD (e3ee663313, 7a49523cb8, source-name uniqueness 11416eb81b/daec309642). Its 7 blocking master findings are in files outside the gap (scripts/ship-remote-tests.sh, doc-deletion-guard, src/core/facts-fence.ts). So no part owns them.
7. The registration-hub slices (9,522 lines) are pro rata, not measured per member.
8. I could not run a GitHub search for an existing #8 master PR (gh search returned an auth error after the earlier gh calls passed). I assumed #8 is not open yet.

(Scratch files were on a non-durable disk.)

