# EFFECT-WORKER-MAP — decision report

## TL;DR

We learned that the Rust publication path can commit pages while its entire effect worker is refused before it claims anything. You should treat worker serving as a separate, staged feature: keep the gates until exact storage contracts and ordering tests exist. **Removing the `hasRearmableTargets` gate alone cannot make mention links drain.**

- **38 actual raw calls** in the three requested files: effects.ts **17**, effect-journal.ts **5** (including one executeRawDirect), effect-recovery.ts **16**. TypeScript AST extraction and text search agree. **30 distinct source SQL expressions**, not 38 different missing members.
- **0/38 execute on the current Rust worker entry path**: effects.ts:954 throws before try/finally, resume, recovery scan, claim or SQL. Some inventoried calls are not on this worker at all (PGLite abandonment and explicit managed repair/admission).
- Three explicit worker gates: `hasRearmableTargets` at effects.ts:954; `listEffectRecoveries` at effect-recovery-scan.ts:9; `claimCoalescedGitEffects` at effect-journal.ts:283. The first is the observed blocker, the second blocks even an empty fresh recovery scan if the first were served, the third applies only to Git coalescing.
- `hasRearmableTargets` already has a working typed adapter and native operation. `listEffectRecoveries` has a native/N-API name but **valid inputs deliberately return unmodeled_input**, not an implemented scan; its N-API comment claiming `[]` is stale. No corresponding typed BrainEngine member/adapter exists here.
- Fresh database-only links has **no unconditional raw statement among these 38 once all worker infrastructure is genuinely served**. It still has missing typed adapters outside the inventory: four remote-link members; a source-basename cache uses raw SQL when the resolver invokes it. General embedding additionally lacks the renewal adapter. Happy-path emptiness is not support for the general worker.
- **No implementation, no gate bypass, no tests rerun, no PR, no children, no personal brain access.** Analysis pinned to `cd4fab5fca4da0f7cf371fc5a311e7023103f3df`, branch `vorflux/c1-journal`, checkout `/var/tmp/c1/push-rebuild`. GUARD-FIX-1 is this supplied/current head; GUARD-FIX-2 runs separately and is not assessed. The supplied full gate is in progress; this report does not assert its outcome.

## Decision and evidence limits

Recommend a first bounded **database-only links worker** slice, plus its complete no-recovery proof and strict ordering tests, rather than claiming the whole 38-site worker is a 100–300-line adapter exercise. This is a proposal, not permission to implement or remove a hold. Managed Git, recovery, embedding, facts-backstop and generic receipt-capacity work stay explicitly separate until served and tested. Carry remains waiting for this map plus the separate GUARD-FIX-2 push; this report does not authorize carry.

Code-only local reads were allowed. All dynamic outcomes below are **existing synthetic-fixture evidence read here, not a new reproduction in this analysis**. `test/engine-parity/c1-carry-page-batch-read.test.ts:181–201` explicitly polls up to 30 seconds, then pins two Rust `links` effects queued with null outcome/error and SQL arms committed. `/var/tmp/c1/drain-gate-stack.log:251–252` contains that fixture outcome and the exact captured refusal. Empty links/backlinks in that fixture are expected (bodies `# A` and `# B` contain no mentions): **this does not demonstrate that real mention edges work on SQL or Rust**. Earlier `single-link-final.json` and `batch-link-final.json` are publication-time captures, not the 30-second worker result, and are not used to prove that result.

Actual boundary (no statement exists to quote at this refusal):
```
consumer.ts:917 drainEffects
  -> effects.ts:954 requireLegacyPart5Sql(engine, 'hasRearmableTargets')
  -> legacy-part5-surface.ts:7
  -> sql-engine-kind.ts:24
code   = engine_capability_missing
reason = raw_sql
detail = member=hasRearmableTargets capability=raw_sql outcome=none written=nothing
```
Consumer start catches/reports drain rejection at consumer.ts:719. The effect itself was never claimed, so it need not have an error code; publication and its receipt can remain committed. The claimed member is an early coarse product boundary, **not proof its adapter is missing**. The gate predates work in the try/finally, so no re-arm or receipt cleanup executes on this refusal.

Primary pinned source: https://github.com/garrytan/gbrain/blob/cd4fab5fca4da0f7cf371fc5a311e7023103f3df/src/core/persistence/effects.ts#L953-L967

## Current versus hypothetical reachability

“Hypothetical” below means after the relevant feature has been correctly implemented/served and tested; it is NOT a recommendation to bypass capability checks.

1. Remote `put_page` and the child `put_page` requests of `put_pages` queue `links` only when authority is remote/untrusted for auto-links and auto_link / mcp.remote_auto_links allow insertion (effect-journal.ts:110–150, queuesMentionLinks:133). Batch finalization can invalidate an in-flight links token through rearmLinksEffects; it is already adapted. A trusted local write can link inline instead; not every put_page queues this worker.
2. `remember` is **not** in REMOTE_MENTION_OPERATIONS (`put_page`, `capture`, `edit_page`; effect-model.ts:36). Remember can queue embedding/Git for an entity page and shares worker re-arm/claim infrastructure, but must not be described as automatically queuing a remote mention-links effect. A pageless remember may queue no page effect at all.
3. Fresh database-only requests/effects have no worktree, recovery, source_scan, skill_bundle or withdrawal mirror. They do not reach E01–E07, E10–E17, J01–J05 or R01–R16 on a normal links attempt. E08/E09 are conditional source-replacement failure probes, not normal reads. PGLite abandonment J02/J03 exits before SQL on Rust regardless of worker serving. J05 is reached through managed drift admission, not the links worker.
4. Even the fresh pass first calls resumeGatedMirrors, then selectEffectRecoveries. The former currently catches its raw refusal and returns zero; the latter explicitly refuses raw_sql before its SELECT, even when there could be no physical recoveries. Supporting a real no-worktree scan requires a justified contract, not replacing an unimplemented scan with `[]` for every Rust store: worktree/effect records already exist natively.
5. On a hypothetical claimed links attempt with no worktree, guardEffectSource declares protocol, takes typed locks/source read, and gets the binding. `upgradeWithdrawalEffect` returns immediately on ordinary links. runLinksEffect re-reads request/page/config, extracts targets, then its lockedPage opens with **unserved setEffectTransactionLimits**. readOwnedLinks, deleteOwnedLinks, readLinkTargetPages also lack adapters despite native implementations. Optional wanted-link and resolver branches need positive edge fixtures; a no-mention fixture skips some of them.
6. End-of-pass hasRearmableTargets is typed and re-arm pair is explicitly exempt from the ordinary-Rust managed hold. `trueUpRequests` at receipt-true-up.ts:32–65 remains raw and is swallowed by effects.ts:965. It does not block link settlement but can leave terminal reservations unreclaimed: do not claim full capacity health from a successful drain.
7. General embedding calls renewPersistenceEffectClaim at effects.ts:615,647,752,755. Native `settleEffect('renewEffectClaim', …)` is implemented; the engine adapter is absent. The no-provider skip path may avoid renewal. Physical file recovery uses the different held-claim renewal that allows a recovery record.

### Every explicit requireLegacyPart5Sql gate on the scoped worker call graph

| Site | Name | When reached on Rust now | Native / missing work |
|---|---|---|---|
| effects.ts:954 | hasRearmableTargets | First operation, always throws | Adapter effect-worker.ts:32–33 and native effect_worker.rs:550,587 exist. Coarse worker boundary remains intentionally. |
| effect-recovery-scan.ts:9 | listEffectRecoveries | Only hypothetical after first gate served; unconditional preclaim scan | No typed interface/adapter. N-API journal.rs:778 exists, store effect_scans.rs:155–168 validates then refuses unmodeled_input. Real owner-scoped, due/id/cursor scan is missing. |
| effect-journal.ts:283 | claimCoalescedGitEffects | Only hypothetical Git single-file coalescing | Native and N-API exist, no engine interface/adapter; SQL still inline. Gate runs before even limit<=0 check. |

There are **2 gates inside the three requested files, 3 including their directly invoked recovery scan**. No other requireLegacyPart5Sql calls in effect*.ts / segmented-mirror-gate.ts. writer-versions.ts has listWriterVersions/recentWriterVersions gates, but segmented mirror gating here uses typed readSegmentedGateEvidence, not those two functions. Other persistence gates (heartbeat, source movement, etc.) belong to consumer/startup/admission subsystems and are not additional runPersistenceEffects gates.

### Swallowed resumeGatedMirrors (not in the 38)

`effects.ts:1016 -> segmented-mirror-gate.ts:95–119`. TTL is written **before** the query; raw SQL refusal is caught, returns 0, and the engine will not rescan within SEGMENTED_WRITER_GATE_TTL_MS. No explicit requireLegacyPart5Sql here. Native `listGatedMirrorRequests` is implemented at effect_scans.rs:57–128 and N-API journal.rs:761; typed interface/SQL extracted delegate/adapter are missing. Preserve LIMIT100, host scope, DISTINCT requests, allowed-code filter, and per-request retry refusal handling; zero cannot be interpreted as “no gated mirrors” without proving query execution.

### Exact SQL outside the 38 that controls initial reachability

Recovery selection (effect-recovery-scan.ts:11–14; $1 host, $2 after-id/null, $3 limit; one initial call, optional wraparound second call):
```sql
SELECT e.* FROM persistence_effects e
    JOIN persistence_worktrees w ON w.id=e.worktree_id
    WHERE e.recovery IS NOT NULL AND w.owner_host_id=$1::uuid AND e.next_attempt_at<=now()
      AND ($2::bigint IS NULL OR e.id>$2::bigint) ORDER BY e.id LIMIT $3
```
Resume query (segmented-mirror-gate.ts:102–111; binds host, JSON [{error_code:'segmented_mirror_writer_gate'}], [gate-code,'withdrawal_mirror_failed']):
```sql
SELECT DISTINCT r.id::text AS id,r.source_id,r.request_id::text AS request_id FROM persistence_effects e
       JOIN persistence_requests r ON r.id=e.request_id JOIN persistence_worktrees w ON w.id=e.worktree_id
       WHERE e.kind='withdrawal-mirror' AND e.state='failed' AND e.error_code='targets_parked' AND w.owner_host_id=$1::uuid
       AND e.data->'parked' @> $2::text::jsonb
       AND NOT EXISTS (SELECT 1 FROM persistence_effects o CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.data->'parked','[]'::jsonb)) AS p(target)
         WHERE o.request_id=e.request_id AND o.state<>'committed' AND COALESCE(p.target->>'error_code','')<>ALL($3::text[]))
       LIMIT 100
```
hasRearmableTargets exact composed SQL (engine-sql/persistence-effect-worker.ts:107–114; $1 deduplicated request IDs, $2 'withdrawal_mirror_failed'):
```sql
SELECT 1 FROM persistence_effects e WHERE e.request_id=ANY($1::uuid[])
    AND e.kind IN ('git','embedding') AND e.state IN ('queued','failed') AND e.execution_token IS NULL AND e.recovery IS NULL AND NOT (e.data ? 'settled')
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(e.data->'parked','[]'::jsonb)) AS p(target) WHERE p.target->>'error_code'=$2)
    AND EXISTS (SELECT 1 FROM persistence_effects m WHERE m.request_id=e.request_id AND m.kind='withdrawal-mirror' AND m.state='committed') LIMIT 1
```

## Member/native denominator (not “38 missing members”)

Counting only direct property calls on variables literally named engine/tx in the three files gives **26 unique typed member names**, excluding executeRaw/executeRawDirect and transaction/transactionDirect. **25 have exported StoreMember/engine adapter declarations, 1 (`renewEffectClaim`) does not.** This is a syntactic denominator, not a claim that all 25 are fully served in every configuration: persistenceUpkeepStore is partly held; lockEffectGuard returns no owner while managed mode is held; embedding adapters refuse unsupported columns. Imported helpers introduce further members and raw SQL, so this count is not a transitive coverage percentage.

`store-members/effect-worker.ts` exports **16** adapter declarations, not 38 or an estimate of 5–15 new ones; several are idle-probe/endpoint/receipt helpers, not raw-site replacements. Ten basic claim/settlement/mirror members there are stampEffectClaim, selectClaimableEffect, advanceEffectRow, retryEffectRow, retryBusyEffectRow, requeueEffectRow, parkEffectRow, failEffectRow, readMirrorGateRows, hasRearmableTargets. completeEffectRow and lockEffectGuard live in c1-carry-journal.ts. `renewEffectClaim` is conspicuously missing despite its native Settle::Renew and existing SQL delegate.

Direct typed-call adapter locations (all paths relative to src/core/rust-engine/store-members):

| Member | Adapter declaration |
|---|---|
| advanceEffectRow | effect-worker.ts:19 |
| completeEffectRow | c1-carry-journal.ts:71 |
| failEffectRow | effect-worker.ts:25 |
| getConfig | config.ts:4 |
| hasRearmableTargets | effect-worker.ts:32 |
| insertPublicationEffects | c1-carry-journal.ts:41 |
| lockEffectClaimRow | embedding-install.ts:27 |
| lockEffectGuard | c1-carry-journal.ts:79 |
| lockEmbeddingSwitch | embedding-install.ts:32 |
| lockPageKeys | transactions.ts:382 |
| parkEffectRow | effect-worker.ts:23 |
| persistenceUpkeepStore | persistence-upkeep.ts:27 |
| publicationJournalStore | c1-carry-journal.ts:185 |
| readEmbeddingCompletion | embedding-install.ts:19 |
| readMirrorGateRows | effect-worker.ts:28 |
| readPageSnapshot | pages.ts:25 |
| readRequestEffects | effect-worker.ts:40 |
| readSourceState | write-misc.ts:12 |
| readWriteRequestsByRequestIds | c1-journal.ts:47 |
| rearmLinksEffects | effect-worker.ts:56 |
| renewEffectClaim | MISSING; native Settle::Renew exists |
| requeueEffectRow | effect-worker.ts:22 |
| retryBusyEffectRow | effect-worker.ts:21 |
| retryEffectRow | effect-worker.ts:20 |
| selectClaimableEffect | effect-worker.ts:36 |
| stampEffectClaim | effect-worker.ts:5 |

### Precise proposed contracts/counts for sizing

These are planning units, **not names already in BrainEngine**, and are deliberately separate from raw-call count:

- First database-only links slice: **2 new scan members** (gated mirrors and recovery list), **4 missing existing remote-links adapters** (setEffectTransactionLimits, readOwnedLinks, deleteOwnedLinks, readLinkTargetPages). Existing rearm and complete adapters need no new native code. **At least 1 native implementation is missing** here: the valid recovery scan. Native support exists for the 3 remote-link data operations and gated mirror scan; transaction-limit settings need a Rust durable/no-wait adapter contract, not a native SQL-settings function. Source-basename cache can need **2 exact read operations** if not reusing a semantically proven typed listing/fingerprint abstraction. Those 4 proposed new scan/cache operations plus 4 existing-adapter additions are not a complete transitive promise: authorization, wanted links, belief projection and consumer upkeep require scenario coverage.
- Generic failure/source-scan/renewal slice: reuse **4 existing upkeep submethods** (nextScanSlug, effectRecovering, recordSkippedTarget, renewHeldEffectClaim), **1 existing source read**, and add **1 missing existing renewal adapter**. No new native methods for these basic operations, but default-versus-C collation and malformed JSON semantics must be resolved before swapping scan/skipped calls.
- Git slice: **2 missing engine exposure points** for native claimCoalescedGitEffects and claimEffectRecovery (the latter belongs physically to recovery work), **5 existing native Git read/write operation variants** (3 reads, 2 writes) needing a typed store/delegates, **3 new exact read contracts** for newer bundle paths, earlier bundle and oldest unresolved pin. Native query implementations for those 3 were not found. No gitEffectStore implementation exists in this checkout; comments are not implementations.
- Physical recovery slice: native full effect read and effect staging grow exist; effect fields are modeled. Missing exact lifecycle work includes **reserve, clear, stale-reset/requeue, published-file data patch** and owner-scoped recovery scan; counter deltas exist but managed hold/context apply. A full-row engine read, token-filtered recovery read and timestamp-correct grow expose/extend existing primitives. Group as one effect-recovery store with approximately **7–9 suboperations**, not 16 unrelated SQL API additions. This grouping is a design estimate, not a verified minimal API.
- Refused-vector embedding: **2 exact operation variants** needed (pending-time-preserving chunk clear, nullable page-signature clear). Related helpers exist but differ; internal native signature-clear routines are not public engine adapters.
- Separate receipt capacity cleanup (trueUpRequests): raw read + conditional write remain outside the 38; exact native parity not established in this read. Do not call this implemented or budget it as a 2-line replacement.

## B1 TypeScript estimates and slices under ~15K

B1 here means **added + deleted non-generated product TypeScript lines**, not only additions, not existing file lengths; tests, generated output, Rust and reports are separate. Estimates below are planning ranges, not measured diffs or commitments. This analysis makes **0 product changes**. Existing scoped file lengths are 1296 + 506 + 296 = **2098 lines**; extracting code can count both deleted old and added new text. The previous 100–300 TS estimate could cover a few delegates only, not correct serving of the complete worker.

| Proposed independently reviewable slice | Grounded scope | Estimated product TS B1 | Separate non-B1 work / caveat |
|---|---|---:|---|
| A. Fresh database-only links | 2 preclaim scan contracts; 4 missing remote-link adapters; positive resolver/endpoint/privacy work; preserve early refusal until complete | 600–1,600 | Native real recovery scan; 500–1,200 test lines incl model; extra source-cache contract may add 200–500 TS within range's uncertainty. Do not claim general worker served. |
| B. Worker bookkeeping + general embedding renewal | 4 upkeep submethods routed/narrowly served; source failure read; missing renewal adapter; two refused-vector variants | 450–1,200 | Preserve scan collation, pending timestamp and column limits; tests 400–900 lines. |
| C. Managed Git bookkeeping and oldest-pin/bundle reads | 5 native Git variants; coalesced claim adapter/SQL extraction; 3 missing native read contracts | 900–2,200 | Native read implementations, managed hold, root lock and group-order tests 700–1,400 lines. |
| D. Physical recovery reserve/stage/forward commit | R01–R16; recovery-claim adapter; exact counter/stage/updated_at contracts; reuse staging primitives only where exact | 1,100–2,600 | 7–9 estimated suboperations; native mutation and fault/restart tests likely substantial (800–1,800 test lines). Owner/revision/staging invariants prohibit shortcutting. |
| E. Receipt reservation true-up + transitive audit | Outside-38 raw cleanup and optional fact-backstop/legacy-target/consumer work | 400–1,200 initially | Native true-up implementation not audited; facts-backstop and legacy target support need separate sizing if brought in, not hidden here. |

Each slice is individually well below ~15K product TS, with a conservative aggregate of **3,450–8,800 TS B1** for the scoped proposal (not a full managed-mode completion promise). Split further if one native lifecycle/test grows; do not combine unrelated consumer/static-table work merely because a budget remains. Native Rust LOC are **not estimated**: scan/lifecycle semantics are known gaps but implementation shape has not been designed. No full worker completion date or cost is inferred.

## Independent-model virtual-time ordering tests (proposal only)

Use a small reference state machine authored independently of the SQL/Rust implementation (ideally reviewed by a verified different model family). **No independent model was run in this read-only task.** Do not import claimant predicates/comparators into the oracle; use an explicit ordered event log and a monotonic microsecond clock injected at the store Env and scheduler boundary, deterministic tokens, manually resolved provider/Git promises, and barriers rather than real sleeps. SQL now() is transaction-time: give each transaction an explicit logical instant in a fixture clock or equivalent safe DB seam; do not equate Date.now patching with control of database time. Record seed/trace for every generated case; exercise PGLite/Postgres/Rust with strict typed-refusal-as-failure.

1. **Ties / eligibility:** enqueue ≥3 effects with identical next_attempt_at, randomized insertion retrieval order, mixed kinds/roots; oracle chooses (next_attempt_at, numeric bigint id). Include IDs above JS safe integer and differently sized decimal strings. At lease exactly equal to now, running is NOT expired (`<now()`), queued due exactly now IS eligible (`<=now()`). A proven dead owner may be reclaimed earlier only with matching owner/token and no recovery. Repeat with unrelated root fenced and mirror queued/running. Coalesced SQL selects by due/id, then TS returns numeric-id order; native returns claim order today: preserve the caller-visible second sort explicitly and test unequal due dates with IDs reversed. Avoid conflating claim order, group execution order, and completion order.
2. **Late completions / token fencing:** claim A/token1, pause provider; advance lease just past expiry or batch-rearm links, claim B/token2, complete B then release A. A must not alter edges/vectors/outcome/cursor/counters or clear B's token; cancellation is not the sole guarantee. Run links target read before/after sibling publication and finish batch while A is in flight: rearm once, invalidate old token, later pass sees forward target, no duplicate edge. Include a mirror commit racing a late target park: end-of-pass re-arm must catch it without operator retry; non-withheld parks stay parked. Preserve source incarnation, archived/recreated page ID and revision checks.
3. **Capacity / atomicity:** reference models one embedded publisher (Rust/PGLite) and bounded Postgres pool slots separately from recovery-byte counters and terminal reservation bytes. Two contenders reserve against brain and worktree limits at the same instant; serialize winning transaction, second observes new charge (no overcommit from two prechecks). Test exact-limit accepted, one-byte-over rejected, invalid/unsafe bytes refused, rollback/no stage, publication failure, abort, duplicate release idempotence, stage error with removable vs retained stage, crash before/after filesystem rename and before DB commit. No capacity refusal increments item failure/parking budget; retries do not leak pool slots. Counters never negative; clear occurs once and only after verified stage cleanup.
4. **Fairness / bounded passes:** recovery scan rotates by durable id even past locked roots, wraps once when empty, resets when host changes; limit1 and due ties. Test fresh no-worktree empty scan separately from a positive real stored recovery; a constant-[] mutant must fail. Git group may bring 99 siblings in addition to the main attempt; do not assert total attempted rows<=pass limit as a false invariant. Yield<=20 attempts at 250ms and one push/root/pass; provider/probe completions reversed must not reorder deferred Git groups or create unhandled rejection. Busy retry backoff cap60s and exact reset boundary120s are separate from publication capacity.
5. **Failure classification / receipts:** all derived items fail together -> systemic retries do not charge per-target caps; isolated failure eventually skips links/fails facts at cap. Top-level entry refusal happens before any storage mutation; assert no statement and no claim. Assert resumeGatedMirrors actually executes its typed scan (positive result), not merely return0; same for swallowed true-up. Compare full first/terminal/public receipts and real mention edges, not only no-mention empty arrays.

Require fail-first controls: remove id tie-breaker, reverse coalesced return sort, accept expired-at-equality, drop token predicate, return [] for recovery scans, use root instead of tx handle, overwrite pending_since, charge capacity outside transaction, skip finally-release, and suppress a resume/true-up refusal. Keep the independent oracle unchanged across mutants. These tests have not been implemented/run here; full source-dependent consumer behavior remains unverified.

## Hypotheses evaluated

| Hypothesis | Verdict and evidence |
|---|---|
| hasRearmableTargets is absent natively | Rejected: effect-worker.ts:32, native effect_worker.rs:550,587, N-API journal.rs:909; direct-helper parity fixture exists. Entry gate runs before it. |
| A failing SQL statement inside the links effect causes the current queue | Rejected for observed entry: effects.ts:954 -> legacy-part5-surface:7 -> sql-engine-kind:24 throws before any SQL/claim. |
| Removing one gate would let fresh links work | Rejected: unconditional recovery-scan gate remains; native valid scan is unmodeled; four links adapters and conditional resolver raw queries remain. |
| Native listEffectRecoveries is implemented and returns empty | Rejected: function body returns UNMODELED_INPUT after input checks; stale header/N-API comment says otherwise. Existing effect/worktree records make blanket empty unjustified. |
| All 38 sites are needed for fresh remote links | Rejected: physical/Git/embedding/repair/PGLite-only branches dominate; no unconditional in-scope raw call in normal no-worktree links once infrastructure correctly served. Conditional E08/E09 remain on source_changed. |
| Existing typed helpers are always exact replacements | Rejected: nextScanSlug default-vs-C collation; chunk pending-time COALESCE-vs-now; staging grow updated_at mismatch; renewal recovery exclusion differs. |
| Queued Rust link receipt means page publication failed | Rejected: committed requests/page rows and explicit fixture show publication and effects are separate phases. SQL link effects commit in existing fixture; Rust stays queued after30s. |
| Native recovery fields/primitives are entirely missing | Rejected: EffectRecord has recovery+bytes; claim recovery, full row read, staging read/grow and counter primitives exist. Accepted narrower gap: real scan and exact reserve/clear/reset/published-data lifecycle/exposure missing. |
| Direct-helper parity proves full worker serving | Rejected: c1-journal-effects directly invokes helpers and cannot cross effects.ts:954. Existing batch fixture deliberately expects current refusal, not a successful worker. |
| Draining links proves capacity cleanup is correct | Rejected: raw trueUpRequests is swallowed and was not natively audited; positive capacity/reclamation tests required. |

## Exhaustive 38-site SQL inventory

Every entry has a distinct stable ID, exact source file:line, exact SQL (builder calls expanded), binds, hypothetical fresh-links reachability and current typed/native state. **Current Rust worker reachability is NO for every entry**, due to effects.ts:954, before SQL. This shared fact applies to each row, not a claim of 38 separately observed runtime failures. `R07–R11` are explicit repair, `J02–J03` startup housekeeping, `J05` managed drift-admission; they are included because the requested inventory is file-exhaustive. No personal data or runtime bind values appear.

Literal SQL indentation/newlines are retained from source; template builders expand with their actual aliases/parameters. E06 has one runtime identifier: for fresh supported Rust column `embedding`, quoted identifier is exactly `"embedding"`; the generic builder is `"` + name.replace(/"/g,'""') + `"` (embedding-column.ts:242–243). No static SQL text can fix an unknown configured identifier. Binds below are the exact source expressions, not fabricated values.

### E01 — src/core/persistence/effects.ts:119 — selectedEffectPage

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: only source_scan or withdrawal-mirror; ordinary links uses data.slug.
- Existing/missing: Existing persistenceUpkeepStore.nextScanSlug, native upkeep.rs:486, but held on ordinary Rust. NOT byte/semantic-identical: typed SQL uses COLLATE "C", current caller default collation. Decide/preserve scan order before reusing.
- Exact SQL:
```sql
SELECT slug FROM pages WHERE source_id=$1 AND ($2::text IS NULL OR slug>$2) ORDER BY slug LIMIT 1
```
- Exact binds:
```ts
[effect.source_id, effect.data.after_slug ?? null]
```

### E02 — src/core/persistence/effects.ts:136 — materializeAndAdvance

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: withdrawal materialization.
- Existing/missing: Existing setEffectTransactionLimits SQL is exact; Rust adapter absent. Native durability is intrinsic; transaction-local settings/void/read-only behavior need adapter contract, not SQL emulation.
- Exact SQL:
```sql
SELECT set_config('synchronous_commit','on',true),set_config('lock_timeout','1s',true),set_config('statement_timeout','5s',true)
```
- Exact binds:
```ts
[]
```

### E03 — src/core/persistence/effects.ts:166 — recordSkippedTarget

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: mirror/Git scan skipped-target recording.
- Existing/missing: Existing persistenceUpkeepStore.recordSkippedTarget; native upkeep.rs:506. Ordinary Rust hold remains; route caller and serve narrowly, test malformed JSON shapes before claiming general parity.
- Exact SQL:
```sql
UPDATE persistence_effects SET data=jsonb_set(data,'{skipped}',COALESCE(data->'skipped','[]'::jsonb)||$3::text::jsonb)
    WHERE id=$1 AND execution_token=$2::uuid AND jsonb_array_length(COALESCE(data->'skipped','[]'::jsonb))<$4
```
- Exact binds:
```ts
[effect.id, effect.execution_token, JSON.stringify([target]), SKIPPED_TARGET_LIMIT]
```

### E04 — src/core/persistence/effects.ts:354 — findUnexplainedSkillBundleMismatches

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: mismatched skill-bundle Git paths only.
- Existing/missing: No matching typed caller/member or dedicated native query found. Need bounded newer-unsettled bundle-file read with same source/incarnation/worktree/id semantics.
- Exact SQL:
```sql
SELECT data->'bundle_files' AS bundle_files FROM persistence_effects
      WHERE source_id=$1 AND source_incarnation=$2::uuid AND worktree_id=$4::uuid AND kind='git'
        AND COALESCE((data->>'skill_bundle')::boolean,false)=true AND id>$3::bigint
        AND NOT (data ? 'settled')
```
- Exact binds:
```ts
[effect.source_id, effect.source_incarnation, String(effect.id), effect.worktree_id]
```

### E05 — src/core/persistence/effects.ts:431 — publishSkillBundleGitEffect

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: skill-bundle manifest Git ordering only.
- Existing/missing: No matching typed caller/member or dedicated native query found. Need oldest earlier unresolved bundle read; retain id ordering and terminal/settled rules.
- Exact SQL:
```sql
SELECT state FROM persistence_effects
        WHERE source_id=$1 AND source_incarnation=$2::uuid AND worktree_id=$4::uuid AND kind='git'
          AND COALESCE((data->>'skill_bundle')::boolean,false)=true AND id<$3::bigint
          AND state<>'committed' AND NOT (data ? 'settled')
        ORDER BY id LIMIT 1
```
- Exact binds:
```ts
[effect.source_id, effect.source_incarnation, String(effect.id), effect.worktree_id]
```

### E06 — src/core/persistence/effects.ts:703 — embedPage

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No for links; conditional for a separately queued embedding effect with refused vectors.
- Existing/missing: clearChunkEmbeddingsByIds exists + native, but NOT equivalent: existing helper overwrites embedding_pending_since=now(), current SQL preserves first pending time via COALESCE. Requires exact variant/extension; Rust only embedding column, not arbitrary configured columns.
- Exact SQL (runtime column rendered for embedding; generic rule above):
```sql
UPDATE content_chunks SET "embedding"=NULL,embedded_at=NULL,
          embedded_text_hash=NULL,embedding_input_hash=NULL,embedding_pending_since=COALESCE(embedding_pending_since,now()) WHERE page_id=$1 AND id=ANY($2::int[])
```
- Exact binds:
```ts
[prepared.snapshot.page.id, ids]
```

### E07 — src/core/persistence/effects.ts:705 — embedPage

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No for links; same refused-vector embedding branch.
- Existing/missing: setPageEmbeddingSignature exists but signature:string cannot clear by page id. Native internal embeddings.rs clear_page_signature/clear_signature exist; expose exact nullable clear or compound operation, preserve transaction and void result.
- Exact SQL:
```sql
UPDATE pages SET embedding_signature=NULL WHERE id=$1
```
- Exact binds:
```ts
[prepared.snapshot.page.id]
```

### E08 — src/core/persistence/effects.ts:807 — recordFailure

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: Conditional only if a links attempt fails source_changed and has no recovery; not happy path.
- Existing/missing: persistenceUpkeepStore.effectRecovering + native upkeep.rs:500 exist but held. Narrow serving/caller conversion needed.
- Exact SQL:
```sql
SELECT recovery IS NOT NULL AS recovering FROM persistence_effects WHERE id=$1
```
- Exact binds:
```ts
[effect.id]
```

### E09 — src/core/persistence/effects.ts:808 — recordFailure

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: Conditional same source_changed failure after E08.
- Existing/missing: readSourceState exists, adapter write-misc.ts:12 and native readSourceState; select only incarnation/archived in caller. No native implementation needed for those fields.
- Exact SQL:
```sql
SELECT incarnation,archived FROM sources WHERE id=$1
```
- Exact binds:
```ts
[effect.source_id]
```

### E10 — src/core/persistence/effects.ts:858 — recordFailure

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: links/facts-backstop return from derived handling before this read.
- Existing/missing: Same existing held effectRecovering operation as E08; count once as member work, twice as call sites.
- Exact SQL:
```sql
SELECT recovery IS NOT NULL AS recovering FROM persistence_effects WHERE id=$1
```
- Exact binds:
```ts
[effect.id]
```

### E11 — src/core/persistence/effects.ts:942 — claimAndRecoverEffect

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: only selected physical recovery, under native root lock.
- Existing/missing: Native claimEffectRecovery exists (effect_worker.rs:322,615; N-API journal.rs:875), but no BrainEngine member/adapter. Add typed wrapper with id/owner/token codec; no claim predicate weakening.
- Exact SQL:
```sql
UPDATE persistence_effects SET state='running',execution_token=$2::uuid,claim_owner=$3::text::jsonb,
      claim_expires_at=now()+interval '2 minutes',attempts=attempts+1,updated_at=now() WHERE id=$1 AND recovery IS NOT NULL AND set_config('gbrain.persistence_protocol','2',true)='2' RETURNING *
```
- Exact binds:
```ts
[id, token, effectClaimStamp(token)]
```

### E12 — src/core/persistence/effects.ts:1050 — runEffectPass

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No on fresh database-only links: guarded by effect.worktree_id.
- Existing/missing: Native GitEffectRead::RecoveringPublications exists, git_effects.rs:47,89 + N-API gitEffectRows. No gitEffectStore typed interface/SQL module/adapter in this checkout despite comments referring to one. Preserve bool_and null vs true/false.
- Exact SQL:
```sql
SELECT bool_and(state='running' AND claim_expires_at>now()
            OR state IN ('committed','conflict','failed','cancelled')) AS publishing FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL
```
- Exact binds:
```ts
[effect.worktree_id]
```

### E13 — src/core/persistence/effects.ts:1093 — runEffectPass

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: coalesced durable Git group only.
- Existing/missing: Native GitEffectRead::PublicationsPending exists; missing typed Git effect store/interface, SQL delegate and adapter.
- Exact SQL:
```sql
SELECT EXISTS(SELECT 1 FROM persistence_requests
        WHERE worktree_id=$1::uuid AND state IN ('queued','running')) AS pending
```
- Exact binds:
```ts
[effects[0]!.worktree_id]
```

### E14 — src/core/persistence/effects.ts:1096 — runEffectPass

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: Git group yields to pending publication.
- Existing/missing: Native GitEffectWrite::YieldToPublications exists; missing typed wrapper/SQL delegate. Keep token CAS, 250ms, id serialization, one atomic batch.
- Exact SQL:
```sql
UPDATE persistence_effects e SET state='queued',execution_token=NULL,claim_expires_at=NULL,claim_owner=NULL,error_code='publication_pending',
          next_attempt_at=now()+($2::double precision*interval '1 millisecond'),updated_at=now()
          FROM jsonb_to_recordset($1::text::jsonb) AS t(id bigint,token uuid)
          WHERE e.id=t.id AND e.execution_token=t.token AND set_config('gbrain.persistence_protocol','2',true)='2'
```
- Exact binds:
```ts
[JSON.stringify(effects.map(effect => ({ id: String(effect.id), token: effect.execution_token }))), GIT_YIELD_MS]
```

### E15 — src/core/persistence/effects.ts:1125 — runEffectPass

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: durable Git group guard.
- Existing/missing: Native GitEffectRead::WorktreeRecovering exists; typed wrapper missing. publicationJournalStore.recoveryBlocker is related, not drop-in: it also checks effect recoveries and exclusion semantics.
- Exact SQL:
```sql
SELECT id FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL LIMIT 1
```
- Exact binds:
```ts
[effect.worktree_id]
```

### E16 — src/core/persistence/effects.ts:1196 — runEffectPass

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: nondurable Git record group guard.
- Existing/missing: Same native WorktreeRecovering operation as E15; same missing typed wrapper, separate raw call site.
- Exact SQL:
```sql
SELECT id FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL LIMIT 1
```
- Exact binds:
```ts
[effect.worktree_id]
```

### E17 — src/core/persistence/effects.ts:1210 — runEffectPass

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: nondurable Git record group terminal update.
- Existing/missing: Native GitEffectWrite::RecordPlainOutcome exists; missing typed wrapper/SQL delegate. Preserve token CAS, recovery exclusion, parked->failed and cleanup keys; void adapter must await/discard native null.
- Exact SQL:
```sql
UPDATE persistence_effects e SET
        state=CASE WHEN jsonb_array_length(COALESCE(e.data->'parked','[]'::jsonb))>0 THEN 'failed' ELSE 'committed' END,
        error_code=CASE WHEN jsonb_array_length(COALESCE(e.data->'parked','[]'::jsonb))>0 THEN 'targets_parked' END,
        data=e.data-'retry_slugs'-'target_failures'-'failing_target'-'busy_retries'-'busy_since'-'busy_at',execution_token=NULL,claim_expires_at=NULL,claim_owner=NULL,
        outcome=$2::text::jsonb,updated_at=now()
        FROM jsonb_to_recordset($1::text::jsonb) AS t(id bigint,token uuid)
        WHERE e.id=t.id AND e.execution_token=t.token AND e.recovery IS NULL AND set_config('gbrain.persistence_protocol','2',true)='2'
```
- Exact binds:
```ts
[JSON.stringify(recorded.map(({ effect }) => ({ id: String(effect.id), token: effect.execution_token }))), JSON.stringify(DURABILITY_NOT_ENABLED)]
```

### J01 — src/core/persistence/effect-journal.ts:290 — claimCoalescedGitEffects

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: Git coalescing only; separate explicit raw_sql gate at journal.ts:283.
- Existing/missing: Native claimCoalescedGitEffects exists (effect_worker.rs:220,620, N-API journal.rs:887); no BrainEngine member/adapter. Preserve SQL selection order by due/id then caller sort by numeric id, max99 additional rows, direct transaction semantics.
- Exact SQL:
```sql
WITH ready AS (SELECT e.id,gen_random_uuid() AS token FROM persistence_effects e
      WHERE EXISTS (SELECT 1 FROM persistence_worktrees w WHERE w.id=$2::uuid AND w.owner_host_id=$1::uuid
        AND NOT EXISTS (SELECT 1 FROM persistence_worktree_refreshes fence WHERE fence.worktree_id=w.id
        AND fence.state IN ('fenced','merged','recovery_required'))
        AND NOT EXISTS (SELECT 1 FROM persistence_effects blocked WHERE blocked.worktree_id=w.id AND blocked.recovery IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM persistence_requests blocked WHERE blocked.worktree_id=w.id AND blocked.recovery IS NOT NULL))
      AND e.worktree_id=$2::uuid AND e.kind='git' AND e.data ? 'relative_path'
      AND NOT (e.data ? 'targets') AND NOT (e.data ? 'source_scan') AND NOT (e.data ? 'version')
      AND (e.state='queued' OR e.state='running' AND e.claim_expires_at<now() OR e.state='running' AND e.recovery IS NULL
  AND e.claim_owner->>'token'=e.execution_token::text AND concat_ws(':',e.claim_owner->'owner'->>'pid',e.claim_owner->'owner'->>'nonce',e.claim_owner->'owner'->>'start')=ANY($4::text[])) AND e.next_attempt_at<=now()
      AND e.recovery IS NULL
      AND NOT EXISTS (SELECT 1 FROM persistence_effects mirror
        WHERE mirror.request_id=e.request_id AND mirror.kind='withdrawal-mirror' AND mirror.state IN ('queued','running'))
      ORDER BY e.next_attempt_at,e.id LIMIT $3 FOR UPDATE OF e SKIP LOCKED)
      UPDATE persistence_effects p SET state='running',execution_token=ready.token,
      claim_owner=jsonb_build_object('token',ready.token::text,'owner',$5::text::jsonb),
      claim_expires_at=now()+interval '2 minutes',attempts=attempts+1,updated_at=now()
      FROM ready WHERE p.id=ready.id RETURNING p.*
```
- Exact binds:
```ts
[hostId, worktreeId, limit, [...deadOwners], JSON.stringify(claimOwner())]
```

### J02 — src/core/persistence/effect-journal.ts:339 — releaseAbandonedClaims

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: releaseAbandonedClaims returns 0 on every Rust/non-PGLite engine.
- Existing/missing: No Rust implementation required under present PGLite-only datastore-lock proof. Do not remove engine-kind/lock guard or generalize abandonment from process start.
- Exact SQL:
```sql
UPDATE persistence_effects SET state='queued',execution_token=NULL,claim_expires_at=NULL,claim_owner=NULL,
    next_attempt_at=LEAST(next_attempt_at,now()) WHERE state='running' AND recovery IS NULL AND updated_at<$1::timestamptz
    AND set_config('gbrain.persistence_protocol','2',true)='2' RETURNING id
```
- Exact binds:
```ts
[processStartedAt.toISOString()]
```

### J03 — src/core/persistence/effect-journal.ts:342 — releaseAbandonedClaims

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: same PGLite-only abandonment guard as J02.
- Existing/missing: No Rust implementation required under present guard. Preserve preparation charge CASE and process-start timestamp; no generic Rust owner-death inference.
- Exact SQL:
```sql
UPDATE persistence_requests r SET state='queued',execution_token=NULL,claim_expires_at=NULL,
    preparation_attempts=preparation_attempts+CASE WHEN $2::boolean THEN CASE WHEN r.claim_phase->>'phase'='preparing' AND r.claim_phase->>'token'=r.execution_token::text THEN 1 ELSE 0 END ELSE 0 END
    WHERE state='running' AND recovery IS NULL AND publication_started=false AND updated_at<$1::timestamptz
    AND set_config('gbrain.persistence_protocol','2',true)='2' RETURNING id
```
- Exact binds:
```ts
[processStartedAt.toISOString(), chargePreparing]
```

### J04 — src/core/persistence/effect-journal.ts:363 — effectClaimKeeper

- Call: `executeRawDirect`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: between streamed mirror/Git file pieces, not links.
- Existing/missing: persistenceUpkeepStore.renewHeldEffectClaim + native upkeep.rs:408 exist but held; convert direct call and serve narrow method. Unlike renewEffectClaim this allows an existing recovery record.
- Exact SQL:
```sql
UPDATE persistence_effects SET claim_expires_at=now()+interval '2 minutes',updated_at=now()
      WHERE id=$1 AND execution_token=$2::uuid AND state='running' AND set_config('gbrain.persistence_protocol','2',true)='2' RETURNING id
```
- Exact binds:
```ts
[effect.id, effect.execution_token]
```

### J05 — src/core/persistence/effect-journal.ts:437 — findOldestUnresolvedGitEffectPin

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: called by drift-classify.ts:366 during managed file admission, not fresh database-only links.
- Existing/missing: No matching typed/native oldest-pin query found. Need oldest unresolved non-push-only Git effect touching path/slug/page, source-incarnation/worktree isolation and malformed-manifest conservatism.
- Exact SQL:
```sql
SELECT e.data FROM persistence_effects e
     JOIN persistence_requests r ON r.id = e.request_id
     WHERE r.source_id = $1 AND r.source_incarnation = $2::uuid AND e.worktree_id = $3::uuid
       AND e.kind = 'git'
       AND (e.recovery IS NOT NULL OR (e.state <> 'committed' AND NOT (e.data ? 'settled')))
       AND COALESCE(e.data->>'push_only', 'false') <> 'true'
       AND (
         e.data->>'relative_path' = $4
         OR (e.data ? 'head_pins' AND jsonb_typeof(e.data->'head_pins') = 'object' AND (e.data->'head_pins' ? $4))
         OR r.slug = $5
         OR ($6::int IS NOT NULL AND r.page_id = $6::int)
         OR (e.data->>'version' = '2' AND (
           NOT (e.data ? 'targets') OR jsonb_typeof(e.data->'targets') IS DISTINCT FROM 'array'
           OR e.data->'targets' @> jsonb_build_array(jsonb_build_object('slug', $5))
           OR ($6::int IS NOT NULL AND e.data->'targets' @> jsonb_build_array(jsonb_build_object('page_id', $6::int)))
         ))
       )
     ORDER BY e.id ASC LIMIT 1
```
- Exact binds:
```ts
[sourceId, sourceIncarnation, worktreeId, relPath, slug, pageId]
```

### R01 — src/core/persistence/effect-recovery.ts:57 — lockedEffect

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: physical recovery only.
- Existing/missing: Native lockEffectRow exists (effect_retry_reads.rs:72, N-API effect_retry.rs:55), no corresponding engine adapter; lockEffectClaimRow already served but returns only state/token, insufficient full row.
- Exact SQL:
```sql
SELECT * FROM persistence_effects WHERE id=$1 FOR UPDATE
```
- Exact binds:
```ts
[effect.id]
```

### R02 — src/core/persistence/effect-recovery.ts:76 — reserveEffectRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: physical recovery reservation.
- Existing/missing: Same exact existing SQL setEffectTransactionLimits as E02; adapter absent. Keep durability and transaction-local limits.
- Exact SQL:
```sql
SELECT set_config('synchronous_commit','on',true),set_config('lock_timeout','1s',true),set_config('statement_timeout','5s',true)
```
- Exact binds:
```ts
[]
```

### R03 — src/core/persistence/effect-recovery.ts:92 — reserveEffectRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: physical recovery reservation.
- Existing/missing: Missing dedicated effect reserve/lifecycle operation. EffectRecord already has recovery/recovery_bytes; publicationJournalStore.growRecoveryStaging is partial reuse, but not reserve-with-token/updated_at/capacity and counter accounting.
- Exact SQL:
```sql
UPDATE persistence_effects SET recovery=$2::text::jsonb,recovery_bytes=$3,updated_at=now() WHERE id=$1
```
- Exact binds:
```ts
[effect.id, JSON.stringify(record), bytes]
```

### R04 — src/core/persistence/effect-recovery.ts:93 — reserveEffectRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: physical recovery reservation.
- Existing/missing: Existing writerReleaseStore.addPersistenceCounters can add recovery_bytes (SQL writer-release.ts:22; native release machinery), but managed hold applies. Need exact counter transaction with reservation, checked nonnegative bounds; do not reuse request-only recovery reserve.
- Exact SQL:
```sql
UPDATE persistence_counters SET recovery_bytes=recovery_bytes+$2 WHERE key=$1
```
- Exact binds:
```ts
[counter.key, bytes]
```

### R05 — src/core/persistence/effect-recovery.ts:100 — clearRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: physical recovery clear.
- Existing/missing: Same counter-delta primitive as R04; negative delta with invariant check, exact-once clear in same transaction; not a standalone unlock.
- Exact SQL:
```sql
UPDATE persistence_counters SET recovery_bytes=recovery_bytes-$2 WHERE key=$1
```
- Exact binds:
```ts
[key, Number(effect.recovery_bytes)]
```

### R06 — src/core/persistence/effect-recovery.ts:103 — clearRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: physical recovery clear.
- Existing/missing: Missing exact effect-clear lifecycle operation. publicationJournalStore.clearRecovery targets persistence_requests, NOT effects; do not substitute it. Keep stage-absent validation and counters atomic.
- Exact SQL:
```sql
UPDATE persistence_effects SET recovery=NULL,recovery_bytes=0 WHERE id=$1
```
- Exact binds:
```ts
[effect.id]
```

### R07 — src/core/persistence/effect-recovery.ts:122 — rebaseStaleEffectRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: explicit stale recovery repair, not runEffectPass happy path.
- Existing/missing: Native lockEffectRow can supply full row; missing typed engine exposure. Read need not lock outside transaction; malformed bigint error compatibility still needs tests.
- Exact SQL:
```sql
SELECT * FROM persistence_effects WHERE id=$1
```
- Exact binds:
```ts
[effectId]
```

### R08 — src/core/persistence/effect-recovery.ts:126 — rebaseStaleEffectRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: explicit stale recovery repair.
- Existing/missing: Same setEffectTransactionLimits work as E02; same SQL, separate raw site.
- Exact SQL:
```sql
SELECT set_config('synchronous_commit','on',true),set_config('lock_timeout','1s',true),set_config('statement_timeout','5s',true)
```
- Exact binds:
```ts
[]
```

### R09 — src/core/persistence/effect-recovery.ts:129 — rebaseStaleEffectRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: explicit stale recovery repair.
- Existing/missing: Same full-row native lockEffectRow as R01; no new native row reader needed; preserve lock/source/counter order.
- Exact SQL:
```sql
SELECT * FROM persistence_effects WHERE id=$1 FOR UPDATE
```
- Exact binds:
```ts
[effectId]
```

### R10 — src/core/persistence/effect-recovery.ts:147 — rebaseStaleEffectRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: explicit stale recovery rebase/growth.
- Existing/missing: publicationJournalStore.growRecoveryStaging supports effects in native publication.rs:455, already adapted in c1-carry-journal.ts; NOT exact: raw caller also sets updated_at. Need exact timestamp update plus atomic counter increment, stage replacement and revision safety.
- Exact SQL:
```sql
UPDATE persistence_effects SET recovery=$2::text::jsonb,recovery_bytes=recovery_bytes+$3,updated_at=now() WHERE id=$1
```
- Exact binds:
```ts
[current.id, JSON.stringify(rebased), extra]
```

### R11 — src/core/persistence/effect-recovery.ts:148 — rebaseStaleEffectRecovery

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: same explicit stale-recovery rebase.
- Existing/missing: Same recovery counter delta as R04, not a new member; bind extra can be zero. Preserve brain/worktree joint reservation.
- Exact SQL:
```sql
UPDATE persistence_counters SET recovery_bytes=recovery_bytes+$2 WHERE key=$1
```
- Exact binds:
```ts
[counter.key, extra]
```

### R12 — src/core/persistence/effect-recovery.ts:171 — stageStreamedMirror

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: streamed physical recovery staging only.
- Existing/missing: Native lockEffectRow can read recovery but no token filter; add typed CAS-filtered read or check token in wrapper/caller in the correct transaction. publication recoveryStaging lacks token as well.
- Exact SQL:
```sql
SELECT recovery FROM persistence_effects WHERE id=$1 AND execution_token=$2::uuid
```
- Exact binds:
```ts
[effect.id, effect.execution_token]
```

### R13 — src/core/persistence/effect-recovery.ts:218 — releaseUnstagedRecord

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: release failed streamed stage.
- Existing/missing: Same setEffectTransactionLimits work as E02; release only when no stage/in-progress bytes and canonical before-hash still matches.
- Exact SQL:
```sql
SELECT set_config('synchronous_commit','on',true),set_config('lock_timeout','1s',true),set_config('statement_timeout','5s',true)
```
- Exact binds:
```ts
[]
```

### R14 — src/core/persistence/effect-recovery.ts:241 — recoverEffectPublication

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: physical recovery publication.
- Existing/missing: Same setEffectTransactionLimits work as E02. Acquire publication capacity before transaction and always release in finally.
- Exact SQL:
```sql
SELECT set_config('synchronous_commit','on',true),set_config('lock_timeout','1s',true),set_config('statement_timeout','5s',true)
```
- Exact binds:
```ts
[]
```

### R15 — src/core/persistence/effect-recovery.ts:270 — recoverEffectPublication

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: physical recovery found changed/deleted/replaced page.
- Existing/missing: Native settleEffect Requeue is only related: caller first clears recovery then requeues while retaining data; settle changes extra fields and uses token semantics. Need exact lifecycle operation or proven equivalent sequence, keep source/revision and counters atomic.
- Exact SQL:
```sql
UPDATE persistence_effects SET state='queued',execution_token=NULL,claim_expires_at=NULL,claim_owner=NULL,
        next_attempt_at=now(),error_code=NULL,updated_at=now() WHERE id=$1
```
- Exact binds:
```ts
[current.id]
```

### R16 — src/core/persistence/effect-recovery.ts:289 — recoverEffectPublication

- Call: `executeRaw`. Current fresh Rust worker: **not reached (entry gate)**.
- Hypothetical fresh database-only links: No: physical recovery commit bookkeeping.
- Existing/missing: No exact typed/native published/published_files patch found. Need effect-row data patch + cursor advancement + cleared recovery/counters in same transaction; never mark published before verified filesystem publication.
- Exact SQL:
```sql
UPDATE persistence_effects SET data=jsonb_set(jsonb_set(data,'{published}',$2::text::jsonb),'{published_files}',$3::text::jsonb) WHERE id=$1
```
- Exact binds:
```ts
[current.id, JSON.stringify(published), JSON.stringify(publishedFiles)]
```

## Scope closure

- No source, tests, branch, commit, PR, gate process, addon, database or configuration was changed. Created only this report and scratch inventories outside the checkout. Checked HEAD at start/end: cd4fab5fca. Status was clean at start; by report completion the parallel GUARD-FIX-2 work had modified scripts/check-engine-sql-dynamic.ts, src/core/engine-sql/facts-purge.ts and persistence-idle-probe.ts, and added test/fixtures/guard-fix-fact-sql-pins.json and test/guard-fix-fact-sql-variants.test.ts. These are not this analysis’s edits and were not reverted or assessed. The three inventoried effect files remain byte-identical to HEAD.
- Excluded carry `2cebffe002` was not fetched, read, merged or applied; that short object name does not resolve locally, so this report does **not** independently certify its full ancestry/content exclusion beyond the explicit scope. No carry analysis inferred from stale earlier maps.
- No PR created. https://github.com/garrytan/gbrain/pull/11589 was not read or modified.
- No live CI/full-gate status queried and no claim that the currently running gate passed. GUARD-FIX-2 SQL static-table work is separate and not included; any later head requires line anchors/counts to be rechecked.
- Tooling checks only: `vorflux/install.sh --check --dir /code/garrytan/gstack --no-upgrade-bun` reported VORFLUX_INSTALL ok (gstack2f2e799f2, Bun1.4.5); standing Capy wrapper reported `gstack: ok not-needed for=none` with no default checkout. No autoplan, ship, second-model review or workflow-equivalence claimed. Read-only work is autoplan-exempt; no children started.
- No machines provisioned; 0 VMs left.

Pinned source directory: https://github.com/garrytan/gbrain/tree/cd4fab5fca4da0f7cf371fc5a311e7023103f3df/src/core/persistence
