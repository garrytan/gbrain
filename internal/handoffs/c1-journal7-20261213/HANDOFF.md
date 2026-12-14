# HANDOFF: EMBER-journal-7 to its successor (Rust journal write lane)

TL;DR: branch `vorflux/c1-journal` is at `c089be6342a6f6e84c6f0b9e9e95873006695f50`. It was pushed fast-forward from
`825391f261`, with no force. Steps 1-3 of the brief (`/code/.uploaded_artifacts/13904.md`, EMBER-journal-7) are done.
Step 3 is ruling EMBER-journal-4-12 option B: the gate move with EFFECT-SWALLOW-2. Start at step 4: option A (true-up),
under the conditions of ruling 4-12 item 1 (copied below).

We learned that a served member can uncover a refusal that an earlier fail-closed catch swallowed. You should check every
Rust pin whose comment names "the typed refusal" when you serve a member that runs after a swallowing catch.

## Commits in this lane

| Commit | What |
|---|---|
| b75f627146 | PARITY-CODE-1 + M-c. |
| 825391f261 | M-a, M-b, M-d (CHECKPOINT 2). |
| c089be6342 | Option B: the effect-pass gate is removed, EFFECT-SWALLOW-2 is fixed, Rust-only recordFailure and claim rethrow, readWriterSlugFence and replaceWantedLinkRows served on Rust (CHECKPOINT 3). |

## Gate at c089be6342 (tree checked unchanged during each run)

- Gate (`runners/gate.sh` -> `run-gate.py`, gate-files.json + the gate.sh file list): `FILES 169 TOTALS {pass 2254, fail 0,
  skip 6, todo 1} NONZERO []` (`evidence/step3/gate4.out`, `gate4-results.json`). The inherited C1 failures
  (fold-hook-noop-6712, part5-refusal-other, refresh-barrier-state-audit, rust-cli-parity.serial) did not fail.
- `bun run verify`: 112 checks, 111 pass, 0 fail, 1 skip (`evidence/step3/verify2.out`). Typecheck alone rc=0 first (`tc5.out`).
- Guards (18 files, `runners/guards.sh`): 624 pass, 0 fail (`evidence/step3/guards3.out`).
- `PART5_RULE409_REACHABLE_PRODUCT=1` part5-rule409-reachable-guards, 3 arms: 2 pass (`p5.out`).
- Targeted (3 arms, in the gate): effect-order-model 11, c1-effect-pass-capacity 3, c1-effect-pass-served 9,
  c1-carry-page-batch-read 3, c1-visibility-refusals 9, shadow-wanted-links-follow 3, wanted-links-rows-sql-identity 4.
- coverage.tsv: 1546/1722. Raw-SQL ratchet pruned (wanted-links-store.ts execute_raw 5 -> 3). The silent-read baseline is pruned
  by 1 (effects.ts#runPersistenceEffects promise_catch_empty 1 -> 0). The status page has been regenerated: 1518/1724 served.

## What c089be6342 changed (and the named pin changes)

- effects.ts runPersistenceEffects: the `requireLegacyPart5Sql` gate is removed, so the pass runs on Rust. Each cleanup catches
  with `keepRefusal` (Rust only: it keeps the first capability refusal). The pass's own error wins, then the kept refusal.
- recordFailure guard: `engine.kind === 'rust' && effect.kind !== 'embedding' && isEngineCapabilityRefusal(error)` ->
  `failEffect(..., 'engine_capability_missing')`. DEVIATION from ruling text: the guard tests `engine.kind`, not
  markStoreOrigin, because markStoreOrigin is set only by storeCall (a refusal raised in TS never carries it).
  End states: a refused links effect -> failed; recovery is `gbrain sources writer retry-effects` (RETRY_TRACKED_EFFECTS_SQL,
  unchanged), whose requeue is refused on Rust today (M-b limit). Embedding keeps retryEffect backoff until
  MAX_RATE_LIMIT_RETRIES, then fails `embedding_attempts_exhausted`.
- claimAndRecoverEffect: `if (claimed) recordFailure(...); else if (engine.kind === 'rust') rethrowCapabilityRefusal(error)`.
- readWriterSlugFence adapter (store-members/page-visibility.ts): local writers -> uuidText then `brain.readLocalWriter`;
  oauth_client -> refuseMember engine_capability_missing; other kinds -> null.
- replaceWantedLinkRows adapter (store-members/wanted-links.ts); wanted-links-store.ts calls `tx.replaceWantedLinkRows`.
- member-access.ts: readWriterSlugFence in READ_MEMBERS, replaceWantedLinkRows in WRITE_MEMBERS.
- Pins: effect-order-model empty pass; pass-capacity empty pass over limits [0, undefined, -5, 50, 3, 20];
  part5-rule409:88 expects 0; batch-read LINKS-WORKER-1 resolved (links committed on all arms);
  c1-visibility-refusals "a database error from the probe still reads as no probe": the Rust arm went from
  `engine_capability_missing` to `page_not_found`. Cause: sourceIsOwnerOnly (owner-only.ts:93) counts the refused
  readOwnerOnlySourceConfig as owner-only (fail closed, by design). The refusal the old pin saw came from the then-refused
  readWriterSlugFence, not from the owner-only read. Now the fence is served, so the legacy token is not the owner and is refused.
  The SQL arms are unchanged ({ok:null}). Open option for the parent: let capability refusals through sourceIsOwnerOnly
  (7 callers would change on Rust). Not done; out of scope.

## SQL byte identity

`test/wanted-links-rows-sql-identity.test.ts` (4 pass) compares the engine-sql calls with the literals frozen from
`825391f261:src/core/wanted-links-store.ts`. sha256/16: DELETE `c5f42904e5563959`, INSERT `dacb21c889eafa35`. They are the same in the
base file, the test and `src/core/engine-sql/wanted-links.ts`; wanted-links-store.ts holds neither now.

## Shadow follow named effect (`test/shadow-wanted-links-follow.test.ts`, 3 pass)

Only the batch item changes. It was relation `raw_sql`. Now it is `rows`+`deletes` on `origin_page_id` outside a transaction, or
relation `pre_read_busy` inside one. The follower dirties wanted_links, and replaceInterval repairs it to the same rows.

## Mutants (`mutants/mutants7.py`, `results.jsonl`, `results-mr9.jsonl`, `tally.txt`)

37/37 KILLED, tree restored after each one. M1-M12 effect-order-model, M13-M16 c1-effect-scans, M17-M22 c1-effect-pass-capacity.
MR1-MR15 cover the new guards, adapters and moved SQL (MR9 survived at first; the pass-error test in c1-effect-pass-served kills
it). Hashes (sha256/16): oracle `2fc6a24c89cd0159` (unchanged), effect-order-model `a639478449c0b775`, c1-effect-pass-capacity
`dab5cdba4592353e`, c1-effect-pass-served `da8e9ccd96e0ddcb`, shadow-wanted-links-follow `c12511051eab57cb`,
wanted-links-rows-sql-identity `f9941a318ad1f669`, part5-rule409 `a752661068285052`, c1-carry-page-batch-read `53781e515bfdaf0b`.

## Evidence-epoch reset

adapterSourceDigest `bd0f85fe…62383cda` -> `2e4a88c1b67296fc8a5835b21cfa59b5e26c8d8cfa0c5ed17ee4e27afe116622`
(`runners/ad.ts`, `runners/old-digests.ts` = the 825391f261 file). Files: index.ts, page-visibility.ts changed; wanted-links.ts new.

## Next (in order)

1. Option A (ruling 4-12 item 1): WRITE_MAP `trueUpReservations: { tables: ['persistence_requests','persistence_counters','config'] }`,
   no plan. a) No late, no JOURNAL_MEMBER_STATEMENTS or write-compare entry. b) A test shows the follower items equal rawItems(old SQL), and
   whether the reason label enters compared evidence or a digest (if it does: DECISION). c) listTrueUpRequests gets no map line.
   d) Byte tests for EFFECT_BYTES_SQL, UNSETTLED, TRUE_UP_CLAMP_SQL (expanded) against the removed literals. e) lockPersistenceCounters
   `[...new Set(keys)].sort()`; SUM is commutative. f) One adapter digest epoch reset.
2. Links parity and the 7-page MCP import on a fresh `gbrain init --rust` brain.
3. Census: forget-prepare.ts:111, journal.ts:1224; then journal.ts:873, memory-proposals.ts:193, worktree-refresh.ts:1243,
   projection.ts:235; place session-state.ts:389 and backup/coverage.ts:158; then 053, 067, x20/062, 045, put_pages settle + 058, 056.

## Machine notes

Bun 1.4.5; addon built at 3dae261c67 (no Rust change since). Postgres 17 on 127.0.0.1:55432 (socket /var/tmp/pg). Gate DBs
gbrain_test_g0..3, mutant DB gbrain_test_mut. Remove the scratch worktree /code/wt-mb (zz-probe files; never commit).
Compactions since lane start: 7.
