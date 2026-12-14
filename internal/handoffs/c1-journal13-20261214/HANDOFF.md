# HANDOFF: EMBER-journal-13 to its successor (Rust journal write lane 14)

TL;DR: branch `vorflux/c1-journal` is at `a45f72ae46814899bfe5835ce964bf98462b4fe1`, pushed fast-forward from `3d9040f1cb`,
no force. Steps 1-3 are done and accepted (-35, -36, -38). The lease plan (item 4) is approved as -39 and NOT built. Lane
14 builds the lease, then step 4 (session-state.ts:389 and backup/coverage.ts:158, plan first), then step 5.

We learned that the Rust transaction clone already runs a store write as a statement of the open transaction, so the
lease's in-transaction renew needs no new code. You should build the lease exactly as -39 states, red first at a45f72ae46.

## Rules (unchanged)

- Lead: parent session `c4b7c015-a748-406a-89a1-292a3dbc69b9`. Reply with session parent-message. Report only READY,
  BLOCKED, DECISION, CHECKPOINT or DONE; open with a TL;DR and "We learned X. You should do X.".
- Brief: `/code/.uploaded_artifacts/14317.md`. Standing rules: `/memory/knowledge/garry-tan/when-working-for-garry-tan.md`.
  Pass that paragraph to every subagent or child.
- Claude Opus only for implementation, tests, mutants and execution.
- No PR, merge, Slack, force-push, rebase or squash. Push only fast-forward onto `vorflux/c1-journal` and onto
  `vorflux/c1-journal-handoff-20261213`. Never bypass the pre-push hook (REDACT-1 trips on a new branch).
- If origin `vorflux/c1-journal` moves because another writer pushed, stop and report.
- Bun 1.4.4 only (`export PATH=$HOME/.bun/bin:$PATH`). /usr/bin/bun is 1.3.14. Never commit a file generated on 1.4.5.
- Do not edit `test/migrate-embeddings-status-identity.test.ts` or the part 8 test. Do not change chronicle/ledger.ts:197.
- Carry-owned, off limits: write-gate-store.ts:85 and rotateLocalWriter; embed-stale-work.ts and the embed --stale reads;
  behavior-change-notice.ts; the sweep reads (MARKDOWN-EDGES-1); the item 4 embed reads and the page-body adapter;
  sources-ops.ts:559; R7 (1)-(3); carry's five embedding-readiness reads in engine-sql/embedding-readiness-reads.ts on
  vorflux/c1-carry (e2ead419d9, head 2f0335a024). Do not duplicate, port, edit or merge them; name one as a combine-time
  dependency if the lease plan needs it.
- Do not touch https://github.com/garrytan/gbrain/pull/11589, vorflux/reservation-sweep-order, fix/typed-read-lock-timeout,
  or any personal brain.
- DECISION first for: write-map, write-compare, retry-SQL, test/helpers/recording-engine.ts, a shadow census list addition,
  a new member, new SQL text, or a digest change. A new READ/WRITE member or an adapter digest change is a PRIVACY FLAG.
- Each site: its own journal test (red before, green after, revert-red), a byte-sorted row in test/postgres-unit-arms.txt,
  a gate extra in extras.txt, one CHECKPOINT with head/parent SHA and "no force", gate counts and tree hashes (start, end,
  commit), verify totals, targeted tests, guards, SQL byte-identity proof, mutants with oracle and test hashes, adapter
  digest old -> new, the Bun version per receipt, and the compaction count.
- Send outputs to files; never pipe test output through tail or head. No worktree edits while a gate runs.

## Commits in this lane (all fast-forward on vorflux/c1-journal, no force)

| Commit | Parent | What | Ruling |
|---|---|---|---|
| be9ec9df95 | 1859a45849 | Step 1: forget-prepare.ts reads the forget target through typed members. | accepted (EMBER-journal-4-35) |
| 3d9040f1cb | be9ec9df95 | Step 2: effect-facts.ts reads the write request by id (readWriteRequestById). Gate 194 files, 2966/0/6/1. | accepted (EMBER-journal-4-36) |
| a45f72ae46 | 3d9040f1cb | Step 3: listHostConsumers goes through engine.listHostConsumerRows; TS-only Rust member answers []. | accepted (EMBER-journal-4-38) |

## Rulings in this lane (EMBER-journal-4-33 to -39)

- -33: READY accepted; use Bun 1.4.4 (CI pins it); proceed with step 1 (forget-prepare.ts:111).
- -34: step 1 option A: move all five forget reads to typed members, readForgetTarget with ownPage included. Baseline
  forget-prepare.ts 7 -> 2. B and C rejected.
- -35: step 1 CHECKPOINT accepted (be9ec9df95, tree 504b321fbf). Go on to step 2.
- -36: step 2 CHECKPOINT accepted (3d9040f1cb). effect-facts.ts -> readWriteRequestById, baseline 4 -> 3. Go on to step 3;
  the lease DECISION comes after step 3.
- -37: step 3 option A: listHostConsumers -> engine.listHostConsumerRows plus a TS-only Rust member answering [] (the store
  keeps no consumer rows). Baseline consumer-heartbeat.ts 4 -> 3. Note: journal owns takePageEmbeddingLease; carry's five
  embedding-readiness reads stay carry's (do not duplicate, port, edit or merge).
- -38: step 3 CHECKPOINT accepted (a45f72ae46, tree 5f91a0650a). Rotation order: send the lease DECISION, wait for -39, do
  not build the lease, write this handoff, push it, report its head in one CHECKPOINT, stop.
- -39: lease plan approved: (a) A, (b) keep, (c) yes, (d) yes. Lane 14 builds it; lane 13 built nothing.
  - (a) A: serve the in-tx renew through the transaction clone with no special code (boundEngine,
    store-members/transactions.ts:230+, returns the transaction's store from openStore; Store::write on a bound store runs
    as a statement of that transaction, as Postgres does). B rejected (commits outside the install, hits
    transaction_reentry). C rejected (keeps every Rust embed install refused). Required in-tx tests on 3 arms: renew own,
    wrong token, renew-then-throw leaves the expiry unchanged, and a lost lease makes assertHeld throw lock_busy and install
    nothing.
  - (b) Keep the three names in UNMAPPED_WRITE_MEMBERS (write-map.ts:455-457). A write-map move is a shadow census change
    and the no-new-shadow-features rule holds it. No write-map or census edit.
  - (c) Test plan as written. Order: red first at a45f72ae46, then revert-red, then green on 3 arms. Run the 5 named
    mutants (member missing; wrong native method; in-tx renew sent to the root store; WRITE_MEMBERS entry removed, oracle
    rust-engine-member-access.test.ts; release that skips the expired sweep), each KILLED by its oracle. Pin the sha256 of
    PAGE_EMBEDDING_LEASE_*_SQL (engine-sql/cycle-locks.ts:158-170) and exactly one storeCall per member. Keep
    page-embedding-lease.serial, cycle-locks and engine-landing-members green.
  - (d) Named limits: trace and name the exact next Rust refusal on the embed path (expected readEmbeddingEffectProjection,
    effects.ts:622, carry's). No embed completes on Rust from the lease alone. Pin the minutes_us overflow, or name it as a
    limit, as cycle-locks.test.ts :125/:145 do. No combine-time dependency on carry's reads.
  - PRIVACY FLAG: three new WRITE members in member-access.ts and the digest e545d646 -> new, inside the single
    evidence-epoch reset of -24.
  - No crate, addon or SQL change; if one is needed, DECISION first. Bun 1.4.4 receipts, FF only.

## Order for lane 14

1. Build the lease exactly as ruled in -39 (item 4), with its own test, postgres-unit-arms row, gate extra and CHECKPOINT.
2. Step 4: plan session-state.ts:389 and backup/coverage.ts:158, then DECISION.
3. Step 5: the item 4 effect path.
4. New next stop on the writer status path: ownerActivity raw SQL (owner-activity.ts:45), swallowed by the catch at
   diagnostics.ts:169, so Rust reports owner_live null. Size it and send a DECISION when it comes up.

## Gate at a45f72ae46 (tree 5f91a0650a156208f1ec67b6764e3b0a68734353)

- Tree hash same at gate start, gate end and commit.
- Gate: 195 files (lane-12 list plus lane-13 extras; 26 extras now, last added c1-host-consumers): 2969 pass, 0 fail,
  6 skip, 1 todo, no nonzero file. Guards 624/0. typecheck, check:silent-read-catches, check:regen-all,
  check:engine-raw-sql-ratchet, check:module-size, check:function-size, check:engine-sql-ratchet: rc 0.
  `bun run verify`: 111 pass, 0 fail, 1 skip (self-skip). The step 3 CHECKPOINT wrongly said "verify 624/0"; 624/0 is the
  guards total. Evidence: `evidence/s3/`.
- Targeted (88 files, 3 arms): 1626 pass, 5 fail. The 5 failures are KNOWN, not this lane's: they fail the same way at
  3d9040f1cb and are outside the gate (`evidence/s3/targeted-fails-preexisting.txt`): belief-ledger-purge-review #26 (pglite, postgres),
  refresh-barrier-state-audit open-state list, raw_file_changed round, group admission cursor rollback. The 4 serial files
  pass. part5-rule409-reachable-guards with PART5_RULE409_REACHABLE_PRODUCT=1: 2/0.

## Step 3 detail (EMBER-journal-4-37, option A)

- consumer-heartbeat.ts listHostConsumers: `engine.listHostConsumerRows(hostId, { signal })` (cast to RawRow[]); the pglite
  early return stays; ROW_COLUMNS stays for probeLiveFullConsumer (:186, still raw). Baseline execute_raw 4 -> 3.
- store-members/c1-journal.ts: `listHostConsumerRows = () => Promise.resolve([])`, citing
  rust/crates/gbrain-store/src/persistence/housekeeping.rs:6 and worktree_admission.rs:12 (no consumer rows in the store).
- member-access.ts: 'listHostConsumerRows' in READ_MEMBERS.
- Coverage 1533 -> 1534 of 1735; persistence_journal 275 -> 276 of 306.
- LIST_HOST_CONSUMERS_SQL is byte-identical to the removed caller SQL; test pins sha256 20b394344442c7d0.
- Test `test/engine-parity/c1-host-consumers.test.ts` (sha b609cf019551b802): Proxy brain proves no store access; 3-arm
  case covers before, heartbeat renew, listed with a signal, in-tx, raw/sent/asked; Postgres member equals master
  executeRaw in one tx. Red at 3d9040f1cb (missing export) and revert-red (Rust raw_sql refusal).
- Mutants (`evidence/s3/mutants.json`): M1-M3, M5-M7 KILLED by the new test; M4 (member-access entry removed) survives it
  by design and is KILLED by test/rust-engine-member-access.test.ts (sha 83e983e414127690).
- Tests moved by the boundary: persistence.test.ts heartbeat case (now lists listHostConsumerRows, still requires raw_sql),
  c1-writer-status.test.ts (Rust report returns, ends on ownerActivity refusal), part5-rule409-reachable-guards (writer_status
  resolves empty on Rust), doctor-runtime-build-skew and doctor-serve-build-drift (stubs answer listHostConsumerRows).
- PRIVACY FLAG: adapter digest b5a852a85c6bc62e -> e545d6462584e4c8, inside the single evidence-epoch reset of -24.
- No SHADOW CENSUS CHANGE: SHADOW_READ_MEMBERS (src/shadow/reads.ts:12-33) lacks the member; confirming-reads.ts:288 is the
  owner-IPC list; seed/not_copied.rs:304 does not copy persistence_consumers.

## Lease (item 4): DECISION sent, ruled in -39, not built

- C1 accepts that journal owns takePageEmbeddingLease (page-embedding-lease.ts:87). Do not wait for carry r11.
- Plan: three TS StoreMembers in src/core/rust-engine/store-members/jobs.ts (take, renew, releasePageEmbeddingLease) on the
  acquireCycleLock pattern (storeCall to brain.*PageEmbeddingLease). Crate: napi families/jobs.rs:296-334, store
  jobs.rs:1763-1835; addon d938fc48 has them. Add them to WRITE_MEMBERS in member-access.ts near acquireCycleLock
  (~:711-722). members/jobs.ts:72-74 already map them to minion_queue. confirming-reads.ts:791-793 already list them.
- No crate or addon change. Digest changes: PRIVACY FLAG.
- Keep the names in UNMAPPED_WRITE_MEMBERS (src/shadow/write-map.ts:455-457); offer moving them to IGNORED_* as an option
  (DECISION). test/shadow-follow-units.test.ts:1225 uses takePageEmbeddingLease as its unmapped example.
- In-tx renew (ruled A): assertHeld(tx) callers are effects.ts:693, embed-stale.ts:382 and :657, embed.ts:2156,
  segmented-embedding.ts:149, contextual-retrieval-service.ts:626. The clone serves it on the bound handle; gbrain-store
  lib.rs:1199-1245 runs it as one statement of the transaction on the transaction's clock. The holder's 30 s refresh on
  the root engine waits at the writer gate while a transaction is open (Postgres waits on the row lock); its errors are
  already swallowed (page-embedding-lease.ts:105).
- Invalid token: Postgres and PGLite 22P02, Rust `invalid` at uuid_arg; compare the refusal, not the message
  (product-unreachable, tokens come from randomUUID).
- Tests: direct 3-arm member parity (take free/held/expired, renew own/lost/wrong token, release own plus expired sweep,
  invalid token, renew in tx) and acquirePageEmbeddingLease end to end. Existing: test/page-embedding-lease.serial.test.ts,
  test/engine-parity/cycle-locks.test.ts, test/engine-landing-members.test.ts:238-260.

## Later

- Step 4: session-state.ts:389 (executeRaw at 113, 148, 201, 299, 355, 389, 394; baseline 7) and backup/coverage.ts:158
  (baseline 1). Plan first, then DECISION.
- Step 5: the item 4 effect path.

## Machine notes

- Runners in `evidence/runners/` (ROOT /code/garrytan/gbrain, addon /var/tmp/addons/gbrain_engine.d938fc48.node, docker
  Postgres `pg17j13` at 127.0.0.1:55432 with gbrain_test, gbrain_test_g0..g3, gbrain_test_mut).
  `O=<outdir> bash full-j13.sh` runs the gate, guards, typecheck, the seven checks and verify, and records tree hashes.
  `arm.sh <tests>` runs pglite, postgres and rust arms. `mut-s3.py` is the step 3 mutant runner (saves and restores with cmp).
- A clean detached worktree at the base commit is useful for red-at-HEAD runs (lane 13 used /var/tmp/j13/wt-base).
- Typecheck with `bun run typecheck`.

## Lane state

Compaction count at rotation: 4. No subagents used. Model: Claude Opus.

## Named limits (carry forward)

Everything in `../c1-journal12-20261214/HANDOFF.md`, plus:
- topology-locks.ts:46 (-32).
- memory-mutation-reads.ts :28, :49, :56, :64 (step 1).
- Step 2 PR note: the preparationRead deadline.
- Step 3: on Rust, doctor and the consumer diagnostics show no live consumers; worktree owner_live and owner_last_active are
  null (ownerActivity raw SQL refuses inside the catch at diagnostics.ts:169); probeLiveFullConsumer stays raw, so the Rust
  consumer election and the heartbeat parity case still stop there.
- PRIVACY FLAGS (all inside the single evidence-epoch reset of -24): readWriterSlugFence, trueUpReservations, brainServes,
  memory-proposals, writer status (34cbe9f1 -> 539ea527), listResumableRefreshes (539ea527 -> b5a852a8),
  listHostConsumerRows READ member (b5a852a8 -> e545d646). Steps 1 and 2 changed no digest. Addon d938fc48.
- SHADOW CENSUS CHANGES: renewWriteClaim. MERGE NOTE: keep rethrowInterruptedLinkRead and rethrowEngineRefusal.
- `gbrain tag` refuses on Rust until https://github.com/garrytan/gbrain/issues/11727 lands.
