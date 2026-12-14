DECISION (EMBER-journal-9 sizing: items 2-5, RENEW-SWALLOW-1, 4 unowned sites). Head unchanged at 02e7acf5c5, no new commit, no force. Compaction count: 3.

TL;DR: Every item has napi in the 11542af2 addon. Every item except the heartbeat has a TS port on origin/rust-engine/main. RENEW-SWALLOW-1 is worse than a lost stamp. On Rust, the heartbeat refusal ends the claim (CLAIM_LOST), so a put whose preparation takes more than 10 s never commits. I proved this with a probe. The fix is 2 call sites to the existing typed member, and its SQL is byte-identical.

We learned that the claim heartbeat on Rust fails the same way as the publication stamp, but it is not swallowed: it releases the claim and the write retries for ever. You should rule A (build the heartbeat fix first), then rule B-J below.

== RENEW-SWALLOW-1 (journal.ts:872, consumer.ts:1222 and :1260)
Proof by probe (scratch preload delays consumer:preparing; fresh init --rust vs fresh db-only PGLite):
- Slow once (13 s on attempt 1 only): on Rust, attempt 1 aborted with {"code":"claim_lost"}, the write was released and prepared again (attempt 2, fast), then committed. put took 14 s, rc 0. 2 refusals of executeRawDirect: claim-lease.ts:64 (heartbeat, from consumer.ts:1222) and claim-lease.ts:108 (publication stamp, from consumer.ts:1260, swallowed). db-only: 0 refusals, no abort, committed.
- Slow every time (13 s on each attempt): on Rust there were 3 attempts, 2 claim_lost, then consumer_stopping. put exited 10 (write_pending) after 39 s, and the write never commits. db-only committed in 14 s.
- No line goes to stderr for claim_lost. The release is uncharged (#6278), so the attempt counter never reaches the stall limit and the write never fails. It retries every pass.
- Answer: on Rust the heartbeat refusal ENDS the lease (CLAIM_LOST). It is not swallowed. Each preparation longer than renewalIntervalMs (10 s default) is thrown away.
Lost stamp at :1260 (reasoned from code, not probed):
- (a) Reclaim mid-publication: the claim expiry stays at claim time + 30 s, because no Rust renewal ever lands. A plain reclaim needs publication_started=false (persistence-idle-probe.ts:107), so a started publication is not reclaimed. Before publication starts, persistence-claims.ts:320 can take a lapsed claim. A publication that runs past expiry reads "lapsed" in doctor (RUNNING_CLAIM_OWNERS_SQL), which is the #6574 symptom.
- (b) Stale claim: no. A failed stamp leaves an earlier expiry, not a later one, so a crashed publication recovers sooner.
- (c) Yes. The token checks in publication-journal.ts:126/133/152 (execution_token=$2) are the only guard. They stop a double publish. They do not stop the wasted work.
Fix size:
- Route consumer.ts:1222 and :1260 to this.engine.renewWriteClaim({id, token, leaseMs, phaseJson}, {signal}). That is about 4 changed lines. Keep the Postgres-only signal as it is.
- SQL bytes: RENEW_CLAIM_SQL (engine-sql/persistence-claims.ts:88) and the journal.ts:873 text with the predicate filled in are identical: sha256/16 52fca8a5a523f8c9 on both, 316 chars.
- Lanes: Postgres sends it on directRawSql, the same lane as executeRawDirect. PGLite executeRawDirect is executeRaw.
- Rust: renewWriteClaim is already in member-access.ts:746 and members/persistence.ts:180, and the store-member is c1-carry-journal.ts:53. So no map line, no write-map change, and no adapter digest move are expected.
- Test change: test/persistence-consumer-scheduling.test.ts:757-763 fakes claim loss by patching executeRawDirect. That seam must move to engine.renewWriteClaim, about 5 lines. This is not recording-engine.ts.
- New test: a 3-arm test with a short renewalIntervalMs, proving that a preparation longer than one interval commits without claim_lost on Rust. Also a byte test that the SQL arms send the same text and params as at 02e7acf5c5, and mutants.
- Is it the whole fix? It fixes single writes only. The group lease (group-publish.ts:759/901/935 -> journal.ts:537 renewGroupClaims) sends raw SQL with unnest and has no typed member and no napi on this branch, master, carry or rust-engine/main. Batch and sync group publications on Rust therefore have the same defect. I propose a new named limit, RENEW-SWALLOW-2. Its fix needs a new member and a Rust crate change, so it is out of lane 9.

== Item 2: markdown edges (9 on db-only, 0 on Rust)
- Cause: the serve startup sweep (armStartupSweep, sweep.ts about :1137 -> runMaintenanceSweep :165). The sweep catches both refusals, so they are silent: sweep.ts:225 (facts-fence pages) and sweep.ts:391 (link-stale pages, to_char read_at). Next comes link-reconciliation.ts:630 (lookupRefsForSlugs, a dynamic IN list).
- The 2 storage_error lines in the serve log are NOT the cause. They come from consumer passes.
- Proof: db-only gives markdown 9 with the sweep on, and 0 with GBRAIN_SWEEP=0.
- Napi: cli_reads_sweep.rs has listFactsFencePages, listSweepStalePages, listSweepDeferredPages and listPageRefsForSlugs, all in the addon.
- TS port: rust-engine/main has engine-sql/sweep-reads.ts (112 lines) and store-members/sweep-reads.ts (28 lines), plus callers in sweep.ts and link-reconciliation.ts. Raw counts go from sweep.ts 3 -> 0 and link-reconciliation.ts 3 -> 1.
- Size: 4 new members, 4 map lines, and the adapter digest moves.
- Unknown: whether the Rust replaceDerivedLinks or markPagesExtractedBatch refuses some option further down the pass.
- Proposal: CARRY-owned (a rust-engine/main port). I named it and stopped there.

== Item 3: facts-backstop (dispatchFactsBackstopEffect)
- First refusal: effect-facts.ts:134, set_config synchronous_commit inside the dispatch transaction (<- page-state/guards.ts:123).
- PGLite census of the same path, raw statements outside members: :134, :136 (persistence_requests by id), :147 (effect FOR UPDATE), :40 (local-writer slug fence). Every member it uses is served on Rust.
- Route to members that Rust already serves:
  - :134 -> requireSynchronousCommit. Text is SYNCHRONOUS_COMMIT_SQL, byte-identical.
  - :40 -> readWriterSlugFence. Text is LOCAL_WRITER_FENCE_SQL, byte-identical. This is privacy-flagged and already named.
  - :136 -> readWriteRequestById. Text is identical. Postgres sends it through preparationRead, so I must verify that it stays on the transaction connection.
  - :147 -> lockEffectClaimRow (the rust-engine/main choice). Its text is "SELECT state,execution_token ...", not "SELECT * ...", and the shadow write sampler judges by text. The alternative is lockEffectRow, which is byte-identical but UNMAPPED (a named limit).
  - About 8 changed lines, no new member, no map line and no digest move.
- Out of the minimal path:
  - :35 readOauthClient, not served on Rust. Only remote OAuth writes reach it.
  - :57/:67 hasPending/hasCompletedFactsExtraction. Napi facts_extraction.rs is in the addon. They need 2 new members, 2 map lines and a digest move. The port is on rust-engine/main (engine-sql/facts-backstop.ts and store-members/facts-backstop.ts).
  - MinionQueue.add('facts-absorb') runs only when facts extraction is on. admitJob is served. Not proven on Rust.
- Proposal: JOURNAL-owned. It is a persistence effect.

== Item 4: embed --stale and embedding effects
- embed --stale first refusal: embedding-readiness.ts:87 (countBlocked, the pending-projection count with a dynamic WHERE).
- db-only census of `embed --stale --dry-run --json`: rc 0, would_embed 1. Its raw statements: embedding-readiness.ts:87, plus managed-mode.ts:98 and deactivation.ts:331/362 (connect gate).
- File sizes: embedding-readiness.ts has 5 raw sites (rust-engine/main has 0) and segmented-embedding.ts has 12 (rust-engine/main has 0).
- Members needed: countArchivedEmbeddingWork, listEmbedPendingProjections, countEmbedPendingProjections, listEmbedProjectionRepairPages and readPageIsSegmented. Napi embed_stale_work.rs is in the addon. No TS member exists on this branch or on carry; rust-engine/main has them (engine-sql/embed-stale-work.ts 242 lines, store-members/embed-stale-work.ts 76 lines).
- Collision: carry c413fda598 already created both store-member files with different members, and this branch has them too. A journal build would edit carry's files.
- Embedding effect, first refusal: effects.ts:610 readSegmentedEmbedPage. It is mapped (members/content.ts:104) and napi page_body.rs exists, but no store-member exists on this branch; rust-engine/main has store-members/page-body.ts.
- After that: effects.ts:703/705 (refused chunks only) and :812/813/863 (source_changed only). Past the first refusal is unknown, because a keyed run needs an embedding provider.
- Retry: RETRY_TRACKED_EFFECTS_SQL picks up a failed embedding effect only when error_code='source_changed'. A typed path stops new refusals.
- Rows that already failed with engine_capability_missing stay failed unless the retry SQL changes. The page content can still be recovered without a retry-SQL change: once typed, `embed --stale` embeds stale chunks directly. The failed effect row then stays visible as failed.
- Write map: no new write-map line for the reads. The readSegmentedEmbedPage adapter moves the digest.
- Proposal: CARRY-owned for the embed reads and the page-body adapter (carry owns that family). JOURNAL-owned for the effects.ts dispatch path after that. No retry-SQL change (rule D).

== Item 5: sources writer status
- Gate: administration.ts:329 requireLegacyPart5Sql(listWriterVersions) refuses the whole op on Rust. Typing listWriterVersions alone is not enough.
- About 22 raw sites in the db-only census, across managed-mode, diagnostics, administration :334/:353/:375, onboarding, legacy-locks, admin-lock, blocking-effects, writer-versions, deactivation :331/:362, effect-catchup, parked-groups and worktree-refresh :1546.
- Members needed (none on this branch), with napi in the addon:
  - listWriterVersions (journal.rs:1271)
  - readWriterDiagnosticRows, readWriterStatusRows, listOnboardingSources, listBlockingEffectRows, listStalledCatchupRows, listParkedGroupRows (writer_status.rs)
  - listOwnerBindings (worktrees.rs)
  - listRunningClaimOwners (cli_reads_doctor_persistence)
- Members answered in TS on Rust by rust-engine/main:
  - hasPersistenceTable (true)
  - listRetiredDeactivations (connect-gate.ts)
  - listConsumerOwners ([])
  - listActiveWorktreeRefreshRows ([])
  - managed-mode rustPersistenceBrainRows
  - readCycleLocks and getConfig are already served.
- Size: about 14 new members, each with an engine.ts entry, a PGLite and a Postgres impl, engine-sql, a Rust store-member and a map line. The digest moves. Port sources: engine-sql/writer-status.ts (159 lines) and store-members/writer-status.ts (58 lines). Estimate 700-900 source lines plus tests.
- Parity: 3-arm byte parity of `sources writer status --json`, with host ids and times normalized.
- Proposal: JOURNAL-owned (persistence admin; listWriterVersions is in journal.rs). It is large, so it should go last.

== The 4 unowned sites
1. access/serves.ts:30 brainServes (access_members read). It refuses on every local CLI put with no source named (implicit-placement.ts:36). withImplicitPlacement :68-74 catches it silently.
   - Your read is confirmed. On a brain that serves several people, put drops `placement` without an error. On a one-person brain there is no visible change.
   - Correction: after the fix, a several-people brain still refuses further on, at whoCanRead and implicit-placement.ts:43 (raw sources config read), and the result is still silent.
   - Every other caller, checked. No caller grants access or widens sharing when the read fails. Each one fails closed, fails safe, or refuses visibly:
     - source-default-search.ts:13 returns false. A new source on a personal one-person brain is kept out of default search. That is fail-closed but differs from SQL, and the add says source_not_in_default_search for the wrong reason.
     - owned-folder/destination.ts:105 returns null, so the brain reads as not personal (fail-closed). The detail says "who the brain serves could not be read".
     - grants/shared-exposure.ts:59 returns null, so the exposure warning stays on (fail-safe noise on auth token or client creation and on mcp install).
     - doctor unscoped-multi-user-token :47 returns null, so the check runs as if shared (fail-safe, may warn on a one-person brain).
     - skill-brain-bridge.ts:281 rethrows the refusal (visible).
     - These throw, which is a visible refusal: doctor open-shared-pages, access-reach, unlabeled-people-folders, shared-stdio-binding; access serves; household-template; repair-propose; open-pages.ts:271; setup owner-card; rules/correct.ts:197 (local stdio agents with no owner or members); household placement.ts:119/132/270 and team.ts:49.
     - onboard/first-session.ts:145 throws. Its caller handling is not traced.
   - Fix: brainServes -> engine.listActiveAccessMembers(). That member exists on PGLite and Postgres (engine-sql/write-misc.ts:189) with byte-identical text. On Rust it is mapped 'raw_sql' (members.ts:429).
   - Rust adapter over napi access_members.rs, which is in the addon; port from rust-engine/main store-members/access-members.ts:107. 1 map line, and the digest moves. About 3 source lines plus a 5-line adapter.
   - Owner proposal: JOURNAL. It is on the put path, and write-misc.ts names it as a page-write statement.
2. behavior-change-notice.ts:164 brainCreatedBefore. Silent (the catch returns false). It runs on a notice or doctor read when no baseline is recorded.
   - Your read is confirmed, and the persist makes it permanent. brainBaseline (:181) writes VERSION with flag 'wx' (first writer wins). Later reads return the recorded value first and never derive it again. Only `gbrain init` (stampFreshBrainBaseline) overwrites the file.
   - When does it bite? The brain key hashes database_url or database_path (:104). A brain moved to a Rust store at a new location gets a new key with no baseline. If it is more than 1 hour old and `gbrain upgrade` recorded no from-version older than BEHAVIOR_NOTICE_SINCE, it is recorded as fresh. It then never sees the notices released before that VERSION, until someone deletes the baseline file.
   - A fresh `init --rust` brain is not affected, because init stamps it.
   - Fix options:
     - (i) rust-engine/main's route: min over engine.listSourceRecords(), which includes archived rows and is served on Rust. No new member, no map line, no digest move. The SQL arms send a different read text.
     - (ii) wire readOldestSourceCreatedAt (engine-sql/doctor-brain.ts:92 exists, napi read_oldest_source_created_at is in the addon). This is a new member on 3 engines plus a map line, and the text differs too ("min(created_at) AS created_at").
   - Owner proposal: CARRY. It is not on the write path, and it is a rust-engine/main port.
3. worktree-refresh.ts:1243 resumeWorktreeRefreshes (<- topology-recovery.ts:223 recoverSourceTopologies, consumer pass). Visible: the consumer reports it, and the throttle prints 1 line on put 1.
   - The throw skips the whole topology recovery for that pass. The next site is :224, the raw topology-change scan in the same function.
   - Wrong decision on Rust today: none that I found. A Rust brain has no worktree-refresh or topology rows to converge (rust-engine/main answers the refresh list empty on Rust).
   - Size: listResumableRefreshes, with napi in the addon and a rust-engine/main port. 1 member, 1 map line, digest move, plus :224 next.
   - Owner proposal: JOURNAL, in the census item 6 slot already listed, at low priority.
4. memory-proposals.ts:193 runMemoryProposalUpkeep (expire). It runs in idle maintenance (consumer.ts:689/728, first idle pass, then every 300 s). Visible: reported, 1 line.
   - :201 (awaiting list) and :214 (purge) are next in the same function.
   - Wrong decision: none. Creating a proposal on Rust is also raw (:121-134 refuse), so a Rust brain has no proposals to expire.
   - Fix: route to expireMemoryProposals, listAwaitingMemoryProposals and purgeMemoryProposals. The SQL engine members exist, :193 is byte-identical to write-misc.ts:256, and the write-map already lists expire and purge (write-map.ts:271).
   - The Rust map lines exist (members/persistence.ts:176-177) but no adapter exists. rust-engine/main answers 0 or none in TS, which needs proof that Rust has no proposals. Adding the adapter moves the digest.
   - Owner proposal: JOURNAL (census item 6).
Carry D-3 (0f243e5a7d) removing projection.ts:235 and projections.ts:614 is noted.
Note: relay c1-093 names journal c089be6342. That SHA is not on origin. git ls-remote shows vorflux/c1-journal = 02e7acf5c5 and vorflux/c1-carry = 0f243e5a7d. All sizing in this DECISION is against 02e7acf5c5.

== Rulings requested (recommendation first)
A. Build RENEW-SWALLOW-1 heartbeat + stamp now (consumer.ts:1222/:1260 -> engine.renewWriteClaim; test seam move in persistence-consumer-scheduling.test.ts). Recommend YES, first.
B. Name RENEW-SWALLOW-2 (group lease renewGroupClaims, no member or napi) as a limit outside lane 9. Recommend YES.
C. Item 3 :147: lockEffectClaimRow (rust-engine/main choice, text changes) or lockEffectRow (byte-identical, UNMAPPED). Recommend lockEffectRow, with the UNMAPPED limit kept as it is.
D. Item 4: no retry-SQL change. Rows that already failed stay failed, and content recovery goes through typed `embed --stale`. Recommend YES.
E. Owners: item 2 carry; item 3 journal; item 4 reads carry, effect path journal; item 5 journal; serves.ts journal; behavior-change-notice carry; worktree-refresh journal (census); memory-proposals journal (census). Recommend YES.
F. serves.ts: brainServes -> listActiveAccessMembers + Rust adapter + map line (digest moves). Recommend YES, second.
G. behavior-change-notice: route (i) listSourceRecords. Recommend (i).
H. Journal order: A, F, item 3, memory-proposals, item 5, then the item 4 effect path after carry's reads. Census item 6 after A and F. Recommend YES.

Evidence (scratch, not committed):
- /var/tmp/ev/step2/long-rust1, long-rust2, long-db1, long-db2 (long-put probes)
- /var/tmp/ev/step2/renewbytes.ts (SQL byte proof)
- /var/tmp/ev/step2/embed and ws (censuses)
- /var/tmp/ev/step2/facts-analyze.txt
- db-sweep3 and db-nosweep (item 2)

https://github.com/garrytan/gbrain/commit/02e7acf5c5496999c599b43dfe00dd8e00ffbfc7
