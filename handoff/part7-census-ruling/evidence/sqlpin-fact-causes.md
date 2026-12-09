# Facts SQL-pin causal classification

## TL;DR

We learned that all 19 scoped failures are CUT-ONLY and all three suites are ABSENT on pinned master. Four own-part7 expectations can be refreshed without changing production. You should not regenerate the other 15 blindly: 13 pool cases do not match the original master caller SQL, relink tests a legacy call master no longer makes, and cron has proven SQL parity but stores its expected SQL in a prerequisite-owned helper.

- Master: `72d115ef232ad86ee825659ed41d651aaa8a0645`.
- Cut1 rest: 47 pass /16 fail; cuts2–5 unchanged. Conversation: cut1 41/0; cuts2–4 40/1; cut5 39/2. Takes: master/cut1 absent; cuts2–5 12/1.
- No builds/tests/checkout/worktree/production or pin edits performed; existing per-ref logs are cited per case. Full engine parity remains unverified.
- Authorization in this report means a narrow recommendation under the existing own-part7-pin permission, not an edit performed.

## One line for every exact failing case

- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolEntityPairs (no filters) <- src/core/search/fact-relevance.ts:355 poolEntityPairs` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (pool_keys).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolEntityPairs (remote, trust floor, every filter) <- src/core/search/fact-relevance.ts:355 poolEntityPairs` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (pool_keys).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (column without declared dimensions) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (nearest).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (column with declared dimensions) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (nearest).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (halfvec column) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (nearest).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (hnsw iterative scan strict_order: version read, settings read, settings set, select, settings reset) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (nearest).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (hnsw iterative scan off: only ef_search is set) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (nearest).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listContestedProposalPairs (local) <- src/core/facts/contested-claims.ts:36 withDecideContested` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **AUTHORIZED_OWN_PART7_PIN_REFRESH** (contested).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listContestedProposalPairs (remote, private hidden) <- src/core/facts/contested-claims.ts:36 withDecideContested` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **AUTHORIZED_OWN_PART7_PIN_REFRESH** (contested).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listContestedProposalPairs (remote, trust floor) <- src/core/facts/contested-claims.ts:36 withDecideContested` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **AUTHORIZED_OWN_PART7_PIN_REFRESH** (contested).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listSlotRows (one source) <- src/core/search/fact-relevance.ts:277 readSlotRows` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (slots).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listSlotRows (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:277 readSlotRows` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (slots).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolUnbackedKeys (one source) <- src/core/search/fact-relevance.ts:293 poolUnbackedKeys` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (pool_keys).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolUnbackedKeys (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:293 poolUnbackedKeys` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (pool_keys).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listCallOffCueFacts (one source) <- src/core/search/fact-relevance.ts:324 laterRetractions` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (cues).
- **CUT-ONLY cut1 `b545282377dbd48bb3f55aa33d365bc1ea3e485e`** — `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listCallOffCueFacts (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:324 laterRetractions` — SQL `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` — **DECISION** (cues).
- **CUT-ONLY cut2 `438c24fd680732dc4444c136e5b139c029f5c681`** — `conversation publication and relink members send the statements their callers sent before the move > listClearedRelinkedFacts` — SQL `d73fd8f7d8571f602413ed9e76783c0d94a19833` — **DECISION** (relink).
- **CUT-ONLY cut2 `438c24fd680732dc4444c136e5b139c029f5c681`** — `the takes re-extract sends the hand-written Postgres statements > listCoveredSources (coveredSources)` — SQL `a9c0908f74bc0290ca7cd7f01944bce6f4dd512a`; pin `73c7d9012815ac9e38317418d658917f2fde89ca` — **AUTHORIZED_OWN_PART7_PIN_REFRESH** (coverage).
- **CUT-ONLY cut5 `7341fb9c41123f391295732014e8da5c3593c4ee`** — `conversation publication and relink members send the statements their callers sent before the move > countConversationPagesToExtract` — SQL `fc68ddd0d298b1bdd3de145e49ca3d38232d0f25` — **DECISION** (cron).

## Causal groups, master comparisons, and actionable decisions

### contested (3 cases)

**Immediate cause:** quarantinedProjectionHiddenSql facts form adds source_markdown_slug IS NULL OR and removes COALESCE(frontmatter); +13 chars per occurrence
**Master comparison:** BYTE-IDENTICAL: literal HEAD+TAIL, active/world-only predicates, predicate order and shared eligibility/privateFactFilterForCaller outputs match original master withDecideContested; ids bind unchanged.
**Action:** Refresh only these three own-part7 expected texts/digests to master quarantine predicate. Remote/private-hidden length 52078 -> 52104 (+13 each for n and o). Keep all private/read-policy, RLS and trust clauses.

Sources: https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/eligibility/sql.ts#L43 ; https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/facts/contested-claims.ts#L27

Proof: decoded original master concatenated HEAD exactly equals typed CONTESTED_HEAD. TAIL is newline+space+ORDER BY p.id in both. Active/world-only literals, ordered eligibility/private predicates and [ids] binds are identical; full eligibility source file is byte-identical. private-visibility diff consists of liveCoverage extraction and same validation-set extraction, preserving generated output. Remote private digest52078 ->52104; do not change trust/owner/readers/RLS terms.

### slots (2 cases)

**Immediate cause:** quarantinedProjectionHiddenSql facts form adds source_markdown_slug IS NULL OR and removes COALESCE(frontmatter); +13 chars per occurrence
**Master comparison:** NOT BYTE-IDENTICAL: master readSlotRows has MATERIALIZED cand prefilter, allowedSources/scopedSlots filtering and three extra uniqSources/uniqSlugs/uniqDims binds; typed prerequisite SQL is older direct scan. Master COLS places value before value_hash; own fix appends value after value_hash.
**Action:** A1 recommended: port master f7922a38a14b4dffc3c6700f0daf8b724eca1fef candidate-bounded SQL/source filtering into typed member, retaining value from f3589f3ee20b279b0f3d0f175e2f172bda999e99/80f189d60b243efc5e4643a27d82563069c7c28a, then repin own case only after source equality. A2: explicitly accept older query plan and column order (performance/parity waiver), not an automatic stale-pin refresh.

Sources: https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/eligibility/sql.ts#L43 ; https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/search/fact-relevance.ts#L397

Remote slot is +22 characters, not just +13: old27166 -> new27188 includes +9 `, f.value` from80f189. The local expected text was updated there; remote digest was not. This is independent of missing master CTE/source filtering.

### cues (2 cases)

**Immediate cause:** quarantinedProjectionHiddenSql facts form adds source_markdown_slug IS NULL OR and removes COALESCE(frontmatter); +13 chars per occurrence
**Master comparison:** NOT BYTE-IDENTICAL: master laterRetractions uses MATERIALIZED cand, source-scope filtering, uniq source/slug arrays and extra binds; master projection includes f.value, typed FACT_POOL_COLUMNS omits it.
**Action:** B1 recommended: port master f7922a38a14b4dffc3c6700f0daf8b724eca1fef candidate-bounded cue SQL/source filtering plus f3589f3ee20b279b0f3d0f175e2f172bda999e99 value projection into typed chain before own pins. B2: explicitly accept old performance/projection contract; cannot call that stale baseline.

Sources: https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/eligibility/sql.ts#L43 ; https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/search/fact-relevance.ts#L732

### nearest (5 cases)

**Immediate cause:** quarantinedProjectionHiddenSql facts form adds source_markdown_slug IS NULL OR and removes COALESCE(frontmatter); +13 chars per occurrence
**Master comparison:** NOT BYTE-IDENTICAL: master nearest is single SELECT ordered by distance, with COLS including f.value and reused vector/model/dimension placeholders; prerequisite e3ece1 uses inner ANN limit + outer distance,id tie-break, duplicates/renumbers binds and omits value.
**Action:** C1 recommended: preserve master f3589f3ee20b279b0f3d0f175e2f172bda999e99 projection through SQL/native first and explicitly reconcile prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e ANN wrapper/placeholders against master before own pin refresh. C2: retain prerequisite wrapper with documented tie/order change and parity/performance evidence; requires authorization, not automatic refresh.

Sources: https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/eligibility/sql.ts#L43 ; https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/search/fact-relevance.ts#L312

### pool_keys (4 cases)

**Immediate cause:** quarantinedProjectionHiddenSql facts form adds source_markdown_slug IS NULL OR and removes COALESCE(frontmatter); +13 chars per occurrence
**Master comparison:** NOT BYTE-IDENTICAL: both distinct projection fields and both ORDER BY fields use COLLATE "C" in prerequisite typed SQL; original master poolUnbackedKeys/poolEntityPairs use database default collation. LIMIT can therefore select different non-ASCII keys.
**Action:** D1 recommended: restore original master caller collation in typed SQL, then refresh own pin after equality. D2: retain e3ece1a2b6786ab0180f454774b648b094ee613e byte-order choice explicitly, with non-ASCII/locale outcome decision and parity evidence. Do not disguise as privacy-only pin refresh.

Sources: https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/eligibility/sql.ts#L43 ; https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/search/fact-relevance.ts#L779

### relink (1 cases)

**Immediate cause:** New query builder emits TRUE AND, splits WHERE line, and ORDER BY (CASE WHEN FALSE THEN 0 ELSE 1 END), f.id DESC even when query is omitted. Binds remain [sourceId,slug].
**Master comparison:** NOT BYTE-IDENTICAL for failing fixture: master always requires nonempty candidate facts and binds ANY($3::text[]), so its no-query whole-page read does not exist. Actual nonempty-candidate typed template does match master including all/none/windows active scope.
**Action:** E1 recommended: keep d73fd8f7d8571f602413ed9e76783c0d94a19833 safety port from master36fdbb; replace own case with real nonempty facts query and exact master template, adding all/none/windows with replace/live empty/null coverage. Leave prerequisite BASE_SQL.listClearedRelinkedFacts unchanged unless separately authorized. E2: explicitly retain legacy no-query compatibility fixture and authorize its changed SQL (constant TRUE/FALSE are semantically neutral but not master-byte-identical).

Sources: https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/facts/conversation-relink-carry.ts#L59 ; https://github.com/garrytan/gbrain/blob/438c24fd680732dc4444c136e5b139c029f5c681/src/core/engine-sql/facts-conversation.ts#L361

### cron (1 cases)

**Immediate cause:** Adds exact master cronExcludedPageSql(p,$6,$7) before outcome filter, and binds false, [] after old five params for no-options fixture.
**Master comparison:** BYTE-IDENTICAL master plannedAdmissions template after fixed CONVERSATION_FACTS_SOURCE_PREFIX substitution; full noise-scrubber-config.ts blob identical master/cut5. Binding default exclusion false and empty allowlist matches master caller.
**Action:** F1 recommended: update only own-part7 case to an explicit exact-master SQL expectation plus [false,[]], leaving prerequisite helper untouched; or F2: explicitly authorize prerequisite e3ece1a2b6786ab0180f454774b648b094ee613e BASE_SQL.countConversationPagesToExtract baseline refresh. Do not remove master cron filter to appease old baseline.

Sources: https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/facts/conversation-publication.ts#L345 ; https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/facts/noise-scrubber-config.ts#L173 ; https://github.com/garrytan/gbrain/blob/7341fb9c41123f391295732014e8da5c3593c4ee/src/core/engine-sql/facts-conversation.ts#L95

Cron helper details retained: openclaw harness; explicit cron_job or matching cron slug; normalized job allowlist; fallback slug label1–22 characters only when metadata cron_job is NULL. Boolean false means default fixture retains every page but must still pin full predicate+two new binds. No database behavior claim was needed.

### coverage (1 cases)

**Immediate cause:** Own new test expects ORDER BY s.id COLLATE "C" but unchanged master/typed listCoveredSources sends ORDER BY 1. Same JSON subject key bind.
**Master comparison:** BYTE-IDENTICAL: entire engine-sql/belief.ts is identical pinned master/cut2. Master coverage-report.ts delegates; pre-extraction raw caller verified in a9c0908^ also ORDER BY 1.
**Action:** Change only own-part7 listCoveredSources expected ORDER BY s.id COLLATE "C" to ORDER BY 1; retain the exact ['["coverage"]'] JSON string bind. Do not alter production collation to satisfy incorrect test comment.

Sources: https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/belief/coverage-report.ts#L412 ; https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/engine-sql/belief.ts#L51 ; https://github.com/garrytan/gbrain/blob/73c7d9012815ac9e38317418d658917f2fde89ca/test/extract-takes-sql-pin.test.ts#L92

The prerequisite SQL origin is a9c0908 (#9992), verified both in its full extraction diff and original pre-extraction coverage-report.ts raw caller. CUT-ONLY arises only because own new pin73c7 asserts C; it is not a master failing test or production regression. JSON quoting is identical.

## Ownership and exact causal history

1. `83e018a71dfe5e20a8989742a0ae00a2155e517f` introduces the rest and conversation test suites, but does not introduce most typed SQL: contested implementation originates in `d029699d29b762b64fe0ce1ad4f8a083fc8855e3`; slot implementation first exists at `6618f47d14f25c1eecf770e46ae9e37ea615b87a`; rest recall extensions/C collation/ANN wrapper are prerequisite `e3ece1a2b6786ab0180f454774b648b094ee613e`. Conversation typed members originate `a5556758902f045f2bdf9ddf9e29cfa4f9bb54fe`; BASE_SQL helper is prerequisite `e3ece1a2b6786ab0180f454774b648b094ee613e`.
2. Master `427f5b2504e7c12a0ff6f9db759f4d315a5ad960` changes quarantine SQL. Cut merge `5663bae4c2a7d8108598e2aa244544f8f00288e7` applies that exact two-line change relative to first parent, leaving own new rest pins old. Source cause is not83e018.
3. Master `f3589f3ee20b279b0f3d0f175e2f172bda999e99` adds value to every COLS projection. Master `f7922a38a14b4dffc3c6700f0daf8b724eca1fef` adds source-bounded MATERIALIZED slot/cue scans. Cut merge5663 preserves new caller COLS but replaces readSlotRows/laterRetractions with older typed helpers, so these master changes do not reach typed SQL; own `80f189d60b243efc5e4643a27d82563069c7c28a` fixes value only for slot reads.
4. Master `36fdbb028fb6772a4dec8ebb2224c136007f6cd6` changes relink candidate and active scope; `d73fd8f7d8571f602413ed9e76783c0d94a19833` ports it in cut2 without updating old case.
5. Master `f5f1c10885d3745e68b51d19cac193b0f3ea43c1` supplies cron policy; `fc68ddd0d298b1bdd3de145e49ca3d38232d0f25` ports count SQL in cut5, leaving prereq shared expected string old.
6. Own `73c7d9012815ac9e38317418d658917f2fde89ca` introduces takes test whose C-collation comment contradicts unchanged master ORDER BY1 implementation.

## All hypotheses evaluated

- **DISCARDED — Inherited failing master tests:** All three scoped suites ABSENT at exact pinned master; no executed master failure. Every scoped case is CUT-ONLY relative to census, never inherited.
- **DISCARDED — Sandbox database locale/addon/runtime explains failures:** Tests use recording fake Postgres driver; no database connection, locale scan, migration or native addon occurs in assertion path. Exact changes are source text and expected binds. No sandbox-only claim.
- **DISCARDED for these cases — Fingerprint/withdrawal hash normalization drift causes the 16 rest failures:** All16 first mismatches are quarantine eligibility text; failing pool queries do not call endedFactSql/fingerprint functions. The same suite passes withdrawal read cases in census. History does contain prerequisite v2 fingerprint changes, but those are not the mismatch here.
- **ACCEPTED — New master eligibility SQL explains all16 immediate rest assertions:** 427f5b2504e7c12a0ff6f9db759f4d315a5ad960 changes facts quarantine renderer, applied by cut merge 5663bae4c2a7d8108598e2aa244544f8f00288e7. +13 characters per occurrence; +26 contested n/o; remote slot +22 adds own +9 value repair.
- **DISCARDED — All16 can therefore safely be repinned:** Only3 contested exact master output matches. Other13 retain prerequisite C collation, older ANN shape, missing f.value or unported master MATERIALIZED candidate reads. A new digest would conceal master-port gaps.
- **DISCARDED as a production conclusion; stale legacy fixture ACCEPTED — Relink active window safety regressed because the no-query case fails:** Master36fdbb added candidates and active all/none/windows; typed d73fd8 ports it. Query template matches when actual caller sends nonempty candidates, but failing no-query fixture has no exact master caller. It needs decision/test redesign, not rollback.
- **DISCARDED — Cron filter is an unauthorized new behavior in cut5:** It restores master plannedAdmissions SQL exactly. Separate ownership limitation accepted: expected shared helper belongs to prerequisite e3ece1, so no blanket authorization to edit it.
- **DISCARDED — Coverage mismatch comes from JSON quoting:** Both log sides bind the same string ["coverage"]; only ORDER BY C vs ORDER BY1 differs. Own test introduced false collation expectation while production file is identical master.

## Exact source excerpts verified with git show

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/facts/contested-claims.ts:27-54
```ts
27: const active = (a: string) => a + '.expired_at IS NULL AND (' + a + '.valid_until IS NULL OR ' + a + '.valid_until > now())';
28: const readable = (a: string, policy: ContestedReadPolicy) => [
29:   active(a),
30:   ...(policy.remote ? [a + ".visibility = 'world'"] : []),
31:   ...(policy.excludePrivate ? [privateFactFilterForCaller(a)] : []),
32:   projectionEligibleSql('facts', a, policy.eligibility),
33: ].join(' AND ');
34: 
35: /** Adds contested to each row in a pending decide proposal whose other fact the caller can read. */
36: export async function withDecideContested<T extends { id: number; contested?: Contested }>(engine: Pick<BrainEngine, 'executeRaw'>, rows: T[],
37:   policy: ContestedReadPolicy, state: ContestedLookup): Promise<T[]> {
38:   const ids = rows.filter(r => !r.contested).map(r => Number(r.id)).filter(Number.isSafeInteger);
39:   if (ids.length === 0) return rows;
40:   let found: Array<{ id: number | string; delivered: number | string; new_fact_id: number | string; old_fact_id: number | string }>;
41:   try {
42:     found = await engine.executeRaw(
43:       'SELECT p.id, x.id AS delivered, p.new_fact_id, p.old_fact_id FROM unnest($1::bigint[]) AS x(id)\n'
44:       + "  JOIN decide_proposals p ON p.status = 'pending' AND (p.new_fact_id = x.id OR p.old_fact_id = x.id)\n"
45:       + '  JOIN facts n ON n.id = p.new_fact_id AND n.source_id = p.source_id\n'
46:       + '  JOIN facts o ON o.id = p.old_fact_id AND o.source_id = p.source_id\n'
47:       + ' WHERE ' + readable('n', policy) + ' AND ' + readable('o', policy) + '\n'
48:       + ' ORDER BY p.id', [ids]);
49:   } catch {
50:     state.degraded = { reason: 'contested_unavailable' };
51:     return rows;
52:   }
53:   const byFact = new Map<number, Contested>();
54:   for (const f of found) {
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/eligibility/sql.ts:35-50
```ts
35: const quarantined = (pageAlias: string) => `(COALESCE(${pageAlias}.frontmatter, '{}'::jsonb) ? '${QUARANTINE_KEY}')`;
36: 
37: /**
38:  * ENG-8: a projection of a quarantined page is hidden while the page stays
39:  * quarantined. Facts reach their page through (source_id,
40:  * source_markdown_slug); takes and timeline entries through page_id. A fact
41:  * with no source page is never hidden by this rule.
42:  */
43: export function quarantinedProjectionHiddenSql(table: Exclude<EligibilityTable, 'pages'>, alias: string): string {
44:   if (table === 'facts') {
45:     return `(${alias}.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = ${alias}.source_id AND elig_qp.slug = ${alias}.source_markdown_slug
46:       AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? '${QUARANTINE_KEY}')))`;
47:   }
48:   return `NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.id = ${alias}.page_id AND ${quarantined('elig_qp')})`;
49: }
50: 
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/search/fact-relevance.ts:209-245
```ts
209: const COLS = 'f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash';
210: 
211: /** The facts embedding column's type and declared dimensions, or null when there is none. */
212: async function factsEmbeddingColumn(engine: BrainEngine): Promise<{ type: string; dims: number } | null> {
213:   const [row] = await engine.executeRaw<{ type: string; dims: number }>(
214:     `SELECT t.typname AS type, a.atttypmod AS dims FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
215:      WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped`);
216:   return row && (row.type === 'vector' || row.type === 'halfvec') ? { type: row.type, dims: Number(row.dims) } : null;
217: }
218: 
219: /**
220:  * The pool's WHERE clause and its bound params ($1.. in order): the caller's
221:  * read policy plus the filters. Arms append their own params after these.
222:  */
223: function poolPredicate(scope: FactPoolScope, filters: FactPoolFilters | undefined): { where: string; params: unknown[] } {
224:   const params: unknown[] = [scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'], [...AUDIT_ROW_SOURCES]];
225:   const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
226:   const clauses = [
227:     filters?.includeExpired ? 'f.source_id = ANY($1::text[])' : 'f.source_id = ANY($1::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL',
228:     filters?.includeExpired ? 'f.source != ALL($2::text[])' : '(f.valid_until IS NULL OR f.valid_until > now()) AND f.source != ALL($2::text[])',
229:     quarantinedProvenanceFilterFragment('f'),
230:     ...(scope.worldOnly ? [factVisibilitySql('f', ['world'])] : []),
231:     ...(scope.excludePrivate ? [privateProvenanceFilterUnderPolicy('f')] : []),
232:     projectionEligibleSql('facts', 'f', { floor: scope.minTrust, suppressFlagged: scope.suppressFlagged }),
233:   ];
234:   if (filters?.entities) {
235:     clauses.push(`(f.source_id, f.entity_slug) IN (SELECT * FROM unnest(${bind(filters.entities.map(e => e.sourceId))}::text[], ${bind(filters.entities.map(e => e.slug))}::text[]))`);
236:   }
237:   if (filters?.sessionId) clauses.push(`f.source_session = ${bind(filters.sessionId)}`);
238:   if (filters?.since) clauses.push(...(filters.includeUndated ? [] : ['f.valid_from IS NOT NULL']), `COALESCE(f.valid_from, f.created_at) >= ${bind(filters.since.toISOString())}::text::timestamptz`);
239:   if (filters?.grep?.trim()) clauses.push(`f.fact ILIKE ${bind(`%${escapeLikePattern(filters.grep.trim())}%`)} ESCAPE '\\'`);
240:   return { where: clauses.join(' AND '), params };
241: }
242: 
243: /** The comparable-embedding predicate: same model, current text hash, same dimensions (`dims` null when the column declares the query's). */
244: const comparable = (model: string, dims: string | null) =>
245:   `f.embedding IS NOT NULL AND f.embedding_model = ${model} AND f.embedded_text_hash = md5(f.fact)${dims ? ` AND vector_dims(f.embedding) = ${dims}` : ''}`;
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/search/fact-relevance.ts:312-330
```ts
312:   };
313:   const nearest = async (): Promise<Row[]> => {
314:     if (!vec) return [];
315:     const p = armParams(simParams);
316:     const sql = `SELECT ${COLS}, ${simSql} FROM facts f WHERE ${where} AND f.embedding IS NOT NULL AND f.embedding_model = $${n + 2}${column!.dims > 0 ? '' : ` AND vector_dims(f.embedding) = $${n + 3}`}
317:        ORDER BY f.embedding <=> $${n + 1}${vec.cast} LIMIT $${p.length + 1}`;
318:     const bound = [...p, opts.depth.cosine];
319:     if (!opts.hnswIterativeScan) return engine.executeRaw<Row>(sql, bound);
320:     return engine.transaction(async tx => {
321:       const iterative = opts.hnswIterativeScan !== 'off'
322:         && supportsHnswIterativeScan((await tx.executeRaw<{ extversion: string }>(VECTOR_EXTENSION_VERSION_SQL))[0]?.extversion);
323:       return withVectorSettings((s, v) => tx.executeRaw(s, v), iterative, opts.depth.cosine, 20_000,
324:         () => tx.executeRaw<Row>(sql, bound), undefined, opts.hnswIterativeScan);
325:     });
326:   };
327:   const entityFacts = async (): Promise<Row[]> => {
328:     const sourceIds = scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'];
329:     const named = await namedEntity(engine, question, { sourceIds, excludePrivate: scope.excludePrivate });
330:     if (!named) return [];
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/search/fact-relevance.ts:397-445
```ts
397: export async function readSlotRows(
398:   engine: BrainEngine,
399:   scope: FactPoolScope,
400:   slots: ReadonlyArray<{ source_id: string; entity_slug: string; dimension: string }>,
401:   opts?: { includeScoped?: boolean },
402: ): Promise<Array<SlotRow & Omit<FactCandidate, 'entity'>>> {
403:   if (!slots.length) return [];
404:   const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
405:   const scopedSlots = slots.filter(s => allowedSources.has(s.source_id));
406:   if (!scopedSlots.length) return [];
407:   const { where, params } = poolPredicate(scope, { includeExpired: true });
408:   const n = params.length;
409:   const includeScoped = opts?.includeScoped === true && scopedSlots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
410:   const uniqSources = [...new Set(scopedSlots.map(s => s.source_id))];
411:   const uniqSlugs = [...new Set(scopedSlots.map(s => s.entity_slug))];
412:   const uniqDims = [...new Set(scopedSlots.map(s => s.dimension))];
413:   const matchSql = includeScoped
414:     ? `EXISTS (
415:          SELECT 1 FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]) AS s(source_id, entity_slug, dimension)
416:          WHERE f.source_id = s.source_id AND f.entity_slug = s.entity_slug
417:            AND (f.dimension = s.dimension OR (s.dimension = ANY($${n + 6}::text[]) AND f.dimension LIKE s.dimension || ':%'))
418:        )`
419:     : `f.dimension = ANY($${n + 6}::text[])
420:          AND (f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]))`;
421:   const args = [
422:     ...params,
423:     scopedSlots.map(s => s.source_id),
424:     scopedSlots.map(s => s.entity_slug),
425:     scopedSlots.map(s => s.dimension),
426:     uniqSources,
427:     uniqSlugs,
428:     includeScoped ? [...SCOPED_SLOT_BASES] : uniqDims,
429:   ];
430:   const rows = await engine.executeRaw<SlotRow & Omit<FactCandidate, 'entity'>>(
431:     `WITH cand AS MATERIALIZED (
432:        SELECT f.* FROM facts f
433:        WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
434:          AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL
435:          AND COALESCE(f.dim_status, 'active') = 'active' AND ${CONVERSATION_SLOT_SQL} AND f.source != ALL($2::text[])
436:          AND ${matchSql}
437:      )
438:      SELECT ${COLS} FROM cand f
439:      WHERE ${where}
440:      ORDER BY f.valid_from, f.id`,
441:     args);
442:   return rows.map(r => ({ ...r, id: Number(r.id) }));
443: }
444: 
445: /**
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/search/fact-relevance.ts:704-713
```ts
704: export async function poolUnbackedKeys(engine: BrainEngine, scope: FactPoolScope, keys: readonly string[], limit: number): Promise<Array<{ source_id: string; entity_slug: string }>> {
705:   if (!keys.length) return [];
706:   const { where, params } = poolPredicate(scope, undefined);
707:   const n = params.length;
708:   return engine.executeRaw<{ source_id: string; entity_slug: string }>(
709:     `SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE ${where} AND f.entity_slug = ANY($${n + 1}::text[])
710:        AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
711:      ORDER BY f.source_id, f.entity_slug LIMIT $${n + 2}`, [...params, [...keys], limit]);
712: }
713: 
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/search/fact-relevance.ts:732-760
```ts
732: export async function laterRetractions(engine: BrainEngine, scope: FactPoolScope, facts: readonly FactCandidate[]): Promise<Map<number, FactCandidate[]>> {
733:   const out = new Map<number, FactCandidate[]>();
734:   const keyed = facts.filter((f): f is FactCandidate & { valid_from: Date | string } => !!f.entity_slug && f.valid_from != null);
735:   if (!keyed.length) return out;
736:   const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
737:   const pairs = [...new Map(keyed.filter(f => allowedSources.has(f.source_id)).map(f => [`${f.source_id}\u0000${f.entity_slug}`, f])).values()];
738:   if (!pairs.length) return out;
739:   const { where, params } = poolPredicate(scope, undefined);
740:   const n = params.length;
741:   const uniqSources = [...new Set(pairs.map(f => f.source_id))];
742:   const uniqSlugs = [...new Set(pairs.map(f => f.entity_slug!))];
743:   const cues = await engine.executeRaw<FactCandidate>(
744:     `WITH cand AS MATERIALIZED (
745:        SELECT f.* FROM facts f
746:        WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
747:          AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
748:          AND f.source != ALL($2::text[]) AND f.valid_from IS NOT NULL
749:          AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($${n + 2}::text[], $${n + 3}::text[]))
750:          AND f.fact ~* $${n + 1}
751:      )
752:      SELECT ${COLS} FROM (SELECT f.*, row_number() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC) AS call_off_rank
753:        FROM cand f WHERE ${where}) f
754:      WHERE f.call_off_rank <= $${n + 6}`,
755:     [...params, CALL_OFF_SQL, pairs.map(f => f.source_id), pairs.map(f => f.entity_slug), uniqSources, uniqSlugs, CALL_OFF_DEPTH]);
756:   const time = (v: Date | string | null) => (v == null ? Number.NaN : new Date(v).getTime());
757:   const calledOff = (text: string) => [...text.matchAll(CALL_OFF_WORDS)].some(m => !NEGATED.test(text.slice(0, m.index)));
758:   const terms = (slug: string, text: string) => {
759:     const name = new Set(slug.toLowerCase().split(/[^\p{L}\p{N}]+/u));
760:     return new Set(contentTerms(text).flatMap(w => w.replace(/'s$/, '').split('-')).filter(w => w.length >= 3 && !STOPWORDS.has(w) && !neutralWord(w) && !name.has(w)));
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/search/fact-relevance.ts:779-785
```ts
779: export async function poolEntityPairs(engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters): Promise<Array<{ source_id: string; entity_slug: string }>> {
780:   const { where, params } = poolPredicate(scope, filters);
781:   return engine.executeRaw<{ source_id: string; entity_slug: string }>(
782:     `SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE ${where} AND f.entity_slug IS NOT NULL ORDER BY f.source_id, f.entity_slug`, params);
783: }
784: 
785: export interface ScoredFact {
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/facts/conversation-relink-carry.ts:38-110
```ts
38: const WINDOW_KEY_SQL = `(f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha')`;
39: 
40: /**
41:  * Which active rows of the page are being retired by the enclosing publication (and may therefore transfer their free
42:  * relink onto replacement rows). Retained active rows never transfer relinks to newly appended windows, while newer
43:  * retained active non-relinked rows still veto stale older expired relinks when no active row is being retired.
44:  */
45: export type RelinkCarryActiveScope =
46:   | { kind: 'none' }
47:   | { kind: 'all' }
48:   | { kind: 'windows'; replace: readonly string[]; live: readonly string[] | null };
49: 
50: const isRelinkCandidate = (row: { entity_slug?: string | null; context?: string | null }): boolean =>
51:   !row.context?.includes(SPEAKER_UNKNOWN_NOTE)
52:   && (!row.entity_slug || !!row.context?.includes(OWNER_FALLBACK_NOTE));
53: 
54: /**
55:  * `rows` with the entity a prior relinked/promoted row of page `slug` carried for the same claim, when that entity
56:  * page is still live. Covers null-entity rows and `OWNER_FALLBACK_NOTE` rows so a prior free relink or promote wins
57:  * over owner fallback inside the locked publication transaction (and before duplicate detection).
58:  */
59: export async function inheritRelinkedEntities<T extends { fact: string; entity_slug?: string | null; context?: string | null; dimension?: string | null; value?: string | null }>(
60:   db: BrainEngine, sourceId: string, slug: string, rows: T[], opts: { activeScope?: RelinkCarryActiveScope } = {}): Promise<T[]> {
61:   const candidates = [...new Set(rows.filter(isRelinkCandidate).map(row => row.fact))];
62:   if (!candidates.length) return rows;
63:   // #10443: expired rows are kept as history, so only each claim's newest prior row decides; an older relink never overrides a later entity.
64:   const params: unknown[] = [sourceId, slug, candidates];
65:   let expiryFilter = ' AND f.expired_at IS NOT NULL';
66:   let retiringActiveSql = 'FALSE';
67:   let carryEligibleSql = 'TRUE';
68:   if (opts.activeScope) {
69:     expiryFilter = '';
70:     if (opts.activeScope.kind === 'all') {
71:       retiringActiveSql = 'f.expired_at IS NULL';
72:       carryEligibleSql = 'TRUE';
73:     } else if (opts.activeScope.kind === 'none') {
74:       retiringActiveSql = 'FALSE';
75:       carryEligibleSql = 'f.expired_at IS NOT NULL';
76:     } else {
77:       const activeParts: string[] = [];
78:       if (opts.activeScope.replace.length > 0) {
79:         params.push([...opts.activeScope.replace]);
80:         activeParts.push(`(f.source_window IS NOT NULL AND ${WINDOW_KEY_SQL} = ANY($${params.length}::text[]))`);
81:       }
82:       if (opts.activeScope.live !== null) {
83:         params.push([...opts.activeScope.live]);
84:         activeParts.push(`(f.source_window IS NULL OR NOT (${WINDOW_KEY_SQL} = ANY($${params.length}::text[])))`);
85:       }
86:       retiringActiveSql = activeParts.length > 0
87:         ? `(f.expired_at IS NULL AND (${activeParts.join(' OR ')}))`
88:         : 'FALSE';
89:       carryEligibleSql = `(f.expired_at IS NOT NULL OR ${retiringActiveSql})`;
90:     }
91:   }
92:   const prior = await db.executeRaw<{ fact: string; entity_slug: string; context: string; carried: boolean }>(
93:     `SELECT f.fact, f.entity_slug, f.context, (${carryEligibleSql} AND ${RELINKED_DERIVED_ROW}
94:         AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)) AS carried
95:       FROM facts f
96:       WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.fact = ANY($3::text[])
97:         AND f.source LIKE 'cli:extract-conversation-facts%'${expiryFilter}
98:       ORDER BY (CASE WHEN ${retiringActiveSql} THEN 0 ELSE 1 END), f.id DESC`, params);
99:   if (!prior.length) return rows;
100:   const byClaim = new Map<string, { entity_slug: string; context: string; carried: boolean }>();
101:   for (const p of prior) if (!byClaim.has(p.fact)) byClaim.set(p.fact, p);
102:   return rows.map(row => {
103:     if (!isRelinkCandidate(row)) return row;
104:     const p = byClaim.get(row.fact);
105:     if (!p?.carried) return row;
106:     const note = PROMOTED.exec(p.context)?.[0] ?? `entity relinked from ${NOTE.exec(p.context)?.[1] ?? 'mention'}`;
107:     const baseContext = row.context?.includes(OWNER_FALLBACK_NOTE) ? stripOwnerFallbackNote(row.context) : (row.context ?? null);
108:     const entityChanged = !!row.entity_slug && row.entity_slug !== p.entity_slug;
109:     return {
110:       ...row,
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/facts/conversation-publication.ts:345-358
```ts
345: async function plannedAdmissions(engine: BrainEngine, sourceId: string,
346:   opts: { slugs?: string[]; slug?: string; limit?: number; force?: boolean; types?: readonly AllowedType[]; excludeCron?: boolean; allowedCronJobs?: readonly string[] }): Promise<number> {
347:   const requests = (pages: number) => Math.max(1, Math.ceil(pages / batchCaps.factPages));
348:   if (opts.slugs) return requests(opts.slugs.length);
349:   if (opts.slug) return 1;
350:   const allowJobs = opts.allowedCronJobs ? [...opts.allowedCronJobs] : [];
351:   const [row] = await engine.executeRaw<{ n: number | string }>(`SELECT count(*)::int AS n FROM pages p
352:     WHERE p.source_id=$1 AND p.deleted_at IS NULL AND p.type=ANY($2::text[])
353:       AND ${cronExcludedPageSql('p', '$6', '$7')}
354:       AND ($3::boolean OR NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id=p.source_id AND f.source_markdown_slug=p.slug
355:         AND f.source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%' AND f.source IN ($4,$5) AND f.expired_at IS NULL))`,
356:   [sourceId, pageTypesForAllowed(opts.types ?? ALLOWED_TYPES), opts.force === true, TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE, opts.excludeCron === true, allowJobs]);
357:   const backlog = Number(row?.n ?? 0);
358:   return requests(opts.limit ? Math.min(opts.limit, backlog) : backlog);
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/facts/noise-scrubber-config.ts:172-184
```ts
172: /** Shared SQL predicate excluding OpenClaw cron pages skipped by policy (matches detectOpenClawCronPage + normalizeCronJobSlug). */
173: export function cronExcludedPageSql(alias: string, excludeParam: string, allowJobsParam: string): string {
174:   const normCronJob = `trim(both '-' from regexp_replace(regexp_replace(lower(trim(coalesce(${alias}.frontmatter->'transcript_archive'->>'cron_job', ''))), '[^a-z0-9._-]+', '-', 'g'), '-+', '-', 'g'))`;
175:   const slugLabel = `coalesce(lower((regexp_match(${alias}.slug, '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-([^/]+?)-[0-9a-f]{8}(?:-p[0-9]+)?$'))[1]), '')`;
176:   return `(NOT ${excludeParam}::boolean OR NOT (
177:     ${alias}.frontmatter->'transcript_archive'->>'harness' = 'openclaw'
178:     AND (${alias}.frontmatter->'transcript_archive'->>'cron_job' IS NOT NULL OR ${alias}.slug ~ '^conversations/openclaw/[0-9]{4}-[0-9]{2}-[0-9]{2}/cron-[^/]+-[0-9a-f]{8}(-p[0-9]+)?$')
179:     AND NOT (
180:       (${normCronJob} <> '' AND ${normCronJob} = ANY(${allowJobsParam}::text[]))
181:       OR (${alias}.frontmatter->'transcript_archive'->>'cron_job' IS NULL AND char_length(${slugLabel}) BETWEEN 1 AND 22 AND ${slugLabel} = ANY(${allowJobsParam}::text[]))
182:     )
183:   ))`;
184: }
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/belief/coverage-report.ts:411-414
```ts
411: /** Sources with any coverage event in their current incarnation. */
412: export async function coveredSources(engine: BrainEngine): Promise<string[]> {
413:   return engine.listCoveredSources(COVERAGE_KEY);
414: }
```

### 72d115ef232ad86ee825659ed41d651aaa8a0645:src/core/engine-sql/belief.ts:46-56
```ts
46: 
47: /**
48:  * The sources with a belief event about `subjectKey` (`COVERAGE_KEY` for coverage) in their current incarnation, by id.
49:  * The statement `belief/coverage-report.ts` `coveredSources` sent through `executeRaw`.
50:  */
51: export async function listCoveredSources(tx: Pick<BrainEngine, 'executeRaw'>, subjectKey: string): Promise<string[]> {
52:   const rows = await tx.executeRaw<{ id: string }>(`SELECT s.id FROM sources s WHERE EXISTS (SELECT 1 FROM belief_events e
53:     WHERE e.source_id = s.id AND e.subject_kind = 'coverage' AND e.subject_key = $1 AND e.source_incarnation = s.incarnation) ORDER BY 1`, [subjectKey]);
54:   return rows.map(r => r.id);
55: }
```

### 7341fb9c41123f391295732014e8da5c3593c4ee:test/helpers/facts-conversation-base-sql.ts:13-18
```ts
13:   readNewestConversationFactId: "SELECT max(id) AS id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND source LIKE 'cli:extract-conversation-facts%'",
14:   findSpentConversationRequest: "SELECT request_id::text AS request_id FROM persistence_requests\n      WHERE principal_kind=$1 AND principal_id=$2 AND request_id=$3::uuid AND (digest<>$4 OR (compacted AND state<>'committed'))",
15:   listConversationBatchRequests: "SELECT r.id::text AS id, r.request_id::text AS request_id, r.state, r.error_code,\n            (SELECT jsonb_agg(jsonb_build_object('generation', p->>'generation', 'attempt', (p->>'attempt')::int)) FROM jsonb_array_elements(r.intent->'pages') p) AS members\n       FROM persistence_requests r\n      WHERE r.principal_kind=$1 AND r.principal_id=$2 AND r.source_id=$3 AND r.slug=$4 AND r.operation='submit_job'\n        AND r.state<>'committed' AND NOT r.compacted\n      ORDER BY r.sequence",
16:   readStoredConversationEntry: "SELECT p AS entry FROM persistence_requests r, jsonb_array_elements(r.intent->'pages') p\n    WHERE r.id=$1::uuid AND NOT r.compacted AND p->>'generation'=$2 LIMIT 1",
17:   readPrincipalCounters: "SELECT outstanding_count, terminal_bytes, lifetime_ids FROM persistence_counters WHERE key=$1",
18:   countConversationPagesToExtract: "SELECT count(*)::int AS n FROM pages p\n    WHERE p.source_id=$1 AND p.deleted_at IS NULL AND p.type=ANY($2::text[])\n      AND ($3::boolean OR NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id=p.source_id AND f.source_markdown_slug=p.slug\n        AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source IN ($4,$5) AND f.expired_at IS NULL))",
```

## Per-case logs

- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolEntityPairs (no filters) <- src/core/search/fact-relevance.ts:355 poolEntityPairs`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolEntityPairs (remote, trust floor, every filter) <- src/core/search/fact-relevance.ts:355 poolEntityPairs`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (column without declared dimensions) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (column with declared dimensions) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (halfvec column) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (hnsw iterative scan strict_order: version read, settings read, settings set, select, settings reset) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listNearestFacts (hnsw iterative scan off: only ef_search is set) <- src/core/search/fact-relevance.ts:224 collectFactCandidates (nearest); the text is the NEW renumbered one, see the header`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listContestedProposalPairs (local) <- src/core/facts/contested-claims.ts:36 withDecideContested`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listContestedProposalPairs (remote, private hidden) <- src/core/facts/contested-claims.ts:36 withDecideContested`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listContestedProposalPairs (remote, trust floor) <- src/core/facts/contested-claims.ts:36 withDecideContested`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listSlotRows (one source) <- src/core/search/fact-relevance.ts:277 readSlotRows`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listSlotRows (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:277 readSlotRows`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolUnbackedKeys (one source) <- src/core/search/fact-relevance.ts:293 poolUnbackedKeys`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listPoolUnbackedKeys (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:293 poolUnbackedKeys`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listCallOffCueFacts (one source) <- src/core/search/fact-relevance.ts:324 laterRetractions`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `caller raw SQL moved into facts write-path and recall members keeps its Postgres text byte for byte > listCallOffCueFacts (remote, trust floor, two sources) <- src/core/search/fact-relevance.ts:324 laterRetractions`: /var/tmp/sqlpin-census-logs/vorflux_part7-1-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-rest-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-rest-sites-sql-pin.test.ts.log
- `conversation publication and relink members send the statements their callers sent before the move > listClearedRelinkedFacts`: /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_facts-conversation-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_facts-conversation-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_facts-conversation-sites-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-conversation-sites-sql-pin.test.ts.log
- `the takes re-extract sends the hand-written Postgres statements > listCoveredSources (coveredSources)`: /var/tmp/sqlpin-census-logs/vorflux_part7-2-facts__test_extract-takes-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-3-purge__test_extract-takes-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-4-repair__test_extract-takes-sql-pin.test.ts.log; /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_extract-takes-sql-pin.test.ts.log
- `conversation publication and relink members send the statements their callers sent before the move > countConversationPagesToExtract`: /var/tmp/sqlpin-census-logs/vorflux_part7-5-repair__test_facts-conversation-sites-sql-pin.test.ts.log

## Full relevant file-scoped causal diffs

All merge diffs explicitly compare against first parent, avoiding combined-diff omissions. The following are complete diffs for each listed relevant file scope, not snippets.

### quarantine master source
`git diff 427f5b2504e7c12a0ff6f9db759f4d315a5ad960^ 427f5b2504e7c12a0ff6f9db759f4d315a5ad960 -- src/core/eligibility/sql.ts`
```diff
diff --git a/src/core/eligibility/sql.ts b/src/core/eligibility/sql.ts
index bfb40b5c57..bcd882b240 100644
--- a/src/core/eligibility/sql.ts
+++ b/src/core/eligibility/sql.ts
@@ -42,8 +42,8 @@ const quarantined = (pageAlias: string) => `(COALESCE(${pageAlias}.frontmatter,
  */
 export function quarantinedProjectionHiddenSql(table: Exclude<EligibilityTable, 'pages'>, alias: string): string {
   if (table === 'facts') {
-    return `NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = ${alias}.source_id AND elig_qp.slug = ${alias}.source_markdown_slug
-      AND elig_qp.deleted_at IS NULL AND ${quarantined('elig_qp')})`;
+    return `(${alias}.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = ${alias}.source_id AND elig_qp.slug = ${alias}.source_markdown_slug
+      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? '${QUARANTINE_KEY}')))`;
   }
   return `NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.id = ${alias}.page_id AND ${quarantined('elig_qp')})`;
 }
```

### quarantine applied on cut first-parent
`git diff 5663bae4c2a7d8108598e2aa244544f8f00288e7^1 5663bae4c2a7d8108598e2aa244544f8f00288e7 -- src/core/eligibility/sql.ts`
```diff
diff --git a/src/core/eligibility/sql.ts b/src/core/eligibility/sql.ts
index bfb40b5c57..bcd882b240 100644
--- a/src/core/eligibility/sql.ts
+++ b/src/core/eligibility/sql.ts
@@ -42,8 +42,8 @@ const quarantined = (pageAlias: string) => `(COALESCE(${pageAlias}.frontmatter,
  */
 export function quarantinedProjectionHiddenSql(table: Exclude<EligibilityTable, 'pages'>, alias: string): string {
   if (table === 'facts') {
-    return `NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = ${alias}.source_id AND elig_qp.slug = ${alias}.source_markdown_slug
-      AND elig_qp.deleted_at IS NULL AND ${quarantined('elig_qp')})`;
+    return `(${alias}.source_markdown_slug IS NULL OR NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = ${alias}.source_id AND elig_qp.slug = ${alias}.source_markdown_slug
+      AND elig_qp.deleted_at IS NULL AND (elig_qp.frontmatter ? '${QUARANTINE_KEY}')))`;
   }
   return `NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.id = ${alias}.page_id AND ${quarantined('elig_qp')})`;
 }
```

### prerequisite recall SQL construction
`git diff e3ece1a2b6786ab0180f454774b648b094ee613e^ e3ece1a2b6786ab0180f454774b648b094ee613e -- src/core/engine-sql/facts-recall.ts`
```diff
diff --git a/src/core/engine-sql/facts-recall.ts b/src/core/engine-sql/facts-recall.ts
index 76b3b67941..d45ba6034e 100644
--- a/src/core/engine-sql/facts-recall.ts
+++ b/src/core/engine-sql/facts-recall.ts
@@ -10,27 +10,246 @@
  * placeholders after the pool's own are numbered in the order they appear. The same rows come back (test/facts-rest-sites-sql-pin.test.ts
  * pins the new text; test/engine-parity/facts-rest-sites.test.ts pins the rows).
  */
+import { rederiveHiddenSql } from '../eligibility/sql.ts';
 import { CONVERSATION_SLOT_SQL } from '../chronicle/ontology.ts';
-import type { SlotRow } from '../facts/slots.ts';
+import { SCOPED_SLOT_BASES, type SlotRow } from '../facts/slots.ts';
 import type { FactCandidate } from '../search/fact-relevance.ts';
+import type { HnswIterativeScanMode } from '../search/hnsw-iterative-scan.ts';
+import { RETRACTION } from '../search/saved-facts-match.ts';
+import { VECTOR_EXTENSION_VERSION_SQL } from '../search/vector-statement.ts';
+import { withVectorSettings } from '../search/vector-settings.ts';
+import { supportsHnswIterativeScan } from '../vector-index.ts';
 import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
-import { FACT_POOL_COLUMNS, poolWhere, type EngineRawRead, type FactPoolScope } from './facts-trust.ts';
+import {
+  FACT_POOL_COLUMNS, poolWhere, relevanceSimilarity,
+  type EngineRawRead, type EngineRawTransaction, type FactPoolFilters, type FactPoolScope, type RelevanceVector,
+} from './facts-trust.ts';
+import type { FactRowSqlShape } from './facts.ts';
+import { pageReadFilter } from '../search/read-policy-sql.ts';
+import { memberFactAdmitSql } from '../access/member-facts.ts';
+import type { PageReadScope } from '../types.ts';
 
 // The vetted builder below is named in scripts/check-engine-sql-dynamic.ts: it wraps one constant fragment.
 function conversationSlotSql(): string { return CONVERSATION_SLOT_SQL; }
 
+/** GBRA-574 B5: plain cancellation words the call-off cue adds to saved-facts-match.ts's RETRACTION. Fixed, never configurable. */
+export const CALLED_OFF = String.raw`rumour|rumor|called off|cancelled|canceled|fell through|not happening|never happened|no longer planned`;
+/** The Postgres regex a call-off cue fact matches (`\m...\M` word bounds). */
+export const CALL_OFF_SQL = String.raw`\m(${RETRACTION}|${CALLED_OFF})\M`;
+/** Cue facts read per entity at most, the newest first. */
+export const CALL_OFF_DEPTH = 50;
+
+/** The type and declared dimensions of the facts embedding column (`atttypmod`; 0 or less when undeclared), or null when there is none. */
+export async function readFactsEmbeddingColumn(raw: EngineRawRead): Promise<{ type: string; dims: number } | null> {
+  const [row] = await raw<{ type: string; dims: number }>(
+    `SELECT t.typname AS type, a.atttypmod AS dims FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
+     WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped`);
+  return row ?? null;
+}
+
 export type SlotFactRow = SlotRow & Omit<FactCandidate, 'entity'>;
 
+/** `includeScoped`: a slot of a SCOPED_SLOT_BASES dimension (lead, vendor) also matches the rows of its `base:scope` dimensions. */
+export interface SlotRowsOptions { includeScoped?: boolean }
+export type CueFactRow = FactCandidate;
+export type { FactRowSqlShape };
+export type PoolFactRow = FactCandidate & { similarity?: number | null };
+
+export interface NearestFactsQuery {
+  scope: FactPoolScope;
+  filters?: FactPoolFilters;
+  /** The query embedding, its column type, and the model and dimensions a row must carry. */
+  vector: RelevanceVector;
+  /** Whether the facts embedding column declares its dimensions (when it does not, rows are also matched on `vector_dims`). */
+  declared: boolean;
+  limit: number;
+  /** Set: the read runs in a transaction that sets the HNSW iterative-scan settings first (`off` leaves them as the server has them). */
+  hnswIterativeScan?: HnswIterativeScanMode;
+}
+
+/** One fact the facts arm reserves and the live page that holds it (search/facts-arm.ts applyFactSourcePages). */
+export interface FactSourcePageRow { id: number; page_id: number; slug: string; title: string | null; type: string | null }
+
+/**
+ * The facts arm's source-page read: for each of `ids`, the live page of its own source whose slug is the fact's
+ * `source_markdown_slug`, when that slug is not the fact's entity (a fact held on its entity's page names no other
+ * page). Facts of any source; a fact with no such page has no row. The rows come in no set order.
+ */
+export async function listFactSourcePages(raw: EngineRawRead, ids: readonly number[]): Promise<FactSourcePageRow[]> {
+  if (!ids.length) return [];
+  const { text, params } = renderFragment(sqlFragment`SELECT f.id, p.id AS page_id, p.slug, p.title, p.type FROM facts f
+       JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}
+       WHERE f.id = ANY(${[...ids]}::bigint[]) AND f.source_markdown_slug IS DISTINCT FROM f.entity_slug`);
+  const rows = await raw<{ id: number | string; page_id: number | string; slug: string; title: string | null; type: string | null }>(text, params);
+  return rows.map(r => ({ id: Number(r.id), page_id: Number(r.page_id), slug: r.slug, title: r.title, type: r.type }));
+}
+
+/** A fact's holding page ref (`listFactHoldingRefs`): its source, `source_markdown_slug` as `slug`, and its entity. */
+export interface FactHoldingRefRow { id: number; source_id: string; slug: string | null; entity_slug: string | null }
+
+/**
+ * Each of `ids`'s source, holding page slug and entity (search/evidence-date.ts `factObservationDates`, for facts
+ * that do not carry their holding slug), facts of any source and any state; a missing id has no row. The rows come
+ * in no set order. The text is the one evidence-date.ts sent (pinned in test/engine-sql-caller-raw-sql-pins.test.ts).
+ */
+export async function listFactHoldingRefs(raw: EngineRawRead, ids: readonly number[]): Promise<FactHoldingRefRow[]> {
+  if (!ids.length) return [];
+  const rows = await raw<{ id: number | string; source_id: string; slug: string | null; entity_slug: string | null }>(
+    'SELECT id, source_id, source_markdown_slug AS slug, entity_slug FROM facts WHERE id = ANY($1::bigint[])', [[...ids]]);
+  return rows.map(r => ({ ...r, id: Number(r.id) }));
+}
+
+/** A typed-claim fact of `listTypedClaimFactsAtPages`. `id` is a JS number; `valid_from` is whatever the driver hands back. */
+export interface TypedClaimFactRow {
+  id: number;
+  source_markdown_slug: string;
+  source_id: string;
+  entity_slug: string;
+  claim_metric: string;
+  claim_period: string | null;
+  /** Null for a fact with no event date (#10288). */
+  valid_from: Date | string | null;
+}
+
+/**
+ * The facts arm's superseded-claim read (search/facts-arm.ts stampSupersededClaims): the typed-claim facts held on
+ * one of `pageSlugs` about one of `entitySlugs`, of any source and any state (expired, superseded and consolidated
+ * rows count). The rows come in no set order. The text is the one the arm sent (pinned in
+ * test/engine-sql-caller-raw-sql-pins.test.ts).
+ */
+export async function listTypedClaimFactsAtPages(raw: EngineRawRead, pageSlugs: readonly string[], entitySlugs: readonly string[]): Promise<TypedClaimFactRow[]> {
+  const rows = await raw<{ id: number | string; source_markdown_slug: string; source_id: string; entity_slug: string; claim_metric: string; claim_period: string | null; valid_from: Date | string | null }>(
+    `SELECT f.id, f.source_markdown_slug, f.source_id, f.entity_slug, f.claim_metric, f.claim_period, f.valid_from FROM facts f
+     WHERE f.source_markdown_slug = ANY($1::text[]) AND f.entity_slug = ANY($2::text[]) AND f.claim_metric IS NOT NULL`,
+    [[...pageSlugs], [...entitySlugs]]);
+  return rows.map(r => ({ ...r, id: Number(r.id) }));
+}
+
+/**
+ * The pool facts nearest `vector.literal` by cosine distance under the pool's read policy, closest first, with `similarity` on rows
+ * whose embedding is comparable. With `hnswIterativeScan` the read is wrapped in the iterative-scan settings of
+ * search/vector-settings.ts on one connection.
+ */
+export async function listNearestFacts(raw: EngineRawRead, transaction: EngineRawTransaction, q: NearestFactsQuery): Promise<PoolFactRow[]> {
+  const v = q.vector;
+  const cast = v.type === 'halfvec' ? '::halfvec' : '::vector';
+  const dimsMatch = q.declared ? sqlFragment`` : sqlFragment` AND vector_dims(f.embedding) = ${v.dims}`;
+  // The inner query orders by distance alone so the HNSW index (and its iterative scan) serves it; the outer sort breaks ties
+  // inside the limit by fact id. Which rows tie at the cut stays approximate, as any ANN read is.
+  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(FACT_POOL_COLUMNS)}, f.similarity FROM (
+       SELECT ${trustedSql(FACT_POOL_COLUMNS)}, ${relevanceSimilarity(v)}, f.embedding <=> ${v.literal}${trustedSql(cast)} AS distance FROM facts f WHERE ${poolWhere(q.scope, q.filters)} AND f.embedding IS NOT NULL AND f.embedding_model = ${v.model}${dimsMatch}
+        ORDER BY f.embedding <=> ${v.literal}${trustedSql(cast)} LIMIT ${q.limit}) f
+       ORDER BY f.distance, f.id`);
+  if (!q.hnswIterativeScan) return raw<PoolFactRow>(text, params);
+  const mode = q.hnswIterativeScan;
+  return transaction(async tx => {
+    const iterative = mode !== 'off' && supportsHnswIterativeScan((await tx<{ extversion: string }>(VECTOR_EXTENSION_VERSION_SQL))[0]?.extversion);
+    return withVectorSettings((s, vals) => tx(s, vals), iterative, q.limit, 20_000, () => tx<PoolFactRow>(text, params), undefined, mode);
+  });
+}
+
 /**
  * GBRA-574 B2: every active conversation slot row (dim_status active; ontology observations never shape a window) of the given
  * (source, entity, dimension) slots under exactly the pool's read policy; ordered by valid_from, id. A row whose stored valid_until
  * has passed still ends the value before it; withdrawn and superseded rows never do.
  */
 export async function listSlotRows(raw: EngineRawRead, scope: FactPoolScope,
-  slots: ReadonlyArray<{ source_id: string; entity_slug: string; dimension: string }>): Promise<SlotFactRow[]> {
+  slots: ReadonlyArray<{ source_id: string; entity_slug: string; dimension: string }>, opts?: SlotRowsOptions): Promise<SlotFactRow[]> {
+  const includeScoped = opts?.includeScoped === true && slots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
+  const slotSources = slots.map(s => s.source_id), slotEntities = slots.map(s => s.entity_slug), slotDimensions = slots.map(s => s.dimension);
+  const match = includeScoped
+    ? sqlFragment`EXISTS (
+         SELECT 1 FROM unnest(${slotSources}::text[], ${slotEntities}::text[], ${slotDimensions}::text[]) AS s(source_id, entity_slug, dimension)
+         WHERE f.source_id = s.source_id AND f.entity_slug = s.entity_slug
+           AND (f.dimension = s.dimension OR (s.dimension = ANY(${[...SCOPED_SLOT_BASES]}::text[]) AND f.dimension LIKE s.dimension || ':%'))
+       )`
+    : sqlFragment`(f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest(${slotSources}::text[], ${slotEntities}::text[], ${slotDimensions}::text[]))`;
   const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(FACT_POOL_COLUMNS)} FROM facts f
      WHERE ${poolWhere(scope, { includeExpired: true })} AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL AND COALESCE(f.dim_status, 'active') = 'active' AND ${trustedSql(conversationSlotSql())}
-       AND (f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest(${slots.map(s => s.source_id)}::text[], ${slots.map(s => s.entity_slug)}::text[], ${slots.map(s => s.dimension)}::text[]))
+       AND ${match}
      ORDER BY f.valid_from, f.id`);
-  return raw<SlotFactRow>(text, params);
+  const rows = await raw<SlotFactRow>(text, params);
+  return rows.map(r => ({ ...r, id: Number(r.id) }));
+}
+
+/**
+ * GBRA-574 F (D1): the distinct (source_id, entity_slug) pairs among `keys` that hold an active fact in the pool under its read
+ * policy and have no live page at that slug (an unbacked name key), at most `limit`, by source then slug.
+ */
+export async function listPoolUnbackedKeys(raw: EngineRawRead, scope: FactPoolScope, keys: readonly string[], limit: number): Promise<Array<{ source_id: string; entity_slug: string }>> {
+  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM facts f WHERE ${poolWhere(scope, undefined)} AND f.entity_slug = ANY(${[...keys]}::text[])
+       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
+     ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C" LIMIT ${limit}`);
+  return raw<{ source_id: string; entity_slug: string }>(text, params);
+}
+
+/**
+ * GBRA-574 B5: the cue facts that retract or call off a fact: for each (source, entity) pair, the newest CALL_OFF_DEPTH active pool
+ * facts whose text matches the call-off words, under exactly the pool's read policy.
+ */
+export async function listCallOffCueFacts(raw: EngineRawRead, scope: FactPoolScope, pairs: ReadonlyArray<{ source_id: string; entity_slug: string }>): Promise<CueFactRow[]> {
+  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(FACT_POOL_COLUMNS)} FROM (SELECT f.*, row_number() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC) AS call_off_rank
+       FROM facts f WHERE ${poolWhere(scope, undefined)} AND f.valid_from IS NOT NULL AND f.fact ~* ${CALL_OFF_SQL}
+         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest(${pairs.map(p => p.source_id)}::text[], ${pairs.map(p => p.entity_slug)}::text[]))) f
+     WHERE f.call_off_rank <= ${CALL_OFF_DEPTH}`);
+  return raw<FactCandidate>(text, params);
+}
+
+/** The distinct (source_id, entity_slug) pairs with a fact in the authorized, filtered pool (the namesake check runs on these before any ranking). */
+export async function listPoolEntityPairs(raw: EngineRawRead, scope: FactPoolScope, filters: FactPoolFilters): Promise<Array<{ source_id: string; entity_slug: string }>> {
+  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f.source_id COLLATE "C", f.entity_slug COLLATE "C" FROM facts f WHERE ${poolWhere(scope, filters)} AND f.entity_slug IS NOT NULL ORDER BY f.source_id COLLATE "C", f.entity_slug COLLATE "C"`);
+  return raw<{ source_id: string; entity_slug: string }>(text, params);
+}
+
+/** The whole fact rows of these ids within these sources (recall's final read; the caller strips the embedding). */
+export async function listFactRowsByIds(raw: EngineRawRead, sourceIds: readonly string[], ids: readonly number[]): Promise<FactRowSqlShape[]> {
+  return raw<FactRowSqlShape>('SELECT * FROM facts WHERE source_id = ANY($1::text[]) AND id = ANY($2::bigint[])', [[...sourceIds], [...ids]]);
+}
+
+/** One fact's written day: `d` is `YYYY-MM-DD` in UTC, as the database writes it (a driver's timestamp parse reads years 1-99 as 19xx). */
+export interface FactWrittenDateRow { id: number | string; d: string }
+
+/** The statement `ops/qm-memory.ts` ran through `executeRaw` for memory_recall's dates, byte for byte. A fact with no event date (`valid_from` is nullable since migration v339) gets the day it was saved. */
+export const FACT_WRITTEN_DATES_SQL = `SELECT id, to_char(COALESCE(valid_from, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d FROM facts WHERE id = ANY($1::bigint[])`;
+
+/** The written day of each of the facts `ids` (memory_recall's date column); a missing id has no row, and the rows come in no set order. */
+export async function readFactWrittenDates(raw: EngineRawRead, ids: readonly number[]): Promise<FactWrittenDateRow[]> {
+  return raw<FactWrittenDateRow>(FACT_WRITTEN_DATES_SQL, [[...ids]]);
+}
+
+/** One fact id of the caller's own member page (`readOwnMemberFactIds`). */
+export interface OwnMemberFactIdRow { id: number | string }
+
+/**
+ * The facts among `ids` in `sourceId` that sit on the current caller's own member page, by `memberFactAdmitSql` (private facts on the
+ * caller's live member page that names it, while the caller may read that page). The statement is the one `ownMemberFactIds`
+ * (access/member-facts.ts) ran through `executeRaw`, byte for byte: the caller renders the admission text, so it names the caller's member.
+ */
+export async function readOwnMemberFactIds(raw: EngineRawRead, sourceId: string, ids: readonly number[]): Promise<OwnMemberFactIdRow[]> {
+  const { text, params } = renderFragment(sqlFragment`SELECT id FROM facts WHERE id = ANY(${[...ids]}::bigint[]) AND source_id = ${sourceId} AND ${trustedSql(memberFactAdmitSql('facts'))}`);
+  return raw<OwnMemberFactIdRow>(text, params);
+}
+
+/**
+ * The whole fact rows of these ids read again under the pool's read policy and filters (#10225), so a fact whose visibility,
+ * provenance or trust narrowed after the pool read is not returned (recall's final read; the caller strips the embedding).
+ */
+export async function listPooledFactRows(raw: EngineRawRead, scope: FactPoolScope, filters: FactPoolFilters | undefined, ids: readonly number[]): Promise<FactRowSqlShape[]> {
+  const { text, params } = renderFragment(sqlFragment`SELECT f.* FROM facts f WHERE ${poolWhere(scope, filters)} AND f.id = ANY(${[...ids]}::bigint[])`);
+  return raw<FactRowSqlShape>(text, params);
+}
+
+const READABLE_PAGE_SLUGS_HEAD = 'SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND ';
+
+/**
+ * Of `slugs` in source `sourceId`, the live pages `scope`'s read policy admits (its source filter is not applied: the
+ * source is `sourceId`), at most `limit` (search/slot-history.ts entityKeys).
+ */
+export async function listReadablePageSlugs(raw: EngineRawRead, sourceId: string, slugs: readonly string[], scope: PageReadScope,
+  limit: number): Promise<string[]> {
+  if (!Number.isFinite(limit)) throw new Error(`listReadablePageSlugs: limit must be a finite number, got ${limit}`);
+  const params: unknown[] = [sourceId, [...slugs]];
+  const filter = pageReadFilter('p', { ...scope, sourceId: undefined, sourceIds: undefined }, params, true);
+  const rows = await raw<{ slug: string }>(`${READABLE_PAGE_SLUGS_HEAD}${filter} LIMIT ${limit}`, params);
+  return rows.map(r => r.slug);
 }
```

### own slot value repair
`git diff 80f189d60b243efc5e4643a27d82563069c7c28a^ 80f189d60b243efc5e4643a27d82563069c7c28a -- src/core/engine-sql/facts-recall.ts test/facts-rest-sites-sql-pin.test.ts`
```diff
diff --git a/src/core/engine-sql/facts-recall.ts b/src/core/engine-sql/facts-recall.ts
index d45ba6034e..da2859b054 100644
--- a/src/core/engine-sql/facts-recall.ts
+++ b/src/core/engine-sql/facts-recall.ts
@@ -164,7 +164,9 @@ export async function listSlotRows(raw: EngineRawRead, scope: FactPoolScope,
            AND (f.dimension = s.dimension OR (s.dimension = ANY(${[...SCOPED_SLOT_BASES]}::text[]) AND f.dimension LIKE s.dimension || ':%'))
        )`
     : sqlFragment`(f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest(${slotSources}::text[], ${slotEntities}::text[], ${slotDimensions}::text[]))`;
-  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(FACT_POOL_COLUMNS)} FROM facts f
+  // Slot windows compare their normalized value as well as their hash (facts/slots.ts).
+  // Keep this local to slot reads: other pool consumers do not expose `value`.
+  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(FACT_POOL_COLUMNS)}, f.value FROM facts f
      WHERE ${poolWhere(scope, { includeExpired: true })} AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL AND COALESCE(f.dim_status, 'active') = 'active' AND ${trustedSql(conversationSlotSql())}
        AND ${match}
      ORDER BY f.valid_from, f.id`);
diff --git a/test/facts-rest-sites-sql-pin.test.ts b/test/facts-rest-sites-sql-pin.test.ts
index 9593e8b728..620df36cd8 100644
--- a/test/facts-rest-sites-sql-pin.test.ts
+++ b/test/facts-rest-sites-sql-pin.test.ts
@@ -568,7 +568,7 @@ const PINS: Pin[] = [
     member: 'listSlotRows',
     label: "one source",
     run: e => e.listSlotRows(scopeA, [{ source_id: 's1', entity_slug: 'people/x', dimension: 'role' }, { source_id: 's1', entity_slug: 'people/y', dimension: 'city' }]),
-    statements: [{ text: `SELECT f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value_hash FROM facts f
+    statements: [{ text: `SELECT f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value_hash, f.value FROM facts f
      WHERE f.source_id = ANY($1::text[]) AND f.source != ALL($2::text[]) AND NOT EXISTS (SELECT 1 FROM pages qp WHERE qp.source_id = f.source_id AND qp.slug = f.source_markdown_slug AND NOT NOT (COALESCE(qp.frontmatter, '{}'::jsonb) ? 'quarantine')) AND NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = f.source_id
       AND elig_dp.slug = ANY(ARRAY[f.source_markdown_slug, f.entity_slug]) AND elig_dp.deleted_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM pages elig_qp WHERE elig_qp.source_id = f.source_id AND elig_qp.slug = f.source_markdown_slug
       AND elig_qp.deleted_at IS NULL AND (COALESCE(elig_qp.frontmatter, '{}'::jsonb) ? 'quarantine')) AND ((NOT pg_catalog.row_security_active('needs_rederive') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy elig_nrpol WHERE elig_nrpol.polrelid = 'needs_rederive'::pg_catalog.regclass AND elig_nrpol.polpermissive AND elig_nrpol.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(elig_nrpol.polroles) AS elig_nrr(id) WHERE elig_nrr.id = 0::oid OR pg_catalog.pg_has_role(elig_nrr.id, 'USAGE')))) AND NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = f.id::text) AND NOT EXISTS (SELECT 1 FROM pages elig_nrp
```

### master value contract
`git diff f3589f3ee20b279b0f3d0f175e2f172bda999e99^ f3589f3ee20b279b0f3d0f175e2f172bda999e99 -- src/core/search/fact-relevance.ts`
```diff
diff --git a/src/core/search/fact-relevance.ts b/src/core/search/fact-relevance.ts
index 4e385a0c76..36b3fcfb42 100644
--- a/src/core/search/fact-relevance.ts
+++ b/src/core/search/fact-relevance.ts
@@ -47,7 +47,7 @@ import { VECTOR_EXTENSION_VERSION_SQL } from './vector-statement.ts';
 import { withVectorSettings } from './vector-settings.ts';
 import type { HnswIterativeScanMode } from './hnsw-iterative-scan.ts';
 import { RETRACTION } from './saved-facts-match.ts';
-import { SCOPED_SLOT_BASES, type SlotRow } from '../facts/slots.ts';
+import { SCOPED_SLOT_BASES, type SlotRow, type UnslottedTransitionRow } from '../facts/slots.ts';
 
 const STOPWORDS = new Set(['the', 'and', 'for', 'who', 'what', 'when', 'where', 'which', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'our', 'your', 'their',
   'now', 'current', 'currently', 'should', 'does', 'did', 'has', 'have', 'how', 'any', 'all', 'about', 'into', 'its', 'next', 'use', 'uses', 'tell']);
@@ -150,10 +150,12 @@ export interface FactCandidate {
   /** The page the fact was taken from (its observation date) and the columns copies collapse on (capture-dedup.ts). */
   source_markdown_slug?: string | null; visibility?: string; attributed_to?: import('../engine.ts').FactAttribution | null;
   /** GBRA-574 B2: the fact's slot (facts/slots.ts), when it carries one. */
-  dimension?: string | null; value_hash?: string | null;
+  dimension?: string | null; value?: string | null; value_hash?: string | null;
   similarity?: number;
   /** Found by the named-entity arm. */
   entity: boolean;
+  /** True when loaded from the ENDED_FACT_SQL (expired/superseded) branch for historical display only. */
+  is_ended?: boolean;
 }
 
 export interface FactPool {
@@ -204,7 +206,7 @@ export const ENDED_FACT_SQL = `(f.superseded_by IS NOT NULL OR (f.expired_at IS
   AND (f.source_markdown_slug IS NOT NULL OR f.source NOT IN (${PAGE_EXTRACTION_SOURCE_LIST.map(s => `'${s}'`).join(', ')})
     OR EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = ${contextHeadSql('f')}))`;
 
-const COLS = 'f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value_hash';
+const COLS = 'f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.valid_from, f.valid_until, f.created_at, f.claim_metric, f.claim_period, f.source_markdown_slug, f.visibility, f.attributed_to, f.dimension, f.value, f.value_hash';
 
 /** The facts embedding column's type and declared dimensions, or null when there is none. */
 async function factsEmbeddingColumn(engine: BrainEngine): Promise<{ type: string; dims: number } | null> {
@@ -425,6 +427,162 @@ export async function readSlotRows(
   return rows.map(r => ({ ...r, id: Number(r.id) }));
 }
 
+/**
+ * GST-5166: active, readable, unslotted conversation fact candidates for the given (source_id, entity_slug) pairs,
+ * under the exact same read policy as readSlotRows. Passed to deriveSlotEnds so an unslotted state-change update
+ * (including reported updates tagged attributed_to='other') closes the prior slotted stint cleanly instead of letting
+ * the older value span across it. Excludes assistant statements and non-fact/event kinds.
+ */
+/** Default maximum unslotted transition rows read per (source_id, entity_slug) for slot-window derivation. */
+export const MAX_UNSLOTTED_TRANSITION_ROWS = 200;
+/** Broad SQL prefilter matching any transition cue stem in UNSLOTTED_TRANSITION_CUES so unrelated chatter never consumes the per-entity cap. */
+const UNSLOTTED_TRANSITION_SQL_RE = '\\m(moved|relocat|joined|hired|employ|work|switched|left|started|took|stepped|promoted|named|appointed|became|leads?|heads?|runs?|oversees?|uses?|buys?|contracts?|replaced|migrated|reports?|manager|transferred|reassigned|upgraded|downgraded|entered|shifted|transitioned|changed|updated|salary|pay|compensation|wage|stipend|budget|spending|spend|valuation|market|based|living|located|headquartered|lives|resides)';
+
+export async function readUnslottedTransitionRows(
+  engine: BrainEngine,
+  scope: FactPoolScope,
+  entities: ReadonlyArray<{ source_id: string; entity_slug: string }>,
+  opts: { minValidFrom?: Date | string | null; limit?: number } = {},
+): Promise<UnslottedTransitionRow[]> {
+  if (!entities.length) return [];
+  const dedup = [...new Map(entities.map(e => [`${e.source_id}\u0000${e.entity_slug}`, e])).values()];
+  const { where, params } = poolPredicate(scope, { includeExpired: true });
+  const sqlParams: unknown[] = [...params, dedup.map(e => e.source_id), dedup.map(e => e.entity_slug), UNSLOTTED_TRANSITION_SQL_RE];
+  const n = params.length;
+  const cueParam = n + 3;
+  let floorSql = '';
+  if (opts.minValidFrom != null) {
+    const d = opts.minValidFrom instanceof Date ? opts.minValidFrom : new Date(opts.minValidFrom);
+    if (!Number.isNaN(d.getTime())) {
+      sqlParams.push(d.toISOString());
+      floorSql = ` AND f.valid_from > $${sqlParams.length}::timestamptz`;
+    }
+  }
+  const limit = Math.max(1, Math.min(opts.limit ?? MAX_UNSLOTTED_TRANSITION_ROWS, 500));
+  sqlParams.push(limit);
+  const rows = await engine.executeRaw<UnslottedTransitionRow>(
+    `WITH ranked AS (
+       SELECT f.id, f.source_id, f.entity_slug, f.valid_from, f.source_markdown_slug, f.fact, f.attributed_to, f.kind,
+              ROW_NUMBER() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY f.valid_from DESC, f.id DESC) AS _rn
+       FROM facts f
+       WHERE ${where} AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.valid_until IS NULL AND f.dimension IS NULL AND f.valid_from IS NOT NULL
+         AND COALESCE(f.dim_status, 'active') = 'active' AND ${CONVERSATION_SLOT_SQL}
+         AND (f.attributed_to IS NULL OR f.attributed_to <> 'assistant')
+         AND (f.kind IS NULL OR f.kind IN ('fact', 'event'))
+         AND f.fact ~* $${cueParam}
+         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($${n + 1}::text[], $${n + 2}::text[]))${floorSql}
+     )
+     SELECT id, source_id, entity_slug, valid_from, source_markdown_slug, fact, attributed_to, kind
+     FROM ranked WHERE _rn <= $${sqlParams.length}
+     ORDER BY valid_from, id`,
+    sqlParams,
+  );
+  return rows.map(r => ({ ...r, id: Number(r.id) }));
+}
+
+/** Maximum cross-entity mention-matched dated facts read per branch in slot-history recovery. */
+export const MAX_MENTIONED_ENTITY_DATED_FACTS = 100;
+
+/**
+ * GST-5166: readable dated facts stored under OTHER entity_slugs (or NULL) whose text mentions one of `phrases`
+ * (e.g. a person-slug fact "Alice Example became the lead on Project Alpha" when querying Project Alpha),
+ * enforcing the exact same pool read policy and ENDED_FACT_SQL as readEntityDatedFacts. Callers must still verify
+ * exact word-boundary entity mention and dimension-cue relevance in JS.
+ */
+export async function readMentionedEntityDatedFacts(
+  engine: BrainEngine,
+  scope: FactPoolScope,
+  sourceId: string,
+  excludeSlugs: readonly string[],
+  phrases: readonly string[],
+  opts: { limit?: number; targetWindows?: ReadonlyArray<{ start: string; end: string }> } = {},
+): Promise<FactCandidate[]> {
+  const cleanPhrases = [...new Set(phrases.map(p => p.trim()).filter(p => p.length >= 2))].slice(0, 4);
+  if (!cleanPhrases.length) return [];
+  const limit = opts.limit ?? MAX_MENTIONED_ENTITY_DATED_FACTS;
+  const windows = opts.targetWindows?.length ? [...opts.targetWindows] : null;
+  const active = poolPredicate(scope, undefined);
+  const ended = poolPredicate(scope, { includeExpired: true });
+  const doc = factsFtsDocument('f');
+  const lang = getFtsLanguage();
+  const build = (pred: { where: string; params: unknown[] }, extra: string, useFts: boolean) => {
+    const params: unknown[] = [...pred.params, sourceId, [...excludeSlugs]];
+    let nextParam = pred.params.length + 3;
+    const phraseClauses: string[] = [];
+    for (const phrase of cleanPhrases) {
+      const likeParam = nextParam++;
+      const likeWords = phrase.split(/[\s_-]+/).filter(Boolean).map(escapeLikePattern);
+      params.push(`%${likeWords.join('%')}%`);
+      if (useFts) {
+        const ftsParam = nextParam++;
+        params.push(phrase);
+        phraseClauses.push(`((NULLIF(plainto_tsquery('${lang}'::regconfig, $${ftsParam})::text, '') IS NULL OR ${doc} @@ plainto_tsquery('${lang}'::regconfig, $${ftsParam})) AND f.fact ILIKE $${likeParam} ESCAPE '\\')`);
+      } else {
+        phraseClauses.push(`f.fact ILIKE $${likeParam} ESCAPE '\\'`);
+      }
+    }
+    const baseWhere = `${pred.where}${extra} AND COALESCE(f.dim_status, 'active') = 'active'
+         AND f.source_id = $${pred.params.length + 1}
+         AND (f.entity_slug IS NULL OR NOT (f.entity_slug = ANY($${pred.params.length + 2}::text[])))
+         AND f.valid_from IS NOT NULL
+         AND (${phraseClauses.join(' OR ')})`;
+    if (!windows) {
+      params.push(limit);
+      return {
+        sql: `SELECT ${COLS} FROM facts f WHERE ${baseWhere} ORDER BY f.valid_from DESC, f.id DESC LIMIT $${nextParam}`,
+        params,
+      };
+    }
+    const wStartsParam = nextParam++;
+    const wEndsParam = nextParam++;
+    params.push(
+      windows.map(w => `${w.start}T00:00:00Z`),
+      windows.map(w => `${addDays(w.end, 1)}T00:00:00Z`),
+    );
+    params.push(limit);
+    const limParam = `$${nextParam}`;
+    return {
+      sql: `WITH w(idx, s, e) AS (
+         SELECT idx, s, e FROM unnest($${wStartsParam}::timestamptz[], $${wEndsParam}::timestamptz[]) WITH ORDINALITY AS t(s, e, idx)
+       ), matched AS (
+         SELECT ${COLS},
+           COALESCE((SELECT MAX(CASE WHEN f.valid_from >= w.s AND f.valid_from < w.e THEN 2 WHEN f.valid_from < w.s AND (f.valid_until IS NULL OR f.valid_until > w.s) THEN 1 ELSE 0 END) FROM w), 0) AS _wtier,
+           COALESCE(
+             (SELECT MIN(w.idx) FROM w WHERE f.valid_from >= w.s AND f.valid_from < w.e),
+             (SELECT MIN(w.idx) FROM w WHERE f.valid_from < w.s AND (f.valid_until IS NULL OR f.valid_until > w.s)),
+             0
+           ) AS _widx
+         FROM facts f
+         WHERE ${baseWhere}
+       ), ranked AS (
+         SELECT f.*,
+           ROW_NUMBER() OVER (PARTITION BY f._widx ORDER BY f._wtier DESC, f.valid_from DESC, f.id DESC) AS _wrank
+         FROM matched f
+       )
+       SELECT ${COLS} FROM ranked f
+       ORDER BY (CASE WHEN f._wtier > 0 THEN 1 ELSE 0 END) DESC,
+         CASE WHEN f._wtier > 0 THEN f._wrank ELSE 0 END ASC,
+         f._wtier DESC, f.valid_from DESC, f.id DESC
+       LIMIT ${limParam}`,
+      params,
+    };
+  };
+  const a = build(active, '', true);
+  const e = build(ended, ` AND ${ENDED_FACT_SQL} AND NOT (f.dimension IS NOT NULL AND ${CONVERSATION_SLOT_SQL} AND (f.expired_at IS NOT NULL OR f.superseded_by IS NOT NULL))`, false);
+  const runBranch = (q: { sql: string; params: unknown[] }) => engine.executeRaw<FactCandidate>(q.sql, q.params);
+  const [activeRows, endedRows] = await Promise.all([runBranch(a), runBranch(e)]);
+  const byId = new Map<number, FactCandidate>();
+  for (const r of activeRows) {
+    const id = Number(r.id);
+    if (!byId.has(id)) byId.set(id, { ...r, id, entity: true, is_ended: false });
+  }
+  for (const r of endedRows) {
+    const id = Number(r.id);
+    if (!byId.has(id)) byId.set(id, { ...r, id, entity: true, is_ended: true });
+  }
+  return [...byId.values()].sort((x, y) => factRecency(y) - factRecency(x) || y.id - x.id);
+}
+
 /** Maximum dated facts read per branch for one entity in the general temporal-history arm. */
 export const MAX_ENTITY_DATED_FACTS = 200;
 
@@ -505,9 +663,13 @@ export async function readEntityDatedFacts(
   const runBranch = (q: { sql: string; params: unknown[] }) => engine.executeRaw<FactCandidate>(q.sql, q.params);
   const [activeRows, endedRows] = await Promise.all([runBranch(a), runBranch(e)]);
   const byId = new Map<number, FactCandidate>();
-  for (const r of [...activeRows, ...endedRows]) {
+  for (const r of activeRows) {
+    const id = Number(r.id);
+    if (!byId.has(id)) byId.set(id, { ...r, id, entity: true, is_ended: false });
+  }
+  for (const r of endedRows) {
     const id = Number(r.id);
-    if (!byId.has(id)) byId.set(id, { ...r, id, entity: true });
+    if (!byId.has(id)) byId.set(id, { ...r, id, entity: true, is_ended: true });
   }
   return [...byId.values()].sort((x, y) => factRecency(y) - factRecency(x) || y.id - x.id);
 }
```

### master bounded slot/cue performance contract
`git diff f7922a38a14b4dffc3c6700f0daf8b724eca1fef^ f7922a38a14b4dffc3c6700f0daf8b724eca1fef -- src/core/search/fact-relevance.ts`
```diff
diff --git a/src/core/search/fact-relevance.ts b/src/core/search/fact-relevance.ts
index ea73e70f1c..ac7b88e235 100644
--- a/src/core/search/fact-relevance.ts
+++ b/src/core/search/fact-relevance.ts
@@ -401,27 +401,42 @@ export async function readSlotRows(
   opts?: { includeScoped?: boolean },
 ): Promise<Array<SlotRow & Omit<FactCandidate, 'entity'>>> {
   if (!slots.length) return [];
+  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
+  const scopedSlots = slots.filter(s => allowedSources.has(s.source_id));
+  if (!scopedSlots.length) return [];
   const { where, params } = poolPredicate(scope, { includeExpired: true });
   const n = params.length;
-  const includeScoped = opts?.includeScoped === true && slots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
+  const includeScoped = opts?.includeScoped === true && scopedSlots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
+  const uniqSources = [...new Set(scopedSlots.map(s => s.source_id))];
+  const uniqSlugs = [...new Set(scopedSlots.map(s => s.entity_slug))];
+  const uniqDims = [...new Set(scopedSlots.map(s => s.dimension))];
   const matchSql = includeScoped
     ? `EXISTS (
          SELECT 1 FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]) AS s(source_id, entity_slug, dimension)
          WHERE f.source_id = s.source_id AND f.entity_slug = s.entity_slug
-           AND (f.dimension = s.dimension OR (s.dimension = ANY($${n + 4}::text[]) AND f.dimension LIKE s.dimension || ':%'))
+           AND (f.dimension = s.dimension OR (s.dimension = ANY($${n + 6}::text[]) AND f.dimension LIKE s.dimension || ':%'))
        )`
-    : `(f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]))`;
+    : `f.dimension = ANY($${n + 6}::text[])
+         AND (f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]))`;
   const args = [
     ...params,
-    slots.map(s => s.source_id),
-    slots.map(s => s.entity_slug),
-    slots.map(s => s.dimension),
-    ...(includeScoped ? [[...SCOPED_SLOT_BASES]] : []),
+    scopedSlots.map(s => s.source_id),
+    scopedSlots.map(s => s.entity_slug),
+    scopedSlots.map(s => s.dimension),
+    uniqSources,
+    uniqSlugs,
+    includeScoped ? [...SCOPED_SLOT_BASES] : uniqDims,
   ];
   const rows = await engine.executeRaw<SlotRow & Omit<FactCandidate, 'entity'>>(
-    `SELECT ${COLS} FROM facts f
-     WHERE ${where} AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL AND COALESCE(f.dim_status, 'active') = 'active' AND ${CONVERSATION_SLOT_SQL}
-       AND ${matchSql}
+    `WITH cand AS MATERIALIZED (
+       SELECT f.* FROM facts f
+       WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
+         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL
+         AND COALESCE(f.dim_status, 'active') = 'active' AND ${CONVERSATION_SLOT_SQL} AND f.source != ALL($2::text[])
+         AND ${matchSql}
+     )
+     SELECT ${COLS} FROM cand f
+     WHERE ${where}
      ORDER BY f.valid_from, f.id`,
     args);
   return rows.map(r => ({ ...r, id: Number(r.id) }));
@@ -445,11 +460,15 @@ export async function readUnslottedTransitionRows(
   opts: { minValidFrom?: Date | string | null; limit?: number } = {},
 ): Promise<UnslottedTransitionRow[]> {
   if (!entities.length) return [];
-  const dedup = [...new Map(entities.map(e => [`${e.source_id}\u0000${e.entity_slug}`, e])).values()];
+  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
+  const dedup = [...new Map(entities.filter(e => allowedSources.has(e.source_id)).map(e => [`${e.source_id}\u0000${e.entity_slug}`, e])).values()];
+  if (!dedup.length) return [];
   const { where, params } = poolPredicate(scope, { includeExpired: true });
-  const sqlParams: unknown[] = [...params, dedup.map(e => e.source_id), dedup.map(e => e.entity_slug), UNSLOTTED_TRANSITION_SQL_RE];
+  const uniqSources = [...new Set(dedup.map(e => e.source_id))];
+  const uniqSlugs = [...new Set(dedup.map(e => e.entity_slug))];
+  const sqlParams: unknown[] = [...params, dedup.map(e => e.source_id), dedup.map(e => e.entity_slug), uniqSources, uniqSlugs, UNSLOTTED_TRANSITION_SQL_RE];
   const n = params.length;
-  const cueParam = n + 3;
+  const cueParam = n + 5;
   let floorSql = '';
   if (opts.minValidFrom != null) {
     const d = opts.minValidFrom instanceof Date ? opts.minValidFrom : new Date(opts.minValidFrom);
@@ -461,16 +480,20 @@ export async function readUnslottedTransitionRows(
   const limit = Math.max(1, Math.min(opts.limit ?? MAX_UNSLOTTED_TRANSITION_ROWS, 500));
   sqlParams.push(limit);
   const rows = await engine.executeRaw<UnslottedTransitionRow>(
-    `WITH ranked AS (
-       SELECT f.id, f.source_id, f.entity_slug, f.valid_from, f.source_markdown_slug, f.fact, f.attributed_to, f.kind,
-              ROW_NUMBER() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY f.valid_from DESC, f.id DESC) AS _rn
-       FROM facts f
-       WHERE ${where} AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.valid_until IS NULL AND f.dimension IS NULL AND f.valid_from IS NOT NULL
-         AND COALESCE(f.dim_status, 'active') = 'active' AND ${CONVERSATION_SLOT_SQL}
+    `WITH cand AS MATERIALIZED (
+       SELECT f.* FROM facts f
+       WHERE f.source_id = ANY($${n + 3}::text[]) AND f.entity_slug = ANY($${n + 4}::text[])
+         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.valid_until IS NULL AND f.dimension IS NULL AND f.valid_from IS NOT NULL
+         AND COALESCE(f.dim_status, 'active') = 'active' AND ${CONVERSATION_SLOT_SQL} AND f.source != ALL($2::text[])
          AND (f.attributed_to IS NULL OR f.attributed_to <> 'assistant')
          AND (f.kind IS NULL OR f.kind IN ('fact', 'event'))
-         AND f.fact ~* $${cueParam}
          AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($${n + 1}::text[], $${n + 2}::text[]))${floorSql}
+         AND f.fact ~* $${cueParam}
+     ), ranked AS (
+       SELECT f.id, f.source_id, f.entity_slug, f.valid_from, f.source_markdown_slug, f.fact, f.attributed_to, f.kind,
+              ROW_NUMBER() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY f.valid_from DESC, f.id DESC) AS _rn
+       FROM cand f
+       WHERE ${where}
      )
      SELECT id, source_id, entity_slug, valid_from, source_markdown_slug, fact, attributed_to, kind
      FROM ranked WHERE _rn <= $${sqlParams.length}
@@ -710,15 +733,26 @@ export async function laterRetractions(engine: BrainEngine, scope: FactPoolScope
   const out = new Map<number, FactCandidate[]>();
   const keyed = facts.filter((f): f is FactCandidate & { valid_from: Date | string } => !!f.entity_slug && f.valid_from != null);
   if (!keyed.length) return out;
-  const pairs = [...new Map(keyed.map(f => [`${f.source_id}\u0000${f.entity_slug}`, f])).values()];
+  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
+  const pairs = [...new Map(keyed.filter(f => allowedSources.has(f.source_id)).map(f => [`${f.source_id}\u0000${f.entity_slug}`, f])).values()];
+  if (!pairs.length) return out;
   const { where, params } = poolPredicate(scope, undefined);
   const n = params.length;
+  const uniqSources = [...new Set(pairs.map(f => f.source_id))];
+  const uniqSlugs = [...new Set(pairs.map(f => f.entity_slug!))];
   const cues = await engine.executeRaw<FactCandidate>(
-    `SELECT ${COLS} FROM (SELECT f.*, row_number() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC) AS call_off_rank
-       FROM facts f WHERE ${where} AND f.valid_from IS NOT NULL AND f.fact ~* $${n + 1}
-         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($${n + 2}::text[], $${n + 3}::text[]))) f
-     WHERE f.call_off_rank <= $${n + 4}`,
-    [...params, CALL_OFF_SQL, pairs.map(f => f.source_id), pairs.map(f => f.entity_slug), CALL_OFF_DEPTH]);
+    `WITH cand AS MATERIALIZED (
+       SELECT f.* FROM facts f
+       WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
+         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
+         AND f.source != ALL($2::text[]) AND f.valid_from IS NOT NULL
+         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($${n + 2}::text[], $${n + 3}::text[]))
+         AND f.fact ~* $${n + 1}
+     )
+     SELECT ${COLS} FROM (SELECT f.*, row_number() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC) AS call_off_rank
+       FROM cand f WHERE ${where}) f
+     WHERE f.call_off_rank <= $${n + 6}`,
+    [...params, CALL_OFF_SQL, pairs.map(f => f.source_id), pairs.map(f => f.entity_slug), uniqSources, uniqSlugs, CALL_OFF_DEPTH]);
   const time = (v: Date | string | null) => (v == null ? Number.NaN : new Date(v).getTime());
   const calledOff = (text: string) => [...text.matchAll(CALL_OFF_WORDS)].some(m => !NEGATED.test(text.slice(0, m.index)));
   const terms = (slug: string, text: string) => {
```

### master relink scope contract
`git diff 36fdbb028fb6772a4dec8ebb2224c136007f6cd6^ 36fdbb028fb6772a4dec8ebb2224c136007f6cd6 -- src/core/facts/conversation-relink-carry.ts`
```diff
diff --git a/src/core/facts/conversation-relink-carry.ts b/src/core/facts/conversation-relink-carry.ts
index 83bf2a163a..e29f36eefc 100644
--- a/src/core/facts/conversation-relink-carry.ts
+++ b/src/core/facts/conversation-relink-carry.ts
@@ -15,8 +15,8 @@
  * found no proof of its subject, and an earlier link must not restore one.
  */
 import type { BrainEngine } from '../engine.ts';
-import { appendContextNote } from './subject-infer.ts';
-import { OWNER_MOVE_NOTE, OWNER_RELINK_NOTE, SPEAKER_UNKNOWN_NOTE } from './conversation-owner-guard.ts';
+import { appendContextNote, CONTEXT_NOTE_SEPARATOR } from './subject-infer.ts';
+import { OWNER_FALLBACK_NOTE, OWNER_MOVE_NOTE, OWNER_RELINK_NOTE, SPEAKER_UNKNOWN_NOTE } from './conversation-owner-guard.ts';
 
 /** The context note `gbrain people promote` puts on each row it links, followed by the candidate id (#9906). */
 export const PROMOTE_NOTE = 'entity promoted from candidate';
@@ -29,24 +29,88 @@ export const RELINKED_DERIVED_ROW = `f.entity_slug IS NOT NULL AND (COALESCE(f.c
 const NOTE = /entity relinked from ([a-z]+)/;
 const PROMOTED = new RegExp(`${PROMOTE_NOTE} [0-9a-f]+`);
 
-/** `rows` with the entity a cleared relinked row of page `slug` carried for the same claim, when that entity page is still live. */
-export async function inheritRelinkedEntities<T extends { fact: string; entity_slug?: string | null; context?: string | null }>(
-  db: BrainEngine, sourceId: string, slug: string, rows: T[]): Promise<T[]> {
-  if (!rows.some(row => !row.entity_slug)) return rows;
+function stripOwnerFallbackNote(context: string | null | undefined): string | null {
+  if (!context) return null;
+  const parts = context.split(CONTEXT_NOTE_SEPARATOR).filter(part => part.trim() !== OWNER_FALLBACK_NOTE);
+  return parts.length ? parts.join(CONTEXT_NOTE_SEPARATOR) : null;
+}
+
+const WINDOW_KEY_SQL = `(f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha')`;
+
+/**
+ * Which active rows of the page are being retired by the enclosing publication (and may therefore transfer their free
+ * relink onto replacement rows). Retained active rows never transfer relinks to newly appended windows, while newer
+ * retained active non-relinked rows still veto stale older expired relinks when no active row is being retired.
+ */
+export type RelinkCarryActiveScope =
+  | { kind: 'none' }
+  | { kind: 'all' }
+  | { kind: 'windows'; replace: readonly string[]; live: readonly string[] | null };
+
+const isRelinkCandidate = (row: { entity_slug?: string | null; context?: string | null }): boolean =>
+  !row.context?.includes(SPEAKER_UNKNOWN_NOTE)
+  && (!row.entity_slug || !!row.context?.includes(OWNER_FALLBACK_NOTE));
+
+/**
+ * `rows` with the entity a prior relinked/promoted row of page `slug` carried for the same claim, when that entity
+ * page is still live. Covers null-entity rows and `OWNER_FALLBACK_NOTE` rows so a prior free relink or promote wins
+ * over owner fallback inside the locked publication transaction (and before duplicate detection).
+ */
+export async function inheritRelinkedEntities<T extends { fact: string; entity_slug?: string | null; context?: string | null; dimension?: string | null; value?: string | null }>(
+  db: BrainEngine, sourceId: string, slug: string, rows: T[], opts: { activeScope?: RelinkCarryActiveScope } = {}): Promise<T[]> {
+  const candidates = [...new Set(rows.filter(isRelinkCandidate).map(row => row.fact))];
+  if (!candidates.length) return rows;
   // #10443: expired rows are kept as history, so only each claim's newest prior row decides; an older relink never overrides a later entity.
+  const params: unknown[] = [sourceId, slug, candidates];
+  let expiryFilter = ' AND f.expired_at IS NOT NULL';
+  let retiringActiveSql = 'FALSE';
+  let carryEligibleSql = 'TRUE';
+  if (opts.activeScope) {
+    expiryFilter = '';
+    if (opts.activeScope.kind === 'all') {
+      retiringActiveSql = 'f.expired_at IS NULL';
+      carryEligibleSql = 'TRUE';
+    } else if (opts.activeScope.kind === 'none') {
+      retiringActiveSql = 'FALSE';
+      carryEligibleSql = 'f.expired_at IS NOT NULL';
+    } else {
+      const activeParts: string[] = [];
+      if (opts.activeScope.replace.length > 0) {
+        params.push([...opts.activeScope.replace]);
+        activeParts.push(`(f.source_window IS NOT NULL AND ${WINDOW_KEY_SQL} = ANY($${params.length}::text[]))`);
+      }
+      if (opts.activeScope.live !== null) {
+        params.push([...opts.activeScope.live]);
+        activeParts.push(`(f.source_window IS NULL OR NOT (${WINDOW_KEY_SQL} = ANY($${params.length}::text[])))`);
+      }
+      retiringActiveSql = activeParts.length > 0
+        ? `(f.expired_at IS NULL AND (${activeParts.join(' OR ')}))`
+        : 'FALSE';
+      carryEligibleSql = `(f.expired_at IS NOT NULL OR ${retiringActiveSql})`;
+    }
+  }
   const prior = await db.executeRaw<{ fact: string; entity_slug: string; context: string; carried: boolean }>(
-    `SELECT f.fact, f.entity_slug, f.context, (${RELINKED_DERIVED_ROW}
+    `SELECT f.fact, f.entity_slug, f.context, (${carryEligibleSql} AND ${RELINKED_DERIVED_ROW}
         AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)) AS carried
       FROM facts f
-      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.source LIKE 'cli:extract-conversation-facts%' AND f.expired_at IS NOT NULL
-      ORDER BY f.id DESC`, [sourceId, slug]);
+      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.fact = ANY($3::text[])
+        AND f.source LIKE 'cli:extract-conversation-facts%'${expiryFilter}
+      ORDER BY (CASE WHEN ${retiringActiveSql} THEN 0 ELSE 1 END), f.id DESC`, params);
   if (!prior.length) return rows;
   const byClaim = new Map<string, { entity_slug: string; context: string; carried: boolean }>();
   for (const p of prior) if (!byClaim.has(p.fact)) byClaim.set(p.fact, p);
   return rows.map(row => {
-    const p = row.entity_slug || row.context?.includes(SPEAKER_UNKNOWN_NOTE) ? undefined : byClaim.get(row.fact);
+    if (!isRelinkCandidate(row)) return row;
+    const p = byClaim.get(row.fact);
     if (!p?.carried) return row;
     const note = PROMOTED.exec(p.context)?.[0] ?? `entity relinked from ${NOTE.exec(p.context)?.[1] ?? 'mention'}`;
-    return { ...row, entity_slug: p.entity_slug, context: appendContextNote(row.context ?? null, note) };
+    const baseContext = row.context?.includes(OWNER_FALLBACK_NOTE) ? stripOwnerFallbackNote(row.context) : (row.context ?? null);
+    const entityChanged = !!row.entity_slug && row.entity_slug !== p.entity_slug;
+    return {
+      ...row,
+      entity_slug: p.entity_slug,
+      context: appendContextNote(baseContext, note),
+      ...(entityChanged && (row.dimension !== undefined || row.value !== undefined) ? { dimension: null, value: null } : {}),
+    };
   });
 }
```

### cut relink active-scope port
`git diff d73fd8f7d8571f602413ed9e76783c0d94a19833^1 d73fd8f7d8571f602413ed9e76783c0d94a19833 -- src/core/engine-sql/facts-conversation.ts src/core/facts/conversation-relink-carry.ts`
```diff
diff --git a/src/core/engine-sql/facts-conversation.ts b/src/core/engine-sql/facts-conversation.ts
index fe10fcbe98..9b38d21db2 100644
--- a/src/core/engine-sql/facts-conversation.ts
+++ b/src/core/engine-sql/facts-conversation.ts
@@ -358,17 +358,56 @@ export async function lockPageById(raw: EngineRawRead, pageId: number): Promise<
 
 export interface ClearedRelinkedFactRow { fact: string; entity_slug: string; context: string; carried: boolean }
 
+/** The active extractor rows a publication is retiring and may therefore carry forward. */
+export type ClearedRelinkedFactsScope =
+  | { kind: 'none' }
+  | { kind: 'all' }
+  | { kind: 'windows'; replace: readonly string[]; live: readonly string[] | null };
+
+export interface ClearedRelinkedFactsQuery {
+  facts: readonly string[];
+  activeScope?: ClearedRelinkedFactsScope;
+}
+
 /**
  * The page's expired conversation facts, newest first (#10443: expired rows are kept as history, so the caller takes each claim's
  * newest prior row). `carried` marks a row a relink had linked to a still-live entity page, whose entity a replacement inherits.
  */
-export async function listClearedRelinkedFacts(raw: EngineRawRead, sourceId: string, slug: string): Promise<ClearedRelinkedFactRow[]> {
-  const { text, params } = renderFragment(sqlFragment`SELECT f.fact, f.entity_slug, f.context, (${trustedSql(RELINKED_DERIVED_ROW)}
+export async function listClearedRelinkedFacts(raw: EngineRawRead, sourceId: string, slug: string,
+  query?: ClearedRelinkedFactsQuery): Promise<ClearedRelinkedFactRow[]> {
+  const params: unknown[] = [sourceId, slug];
+  const factsFilter = query?.facts.length ? (params.push([...query.facts]), ` AND f.fact = ANY($${params.length}::text[])`) : '';
+  let expiryFilter = ' AND f.expired_at IS NOT NULL';
+  let retiringActiveSql = 'FALSE';
+  let carryEligibleSql = 'TRUE';
+  const scope = query?.activeScope;
+  if (scope) {
+    expiryFilter = '';
+    if (scope.kind === 'all') {
+      retiringActiveSql = 'f.expired_at IS NULL';
+    } else if (scope.kind === 'none') {
+      carryEligibleSql = 'f.expired_at IS NOT NULL';
+    } else {
+      const activeParts: string[] = [];
+      if (scope.replace.length > 0) {
+        params.push([...scope.replace]);
+        activeParts.push(`(f.source_window IS NOT NULL AND ${WINDOW_KEY_SQL} = ANY($${params.length}::text[]))`);
+      }
+      if (scope.live !== null) {
+        params.push([...scope.live]);
+        activeParts.push(`(f.source_window IS NULL OR NOT (${WINDOW_KEY_SQL} = ANY($${params.length}::text[])))`);
+      }
+      retiringActiveSql = activeParts.length > 0 ? `(f.expired_at IS NULL AND (${activeParts.join(' OR ')}))` : 'FALSE';
+      carryEligibleSql = `(f.expired_at IS NOT NULL OR ${retiringActiveSql})`;
+    }
+  }
+  return raw<ClearedRelinkedFactRow>(
+    `SELECT f.fact, f.entity_slug, f.context, (${carryEligibleSql} AND ${RELINKED_DERIVED_ROW}
         AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)) AS carried
       FROM facts f
-      WHERE f.source_id = ${sourceId} AND f.source_markdown_slug = ${slug} AND f.source LIKE 'cli:extract-conversation-facts%' AND f.expired_at IS NOT NULL
-      ORDER BY f.id DESC`);
-  return raw<ClearedRelinkedFactRow>(text, params);
+      WHERE f.source_id = $1 AND f.source_markdown_slug = $2${factsFilter}
+        AND f.source LIKE 'cli:extract-conversation-facts%'${expiryFilter}
+      ORDER BY (CASE WHEN ${retiringActiveSql} THEN 0 ELSE 1 END), f.id DESC`, params);
 }
 
 // ---------------------------------------------------------------------------------------------------------------------
diff --git a/src/core/facts/conversation-relink-carry.ts b/src/core/facts/conversation-relink-carry.ts
index c9a0a2cd45..089e14de59 100644
--- a/src/core/facts/conversation-relink-carry.ts
+++ b/src/core/facts/conversation-relink-carry.ts
@@ -15,28 +15,61 @@
  * found no proof of its subject, and an earlier link must not restore one.
  */
 import type { BrainEngine } from '../engine.ts';
-import { appendContextNote } from './subject-infer.ts';
 import { PROMOTE_NOTE, RELINKED_DERIVED_ROW } from '../engine-sql/facts-conversation.ts';
-import { SPEAKER_UNKNOWN_NOTE } from './conversation-owner-guard.ts';
+import { appendContextNote, CONTEXT_NOTE_SEPARATOR } from './subject-infer.ts';
+import { OWNER_FALLBACK_NOTE, SPEAKER_UNKNOWN_NOTE } from './conversation-owner-guard.ts';
 
 /** The SQL predicate (on alias `f`) of a derived row the free conversation relink or a people promote linked (defined with the statements that read it, engine-sql/facts-conversation.ts). */
 export { RELINKED_DERIVED_ROW, PROMOTE_NOTE };
 const NOTE = /entity relinked from ([a-z]+)/;
 const PROMOTED = new RegExp(`${PROMOTE_NOTE} [0-9a-f]+`);
 
-/** `rows` with the entity a cleared relinked row of page `slug` carried for the same claim, when that entity page is still live. */
-export async function inheritRelinkedEntities<T extends { fact: string; entity_slug?: string | null; context?: string | null }>(
-  db: BrainEngine, sourceId: string, slug: string, rows: T[]): Promise<T[]> {
-  if (!rows.some(row => !row.entity_slug)) return rows;
+function stripOwnerFallbackNote(context: string | null | undefined): string | null {
+  if (!context) return null;
+  const parts = context.split(CONTEXT_NOTE_SEPARATOR).filter(part => part.trim() !== OWNER_FALLBACK_NOTE);
+  return parts.length ? parts.join(CONTEXT_NOTE_SEPARATOR) : null;
+}
+
+/**
+ * Which active rows of the page are being retired by the enclosing publication (and may therefore transfer their free
+ * relink onto replacement rows). Retained active rows never transfer relinks to newly appended windows, while newer
+ * retained active non-relinked rows still veto stale older expired relinks when no active row is being retired.
+ */
+export type RelinkCarryActiveScope =
+  | { kind: 'none' }
+  | { kind: 'all' }
+  | { kind: 'windows'; replace: readonly string[]; live: readonly string[] | null };
+
+const isRelinkCandidate = (row: { entity_slug?: string | null; context?: string | null }): boolean =>
+  !row.context?.includes(SPEAKER_UNKNOWN_NOTE)
+  && (!row.entity_slug || !!row.context?.includes(OWNER_FALLBACK_NOTE));
+
+/**
+ * `rows` with the entity a prior relinked/promoted row of page `slug` carried for the same claim, when that entity
+ * page is still live. Covers null-entity rows and `OWNER_FALLBACK_NOTE` rows so a prior free relink or promote wins
+ * over owner fallback inside the locked publication transaction (and before duplicate detection).
+ */
+export async function inheritRelinkedEntities<T extends { fact: string; entity_slug?: string | null; context?: string | null; dimension?: string | null; value?: string | null }>(
+  db: BrainEngine, sourceId: string, slug: string, rows: T[], opts: { activeScope?: RelinkCarryActiveScope } = {}): Promise<T[]> {
+  const candidates = [...new Set(rows.filter(isRelinkCandidate).map(row => row.fact))];
+  if (!candidates.length) return rows;
   // #10443: expired rows are kept as history, so only each claim's newest prior row decides; an older relink never overrides a later entity.
-  const prior = await db.listClearedRelinkedFacts(sourceId, slug);
+  const prior = await db.listClearedRelinkedFacts(sourceId, slug, { facts: candidates, activeScope: opts.activeScope });
   if (!prior.length) return rows;
   const byClaim = new Map<string, { entity_slug: string; context: string; carried: boolean }>();
   for (const p of prior) if (!byClaim.has(p.fact)) byClaim.set(p.fact, p);
   return rows.map(row => {
-    const p = row.entity_slug || row.context?.includes(SPEAKER_UNKNOWN_NOTE) ? undefined : byClaim.get(row.fact);
+    if (!isRelinkCandidate(row)) return row;
+    const p = byClaim.get(row.fact);
     if (!p?.carried) return row;
     const note = PROMOTED.exec(p.context)?.[0] ?? `entity relinked from ${NOTE.exec(p.context)?.[1] ?? 'mention'}`;
-    return { ...row, entity_slug: p.entity_slug, context: appendContextNote(row.context ?? null, note) };
+    const baseContext = row.context?.includes(OWNER_FALLBACK_NOTE) ? stripOwnerFallbackNote(row.context) : (row.context ?? null);
+    const entityChanged = !!row.entity_slug && row.entity_slug !== p.entity_slug;
+    return {
+      ...row,
+      entity_slug: p.entity_slug,
+      context: appendContextNote(baseContext, note),
+      ...(entityChanged && (row.dimension !== undefined || row.value !== undefined) ? { dimension: null, value: null } : {}),
+    };
   });
 }
```

### cut cron port
`git diff fc68ddd0d298b1bdd3de145e49ca3d38232d0f25^1 fc68ddd0d298b1bdd3de145e49ca3d38232d0f25 -- src/core/engine-sql/facts-conversation.ts`
```diff
diff --git a/src/core/engine-sql/facts-conversation.ts b/src/core/engine-sql/facts-conversation.ts
index fe10fcbe98..1e6af20e7c 100644
--- a/src/core/engine-sql/facts-conversation.ts
+++ b/src/core/engine-sql/facts-conversation.ts
@@ -11,6 +11,7 @@ import type { SourceWindow } from '../page-body/derivations.ts';
 import type { FactAttribution } from '../engine.ts';
 import type { FactVisibility } from '../facts/visibility.ts';
 import { AUDIT_ROW_SOURCES, NON_EXTRACTABLE_AUDIT_SOURCE, TERMINAL_AUDIT_SOURCE } from '../facts/audit-sources.ts';
+import { cronExcludedPageSql } from '../facts/conversation-noise-policy.ts';
 import { OWNER_MOVE_NOTE, OWNER_RELINK_NOTE } from '../facts/conversation-owner-guard.ts';
 import { retiredPageSql } from '../entities/resolve.ts';
 import { folderRestrictedSql } from '../search/private-visibility.ts';
@@ -94,13 +95,21 @@ export async function readPrincipalCounters(raw: EngineRawRead, key: string): Pr
   return counter ?? null;
 }
 
+export interface ConversationPagesToExtractOptions {
+  excludeCron?: boolean;
+  allowedCronJobs?: readonly string[];
+}
+
 /** Live pages of the given types in a source that a run would extract: all of them with `force`, else those with no active outcome row. */
-export async function countConversationPagesToExtract(raw: EngineRawRead, sourceId: string, pageTypes: string[], force: boolean): Promise<number> {
+export async function countConversationPagesToExtract(raw: EngineRawRead, sourceId: string, pageTypes: string[], force: boolean,
+  opts: ConversationPagesToExtractOptions = {}): Promise<number> {
+  const allowedCronJobs = opts.allowedCronJobs ? [...opts.allowedCronJobs] : [];
   const [row] = await raw<{ n: number | string }>(`SELECT count(*)::int AS n FROM pages p
     WHERE p.source_id=$1 AND p.deleted_at IS NULL AND p.type=ANY($2::text[])
+      AND ${cronExcludedPageSql('p', '$6', '$7')}
       AND ($3::boolean OR NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id=p.source_id AND f.source_markdown_slug=p.slug
         AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source IN ($4,$5) AND f.expired_at IS NULL))`,
-  [sourceId, pageTypes, force, TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE]);
+  [sourceId, pageTypes, force, TERMINAL_AUDIT_SOURCE, NON_EXTRACTABLE_AUDIT_SOURCE, opts.excludeCron === true, allowedCronJobs]);
   return Number(row?.n ?? 0);
 }
 
@@ -358,17 +367,56 @@ export async function lockPageById(raw: EngineRawRead, pageId: number): Promise<
 
 export interface ClearedRelinkedFactRow { fact: string; entity_slug: string; context: string; carried: boolean }
 
+/** The active extractor rows a publication is retiring and may therefore carry forward. */
+export type ClearedRelinkedFactsScope =
+  | { kind: 'none' }
+  | { kind: 'all' }
+  | { kind: 'windows'; replace: readonly string[]; live: readonly string[] | null };
+
+export interface ClearedRelinkedFactsQuery {
+  facts: readonly string[];
+  activeScope?: ClearedRelinkedFactsScope;
+}
+
 /**
  * The page's expired conversation facts, newest first (#10443: expired rows are kept as history, so the caller takes each claim's
  * newest prior row). `carried` marks a row a relink had linked to a still-live entity page, whose entity a replacement inherits.
  */
-export async function listClearedRelinkedFacts(raw: EngineRawRead, sourceId: string, slug: string): Promise<ClearedRelinkedFactRow[]> {
-  const { text, params } = renderFragment(sqlFragment`SELECT f.fact, f.entity_slug, f.context, (${trustedSql(RELINKED_DERIVED_ROW)}
+export async function listClearedRelinkedFacts(raw: EngineRawRead, sourceId: string, slug: string,
+  query?: ClearedRelinkedFactsQuery): Promise<ClearedRelinkedFactRow[]> {
+  const params: unknown[] = [sourceId, slug];
+  const factsFilter = query?.facts.length ? (params.push([...query.facts]), ` AND f.fact = ANY($${params.length}::text[])`) : '';
+  let expiryFilter = ' AND f.expired_at IS NOT NULL';
+  let retiringActiveSql = 'FALSE';
+  let carryEligibleSql = 'TRUE';
+  const scope = query?.activeScope;
+  if (scope) {
+    expiryFilter = '';
+    if (scope.kind === 'all') {
+      retiringActiveSql = 'f.expired_at IS NULL';
+    } else if (scope.kind === 'none') {
+      carryEligibleSql = 'f.expired_at IS NOT NULL';
+    } else {
+      const activeParts: string[] = [];
+      if (scope.replace.length > 0) {
+        params.push([...scope.replace]);
+        activeParts.push(`(f.source_window IS NOT NULL AND ${WINDOW_KEY_SQL} = ANY($${params.length}::text[]))`);
+      }
+      if (scope.live !== null) {
+        params.push([...scope.live]);
+        activeParts.push(`(f.source_window IS NULL OR NOT (${WINDOW_KEY_SQL} = ANY($${params.length}::text[])))`);
+      }
+      retiringActiveSql = activeParts.length > 0 ? `(f.expired_at IS NULL AND (${activeParts.join(' OR ')}))` : 'FALSE';
+      carryEligibleSql = `(f.expired_at IS NOT NULL OR ${retiringActiveSql})`;
+    }
+  }
+  return raw<ClearedRelinkedFactRow>(
+    `SELECT f.fact, f.entity_slug, f.context, (${carryEligibleSql} AND ${RELINKED_DERIVED_ROW}
         AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)) AS carried
       FROM facts f
-      WHERE f.source_id = ${sourceId} AND f.source_markdown_slug = ${slug} AND f.source LIKE 'cli:extract-conversation-facts%' AND f.expired_at IS NOT NULL
-      ORDER BY f.id DESC`);
-  return raw<ClearedRelinkedFactRow>(text, params);
+      WHERE f.source_id = $1 AND f.source_markdown_slug = $2${factsFilter}
+        AND f.source LIKE 'cli:extract-conversation-facts%'${expiryFilter}
+      ORDER BY (CASE WHEN ${retiringActiveSql} THEN 0 ELSE 1 END), f.id DESC`, params);
 }
 
 // ---------------------------------------------------------------------------------------------------------------------
```

### coverage original member extraction
`git diff a9c0908f74bc0290ca7cd7f01944bce6f4dd512a^ a9c0908f74bc0290ca7cd7f01944bce6f4dd512a -- src/core/engine-sql/belief.ts src/core/belief/coverage-report.ts`
```diff
diff --git a/src/core/belief/coverage-report.ts b/src/core/belief/coverage-report.ts
index ad41ff4758..933063181c 100644
--- a/src/core/belief/coverage-report.ts
+++ b/src/core/belief/coverage-report.ts
@@ -344,9 +344,7 @@ export async function fillCommitMarks(engine: BrainEngine, sourceId: string, opt
 
 /** Sources with any coverage event in their current incarnation. */
 export async function coveredSources(engine: BrainEngine): Promise<string[]> {
-  const rows = await engine.executeRaw<{ id: string }>(`SELECT s.id FROM sources s WHERE EXISTS (SELECT 1 FROM belief_events e
-    WHERE e.source_id = s.id AND e.subject_kind = 'coverage' AND e.subject_key = $1 AND e.source_incarnation = s.incarnation) ORDER BY 1`, [COVERAGE_KEY]);
-  return rows.map(r => r.id);
+  return engine.listCoveredSources(COVERAGE_KEY);
 }
 
 /** The cycle's extract phase: a sampled drift reconcile and commit-mark fill on each covered source (or the cycle's source); failures become details. */
diff --git a/src/core/engine-sql/belief.ts b/src/core/engine-sql/belief.ts
index 4889c4e034..adbaef8262 100644
--- a/src/core/engine-sql/belief.ts
+++ b/src/core/engine-sql/belief.ts
@@ -6,6 +6,7 @@
  * (state reads, event appends, commit marks) stays in `src/core/belief/`.
  */
 import { COVERAGE_KEY } from '../belief/keys.ts';
+import type { BrainEngine } from '../engine.ts';
 import type { LegacyUnscopedRead } from './brands.ts';
 import { sqlFragment, trustedSql } from './fragment.ts';
 import { managedModeRowsJson } from './persistence-state.ts';
@@ -42,3 +43,13 @@ export async function readLedgerSource(exec: LegacyUnscopedRead, sourceId: strin
     purgesPossible: row.purges === true,
     ...(opts.batch ? { managedRows: row.managed_rows as Array<{ enabled: unknown }>, planModePrev: String(row.plan_mode_prev) } : {}) };
 }
+
+/**
+ * The sources with a belief event about `subjectKey` (`COVERAGE_KEY` for coverage) in their current incarnation, by id.
+ * The statement `belief/coverage-report.ts` `coveredSources` sent through `executeRaw`.
+ */
+export async function listCoveredSources(tx: Pick<BrainEngine, 'executeRaw'>, subjectKey: string): Promise<string[]> {
+  const rows = await tx.executeRaw<{ id: string }>(`SELECT s.id FROM sources s WHERE EXISTS (SELECT 1 FROM belief_events e
+    WHERE e.source_id = s.id AND e.subject_kind = 'coverage' AND e.subject_key = $1 AND e.source_incarnation = s.incarnation) ORDER BY 1`, [subjectKey]);
+  return rows.map(r => r.id);
+}
```

### own takes pin introduced
`git diff 73c7d9012815ac9e38317418d658917f2fde89ca^ 73c7d9012815ac9e38317418d658917f2fde89ca -- test/extract-takes-sql-pin.test.ts`
```diff
diff --git a/test/extract-takes-sql-pin.test.ts b/test/extract-takes-sql-pin.test.ts
new file mode 100644
index 0000000000..ee589a4fd3
--- /dev/null
+++ b/test/extract-takes-sql-pin.test.ts
@@ -0,0 +1,121 @@
+/**
+ * The typed reads and the delete of `gbrain extract takes` (engine-sql/takes-reads.ts, engine-sql/trust-fence.ts
+ * `listGuardedTakeRows`, engine-sql/belief.ts `listCoveredSources`) send Postgres the statements cycle/extract-takes.ts,
+ * generations/adapters/take-rows.ts, trust/fence-guard.ts and belief/coverage-report.ts sent through `executeRaw` before
+ * they became typed members: the same text and the same bound values.
+ *
+ * Protects: the takes re-extract keeps its exact Postgres statements, including both forms of the fence-leaving read
+ * and both forms (with and without the open-contest clause) of the batch guard.
+ * Fails when a member's text or parameter order drifts from the statement its caller wrote by hand.
+ * No database: the engine runs on the recording fake.
+ */
+import { describe, expect, test } from 'bun:test';
+import { PostgresEngine } from '../src/core/postgres-engine.ts';
+import { OPEN_CONTEST_SQL, WRITER_RANK_SQL } from '../src/core/engine-sql/trust-fence.ts';
+import { trustRankSql } from '../src/core/trust/tier.ts';
+import { TAKE_PREIMAGE_SQL } from '../src/core/engine-sql/takes-reads.ts';
+import { makeFakeSql } from './helpers/fake-postgres-sql.ts';
+
+/** The (text, params) of every query statement `fn` sends. */
+async function sent(fn: (engine: PostgresEngine) => Promise<unknown>): Promise<Array<{ text: string; params: unknown[] }>> {
+  const fake = makeFakeSql(() => undefined);
+  const engine = new PostgresEngine();
+  (engine as unknown as { _sql: unknown })._sql = fake.sql;
+  await fn(engine);
+  return fake.trace.flatMap(s => (s.kind === 'query' ? [{ text: s.text, params: s.params }] : []));
+}
+
+async function same(old: (e: PostgresEngine) => Promise<unknown>, typed: (e: PostgresEngine) => Promise<unknown>) {
+  const before = await sent(old);
+  expect(before).toHaveLength(1);
+  expect(await sent(typed)).toEqual(before);
+}
+
+describe('the takes re-extract sends the hand-written Postgres statements', () => {
+  test('readLivePageIdBySlug (getPageIdForSlug)', () => same(
+    e => e.executeRaw(`SELECT id FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL LIMIT 1`, ['notes/a', 'default']),
+    e => e.readLivePageIdBySlug('notes/a', 'default')));
+
+  test('readPageTierRef (reconcileTier)', () => same(
+    e => e.executeRaw('SELECT source_id, slug, trust_tier FROM pages WHERE id = $1', [7]),
+    e => e.readPageTierRef(7)));
+
+  test('readPageTierRows (upsertProjectedTakes)', () => same(
+    e => e.executeRaw('SELECT id,source_id,slug,trust_tier FROM pages WHERE id=ANY($1::int[])', [[3, 4]]),
+    e => e.readPageTierRows([3, 4])));
+
+  test('pageHasFrontmatterKey (the FS quarantine check)', () => same(
+    e => e.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND frontmatter ? $2', [7, 'quarantine']),
+    e => e.pageHasFrontmatterKey(7, 'quarantine')));
+
+  test('listTakeIdsLeavingFence, removed (unheldTakes)', () => same(
+    e => e.executeRaw(`SELECT id FROM takes WHERE page_id = $1 AND ${'NOT (row_num = ANY($2::integer[]))'}`, [7, [1, 3]]),
+    e => e.listTakeIdsLeavingFence(7, { change: 'removed', rowNums: [1, 3] })));
+
+  test('listTakeIdsLeavingFence, replaced (unheldTakes)', () => {
+    const rows = [{ row_num: 1, claim: 'one' }, { row_num: 2, claim: 'two' }];
+    return same(
+      e => e.executeRaw(`SELECT id FROM takes WHERE page_id = $1 AND ${`NOT EXISTS (
+        SELECT 1 FROM jsonb_to_recordset($2::text::jsonb) AS f(row_num int, claim text) WHERE f.row_num = takes.row_num AND f.claim = takes.claim)`}`,
+      [7, JSON.stringify(rows)]),
+      e => e.listTakeIdsLeavingFence(7, { change: 'replaced', rows }));
+  });
+
+  test('listTakePreimages (takePreimages)', () => {
+    const incoming = [{ row_num: 2, claim: 'two', kind: 'take', holder: 'h' }];
+    return same(
+      e => e.executeRaw(`SELECT ${TAKE_PREIMAGE_SQL} AS preimage, k.id = ANY($2::bigint[]) AS gone FROM takes k
+      LEFT JOIN jsonb_to_recordset($3::text::jsonb) AS n(row_num integer, claim text, kind text, holder text) ON n.row_num = k.row_num
+     WHERE k.page_id = $1 AND (k.id = ANY($2::bigint[]) OR (n.row_num IS NOT NULL AND (k.claim, k.kind, k.holder) IS DISTINCT FROM (n.claim, n.kind, n.holder)))
+     ORDER BY k.row_num`, [7, [11, 12], JSON.stringify(incoming)]),
+      e => e.listTakePreimages(7, [11, 12], incoming));
+  });
+
+  test('TAKE_PREIMAGE_SQL keeps every take column but its vector and write attribution', () => {
+    expect(TAKE_PREIMAGE_SQL).toBe(`jsonb_build_object('id', k.id, 'page_id', k.page_id, 'row_num', k.row_num, 'claim', k.claim, 'kind', k.kind, 'holder', k.holder,
+  'weight', k.weight, 'since_date', k.since_date, 'until_date', k.until_date, 'source', k.source, 'superseded_by', k.superseded_by, 'active', k.active,
+  'resolved_at', k.resolved_at, 'resolved_outcome', k.resolved_outcome, 'resolved_value', k.resolved_value, 'resolved_unit', k.resolved_unit,
+  'resolved_source', k.resolved_source, 'resolved_by', k.resolved_by, 'resolved_quality', k.resolved_quality)`);
+  });
+
+  test('deleteTakesByIds (the prune delete); an empty list sends nothing', async () => {
+    await same(
+      e => e.executeRaw('DELETE FROM takes WHERE id = ANY($1::bigint[])', [[11, 12]]),
+      e => e.deleteTakesByIds([11, 12]));
+    expect(await sent(e => e.deleteTakesByIds([]))).toEqual([]);
+  });
+
+  test('findTakeId (the take-id read of upsertProjectedTakes)', () => same(
+    e => e.executeRaw('SELECT id FROM takes WHERE page_id=$1 AND row_num=$2', [7, 2]),
+    e => e.findTakeId(7, 2)));
+
+  // Main join (da99c637a7): main's member sorted `ORDER BY 1`; the cli-members line's copy of this read
+  // (engine-sql/doctor-acc.ts listBeliefCoveredSources at de72811022) sorted `ORDER BY s.id COLLATE "C"`. The join kept
+  // main's member and re-applied this line's byte order, so the hand-written statement carries it too.
+  test('listCoveredSources (coveredSources)', () => same(
+    e => e.executeRaw(`SELECT s.id FROM sources s WHERE EXISTS (SELECT 1 FROM belief_events e
+    WHERE e.source_id = s.id AND e.subject_kind = 'coverage' AND e.subject_key = $1 AND e.source_incarnation = s.incarnation) ORDER BY s.id COLLATE "C"`, ['["coverage"]']),
+    e => e.listCoveredSources('["coverage"]')));
+
+  for (const pending of [false, true]) {
+    test(`listGuardedTakeRows (guardTakeRows), ${pending ? 'with' : 'without'} the open-contest clause; an empty batch sends nothing`, async () => {
+      const incoming = [{ page_id: 3, row_num: 1, claim: 'one', kind: 'take', holder: 'h', active: true }];
+      const gone = [{ page_id: 4, row_num: 2 }];
+      await same(
+        e => e.executeRaw(`SELECT x.id, x.page_id, x.row_num, x.trust_tier,
+      CASE WHEN n.row_num IS NULL THEN 'removed' WHEN (x.claim, x.kind, x.holder) IS DISTINCT FROM (n.claim, n.kind, n.holder) THEN 'replaced'
+        ELSE 'deactivated' END AS change
+    FROM takes x
+    LEFT JOIN jsonb_to_recordset($1::text::jsonb) AS n(page_id integer, row_num integer, claim text, kind text, holder text, active boolean)
+      ON n.page_id = x.page_id AND n.row_num = x.row_num
+    LEFT JOIN jsonb_to_recordset($2::text::jsonb) AS g(page_id integer, row_num integer) ON g.page_id = x.page_id AND g.row_num = x.row_num
+    WHERE x.page_id = ANY($3::integer[]) AND (${trustRankSql('x.trust_tier')} > ${WRITER_RANK_SQL}${pending ? ` OR ${OPEN_CONTEST_SQL('takes')}` : ''})
+      AND (g.row_num IS NOT NULL OR (n.row_num IS NOT NULL
+        AND ((x.claim, x.kind, x.holder) IS DISTINCT FROM (n.claim, n.kind, n.holder) OR (x.active AND NOT n.active))))
+    ORDER BY x.page_id, x.row_num FOR UPDATE OF x`,
+        [JSON.stringify(incoming), JSON.stringify(gone), [...new Set([...incoming, ...gone].map(r => r.page_id))]]),
+        e => e.listGuardedTakeRows({ incoming, gone, pending }));
+      expect(await sent(e => e.listGuardedTakeRows({ incoming: [], gone: [], pending }))).toEqual([]);
+    });
+  }
+});
```

### master vs cut original recall caller
`git diff 72d115ef232ad86ee825659ed41d651aaa8a0645 b545282377dbd48bb3f55aa33d365bc1ea3e485e -- src/core/search/fact-relevance.ts`
```diff
diff --git a/src/core/search/fact-relevance.ts b/src/core/search/fact-relevance.ts
index ac7b88e235..9d92c0d992 100644
--- a/src/core/search/fact-relevance.ts
+++ b/src/core/search/fact-relevance.ts
@@ -29,25 +29,20 @@
  * and each caller picks its policy.
  */
 import type { BrainEngine } from '../engine.ts';
-import type { TrustTier } from '../trust/tier.ts';
-import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
+import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
+import { factsFtsDocument, getFtsLanguage } from '../fts-language.ts';
+import { escapeLikePattern } from '../cjk.ts';
 import { CONVERSATION_SLOT_SQL } from '../chronicle/ontology.ts';
 import { addDays } from '../temporal-grammar.ts';
 import { PAGE_EXTRACTION_SOURCE_LIST, contextHeadSql } from '../facts/gone-page-facts.ts';
-import { factsFtsDocument, getFtsLanguage } from '../fts-language.ts';
+import { withdrawalCoversFactSql } from '../access/member-facts.ts';
+import { renderFragment } from '../engine-sql/fragment.ts';
 import { getEmbeddingModel } from '../ai/gateway.ts';
-import { privateProvenanceFilterUnderPolicy } from './private-visibility.ts';
-import { factVisibilitySql, withdrawalCoversFactSql } from '../access/member-facts.ts';
-import { quarantinedProvenanceFilterFragment } from '../quarantine.ts';
 import { namedEntity } from './entity-anchor.ts';
-import { projectionEligibleSql } from '../eligibility/sql.ts';
-import { escapeLikePattern } from '../cjk.ts';
-import { supportsHnswIterativeScan } from '../vector-index.ts';
-import { VECTOR_EXTENSION_VERSION_SQL } from './vector-statement.ts';
-import { withVectorSettings } from './vector-settings.ts';
+import { poolWhere, type FactPoolScope, type FactPoolFilters, type RelevanceVector } from '../engine-sql/facts-trust.ts';
 import type { HnswIterativeScanMode } from './hnsw-iterative-scan.ts';
 import { RETRACTION } from './retraction-cues.ts';
-import { SCOPED_SLOT_BASES, type SlotRow, type UnslottedTransitionRow } from '../facts/slots.ts';
+import type { SlotRow, UnslottedTransitionRow } from '../facts/slots.ts';
 
 const STOPWORDS = new Set(['the', 'and', 'for', 'who', 'what', 'when', 'where', 'which', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'our', 'your', 'their',
   'now', 'current', 'currently', 'should', 'does', 'did', 'has', 'have', 'how', 'any', 'all', 'about', 'into', 'its', 'next', 'use', 'uses', 'tell']);
@@ -105,29 +100,7 @@ export const FACTS_ARM_COSINE_MIN = 0.6;
  */
 export const FACT_ADMISSION_FLOOR_EVIDENCE: Readonly<Record<string, string>> = {};
 
-export interface FactPoolScope {
-  sourceId?: string; sourceIds?: string[];
-  /** World-only facts: worldOnlyFacts(remote) for the caller (private facts only for the local CLI and the brain owner). */
-  worldOnly: boolean;
-  /** #5575 read floor and activation control, applied in the pool SQL like every retrieval arm. */
-  minTrust?: TrustTier; suppressFlagged?: boolean;
-  /** Hide facts whose provenance page is private (resolveExcludePrivatePages for the caller). */
-  excludePrivate: boolean;
-}
-
-/** recall's fact filters, applied inside every arm before its LIMIT. */
-export interface FactPoolFilters {
-  /** (source_id, entity_slug) pairs the entity resolved to, one per source. */
-  entities?: Array<{ sourceId: string; slug: string }>;
-  sessionId?: string;
-  /** Event time, COALESCE(valid_from, created_at). */
-  since?: Date;
-  /** With `since`: also facts with no event date saved in the window (recall's `include_undated`). */
-  includeUndated?: boolean;
-  grep?: string;
-  /** Also pool expired, superseded and lapsed facts (recall's `include_expired`). */
-  includeExpired?: boolean;
-}
+export type { FactPoolScope, FactPoolFilters };
 
 export interface FactPoolOpts {
   depth: { keyword: number; cosine: number; entity: number };
@@ -179,14 +152,13 @@ export type WordStems = Map<string, string[]>;
 async function wordStems(engine: BrainEngine, words: string[]): Promise<WordStems | null> {
   if (!words.length) return new Map();
   try {
-    const rows = await engine.executeRaw<{ w: string; lexemes: string[] | string | null }>(
-      `SELECT w, tsvector_to_array(to_tsvector('${getFtsLanguage()}'::regconfig, w)) AS lexemes FROM unnest($1::text[]) AS w`, [words]);
-    return new Map(rows.map(r => {
-      const all = Array.isArray(r.lexemes) ? r.lexemes : typeof r.lexemes === 'string' ? r.lexemes.replace(/^\{|\}$/g, '').split(',').filter(Boolean) : [];
-      const whole = all.filter(l => l.length > 1 || l === r.w);
-      return [r.w, whole.length ? whole : all];
+    const lexemes = await engine.wordLexemes(words);
+    return new Map([...lexemes].map(([w, all]) => {
+      const whole = all.filter(l => l.length > 1 || l === w);
+      return [w, whole.length ? whole : all];
     }));
-  } catch {
+  } catch (err) {
+    rethrowCapabilityRefusal(err);
     return null;
   }
 }
@@ -200,7 +172,7 @@ async function wordStems(engine: BrainEngine, words: string[]): Promise<WordStem
  */
 export const ENDED_FACT_SQL = `(f.superseded_by IS NOT NULL OR (f.expired_at IS NULL AND f.valid_until <= now()))
   AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility
-    AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact)) AND ${withdrawalCoversFactSql('w', 'f')})
+    AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v2(f.fact), gbrain_fact_fingerprint_v1(f.fact)) AND ${withdrawalCoversFactSql('w', 'f')})
   AND (f.source_markdown_slug IS NULL OR (f.dimension IS NOT NULL AND NOT ${CONVERSATION_SLOT_SQL})
     OR EXISTS (SELECT 1 FROM pages hp WHERE hp.source_id = f.source_id AND hp.slug = f.source_markdown_slug))
   AND (f.source_markdown_slug IS NOT NULL OR f.source NOT IN (${PAGE_EXTRACTION_SOURCE_LIST.map(s => `'${s}'`).join(', ')})
@@ -210,52 +182,10 @@ const COLS = 'f.id, f.fact, f.kind, f.entity_slug, f.source_id, f.source, f.vali
 
 /** The facts embedding column's type and declared dimensions, or null when there is none. */
 async function factsEmbeddingColumn(engine: BrainEngine): Promise<{ type: string; dims: number } | null> {
-  const [row] = await engine.executeRaw<{ type: string; dims: number }>(
-    `SELECT t.typname AS type, a.atttypmod AS dims FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
-     WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped`);
+  const row = await engine.readFactsEmbeddingColumn();
   return row && (row.type === 'vector' || row.type === 'halfvec') ? { type: row.type, dims: Number(row.dims) } : null;
 }
 
-/**
- * The pool's WHERE clause and its bound params ($1.. in order): the caller's
- * read policy plus the filters. Arms append their own params after these.
- */
-function poolPredicate(scope: FactPoolScope, filters: FactPoolFilters | undefined): { where: string; params: unknown[] } {
-  const params: unknown[] = [scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'], [...AUDIT_ROW_SOURCES]];
-  const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
-  const clauses = [
-    filters?.includeExpired ? 'f.source_id = ANY($1::text[])' : 'f.source_id = ANY($1::text[]) AND f.expired_at IS NULL AND f.superseded_by IS NULL',
-    filters?.includeExpired ? 'f.source != ALL($2::text[])' : '(f.valid_until IS NULL OR f.valid_until > now()) AND f.source != ALL($2::text[])',
-    quarantinedProvenanceFilterFragment('f'),
-    ...(scope.worldOnly ? [factVisibilitySql('f', ['world'])] : []),
-    ...(scope.excludePrivate ? [privateProvenanceFilterUnderPolicy('f')] : []),
-    projectionEligibleSql('facts', 'f', { floor: scope.minTrust, suppressFlagged: scope.suppressFlagged }),
-  ];
-  if (filters?.entities) {
-    clauses.push(`(f.source_id, f.entity_slug) IN (SELECT * FROM unnest(${bind(filters.entities.map(e => e.sourceId))}::text[], ${bind(filters.entities.map(e => e.slug))}::text[]))`);
-  }
-  if (filters?.sessionId) clauses.push(`f.source_session = ${bind(filters.sessionId)}`);
-  if (filters?.since) clauses.push(...(filters.includeUndated ? [] : ['f.valid_from IS NOT NULL']), `COALESCE(f.valid_from, f.created_at) >= ${bind(filters.since.toISOString())}::text::timestamptz`);
-  if (filters?.grep?.trim()) clauses.push(`f.fact ILIKE ${bind(`%${escapeLikePattern(filters.grep.trim())}%`)} ESCAPE '\\'`);
-  return { where: clauses.join(' AND '), params };
-}
-
-/** The comparable-embedding predicate: same model, current text hash, same dimensions (`dims` null when the column declares the query's). */
-const comparable = (model: string, dims: string | null) =>
-  `f.embedding IS NOT NULL AND f.embedding_model = ${model} AND f.embedded_text_hash = md5(f.fact)${dims ? ` AND vector_dims(f.embedding) = ${dims}` : ''}`;
-
-/**
- * Run with a custom plan per call. A cached generic plan (PGLite reuses named
- * statements) cannot see the source arrays, estimates one matching fact and
- * nests the policy anti-joins over every match: about 9x slower at 100k facts.
- */
-function customPlan<T>(engine: BrainEngine, sql: string, params: unknown[]): Promise<T[]> {
-  return engine.transaction(async tx => {
-    await tx.executeRaw('SET LOCAL plan_cache_mode = force_custom_plan');
-    return tx.executeRaw<T>(sql, params);
-  });
-}
-
 /**
  * GST-1304: a question of up to MAX_QUERY_TERMS content terms is scored on them all. A longer one (a provider's
  * instruction preamble ahead of the turn) is searched on its last SEARCH_TERMS and scored on the MAX_QUERY_TERMS of
@@ -280,14 +210,9 @@ export async function collectFactCandidates(engine: BrainEngine, question: strin
   const literal = opts.literalFallback === true && literalQuestion(question);
   const all = literal ? literalTerms(question) : contentTerms(question);
   const searched = opts.distinctiveTerms && all.length > MAX_QUERY_TERMS ? all.slice(-SEARCH_TERMS) : all.slice(0, MAX_QUERY_TERMS);
-  const { where, params } = poolPredicate(scope, opts.filters);
   const column = queryEmbedding?.length ? await factsEmbeddingColumn(engine) : null;
   const cosine = !!column && (column.dims <= 0 || column.dims === queryEmbedding!.length);
-  const armParams = (extra: unknown[]) => [...params, ...extra];
-  const vec = cosine ? { lit: `[${Array.from(queryEmbedding!).join(',')}]`, cast: column!.type === 'halfvec' ? '::halfvec' : '::vector' } : null;
-  const n = params.length;
-  const simParams = vec ? [vec.lit, getEmbeddingModel(), queryEmbedding!.length] : [];
-  const simSql = vec ? `CASE WHEN ${comparable(`$${n + 2}`, `$${n + 3}`)} THEN 1 - (f.embedding <=> $${n + 1}${vec.cast}) END AS similarity` : 'NULL::float8 AS similarity';
+  const vec = cosine ? { lit: `[${Array.from(queryEmbedding!).join(',')}]`, type: column!.type === 'halfvec' ? 'halfvec' as const : 'vector' as const } : null;
   const allSim = vec && opts.cosineForAll;
   const found = new Map<number, FactCandidate>();
   const add = (rows: Array<FactCandidate & { similarity?: number | null }>, entity = false) => {
@@ -299,51 +224,25 @@ export async function collectFactCandidates(engine: BrainEngine, question: strin
   };
 
   type Row = FactCandidate & { similarity?: number | null };
+  const vector: RelevanceVector | null = allSim ? { literal: vec!.lit, type: vec!.type, model: getEmbeddingModel(), dims: queryEmbedding!.length } : null;
   const keyword = async (): Promise<Row[]> => {
     if (!searched.length) return [];
-    const p = armParams(allSim ? simParams : []);
-    const doc = factsFtsDocument('f');
-    const tsq = `NULLIF(replace(plainto_tsquery('${getFtsLanguage()}'::regconfig, $${p.length + 1})::text, ' & ', ' | '), '')::tsquery`;
-    // A fact holding every searched word is pooled ahead of any partial match, however many partial matches rank higher.
-    return customPlan<Row>(engine,
-      `SELECT ${COLS}, ${allSim ? simSql : 'NULL::float8 AS similarity'} FROM facts f WHERE ${where} AND ${doc} @@ ${tsq}
-       ORDER BY (${doc} @@ plainto_tsquery('${getFtsLanguage()}'::regconfig, $${p.length + 1})) DESC, ts_rank_cd(${doc}, ${tsq}) DESC, COALESCE(f.valid_from, f.created_at) DESC, f.id DESC LIMIT $${p.length + 2}`,
-      [...p, searched.join(' '), opts.depth.keyword]);
+    return engine.listFactsForRelevance({ arm: 'keyword', scope, filters: opts.filters, vector, terms: searched.join(' '), limit: opts.depth.keyword }) as Promise<Row[]>;
   };
   const nearest = async (): Promise<Row[]> => {
     if (!vec) return [];
-    const p = armParams(simParams);
-    const sql = `SELECT ${COLS}, ${simSql} FROM facts f WHERE ${where} AND f.embedding IS NOT NULL AND f.embedding_model = $${n + 2}${column!.dims > 0 ? '' : ` AND vector_dims(f.embedding) = $${n + 3}`}
-       ORDER BY f.embedding <=> $${n + 1}${vec.cast} LIMIT $${p.length + 1}`;
-    const bound = [...p, opts.depth.cosine];
-    if (!opts.hnswIterativeScan) return engine.executeRaw<Row>(sql, bound);
-    return engine.transaction(async tx => {
-      const iterative = opts.hnswIterativeScan !== 'off'
-        && supportsHnswIterativeScan((await tx.executeRaw<{ extversion: string }>(VECTOR_EXTENSION_VERSION_SQL))[0]?.extversion);
-      return withVectorSettings((s, v) => tx.executeRaw(s, v), iterative, opts.depth.cosine, 20_000,
-        () => tx.executeRaw<Row>(sql, bound), undefined, opts.hnswIterativeScan);
-    });
+    return engine.listNearestFacts({ scope, filters: opts.filters, vector: { literal: vec.lit, type: vec.type, model: getEmbeddingModel(), dims: queryEmbedding!.length },
+      declared: column!.dims > 0, limit: opts.depth.cosine, hnswIterativeScan: opts.hnswIterativeScan });
   };
   const entityFacts = async (): Promise<Row[]> => {
     const sourceIds = scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'];
     const named = await namedEntity(engine, question, { sourceIds, excludePrivate: scope.excludePrivate });
     if (!named) return [];
-    const p = armParams(allSim ? simParams : []);
-    // GST-3170: a future-dated fact ranks as of when it was written, and #10288 an undated one as of when it was saved;
-    // each branch keeps an index-ordered scan.
-    const arm = (order: string, from: string) => `(SELECT ${COLS}, ${allSim ? simSql : 'NULL::float8 AS similarity'} FROM facts f WHERE ${where}
-       AND f.source_id = $${p.length + 1} AND f.entity_slug = $${p.length + 2} AND ${from} ORDER BY ${order} DESC, f.id DESC LIMIT $${p.length + 3})`;
-    const active = await engine.executeRaw<Row>(
-      `SELECT * FROM (${arm('f.valid_from', 'f.valid_from <= now()')} UNION ALL ${arm('f.created_at', '(f.valid_from > now() OR f.valid_from IS NULL)')}) f
-       ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC LIMIT $${p.length + 3}`,
-      [...p, named.source_id, named.slug, opts.depth.entity]);
+    const read = (arm: 'entity' | 'entity_ended') => engine.listFactsForRelevance({ arm, scope, filters: opts.filters, vector,
+      entity: { sourceId: named.source_id, slug: named.slug }, limit: opts.depth.entity }) as Promise<Row[]>;
+    const active = await read('entity');
     if (!opts.history) return active;
-    const ended = poolPredicate(scope, { ...opts.filters, includeExpired: true });
-    const e = [...ended.params, ...(allSim ? simParams : [])];
-    return [...active, ...await engine.executeRaw<Row>(
-      `SELECT ${COLS}, ${allSim ? simSql : 'NULL::float8 AS similarity'} FROM facts f WHERE ${ended.where} AND ${ENDED_FACT_SQL} AND f.source_id = $${e.length + 1} AND f.entity_slug = $${e.length + 2}
-       ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC LIMIT $${e.length + 3}`,
-      [...e, named.source_id, named.slug, opts.depth.entity])];
+    return [...active, ...await read('entity_ended')];
   };
   // Independent arms run concurrently (separate connections on Postgres); merged in a fixed order.
   const [byKeyword, byCosine, byEntity] = await Promise.all([keyword(), nearest(), entityFacts()]);
@@ -361,8 +260,7 @@ export async function collectFactCandidates(engine: BrainEngine, question: strin
  * provenance or trust narrowed after the pool read is not returned. Throws on a database error.
  */
 export async function readPooledFacts<T>(engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters | undefined, ids: readonly number[]): Promise<T[]> {
-  const { where, params } = poolPredicate(scope, filters);
-  return engine.executeRaw<T>(`SELECT f.* FROM facts f WHERE ${where} AND f.id = ANY($${params.length + 1}::bigint[])`, [...params, [...ids]]);
+  return await engine.listPooledFactRows(scope, filters, ids) as unknown as T[];
 }
 
 /**
@@ -371,22 +269,9 @@ export async function readPooledFacts<T>(engine: BrainEngine, scope: FactPoolSco
  * dimensions), per source. Only meaningful when an embedding was compared.
  */
 export async function countUncomparableFacts(engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters | undefined, dims: number): Promise<Array<{ source_id: string; n: number }>> {
-  const { where, params } = poolPredicate(scope, filters);
-  const model = `$${params.length + 1}`;
   const column = await factsEmbeddingColumn(engine);
   if (!column) return [];
-  const declared = column.dims === dims;
-  const active = filters?.includeExpired ? '' : ' AND f.expired_at IS NULL';
-  // Cheap candidates first (idx_facts_unembedded, idx_facts_embedding_model), then the read policy on those rows only.
-  const uncomparable = declared
-    ? `SELECT f.id FROM facts f WHERE f.source_id = ANY($1::text[])${active} AND (f.embedding IS NULL OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact))
-       UNION SELECT f.id FROM facts f WHERE f.source_id = ANY($1::text[])${active} AND (f.embedding_model IS NULL OR f.embedding_model < ${model} OR f.embedding_model > ${model})`
-    : `SELECT f.id FROM facts f WHERE f.source_id = ANY($1::text[])${active} AND NOT (${comparable(model, `$${params.length + 2}`)})`;
-  const rows = await customPlan<{ source_id: string; n: number | string }>(engine,
-    `WITH u AS MATERIALIZED (${uncomparable})
-     SELECT f.source_id, count(*) AS n FROM facts f WHERE f.id IN (SELECT id FROM u) AND ${where}
-     GROUP BY f.source_id ORDER BY count(*) DESC, f.source_id`, [...params, getEmbeddingModel(), ...(declared ? [] : [dims])]);
-  return rows.map(r => ({ source_id: r.source_id, n: Number(r.n) }));
+  return engine.countUncomparableFacts({ scope, filters, dims, model: getEmbeddingModel(), declared: column.dims === dims });
 }
 
 /**
@@ -401,45 +286,13 @@ export async function readSlotRows(
   opts?: { includeScoped?: boolean },
 ): Promise<Array<SlotRow & Omit<FactCandidate, 'entity'>>> {
   if (!slots.length) return [];
-  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
-  const scopedSlots = slots.filter(s => allowedSources.has(s.source_id));
-  if (!scopedSlots.length) return [];
-  const { where, params } = poolPredicate(scope, { includeExpired: true });
-  const n = params.length;
-  const includeScoped = opts?.includeScoped === true && scopedSlots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
-  const uniqSources = [...new Set(scopedSlots.map(s => s.source_id))];
-  const uniqSlugs = [...new Set(scopedSlots.map(s => s.entity_slug))];
-  const uniqDims = [...new Set(scopedSlots.map(s => s.dimension))];
-  const matchSql = includeScoped
-    ? `EXISTS (
-         SELECT 1 FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]) AS s(source_id, entity_slug, dimension)
-         WHERE f.source_id = s.source_id AND f.entity_slug = s.entity_slug
-           AND (f.dimension = s.dimension OR (s.dimension = ANY($${n + 6}::text[]) AND f.dimension LIKE s.dimension || ':%'))
-       )`
-    : `f.dimension = ANY($${n + 6}::text[])
-         AND (f.source_id, f.entity_slug, f.dimension) IN (SELECT * FROM unnest($${n + 1}::text[], $${n + 2}::text[], $${n + 3}::text[]))`;
-  const args = [
-    ...params,
-    scopedSlots.map(s => s.source_id),
-    scopedSlots.map(s => s.entity_slug),
-    scopedSlots.map(s => s.dimension),
-    uniqSources,
-    uniqSlugs,
-    includeScoped ? [...SCOPED_SLOT_BASES] : uniqDims,
-  ];
-  const rows = await engine.executeRaw<SlotRow & Omit<FactCandidate, 'entity'>>(
-    `WITH cand AS MATERIALIZED (
-       SELECT f.* FROM facts f
-       WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
-         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL
-         AND COALESCE(f.dim_status, 'active') = 'active' AND ${CONVERSATION_SLOT_SQL} AND f.source != ALL($2::text[])
-         AND ${matchSql}
-     )
-     SELECT ${COLS} FROM cand f
-     WHERE ${where}
-     ORDER BY f.valid_from, f.id`,
-    args);
-  return rows.map(r => ({ ...r, id: Number(r.id) }));
+  return engine.listSlotRows(scope, slots, opts);
+}
+
+/** The pool's WHERE clause and its bound params ($1.. in order): the caller's read policy plus the filters (`poolWhere`, engine-sql/facts-trust.ts). */
+function poolPredicate(scope: FactPoolScope, filters: FactPoolFilters | undefined): { where: string; params: unknown[] } {
+  const { text, params } = renderFragment(poolWhere(scope, filters));
+  return { where: text, params };
 }
 
 /**
@@ -703,22 +556,14 @@ export async function readEntityDatedFacts(
  */
 export async function poolUnbackedKeys(engine: BrainEngine, scope: FactPoolScope, keys: readonly string[], limit: number): Promise<Array<{ source_id: string; entity_slug: string }>> {
   if (!keys.length) return [];
-  const { where, params } = poolPredicate(scope, undefined);
-  const n = params.length;
-  return engine.executeRaw<{ source_id: string; entity_slug: string }>(
-    `SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE ${where} AND f.entity_slug = ANY($${n + 1}::text[])
-       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
-     ORDER BY f.source_id, f.entity_slug LIMIT $${n + 2}`, [...params, [...keys], limit]);
+  return engine.listPoolUnbackedKeys(scope, keys, limit);
 }
 
 /** GBRA-574 B5: what marks a later fact as calling an earlier one off: saved-facts-match.ts's RETRACTION plus plain cancellation words. Fixed, never configurable. */
 const CALLED_OFF = String.raw`rumour|rumor|called off|cancelled|canceled|fell through|not happening|never happened|no longer planned`;
-const CALL_OFF_SQL = String.raw`\m(${RETRACTION}|${CALLED_OFF})\M`;
 const CALL_OFF_WORDS = new RegExp(String.raw`\b(${RETRACTION}|${CALLED_OFF})\b`, 'gi');
 /** A cue a word or two after one of these is negated ("not cancelled", "wasn't called off", "isn't a rumour"). Fixed, never configurable. */
 const NEGATED = /(?:^|[^\p{L}\p{N}'’])(?:not|never|no|[\p{L}]+n['’]t)\s+(?:[\p{L}\p{N}'’-]+\s+)?$/iu;
-/** Cue facts read per entity at most, the newest first. */
-const CALL_OFF_DEPTH = 50;
 
 /**
  * GBRA-574 B5: for each fact, the later facts that retract it or call it off, oldest first. One read of the cue facts
@@ -733,26 +578,8 @@ export async function laterRetractions(engine: BrainEngine, scope: FactPoolScope
   const out = new Map<number, FactCandidate[]>();
   const keyed = facts.filter((f): f is FactCandidate & { valid_from: Date | string } => !!f.entity_slug && f.valid_from != null);
   if (!keyed.length) return out;
-  const allowedSources = new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default']);
-  const pairs = [...new Map(keyed.filter(f => allowedSources.has(f.source_id)).map(f => [`${f.source_id}\u0000${f.entity_slug}`, f])).values()];
-  if (!pairs.length) return out;
-  const { where, params } = poolPredicate(scope, undefined);
-  const n = params.length;
-  const uniqSources = [...new Set(pairs.map(f => f.source_id))];
-  const uniqSlugs = [...new Set(pairs.map(f => f.entity_slug!))];
-  const cues = await engine.executeRaw<FactCandidate>(
-    `WITH cand AS MATERIALIZED (
-       SELECT f.* FROM facts f
-       WHERE f.source_id = ANY($${n + 4}::text[]) AND f.entity_slug = ANY($${n + 5}::text[])
-         AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
-         AND f.source != ALL($2::text[]) AND f.valid_from IS NOT NULL
-         AND (f.source_id, f.entity_slug) IN (SELECT * FROM unnest($${n + 2}::text[], $${n + 3}::text[]))
-         AND f.fact ~* $${n + 1}
-     )
-     SELECT ${COLS} FROM (SELECT f.*, row_number() OVER (PARTITION BY f.source_id, f.entity_slug ORDER BY (CASE WHEN f.valid_from IS NULL OR f.valid_from > now() THEN f.created_at ELSE f.valid_from END) DESC, f.id DESC) AS call_off_rank
-       FROM cand f WHERE ${where}) f
-     WHERE f.call_off_rank <= $${n + 6}`,
-    [...params, CALL_OFF_SQL, pairs.map(f => f.source_id), pairs.map(f => f.entity_slug), uniqSources, uniqSlugs, CALL_OFF_DEPTH]);
+const pairs = [...new Map(keyed.map(f => [`${f.source_id}\0${f.entity_slug}`, f])).values()];
+  const cues = await engine.listCallOffCueFacts(scope, pairs.map(f => ({ source_id: f.source_id, entity_slug: f.entity_slug! })));
   const time = (v: Date | string | null) => (v == null ? Number.NaN : new Date(v).getTime());
   const calledOff = (text: string) => [...text.matchAll(CALL_OFF_WORDS)].some(m => !NEGATED.test(text.slice(0, m.index)));
   const terms = (slug: string, text: string) => {
@@ -777,9 +604,7 @@ export async function laterRetractions(engine: BrainEngine, scope: FactPoolScope
 
 /** The distinct (source_id, entity_slug) pairs with a fact in the authorized, filtered pool (the namesake check runs on these before any ranking). */
 export async function poolEntityPairs(engine: BrainEngine, scope: FactPoolScope, filters: FactPoolFilters): Promise<Array<{ source_id: string; entity_slug: string }>> {
-  const { where, params } = poolPredicate(scope, filters);
-  return engine.executeRaw<{ source_id: string; entity_slug: string }>(
-    `SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE ${where} AND f.entity_slug IS NOT NULL ORDER BY f.source_id, f.entity_slug`, params);
+  return engine.listPoolEntityPairs(scope, filters);
 }
 
 export interface ScoredFact {
```

### master vs cut privacy renderer output-preserving refactors
`git diff 72d115ef232ad86ee825659ed41d651aaa8a0645 b545282377dbd48bb3f55aa33d365bc1ea3e485e -- src/core/search/private-visibility.ts`
```diff
diff --git a/src/core/search/private-visibility.ts b/src/core/search/private-visibility.ts
index 5eb9bd5db0..928089b021 100644
--- a/src/core/search/private-visibility.ts
+++ b/src/core/search/private-visibility.ts
@@ -151,13 +151,18 @@ export function folderRulesAllowedSql(alias: string, satisfied: readonly string[
   return `(${alias}.folder_rule_ids IS NULL${listed}${lineage})${coverageSql(alias)}`;
 }
 
+/** A page under a pending prefix, or any page while the folder-rule state is unreadable, read live from the database. */
+export function liveCoverageSql(alias: string): string {
+  return ` AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = ${alias}.source_id AND ${ruleCoversSql(`${alias}.slug`, 'pc.prefix')}) AND NOT (SELECT gbrain_access_state_unreadable())`;
+}
+
 /**
  * The pending or invalid prefixes of the current record as a conjunct (empty when none); an ill-formed entry hides
  * everything. Outside any caller record the prefixes are read live, so a page under a pending prefix stays hidden;
  * a database role that row-level security keeps from reading them reads every page as covered.
  */
 function coverageSql(alias: string): string {
-  if (!callerAccessStore.getStore()) return ` AND NOT EXISTS (SELECT 1 FROM access_pending_coverage pc WHERE pc.source_id = ${alias}.source_id AND ${ruleCoversSql(`${alias}.slug`, 'pc.prefix')}) AND NOT (SELECT gbrain_access_state_unreadable())`;
+  if (!callerAccessStore.getStore()) return liveCoverageSql(alias);
   const coverage = currentCallerAccess().folderCoverage;
   if (!coverage.length) return '';
   return coverage.map(c => !isValidSourceId(c.source_id) || (c.prefix !== '' && !validPrefix(c.prefix)) ? ' AND FALSE'
@@ -569,10 +574,31 @@ export function callerReadersAllowedSql(alias: string, row: 'page' | 'snapshot'
 
 type LabelledRecord = Pick<CallerAccess, 'identity' | 'audienceIdentities' | 'satisfiedRuleIds' | 'lineage' | 'owner'>;
 
+/**
+ * The two sets the SQL renderer applies for a caller's identity and satisfied folder rules: a whole set is emptied when any entry
+ * of it is invalid (readersAllowedSql and labelledOnlySql: validIdentity; folderRulesAllowedSql and labelledOnlySql:
+ * validQualifiedRuleId), so a caller holding one invalid entry reads nothing through that set. An engine that matches entries one
+ * by one (the Rust store) must be sent these sets, never the raw ones.
+ */
+export function sqlAppliedSets(identity: readonly string[], satisfiedRuleIds: readonly string[]): { identity: string[]; satisfiedRuleIds: string[] } {
+  return {
+    identity: identity.length && validIdentity(identity) ? [...identity] : [],
+    satisfiedRuleIds: satisfiedRuleIds.length && satisfiedRuleIds.every(validQualifiedRuleId) ? [...satisfiedRuleIds] : [],
+  };
+}
+
 /** GBRA-108 design 1: every principal a labelled-only read may be named by (the identity, or each audience entry's). */
-function labelledIdentity(access: LabelledRecord): string[] {
-  const identity = [...new Set([...access.identity, ...access.audienceIdentities.flat()])].sort();
-  return identity.length && validIdentity(identity) ? identity : [];
+function labelledIdentity(access: Pick<LabelledRecord, 'identity' | 'audienceIdentities'>): string[] {
+  return sqlAppliedSets([...new Set([...access.identity, ...access.audienceIdentities.flat()])].sort(), []).identity;
+}
+
+/**
+ * GBRA-108 design 1: the two sets a labelled-only conjunct tests a page against, as labelledOnlySql embeds them: the principals
+ * the page's readers may name (empty when any is not a valid identity) and the folder rules a page may hold (empty when any
+ * is not a valid qualified id). The Rust store takes them as data (`LabelledOnly`), so both engines judge the same sets.
+ */
+export function labelledOnlyTerms(access: Pick<LabelledRecord, 'identity' | 'audienceIdentities' | 'satisfiedRuleIds'>): { identity: string[]; satisfiedRuleIds: string[] } {
+  return { identity: labelledIdentity(access), satisfiedRuleIds: sqlAppliedSets([], access.satisfiedRuleIds).satisfiedRuleIds };
 }
 
 /**
@@ -584,8 +610,9 @@ function labelledIdentity(access: LabelledRecord): string[] {
  * `readers` false tests only the rules (a version snapshot carries its own readers). Ids embed as validated literals.
  */
 function labelledOnlySql(alias: string, access: LabelledRecord, readers = true): string {
-  const identity = textArraySql(labelledIdentity(access));
-  const satisfied = textArraySql(access.satisfiedRuleIds.every(validQualifiedRuleId) ? access.satisfiedRuleIds : []);
+  const terms = labelledOnlyTerms(access);
+  const identity = textArraySql(terms.identity);
+  const satisfied = textArraySql(terms.satisfiedRuleIds);
   const named = `(${readers ? `COALESCE(${alias}.page_readers && ${identity}, false) OR ` : ''}COALESCE(${alias}.folder_rule_ids && ${satisfied}, false))`;
   if (!access.lineage || access.owner) return named;
   return `(${named} OR ((${alias}.type IN ('atom', 'question', 'concept', 'event') OR ${alias}.frontmatter ? 'derived_from')
@@ -1221,25 +1248,7 @@ export async function findPrivateOnlySlugs(
   opts: { includeDeleted?: boolean } = {},
 ): Promise<Set<string>> {
   if (slugs.length === 0) return new Set();
-  const params: unknown[] = [slugs];
-  let scopeClause = '';
-  if (scope.sourceIds && scope.sourceIds.length > 0) {
-    params.push(scope.sourceIds);
-    scopeClause = `AND p.source_id = ANY($${params.length}::text[])`;
-  } else if (scope.sourceId) {
-    params.push(scope.sourceId);
-    scopeClause = `AND p.source_id = $${params.length}`;
-  }
-  const rows = await engine.executeRaw<{ slug: string }>(
-    `SELECT p.slug FROM pages p
-      WHERE p.slug = ANY($1::text[])
-        ${opts.includeDeleted ? '' : 'AND p.deleted_at IS NULL'}
-        ${scopeClause}
-      GROUP BY p.slug
-      HAVING bool_and(NOT (${privatePagesFilterForCaller('p')}))`,
-    params,
-  );
-  return new Set(rows.map(r => r.slug));
+  return new Set(await engine.readPrivateOnlySlugs(slugs, scope, opts));
 }
 
 const CACHE_TTL_MS = 30_000;
```

### master vs cut contested caller
`git diff 72d115ef232ad86ee825659ed41d651aaa8a0645 b545282377dbd48bb3f55aa33d365bc1ea3e485e -- src/core/facts/contested-claims.ts`
```diff

```

## Final fence

19/19 classified. No inherited or sandbox-only failures claimed. No shared-tree changes, no native/database behavior tests, no PR/CI/bot contact. No pin refresh performed.

https://github.com/garrytan/gbrain/blob/72d115ef232ad86ee825659ed41d651aaa8a0645/src/core/search/fact-relevance.ts#L397
