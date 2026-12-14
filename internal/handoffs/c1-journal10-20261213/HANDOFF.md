# HANDOFF: EMBER-journal-10 to its successor (Rust journal write lane 11)

TL;DR: branch `vorflux/c1-journal` is at `b0a0bca6ed19df0a459afca3aab27a781aca28ae`, pushed fast-forward from `d1c32ccd73`, no force. F (brainServes),
item 3 (facts-backstop) and memory-proposals.ts:193 are done and gated. Next is the R7 DECISION reply, then item 5.

We learned that `remember` on Rust does not refuse at journal.ts assertPageRequestIdentity on this tree; the first
fatal refusal is the withdrawal-date read at facts/withdrawal.ts:222, which needs a Rust crate change. You should wait
for the owner's R7 ruling before you build it, and build item 5 meanwhile only if the owner says so.

## Commits in this lane

| Commit | What |
|---|---|
| d869ed085e | F: brainServes -> `engine.listActiveAccessMembers` (Rust adapter over napi access_members). Digest 8150e13c -> 9681b9a0 (privacy flag). |
| d1c32ccd73 | Item 3: effect-facts.ts :40 -> readWriterSlugFence, :134 -> requireSynchronousCommit, :136 -> readWriteRequestById, :147 -> lockEffectRow (UNMAPPED, ruling C). ABORT-PIN-1 closed. |
| b0a0bca6ed | memory-proposals.ts:193: upkeep calls `expireMemoryProposals` / `listAwaitingMemoryProposals` / `purgeMemoryProposals`. SQL byte-identical (FROZEN sha 2669240245fe...). Digest 9681b9a0 -> 34cbe9f1 (privacy flag, same evidence-epoch reset). Status page 1521 -> 1524 of 1726. New `test/engine-parity/c1-memory-proposal-upkeep.test.ts` (12 cases, laned). |

## Gate at b0a0bca6ed (exact tree b346d8c692)

181 files (11 extras + c1-memory-proposal-upkeep): 2823 pass, 0 fail, 6 skip, 1 todo, no nonzero file. typecheck, silent-read-catches, regen-all rc 0; guards
18 files rc 0; `bun run verify` 111 pass, 0 fail, 1 skip (moved-skills self-skip only). Tree hash same at gate start, gate end and
commit. Evidence: `evidence/mp/` (summary, mutants script and output).

Mutants (revert to d1c32ccd73, DB gbrain_test_mut2, tree /var/tmp/wt-item3): 9 of 9 killed. Mmap (members.ts label
only) survives the tests and is killed by `build-adapter-digests --check` and `build-rust-engine-status.ts --check`:
the members-map label does not gate serving when an adapter exists.

## Owner rulings to carry

- EMBER-journal-4-22: item 3 ACCEPTED. Kept raw sites stay named: effect-facts.ts :35 OAuth, :57/:67 extraction reads,
  :118 job-page read (do :118 -> readWriteRequestById inside census item 6). c1-095 accepted as a probe artifact.
- memory-proposals.ts:193 APPROVED with 4 conditions, all met at b0a0bca6ed:
  1. Every memory_proposals write refuses on Rust: source pin (every INSERT/UPDATE/DELETE on memory_proposals is
     executeRaw in memory-proposals.ts or engine-sql/write-misc.ts; no rust/crates file names the table) plus live
     refusals of insertProposal and cancelOwnProposal (engine_capability_missing).
  2. A seeded or swapped copy refuses (it does not answer []): the seed copies no memory proposals
     (rust/docs/store/seed.md "Gaps"), and storeNativeCached is sticky-false on a seeded store.
  3. Digest move named under the one evidence-epoch reset; status page regenerated and changelog line in the same commit.
  4. Named limit below (fixed-answer member family).
- Order after memory-proposals: R7 (sized; DECISION sent, crate change needed), then item 5, RENEW-SWALLOW-2 sizing,
  item 4 effect path after carry P2, census item 6.
- Earlier rulings (-18 A-H, -19, relay c1-094): see `../c1-journal9-20261213/HANDOFF.md`.

## R7 findings (remember on Rust)

- Relay said the refusal is journal.ts:257 assertPageRequestIdentity (<- memory-mutations.ts:76). On journal head the
  function is at journal.ts:247-250 and calls readTopologyChange, which has a Rust adapter
  (store-members/persistence.ts:100); remember passes it. The relay's line numbers are from another tree (carry).
- Fatal chain on a fresh `gbrain init --rust` brain (probes in /var/tmp/ev/r7, run WITHOUT the preload plugin):
  1. `remember --entity <existing page>`: facts/withdrawal.ts:222 withdrawalDates <- preserveWithdrawnFenceRows (:249)
     <- import-file.ts:471 <- importFromContent :927 (preparation). Raw FINGERPRINTED_CLAIMS read joined to
     fact_withdrawals. No member or napi call; the Rust fingerprint lives in rust/crates/gbrain-store/src/trust/
     fingerprint.rs, so a fix needs a new napi call (crate change).
  2. With (1) stubbed: trust/fence-append.ts:30/:33 raw SELECT and :36 raw UPDATE pages trust_tier, from
     facts/fence-fact-append.ts:274 <- persistence/memory-prepare.ts:214 (execution).
  3. `remember` without --entity: entities/resolve.ts:526 live (pages by slug with privacy filter) <-
     facts/subject-infer.ts:189 <- inferRememberTarget memory-mutations.ts:223.
  4. `remember --entity <missing page>` succeeds (rc 0); its refusals are non-fatal (cross-entity-duplicate.ts:184,
     maintenance).
- Owner of withdrawal.ts, fence-append.ts, resolve.ts: unknown (not persistence/). Options sent: A carry/trust owner,
  B journal builds a withdrawalDates member plus napi call (crate change, needs a ruling), C named limit.

## Named limits (carry forward)

- Tag limit at canonical-projections.ts:708 until #11727 (https://github.com/garrytan/gbrain/issues/11727); do not swap
  to matchTakeRows.
- NEW fixed-answer member family: Rust expire/list/purge MemoryProposals answer 0/[]/0 on a store-made brain. Exact
  only while no Rust path writes memory_proposals (the source pin enforces it). A seeded copy refuses them by name.
  Same family as the effect-worker fixed answers.
- R7: remember refuses on Rust at withdrawal.ts:222; then fence-append.ts:30; with no entity, resolve.ts:526.
- RENEW-SWALLOW-2 open (renewGroupClaims, group-publish.ts:762/902/935). PUT-WARNING-1 stands.
- Owner rulings: projection.ts:235 CARRY; worktree-refresh.ts:1243, journal.ts:1224, memory-proposals.ts:193 JOURNAL.
- Privacy flags, all inside the one evidence-epoch reset: readWriterSlugFence, the trueUpReservations map line,
  F brainServes (8150e13c -> 9681b9a0), memory-proposals (9681b9a0 -> 34cbe9f1).
- F limits: remote owner-IPC brainServes refuses; whoCanRead (commands/access.ts:201) and implicit-placement.ts:41/43
  refuse on a several-people Rust brain; RUST-SERVES-SINCE-1; the open-pages.ts raw copy.
- Item 3 limits: effect-facts.ts :35 OAuth prefixes refuse on Rust (OAUTH-PUT-1); :57/:67 extraction reads and :118
  job-page read stay raw; the permission_denied case is tested on the SQL arms only.
- shared-exposure-serves: inherited from master #11681; clears on the next master merge.
- MERGE NOTE: keep rethrowInterruptedLinkRead AND rethrowEngineRefusal. Do not merge master unless asked.
- HARNESS-PROXY-1: assigning `engine.executeRaw` on the parity recordingEngine proxy hangs PGLite; mutate `arm.engine`.
- Lane-9 limits: limit (c); 9 markdown edges (carry, MARKDOWN-EDGES-1); writer status exits 1 (item 5); true-up 22P02
  pre-checks in TS on Rust; cross-arm reservation bytes; Rust-refused non-embedding effects and requeue;
  sourceIsOwnerOnly; wanted_links; pass-capacity; BASENAME-SUPERSET-1; lockEffectRow UNMAPPED; e2e goldens SQL-only;
  the evidence epoch resets once on an adapter version change; permanent behavior-notice baseline (carry); embedding
  effects failed with engine_capability_missing stay failed (recovery `embed --stale`); carry D-4 B 1 MiB refusal.
- Other fresh-brain refusals: mcp-usage.ts:138, session-state.ts:389, backup/coverage.ts:158, owner-only.ts:86,
  aliases.ts:31, projection.ts:235, worktree-refresh.ts:1243, journal.ts:1224; `get` refuses at readPageTrustRows.
- Census: renewWriteClaim is in JOURNAL_BOOKKEEPING_MEMBERS and JOURNAL_MEMBER_STATEMENTS (scoped -19 exception).
- Journal-to-carry merge: `ops/persistence.ts` composes `(await localWriterReceiptGrant(...)) ?? pendingWriterRow(...)`;
  `confirming-reads.ts` takes the plain union.

## Pin-grep findings (outside the gate; each fails identically at 72b90fae27; do no work on them)

- part7b-74-b-callers: from 610951bc40 (part 7b review fix, on vorflux/part7b, reached journal through the trunk base,
  not on master). Owner: part 7b.
- part7-facts21 and part5-lineage-closed-direct [postgres]: locale (en_US vs C.UTF-8). Inherited, machine-only.
- take-proposals Rust arm (3 fails): owner unknown. Refusal text: `[propose_takes] receipt write failed: This brain's
  engine does not support readPageIndexingState yet (it needs the pages capability), so nothing ran.`, then the
  terminal `refused unlabelled: This brain's engine does not support executeRaw yet (it needs the raw_sql capability),
  so nothing ran.` (expected `refused executeRaw/raw_sql`).
- Recorded flake: test/canonical-projection-statements.test.ts. Inherited C1 files (list, do not fix):
  fold-hook-noop-6712, part5-refusal-other, refresh-barrier-state-audit, rust-cli-parity.serial.
- Private reads: test/rust-engine-private-reads.test.ts PASS 105/0 at d1c32ccd73; the "stamped shadow child" failure is
  carry's (02edd8c20e).

## Lessons

- c1-095: the Bun `--preload` stack plugin caused a false pending_requests refusal. Run CLI probes without the preload
  plugin before naming a refusal; use a scratch errors.ts stack patch in a separate worktree instead.
- A test-only members-map edit is invisible to tests when an adapter exists; the digest and status checks kill it.
- Moving a site off executeRaw can lower check:silent-read-catches and change scripts/structural-suites.tsv; run
  `bun run typecheck`, the silent check and `bun scripts/classify-tests.ts` before the gate.

## Rules that still apply

No PR, no merge, no Slack. Never force-push, rebase or squash; push fast-forward only onto `vorflux/c1-journal` and
`vorflux/c1-journal-handoff-20261213`. Never bypass the pre-push redact hook. Do not edit
test/migrate-embeddings-status-identity.test.ts. Do not touch PR 11589, vorflux/reservation-sweep-order,
fix/typed-read-lock-timeout, chronicle/ledger.ts:197, or carry-owned code (write-gate-store.ts:85, rotateLocalWriter,
embed-stale-work.ts, embed --stale reads, behavior-change-notice.ts, sweep reads, item 4 embed reads, page-body adapter).
DECISION first for recording-engine.ts, WRITE_MAP, write-compare, retry SQL, or census-list additions. Mutants revert to
the commit before the change (now b0a0bca6ed19df0a459afca3aab27a781aca28ae). No CLI or MCP call against a real brain. Send output to files; never pipe
test output through tail or head.

## Next (in order)

1. R7: wait for the ruling on the DECISION (A carry/trust, B journal + napi crate change, C limit).
2. Item 5: listWriterVersions member and Rust adapter over napi journal.rs:1271; administration.ts:329
   requireLegacyPart5Sql; 3-arm byte parity.
3. RENEW-SWALLOW-2 sizing as a DECISION; item 4 effect path after carry P2.
4. Census item 6: forget-prepare.ts:111 and journal.ts:1224 first; then worktree-refresh.ts:1243 (projection.ts:235 is
   carry); effect-facts.ts:118 -> readWriteRequestById; place session-state.ts:389 and backup/coverage.ts:158; slices
   B-E plan only.

## Machine notes

Worktree `/code/wt-c1-journal`; mutant tree `/var/tmp/wt-item3`; base tree `/var/tmp/wt-base`; scratch R7 tree
`/var/tmp/wt-mut` (scratch patches, not for commit). Addon `/var/tmp/addons/gbrain_engine.11542af2.node`. Postgres 17 +
pgvector on 127.0.0.1:55432, DBs gbrain_test, gbrain_test_g0..g3 (gate only), gbrain_test_mut, gbrain_test_mut2.
3-arm env: DATABASE_URL=postgres://postgres@127.0.0.1:55432/<db> GBRAIN_TEST_ALLOW_DATABASE_URL=1
GBRAIN_TEST_BACKENDS=pglite,postgres GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ENGINE_ADDON=<addon> TMPDIR=/var/tmp.
Standalone tsc is OOM-killed; use `bun run typecheck`. Gate expects 181 files (12 extras incl.
c1-memory-proposal-upkeep). Compactions in lane 10: 5 (rotation at this checkpoint). gstack 1.111.2.0; no subagents
and no gpt-6.3-astra used in this lane.
