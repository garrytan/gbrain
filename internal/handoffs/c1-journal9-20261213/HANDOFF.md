# HANDOFF: EMBER-journal-9 to its successor (Rust journal write lane 10)

TL;DR: branch `vorflux/c1-journal` is at `72b90fae27a757f1f8af3d7feb12a1f9057b185c`, pushed fast-forward from
`02e7acf5c5`, no force. Item 1 (typed stored-timeline read) and ruling -18 A (RENEW-SWALLOW-1, the typed claim
renewal, under the -19 conditions) are done and gated. Start at -18 F (brainServes), then the H order.

We learned that on Rust a write whose preparation outlived one claim renewal lost its claim and was prepared again
for ever; the typed `renewWriteClaim` member fixes it with byte-identical SQL. You should build F next, and keep
the group lease (RENEW-SWALLOW-2) a named limit until it is sized.

## Commits in this lane

| Commit | What |
|---|---|
| 02e7acf5c5 | Item 1: canonical-projections.ts storedTimeline -> `engine.listStoredTimelineRowsOrdered`; import slice answers it from its batch. New `test/engine-parity/c1-stored-timeline-read.test.ts`. Raw ratchet 12 -> 11. |
| 72b90fae27 | -18 A: consumer.ts heartbeat (:1222) and publication stamp (:1260) call `this.engine.renewWriteClaim` (Postgres signal kept). Census: `renewWriteClaim` in JOURNAL_BOOKKEEPING_MEMBERS (follow.ts) and JOURNAL_MEMBER_STATEMENTS (write-capture.ts, RENEW_CLAIM_SQL only). New `test/engine-parity/c1-claim-renewal.test.ts` (laned in postgres-unit-arms.txt). |

## Gate at 72b90fae27 (exact tree)

- Tree `c6ebe26ed8f609959c50528c419acc1707788212` at gate start, at gate end and at commit (`HEAD^{tree}`), via
  `runners/difhash.sh`.
- Gate (`runners/gate.sh` + c1-true-up, persistence-true-up-sites, persistence-receipt-true-up, c1-stored-timeline-read,
  c1-claim-renewal, persistence-consumer-scheduling, shadow-write-family, shadow-write-compare): FILES 177,
  2736 pass, 0 fail, 6 skip, 1 todo, NONZERO [] (`evidence/a3/gate2.out`, `gate2-results.json`).
  The first gate run failed only engine-parity/coverage.test.ts (new parity file had no Postgres lane row); fixed by
  the lane row, then the whole gate re-ran on the final tree.
- `bun run verify`: 111 pass, 0 fail, 1 skip (moved-skills). Typecheck rc 0. Guards (18 files): 624 pass, 0 fail.
- New file on 3 arms (pglite, postgres, rust): 7 pass. E2E twin with DATABASE_URL: 13 pass.
- Adapter source digest unchanged: `8150e13cfa6d7664027df63f78a36014b81da9ff1b122beb3f8a7c186d6fb697`
  (`evidence/a3/digest.txt`). No change under src/core/rust-engine, rust/, WRITE_MAP, retry SQL or
  test/helpers/recording-engine.ts.
- SQL bytes: RENEW_CLAIM_SQL equals the 02e7acf5c5 journal.ts text, sha256 `52fca8a5a523f8c95a889ecc9cb609735aecfd5db5a960c6ff7b508ee5f9fae2`
  (316 chars); the executor test proves the same sql, params `[id, token, leaseMs, phase]` and signal for heartbeat
  and stamp, held and not held.
- Probe (`runners/longput.sh <out> rust 13000 1 150`): put rc 0 in 14 s, preparing #1 not aborted, 0 renewal refusals
  (`evidence/a3/probe-rust/`). Before the fix: claim_lost and a second preparation (`evidence/step2/long-rust1`), or
  rc 10 after 39 s when every preparation is slow (`long-rust2`). The remaining per-put storage_error lines come from
  consumer upkeep sites still on raw SQL (worktree-refresh.ts:1243, memory-proposals.ts:193, projection.ts:235,
  topology-recovery.ts:223, journal.ts:1224) and serves.ts:30 via implicit placement. `get` still refuses at
  readPageTrustRows on a fresh Rust brain (unchanged, not this lane).

## Mutants (revert to 02e7acf5c5; `mutants/a3-run.sh`, `mutants/a3-summary.txt`)

Oracle hashes: c1-claim-renewal.test.ts `56670308143bede6edcbd8d58d2563a22bdb08ee15d6148eacc2baef59e4834f`,
shadow-follower-effect.ts `06ac2d48b97aa2620c3238dc2eec727445fcc97ece080e84e4738d2e499c06d1`,
e2e twin `d8e5e98f0beb27bb3fea29a1eba94b3c574267ec2f61a9a4e6de73b59c9e2c0a`.

- M1 consumer.ts reverted: KILLED (slow-preparation test; on rust preparations 2, state running = RENEW-SWALLOW-1).
- M2 only the :1260 stamp reverted: KILLED (stampHeld false).
- M3a follow.ts census entry removed: KILLED, 5 fail (PGLite follower equality, family, 3 e2e incl. the follower twin).
- M3b write-capture statements removed: KILLED, 5 fail.

## -19 conditions (all 8 met)

1. Follower effect equal raw on both plans (journalFollowed, pagesOnly), PGLite and Postgres e2e twin, heartbeat and stamp.
2. Write family typed = raw = persistence_requests (test/shadow-write-family.test.ts and the new file).
3. One text, passes bookkeepingStatements, member in BOOKKEEPING_MEMBERS (pinned).
4. Item reason journal_bookkeeping vs raw_sql reaches no persisted row and no output (`evidence/a3/cond4-grep.txt`).
   No evidence-epoch reset needed. Notes: the sampler line `op` now reads renewWriteClaim (books by family only);
   the in-transaction sampler log tags it 'bookkeeping' (the consumer never renews in a sampled transaction).
5. No WRITE_MAP, Rust map, retry SQL or recording-engine.ts change; digest unchanged.
6. Census pins: EXPECTED_RELATIONS, LISTED, delegate census case on PGLite and the e2e twin.
7. M3a/M3b fail the follower-equality tests.
8. All -18 A criteria above.

Review brief item (parent): shadow write-capture census change (renewWriteClaim added to JOURNAL_BOOKKEEPING_MEMBERS
and JOURNAL_MEMBER_STATEMENTS), for GBrain Minder's careful read.

## Rulings to carry

-18:
- A = YES, first: done at 72b90fae27.
- B = measure, do not build, RENEW-SWALLOW-2: renewGroupClaims, group-publish.ts:762/902/935. Measure whether a
  7-page MCP put_pages import and a sync import use group publish on Rust and how long their preparation runs. Include
  the census line.
- C = lockEffectRow, byte-identical; the UNMAPPED limit stays.
- D = YES, no retry-SQL change. Rows failed with engine_capability_missing stay failed and visible; recovery is typed
  `embed --stale`.
- E = journal owns item 3, item 5, the item 4 effect path, serves.ts, worktree-refresh.ts:1243, memory-proposals.ts:193.
- F = YES, second: brainServes -> engine.listActiveAccessMembers, a Rust adapter over napi access_members, 1 map line
  (members.ts:429 'raw_sql' -> store). Prove byte-identical SQL. The digest moves: put it on the PRIVACY FLAG. List what
  still refuses (whoCanRead, implicit-placement.ts:43). Show source-default-search.ts:13 and the doctor
  unscoped-multi-user-token check give the right answer on a one-person Rust brain.
- G = carry's choice.
- H order: A, F, item 3, memory-proposals, item 5, RENEW-SWALLOW-2 sizing, then the item 4 effect path. Census item 6
  after A and F.

-19: (a) YES, a scoped exception to "no JOURNAL_MEMBER_STATEMENTS additions" (precedent: master's
insertPublicationEffects). (b) rejected. 8 push conditions above.

Relay c1-094 (no reply needed): carry builds behavior-change-notice (Rust-only route, equality test on every arm),
MARKDOWN-EDGES-1 sweep reads, then embed --stale reads (sized first; >~1.5K lines -> DECISION), after its D-4 B.
Build the item 4 effect path only after carry's embed --stale reads land. Carry D-4 B: Rust refuses a page over
1 MiB by name at the top of openSegmentedStaging (ingest.ts:182; covers splice.ts:240 and rechunk.ts:160). Do not add
your own size check; report that refusal as carry's limit. serves.ts:30 stays journal-owned.

Sizing for items 2-5 and RENEW-SWALLOW-1: `evidence/step2/DECISION.md`.

## Named limits (carry forward)

- Tag limit at canonical-projections.ts:708 (and the rest of that function) until #11727; do not swap to matchTakeRows.
- Limit (c); 9 markdown edges (carry, MARKDOWN-EDGES-1); facts-backstop (item 3); writer status exits 1 (item 5);
  true-up 22P02 pre-checks in TS on Rust; cross-arm reservation bytes; OAUTH-PUT-1.
- Rust-refused non-embedding effects and requeue; sourceIsOwnerOnly fail-closed probe case; wanted_links shadow follow
  row-level on SQL; pass-capacity Rust arm runs no oracle step; BASENAME-SUPERSET-1 and the MERGE NOTE.
- lockEffectRow UNMAPPED; e2e goldens cover SQL engines only; an adapter version change resets the shadow evidence
  epoch once.
- Privacy flags: readWriterSlugFence, the trueUpReservations map line (brainServes joins after F).
- RENEW-SWALLOW-1: fixed at 72b90fae27. RENEW-SWALLOW-2 (group lease, renewGroupClaims, no member, no napi) open.
- brainServes silent placement drop; permanent behavior-notice baseline (carry).
- Embedding effects failed with engine_capability_missing stay failed; recovery is typed `embed --stale`.
- Carry D-4 B 1 MiB per-page named refusal on Rust.
- Other fresh-brain refusals: mcp-usage.ts:138, session-state.ts:389, backup/coverage.ts:158, owner-only.ts:86,
  aliases.ts:31.

## Rules that still apply

No PR, no merge, no Slack. Never force-push, rebase or squash; push fast-forward only onto `vorflux/c1-journal` and
`vorflux/c1-journal-handoff-20261213`. Do not edit test/migrate-embeddings-status-identity.test.ts. Do not touch
PR 11589, vorflux/reservation-sweep-order, fix/typed-read-lock-timeout, chronicle/ledger.ts:197,
write-gate-store.ts:85, rotateLocalWriter, or carry's store-member files (embed-stale-work.ts). DECISION first for
recording-engine.ts, WRITE_MAP, write-compare or retry SQL. Mutants revert to the commit before the change
(now 72b90fae27). Send output to files; never pipe test output through tail or head.

## Next (in order)

1. F: brainServes typed (see ruling).
2. Item 3 facts-backstop (:134 requireSynchronousCommit, :40 readWriterSlugFence, :136 readWriteRequestById,
   :147 lockEffectRow per C).
3. memory-proposals.ts:193; item 5 listWriterVersions; RENEW-SWALLOW-2 sizing; item 4 effect path (after carry);
   census item 6.

## Machine notes

Worktree `/code/wt-c1-journal`; addon `/var/tmp/addons/gbrain_engine.11542af2.node` (sha256 11542af2...); Postgres 17
+ pgvector on 127.0.0.1:55432 (socket /var/tmp/pg), DBs gbrain_test, gbrain_test_g0..g3, gbrain_test_mut. Runners in
`runners/` use `/code/wt-c1-journal` and `/var/tmp` paths. 3-arm env: DATABASE_URL=postgres://postgres@127.0.0.1:55432/gbrain_test
GBRAIN_TEST_ALLOW_DATABASE_URL=1 GBRAIN_TEST_BACKENDS=pglite,postgres GBRAIN_TEST_RUST_ARM=1
GBRAIN_TEST_RUST_ENGINE_ADDON=<addon> TMPDIR=/var/tmp. Gate expects 177 files with the 8 extras above.
Compactions in lane 9: 6 (rotation due at this checkpoint).
