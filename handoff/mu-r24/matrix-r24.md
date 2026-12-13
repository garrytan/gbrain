# Round 24 matrix (multi-user Rust Unit B, EMBER-mu-r24-1)

Base 77af6d881a. Head on vorflux/mu-r24 (= vorflux/mu-unitB). Worker branches vorflux/r24-txs, r24-txe, r24-rust,
r24-ops were cherry-picked; the hashes below are the head hashes (worker hashes in the worker sections).
Arms: pglite / pg / embedded (Rust in process) / served (env route) / config (served, config route); counts pass/fail.
"Green at head" is the integrated run (scripts/items-int.sh, integrated addon built at 1b641344f7; no Rust change after it).

## Items

| item | test -> fix (head) | red (before the fix) | green at head (all 5 arms) | revert (fix only, tests kept) |
|---|---|---|---|---|
| A1 revision hint for granted remote keys and unbound stdio | 7e7346e5fb, c8dbd44cff -> ab7fe8f308 | 1/1, 1/1, 1/1, 2/0, 2/0 (served/config run only the --as and local legs; the wire refuses remote writes by design) | 2/0 x5; as-preview-revision-source-hint 6/0 pglite, 12/0 embedded | red as before |
| B1 failed savepoint release counts as rolled back (served) | 6a8ad3de10 -> fa3a360df1 | 2/0, 2/0, 2/0, 0/2, 0/2 | transaction-failed-release-continuation 2/0 x5 | served 0/2, config 0/2 |
| B2 ended kept sibling does not move the route | e7beb5aab3 -> 15c8cdd041 | 3/0, 3/0, 2/1, 2/1, 2/1; unit 5/2 | transaction-sibling-continuation 3/0 x5; rust-nested-callback 7/0 | 3/0, 3/0, 2/1, 2/1, 2/1; unit 5/2 |
| B3 nested-opening by member and arguments | 8c5c3ffe26 -> 20a5b059fe (in process), 461f77d798 (served client) | 31/0, 31/0, 8/23, 9/22, 9/22 | nested-opening-members 31/0 x5 | embedded 8/23 (20a5b059fe reverted); served 20/11, config 20/11 (461f77d798 reverted at head, re-run this round) |
| B4 refused statement input aborts the transaction, by error class | f0e2f16a35 -> 4f65ef6c06 (+ D4 f44c6757e8 for 2 cases) | 12/0, 12/0, 0/12, 0/12, 0/12 | statement-errors-abort-transaction 12/0 x5; rust-failed-statement-class 30/0 (pglite, embedded) | embedded, served, config 0/12 |
| B5 served rerun decided per attempt | e7f9bed248 -> b79e3f64f6 | rust-served-txn-retry 19/2; rust-engine-doomed-run-rerun.serial served route 2/2 | retry 21/0; doomed-run 8/0 (embedded) | retry 19/2; doomed-run 6/2 |
| C1 owner_only read as Postgres boolean input | c7352b8bbd, 0c287ac2cb, 1d711aea46 -> a457ee8f53 | 0/1 x5 (PGLite and Postgres were wrong too) | shared-skills-owner-only-flag 1/0 x5; pg-boolean-input 3/0 | 0/1 x5 (re-run at head this round: catalog.ts reverted to a457ee8f53^) |
| C2 owner holder aliases on a raw-SQL-less brain | f124525b5a -> a448f04178; pin 68b65fa3de | 2/0, 2/0, 1/1, 1/1, 1/1 | owner-holder-aliases 2/0 x5; calibration-owner-holder 14/0 | embedded, served, config 1/1 |
| C3 min_trust floor on the served delta session read | 1d86cb7086 (test only) | n/a (claim was a test gap) | rust-served-delta-session-trust-floor 4/0 | mutation (readDeltaSessionRow into NO_MEMORY_TEXT): 3 of 4 red; not committed |
| carbon 9 deleted guest marks | be52080c96 (test split), 86f4c8099f (tally 0 1 -> 1 1) | n/a (whole case stopped at base) | served-as-preview-deleted-guest-marks 2/0 x5 | n/a |
| D1 profile metric space rules | 1d98f6de2d -> 90b1ea2f9f | embedded/served/config 1/1 (case 2 is a control) | 2/0 x5 + managed | 1/1 each |
| D2 listPages time bound | 359a0a46b2 -> 104d7020da (+ 1b641344f7 pin) | embedded/served/config 0/3 | 3/0 x5 + managed | 0/3 each |
| D3 number kind text | 2640b613a3 -> 6b554cac99 (+ 753064ad62 format) | embedded/served/config 0/1 | 1/0 x5 + managed | 0/1 each |
| D4 timeline int4 ids | 10409979be -> f44c6757e8, ce5cb3e3c9 | embedded/served/config 1/1 (case 2 is a control) | 2/0 x5 + managed | 1/1 each |
| G1 addon files that always skipped now run | 2f02ab00db | census 11 PARITY_FAIL at e5, 13 at 77af | 5 lanes pass their verdict (7/13/4/5/8); census 9, all present at e5 | missing addon: rust-transaction-rollback-failure now fails "does not exist" |
| G2 served-set registration | 43114a0218, beb14b2801 | n/a | 12 new served rows pass env and config | n/a |
| Base-red guards | 71ead500a2 | trust-floor inventory 5/1 and check:rust-raw-reads red at 77af and e5 | 6/0; rust-raw-reads ok | n/a |
| neon 8 stdio server started for a non-owner member refused sync_brain (ruling EMBER-mu-r24-2: fail closed) | 14c13478d6 -> cca04b4dc4 (+ 46306bd99f lane and coverage rows) | 0/1 pglite, pg, embedded at 15f4218862 (member, unknown member and no-owner member reached invalid_params) | sync-brain-stdio-member 1/0 x5 + managed + self-check mode; sync-brain-stdio-admin (r23 A5) 2/0, as-preview-sync-brain-refusal 1/0, sync-brain-op-source-id 1/0 on pglite and pg | 0/1 pglite, pg, embedded (sync-status.ts reverted, test kept) |

D1-D4 revert: one combined addon with the Rust hunks of D1-D4 and the timeline-queries.ts int32 change taken back to
77af6d881a; tests kept; never committed.

## Correction to matrix-r23.md:88 (B6 row)
That row groups deleteTimelineRows (and deleteEventProjections) with reads that Postgres sends to its read pool.
deleteTimelineRows is a write on the transaction connection and aborts the transaction on Postgres (probed: 25P02 after
a bad date and after an id past int4). Only getTimeline and readNewestTimelineEntryId are READ_POOL_MEMBERS on the
Rust side.

## Pins changed (each with why)
- rust-served-trust-floor-inventory noMemoryText 16 -> 17, refused 84 -> 85: matchTextsToWebsearch joined NO_MEMORY_TEXT
  in b4e93bedaa (before e5) without the pin; red at 77af and e5.
- scripts/rust-raw-reads-baseline.tsv: stale row `src/core/ops/chronicle.ts handler scopedRawRead 1` removed (round 23
  C5 removed the raw read); red at 77af and e5.
- calibration-owner-holder Rust-like case: asserted the silent alias drop C2 removes (the pin was the bug); now the
  named raw_sql stop.
- carbon 9 tally 0 1 -> 1 1 (the case was split; one half now compares).
- G2: search-vector-backfill 6 0 -> 7 0 and ops-r23-remote 1 1 -> 2 1 in rust-tally.tsv and rust-managed-tally.tsv
  ("did better than its pin" in embedded and managed mode).
- Rust unit pins: projection_queue.rs parse_timestamptz("2026-11-18") now midnight UTC; trust/write_gate/purge.rs moves
  "2026-11-18" to accepted. Both asserted the D2 bug.
- rust-transaction-rollback-failure: throws when GBRAIN_TEST_RUST_ADDON_REQUIRED=1 and the addon is missing (G1).
- timeline-int4-ids 1 0 -> 2 0 in rust-tally.tsv and rust-managed-tally.tsv (15f4218862): the integrated embedded run
  reported "did better than its pin" (D4 makes the second case compare); verified rc 0, 2 equal, no pin message with
  GBRAIN_TEST_RUST_MANAGED=0 and 1.
- New tally rows only for new cases (sync-brain-stdio-member 1 0). No pin loosened; no skip/only/todo/#[ignore] added.

## Findings not asserted (named)
- B5: a nested savepoint's lost rollback no longer marks the nested error; only the top-level attempt's rollback sets
  `lost`. No test distinguishes it.
- insertFact without supersedeId opens a nested transaction on Postgres (facts.ts:175) but not on PGLite.
- searchKeyword is refused nested on Postgres and allowed on PGLite.
- upsertEventProjection with a bad date: PGLite raises 22007/22008; Postgres fails with JS Invalid Date, and
  '2026-13-01' does not abort while 'not-a-date' does.
- linkEntityIdentityRow with no live page: SQL throws page-not-found first; Rust refuses as nested first.
- getTimelineForDate / getSince / getOnThisDay with a bad date abort on Rust and PGLite; Postgres fails with JS
  Invalid Date without abort (not verified).
- B3 sweep not covered: sealChunks, invalidate*Embeddings, applyIdentityDecisions, job and spend members.
- D1: PGLite and Postgres differ on U+0085 and U+1680 for \s; is_pg_space callers stay PGLite-faithful; facts.rs keeps a
  private pg_space copy.
- D2 narrower than Postgres (refused 22007, Postgres accepts): named zones, today/now/infinity, two-digit years, slash
  dates, BC, 20260101, 2026-01-01Z, a leading sign, 12:00 PM, text after a zone, a trailing colon. Years 294248-294276
  saturate to i64::MAX. 394,215-input differential vs Postgres 17: 0 wrong inside the grammar.
- 22009 gap: isDatetimeInputError (src/core/utils.ts) and input-refusal.ts SQLSTATES omit 22009 on every engine; no
  engine difference.
- D3: Rust `{}` rounds a tie up where JS picks even (handled); 1,400,217-double differential: 0 differences after.
- D4: other `Math.abs > INT32_MAX` gates (link-queries.ts, facts.ts, trust-withdrawals.ts) refuse -2^31;
  removeTimelineRows / updateTimelineDetails recordset ids not probed.
- C1: JSON number 1.0 vs 1: Postgres reads '1.0' as invalid (22P02); the Rust path reads true.
- C2 risk: a Rust brain with an owner entity now refuses local calibration, takes, think/brainstorm, emotional-weight
  and admin holder paths with a named raw_sql stop (doctor reports it). Lifting it needs typed owner-alias and
  person-page members.
- neon 8: the refusal keys on ctx.stdioMember (serve --stdio-member) against config access.owner only; a stdio pipe
  bound through config mcp.stdio_member (no argv member) is unbound to this check and still reaches the handler, and an
  owner id whose member is disabled still reaches it. Not in the ruling; named for the next pass.
- Rust arms cannot seed a personal source (bindMemberSource is raw SQL).
- Text-rule count 412 -> 413: facts.rs 3 -> 5 (two trim_matches(is_pg_glibc_space) lines replace js_trim calls the
  counter did not match), projection_queue.rs 3 -> 2.
