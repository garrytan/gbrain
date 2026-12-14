# HANDOFF: EMBER-journal-8 to its successor (Rust journal write lane)

TL;DR: branch `vorflux/c1-journal` is at `62f79ac4ed171aec42b7476e9340b6393e766668`, pushed fast-forward from
`7994e354e6`, no force. Steps 1 (option A, CHECKPOINT A accepted as EMBER-journal-4-14) and 2 (byte parity and the
7-page import) of the brief `/code/.uploaded_artifacts/13926.md` are done. Start at step 3, the census.

We learned that a fresh Rust brain settles MCP mention links through the effect worker, but the SQL brains also get
`markdown` edges from a background pass that refuses on Rust. You should place that refusal in the census before you
call Rust links "the same as PGLite".

## Commits in this lane

| Commit | What |
|---|---|
| 7994e354e6 | Option A: the true-up uses typed members `listTrueUpRequests` (read) and `trueUpReservations` (write, one tables-only WRITE_MAP line) on every engine. CHECKPOINT A, accepted. |
| 62f79ac4ed | Step 2: test-only. Settled effect rows are byte-identical on PGLite, Postgres and Rust. |

## Gate at 62f79ac4ed (tree checked unchanged: `git diff 7994e354e6 HEAD` sha256/16 `3c70f091065ee768` at gate start and at commit)

- Full gate (`runners/gate.sh` + the 3 true-up files): FILES 172, 2284 pass, 0 fail, 6 skip, 1 todo, NONZERO [].
  The 4 inherited C1 files are not in the gate list.
- `bun run verify`: 111 pass, 0 fail, 1 skip (check:moved-skills only). Typecheck rc 0. Guards (18 files): 624 pass.
- Served file: 11 pass; `[rust arm] 2 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences`.
- No change under src/, rust/ or scripts/ in 62f79ac4ed, so SQL bytes and the adapter digest
  (`8150e13cfa6d7664027df63f78a36014b81da9ff1b122beb3f8a7c186d6fb697`) are unchanged from 7994e354e6.

## Step 2 result

Byte test `the links outcome and the effect rows are byte-identical on every arm`
(test/engine-parity/c1-effect-pass-served.test.ts). It reads full rows with `lockEffectRow` inside a transaction and gets
ids by tapping the 7 effect-row writers. Rows are JSON text of {state, error_code, attempts, data, outcome}, with
`data.page_id` replaced by `own`. Equal on all 3 arms: kept links, moved links (`{"links":"skipped","reason":"superseded"}`),
moved embedding (`{"reason":"revision_changed","embedding":"superseded"}`). Named Rust divergence: kept embedding is
`queued / engine_capability_missing / attempts 1 / outcome null` (refuses at readSegmentedEmbedPage).

Byte mutants (`mutants/mutants-b.py`, run with `-t` on the byte test only): B1-B5 5/5 KILLED. They change all arms
the same way, so they prove the pinned strings, not a Rust-only drift (that needs a Rust rebuild).
Option A suite (`mutants/run.py`): 13/13 KILLED. M1 first SURVIVED because it reverted to HEAD, which is now option A;
the runner now reverts to c089be6342 and M1 is KILLED (`evidence/step2/mutA-M1.out`).
Lane-7 suite (`mutants/mutants7b.py`): 37/37 KILLED, all restored.

7-page MCP import (`mutants/import7-run.ts`, fresh `init --rust --no-embedding` vs `init --pglite --db-only`, stdio
`gbrain serve`, 150 s window, `evidence/step2/import7/`):
- Rust: every links effect committed within 3 s; 8 `mcp-remote-mention` edges, the same set as db-only.
- db-only also has 9 `markdown` edges, including the forward mention people/alice-example -> companies/acme-example
  (written before acme existed). Rust has none. The Rust serve log shows
  `[persistence] phase=execution reason=storage_error ... executeRaw` twice. Not located in step 2; carry to census.
- Embedding effect: `skipped / embedding_unconfigured` on both shapes (keyless brain, so limit (c) is not reached here).
- facts-backstop (notes/project-plan): Rust `failed / engine_capability_missing`; db-only `dispatched`.
- `gbrain sources writer status --json` on Rust: exit 1, member=listWriterVersions.

Limit (c): no recovery path on this build. `gbrain embed --stale --dry-run --json` and `gbrain dream --phase embed`
both refuse executeRaw on the Rust brain (`evidence/step2/probes/`). RETRY_TRACKED_EFFECTS_SQL does not select embedding.

## Answers for the step 2 report (EMBER-c1-091)

- (a) Option A removed receipt-true-up.ts:35 and :51 from the Rust refusal list (both typed; baseline row pruned).
- (b) canonical-projections.ts:452 storedTimeline: swap to `engine.listStoredTimelineRowsOrdered(pageId)` (exists on all
  engines, napi timeline_queries.rs:165, Rust adapter c1-carry-purge.ts:57, same STORED_TIMELINE_SQL bytes). No new
  member, no map line (read), no adapter digest move. sliceReads (import-reads.ts) must answer the typed call from its
  batch, as it does for getPageSealState. About 10-15 source lines. :707 take collisions: swap to
  `db.matchTakeRows(pageId, rows, FENCE_ROWS_MAX)` (exists; napi + adapter). Same size, same sliceReads override, but the
  preparation path meets #11727 (early 55P03: typed read gives no preparation_deadline diagnosis on Postgres): DECISION.
  The next refusals after them (638/644/683/694/698/703, writes 743-796) are unknown until run.
- (c) journal.ts:872 renewWriteClaim: build later (consumer passes executeRawDirect; typed member + Rust adapter exist).
  journal.ts:1224 sweepSegmentStorage: build later (census item 1; hasSegmentStorage and listOwnedBoundSources exist).
  listWriterVersions: build later (napi journal.rs:1271 exists, no engine member/adapter; writer status is the fix
  command many errors name).

## Next (in order)

1. Census: forget-prepare.ts:111, journal.ts:1224 (remember-supersede) first; then journal.ts:873, memory-proposals.ts:193,
   worktree-refresh.ts:1243, projection.ts:235; place session-state.ts:389 and backup/coverage.ts:158; then 053, 067,
   x20/062, 045, put_pages settle + 058, 056. Also place the serve-time `markdown` edge refusal above.
2. Await rulings on (b) order and the #11727 DECISION.

## Machine notes

Worktree `/code/wt-c1-journal`; addon `/var/tmp/addons/gbrain_engine.11542af2.node`; Postgres 17 on 127.0.0.1:55432
(socket /var/tmp/pg); DBs gbrain_test, gbrain_test_g0..g3, gbrain_test_mut. Runners use old-machine paths: fix ROOT and
addon paths. Compactions in lane 8: 5 (4 at the start of the step 2 segment; rotation due at this checkpoint).
