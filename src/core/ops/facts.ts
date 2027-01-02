import { searchAnswerFeedback } from '../feedback/record.ts';
import { recordFunnelEvent, recordRecallOutcome } from '../funnel.ts';
import { parseRelationalPlan } from '../search/relational-plan.ts';
import { RECALL_TELEMETRY_MODE, recordLookupTelemetry } from '../search/telemetry.ts';
import { markSearchOutcomeCacheHit, recordSearchOutcomeRetrievalMeta, withSearchOutcome } from '../search/outcome-telemetry.ts';
import { loadSearchModeConfig, resolveSearchMode } from '../search/mode.ts';
import { WRITE_REQUEST_PARAM } from '../persistence/params.ts';
import { parseWriteRequestId } from '../persistence/preconditions.ts';
import { refuseUnknownCursor, ROWS_CURSOR_PARAM } from './rows-cursor.ts';
import { bytesOf, fittedBudget, howManyFit, LISTING_AROUND_BYTES, listingBytes } from '../search/answer-size.ts';
import { RECALL_PASSAGES } from '../search/question-passages.ts';
import { countEvidenceTokens, deliverEvidence, effectivePlan, resolveEvidencePlan, showMatchingPassages, withLongPagePolicy, type DeliveryMeta, type EvidencePlan } from '../search/evidence-delivery.ts';
import { INCLUDE_META_PARAM, includeFullMeta, recallDeliveredField, shouldKeepDeliveryMeta } from '../lean-meta.ts';
import { attachChunkDateHeaders, withFactDateHeaders } from '../search/evidence-date.ts';
import { contentChunkDate } from '../search/chunk-header.ts';
import { fenceTranscriptText, quoteFacts, quoteSearchRows } from '../search/transcript-quote.ts';
import { randomUUID } from 'node:crypto';
import { readHolders } from './context.ts';
import { parseJsonStringArray } from '../op-flag-tokens.ts';
import { appliesRemoteReadPolicy, currentCallerAccess } from '../search/private-visibility.ts';
/**
 * Hot-memory (facts) operation cluster — pure move from operations.ts
 * (v0.46.x tranche 3): extract_facts, the extended `recall` verb, the
 * v0.45.x boundary verbs context_pack/delta, and forget_fact, plus the
 * cluster-local parsers (parseEntityList, parseSinceParam, parseTtlParam).
 * The other four frozen memory verbs (remember/entity/synthesize/forget)
 * live in ../verbs.ts and are NOT part of this module. Op consts stay
 * module-private; `factsOperations` below lists them in EXACTLY the order
 * they appear in the canonical `operations` array in ../operations.ts.
 * parseTtlParam stays exported — the `remember` verb (../verbs.ts) loads it
 * from operations.ts at runtime, which re-exports it from here. Never import
 * from '../operations.ts' here (cycle).
 */

import type { Operation, OperationContext, ParamDef } from './contract.ts';
import type { Notice } from '../agent-output.ts';
import { OperationError, opError, verbError } from './contract.ts';
import { invalidParam, paramUse } from './op-fix.ts';
import { localFederatedScope, parseSourceIdParam, sourceScopeOpts, stampEvidenceSafe } from './context.ts';
import { parseSourceIdsParam, requestSourceScope, SOURCE_IDS_PARAM } from './search-source-scope.ts';
import { boundRecallChars, MEMORY_RECALL_MAX_CHARS, parseMaxChars } from './qm-memory.ts';
import { LIBRARY_QUERY_PARAMS, searchAttachedLibrariesForOp } from './libraries.ts';
import { markKeywordHits } from '../search/evidence.ts';
import { hybridSearchCached, stampContentFlags, type HybridSearchOpts } from '../search/hybrid.ts';
import { filterExcludedRows, LITERAL_QUERY_OPERATORS, matchesNegativeFilter, type ParsedQueryOperators } from '../search/query-operators.ts';
import { emitQueryOperatorNotices, parseAndValidateQueryOperators, safeOperatorsMeta } from '../search/operator-errors.ts';
import { dedupResults } from '../search/dedup.ts';
import { bumpLastRetrievedAt } from '../last-retrieved.ts';
import { packToBudget, estimateTokens, resultTokens } from '../search/token-budget.ts';
import { redactRetrievalOutput } from '../search/output-redaction.ts';
import { isAvailable } from '../ai/gateway.ts';
// #4209: the named entity-hints cap — surfaced in the extract_facts param
// description and the entity_hints_used/_dropped response fields.
import { ENTITY_HINTS_CAP } from '../facts/extract.ts';
import { parseTtlShorthand } from '../facts/ttl-parse.ts';
import { MEMORY_VERBS_VERSION } from '../verbs.ts';
import type { DegradedStageEntry, SearchResult } from '../types.ts';
import { MAX_SEARCH_LIMIT, type BrainEngine, type FactRow } from '../engine.ts';
import { collapseFactReads } from '../facts/capture-dedup.ts';
import { MIN_TRUST_PARAM, resolveReadEligibility } from '../eligibility/policy.ts';
import { hasScope } from '../scope.ts';
import { renderTrustedText } from '../eligibility/labels.ts';
import { MEMORY_CONFIRM_SCOPE } from '../trust/confirm.ts';
import { proactiveEligibility } from '../eligibility/registry.ts';
import { activationSuppressionNotice, suppressionSummary } from '../eligibility/activation.ts';
import { stampPageTrust, stampRowTrust } from '../eligibility/stamp.ts';
import { withDecideContested, type ContestedLookup } from '../facts/contested-claims.ts'; import { claimColumns } from '../facts/typed-claim.ts';
import type { TrustTier } from '../trust/tier.ts';
import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
import { parseSinceParam } from '../facts/since-parse.ts'; import { EARLIEST_FACT_EVENT_TIME } from '../facts/event-time.ts';
import type { DateBounds } from '../search/date-bounds.ts';
import { callerSessionKey } from '../access/member-facts.ts';
import { applySlotEnds } from '../search/slot-ends.ts';
import { readSavedWindow, savedWindowStart, type SavedWindow } from './recall-saved-window.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { readHomeSource } from '../source-id.ts';
import { groupFactsByEntity, parseQuestionParam, QUESTION_MAX_CHARS, questionRecallNotices, rankFactsByQuestion, recallPeriod, requirePagesForUntil, namesakesOrMerge, unlinkedNamesakes, type EntityCandidate, type QuestionRecall } from '../facts/question-recall.ts';

// ============================================================
// v0.31 — Hot memory ops: extract_facts / recall / forget_fact
// ============================================================

const extract_facts: Operation = {
  name: 'extract_facts',
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description:
    'Extract personal-knowledge facts (events, preferences, commitments, beliefs, ideas, and plain facts) from a conversation turn into the per-source hot memory. Sanitizes turn_text via INJECTION_PATTERNS, calls the configured extraction model (key-aware: any servable provider — OpenAI or Anthropic key both work), runs the cosine fast-path + classifier dedup pipeline, INSERTs into facts. Returns counts by status. With NO servable chat model, returns skipped: extraction_unavailable + an agent_action telling YOU to extract and write via `remember` (visibility: "private"). Skips extraction when the turn is dream-generated content (anti-loop). For agent memory writes of a SINGLE already-formed fact, prefer the `remember` verb (zero LLM, mandatory provenance).',
  params: {
    request_id: { ...WRITE_REQUEST_PARAM, description: `${WRITE_REQUEST_PARAM.description} Managed extraction returns durable receipts; when omitted, each call gets a new UUID. Unmanaged extraction retains its legacy non-journaled behavior.` },
    turn_text: { type: 'string', required: true, description: 'The user message or page body to extract facts from. Sanitized via INJECTION_PATTERNS before the LLM call.' },
    session_id: { type: 'string', description: 'Opaque session id (e.g. topic-id from MCP _meta.session_id, or CLI --session). Stored on each fact for the recall --session filter. Not an auth surface. NOTE (#4206): the session survives on the DB row at insert time, but the `## Facts` fence has no session column — a fence rebuild/reconcile re-derives rows session-less. Treat fence-backed facts as session-less across rebuilds.' },
    entity_hints: { type: 'array', items: { type: 'string' }, description: `Existing canonical entity slugs the agent has already resolved. Helps the extractor pick the right slug. Only the first ${ENTITY_HINTS_CAP} are forwarded to the extractor (#4209) — the response reports entity_hints_used / entity_hints_dropped; pass the most load-bearing slugs first.` },
    is_dream_generated: { type: 'boolean', description: 'When true, extraction is skipped (anti-loop). Caller flips this on for pages with dream_generated:true frontmatter.' },
    valid_from: { type: 'string', description: '#4206: ISO 8601 event time for the extracted facts — use when the turn is historical (importing an old transcript) so facts do not get stamped with import time. Fallback only: a date the extractor derives from the turn itself wins. Omitted: the event date stays unknown.' },
    source_slug: { type: 'string', description: "#4206: slug of the page/transcript this turn came from (e.g. 'meetings/2026-04-03'). Written to facts.context so recall/context_pack/delta consumers see the provenance." },
    visibility: { type: 'string', description: 'Default visibility for extracted facts. private (default) | world.' },
  },
  mutating: true,
  scope: 'write',
  handler: async (ctx, p) => {
    ctx.emitNotice?.((await import('../moving-to-agent.ts')).movingToolNotice('extract_facts'));
    if (ctx.dryRun) return { dry_run: true, action: 'extract_facts' };
    const { isFactsExtractionEnabled } = await import('../facts/extract.ts');
    const { runFactsPipeline } = await import('../facts/backstop.ts');

    // #4209: named-cap accounting. The extractor prompt forwards only the
    // first ENTITY_HINTS_CAP hints; report used/dropped on EVERY envelope so
    // over-cap hints are visible in the contract instead of silently eaten.
    const entityHints = Array.isArray(p.entity_hints) ? (p.entity_hints as string[]) : undefined;
    const hintAccounting = {
      entity_hints_used: Math.min(entityHints?.length ?? 0, ENTITY_HINTS_CAP),
      entity_hints_dropped: Math.max(0, (entityHints?.length ?? 0) - ENTITY_HINTS_CAP),
    };

    // D15: kill switch. Operator can disable facts extraction across the
    // brain without binary downgrade by setting `facts.extraction_enabled`
    // to false. Returns zero-counts envelope so callers see a clean
    // success rather than a 'permission_denied' false alarm.
    if (!(await isFactsExtractionEnabled(ctx.engine))) {
      return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'extraction_disabled', ...hintAccounting };
    }

    // v0.31.2: routed through the shared pipeline (PR1 commit 9). Anti-loop
    // dream-generated check stays at the op layer because extract_facts is
    // an explicit user op without a parsedPage — the eligibility predicate
    // doesn't apply, but the dream-generated guard still does.
    if (p.is_dream_generated === true) {
      return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'dream_generated', ...hintAccounting };
    }

    const sourceId = ctx.sourceId ?? 'default';
    // [ENG-8] Explicit caller value wins; UNSET resolves through the shared
    // facts.default_visibility helper (the old ternary coerced unset →
    // 'private' before any config default could run). Garbage stays 'private'.
    const { resolveVisibilityParam, tightenToPage } = await import('../facts/visibility.ts');
    const { withFolderRestricted } = await import('../search/private-visibility.ts');
    let visibility: 'private' | 'world' = await resolveVisibilityParam(ctx.engine, p.visibility);

    // #4206: optional event-time + provenance threading. An unparseable
    // valid_from fails LOUD — silently defaulting to now() is exactly the
    // wrong-timestamp bug the param exists to fix.
    let validFrom: Date | undefined;
    if (p.valid_from !== undefined && p.valid_from !== null) {
      const d = new Date(p.valid_from as string);
      if (!Number.isFinite(d.getTime())) {
        throw invalidParam(ctx, 'extract_facts', 'valid_from',
          `invalid valid_from: "${String(p.valid_from)}" — expected a parseable ISO 8601 datetime`,
          { def: extract_facts.params.valid_from, example: '2026-08-11T00:00:00Z' });
      }
      validFrom = d;
    }
    const sourceSlug =
      typeof p.source_slug === 'string' && p.source_slug.trim().length > 0
        ? p.source_slug.trim()
        : undefined;
    // A turn taken from a private page yields private facts, even when the caller asked for world. A remote caller's
    // facts are also private when it cannot see the source page, so a hidden page and a missing one look the same.
    if (visibility === 'world' && sourceSlug) {
      const origin = await ctx.engine.readPageSnapshot(sourceSlug.replace(/\.md$/, ''), { sourceId });
      visibility = ctx.remote !== false && !origin ? 'private' : tightenToPage(visibility, origin && await withFolderRestricted(ctx.engine, origin.page));
    }

    const r = await runFactsPipeline(p.turn_text as string, {
      engine: ctx.engine,
      operationContext: ctx,
      requestId: parseWriteRequestId(p.request_id) ?? randomUUID(),
      requestIntent: { ...p, request_id: undefined },
      sourceId,
      sessionId: typeof p.session_id === 'string' ? p.session_id : null,
      entityHints,
      source: 'mcp:extract_facts',
      visibility,
      validFrom,
      sourceSlug,
      mode: 'inline',  // declarative; runFactsPipeline always inline
    });

    // Reason-specific envelopes — never collapse distinct failures into one
    // message. `chat_unavailable` means no servable chat model: the calling
    // agent IS an LLM, so hand it the keyless self-extract path (the
    // `remember` verb + `## Facts` fences work with zero keys). The
    // visibility pin in the instruction is mandatory copy: `remember`
    // defaults to 'world' while extract_facts facts default 'private' —
    // omitting it would silently widen private data to every connected agent.
    // The visibility instruction names the RESOLVED visibility for THIS call
    // (caller param > facts.default_visibility config > private): a caller who
    // asked for world must not be steered to private, and an unpinned
    // instruction would silently widen private-default extractions because
    // `remember` hard-defaults to 'world'.
    const visibilityPin = `visibility: "${visibility}"` +
      (visibility === 'private' ? ' (remember defaults to world unless your credential is bound to a member — omitting it could widen these facts)' : '');
    if (r.skipped_reason === 'chat_unavailable') {
      return {
        inserted: 0, duplicate: 0, superseded: 0, fact_ids: [],
        ...hintAccounting,
        skipped: 'extraction_unavailable',
        agent_action:
          'No server-side chat model is available. You are an LLM: extract the facts ' +
          'yourself (up to ~10 per turn) and write each one with the `remember` verb: ' +
          'one claim per call, provenance required, set `kind` (event | preference | ' +
          'commitment | belief — it defaults to plain "fact" otherwise), set `entity` ' +
          `when the fact is about a person/company/project, and ${visibilityPin}. ` +
          'Or author a `## Facts` fence on the entity page. To enable automatic ' +
          'extraction, add an OpenAI or Anthropic API key.',
      };
    }
    if (r.skipped_reason) {
      return {
        inserted: 0, duplicate: 0, superseded: 0, fact_ids: [],
        ...hintAccounting,
        skipped: 'extraction_failed',
        reason: r.skipped_reason,
        agent_action:
          `The extractor failed on this turn (${r.skipped_reason}). You may extract the ` +
          'facts manually via the `remember` verb (one claim per call, provenance ' +
          `required, ${visibilityPin}).`,
      };
    }

    return {
      inserted: r.inserted,
      duplicate: r.duplicate,
      superseded: r.superseded,
      fact_ids: r.fact_ids,
      ...(r.write_requests ? { write_requests: r.write_requests } : {}),
      ...(r.withdrawn_skipped ? { withdrawn_skipped: r.withdrawn_skipped } : {}),
      ...(r.refused?.length ? { refused: r.refused } : {}), ...(r.fence_refused ? { fence_refused: r.fence_refused } : {}),
      ...(r.would_dedup_same_page ? { would_dedup_same_page: r.would_dedup_same_page } : {}),
      ...(r.dedup_vetoed ? { dedup_vetoed: r.dedup_vetoed } : {}),
      ...hintAccounting,
    };
  },
};

/** One arm of recall's budget_packing accounting. */
function packingArm<T>(candidates: T[], kept: T[], cost: (item: T) => number) {
  return { candidates: candidates.length, kept: kept.length, dropped: candidates.length - kept.length, used: kept.reduce((sum, r) => sum + cost(r), 0) };
}

/**
 * #8042: third-party text reaches a remote recall reader quoted (facts as redacted for it), before packing so the budget
 * prices the fence; a trusted local reader gets both as they are. When the facts' source lookup fails the facts are
 * withheld (`withheld`), never returned unquoted; the results still come back.
 */
async function quoteRecall<F extends { id: number; fact: string; source?: string | null }>(ctx: OperationContext, facts: F[],
  redacted: ReadonlyArray<Partial<F>>, results: SearchResult[], delivery: DeliveryMeta | undefined, chunkDateHeader = false) {
  if (!appliesRemoteReadPolicy(ctx.remote)) return { facts, withheld: false, results };
  const recount = delivery ? { count: (text: string) => countEvidenceTokens(text, delivery.tokenizer), delivery } : undefined;
  const quoted = await quoteFacts(ctx.engine, facts.map((f, i) => ({ ...f, ...redacted[i] })), true).catch(() => null);
  return { facts: quoted ?? [], withheld: quoted === null && facts.length > 0, results: await quoteSearchRows(ctx.engine, results, { header: delivery?.date_header === true || chunkDateHeader, recount, untrusted: true }) };
}

/** A delivered fact's typed claim; a quoted fact's claim strings are fenced like its text (quoteFacts), the value is a number. */
function recallClaimColumns(row: { id: number; quoted?: string; claim_metric?: string | null; claim_value?: number | null; claim_unit?: string | null; claim_period?: string | null }) {
  const claim = claimColumns(row);
  if (!row.quoted) return claim;
  return Object.fromEntries(Object.entries(claim).map(([key, value]) => [key, typeof value === 'string' ? fenceTranscriptText(value, `fact ${row.id}`) : value]));
}

/**
 * A result row's cost in recall's packing. A delivered block costs what delivery counted (its text and title in
 * delivery's tokenizer), so recall never re-cuts a set delivery already fit using a different estimator.
 */

function recallResultCost(delivery: DeliveryMeta | undefined): (r: SearchResult) => number {
  if (!delivery) return resultTokens;
  return r => r.delivered ? r.delivered.tokens + countEvidenceTokens(r.title ?? '', delivery.tokenizer) : resultTokens(r);
}

/**
 * Facts pack first under a budget (every policy but query_first), so delivery gets only what they leave.
 * Sized to the whole budget, delivery filled it and recall then dropped whole delivered blocks after the facts.
 * Null when the facts leave nothing: delivery is skipped and the results arm packs empty.
 */
function recallDeliveryPlan(plan: EvidencePlan | null, policy: unknown, queryText: string | null, budgetTokens: number | null, rows: Array<{ fact: string }>): EvidencePlan | null {
  if (!plan || budgetTokens === null || (policy === 'query_first' && queryText !== null)) return plan;
  const left = Math.min(plan.budgetTokens, budgetTokens - packToBudget(rows, r => estimateTokens(r.fact), budgetTokens).meta.used);
  return left > 0 ? { ...plan, budgetTokens: left } : null;
}

/** recall's budget_packing meta: only policy-supplied calls carry it. */
function recallBudgetPacking<F extends { fact: string }>(policy: unknown, queryText: string | null, budgetTokens: number | null,
  arms: { rows: F[]; packedFacts: F[]; searchResults: SearchResult[]; packedResults: SearchResult[] }, resultCost: (r: SearchResult) => number) {
  if (policy !== 'facts_first' && policy !== 'query_first') return undefined;
  const queryFirst = policy === 'query_first' && queryText !== null && budgetTokens !== null;
  const { rows, packedFacts, searchResults, packedResults } = arms;
  return {
    policy: queryFirst ? 'query_first' : 'facts_first',
    applied: budgetTokens !== null && (queryFirst || (policy === 'facts_first' && budgetTokens > 0)),
    reason: policy === 'query_first' && !queryText ? 'no_query'
      : budgetTokens === null ? 'no_positive_finite_budget'
        : budgetTokens === 0 ? 'budget_below_one'
          : rows.length + searchResults.length === 0 ? 'no_candidates'
            : packedFacts.length + packedResults.length === 0 ? 'first_items_exceed_budget'
              : 'packed',
    facts: packingArm(rows, packedFacts, r => estimateTokens(r.fact)),
    results: packingArm(searchResults, packedResults, resultCost),
  };
}

/**
 * recall's evidence plan: budget_tokens budgets the delivered blocks before
 * recall's own packing. Without return_unit, budget_tokens or budget_policy
 * keeps legacy chunk packing (facts pack first, so a whole session would
 * otherwise lose to them).
 */
async function recallEvidencePlan(ctx: OperationContext, p: Record<string, unknown>): Promise<EvidencePlan | null> {
  return resolveEvidencePlan(ctx.engine, {
    legacyBudget: p.budget_policy !== undefined || (typeof p.budget_tokens === 'number' && Number.isFinite(p.budget_tokens) && p.budget_tokens > 0),
    remote: ctx.remote, viaSubagent: ctx.viaSubagent, returnUnit: p.return_unit, returnWindow: p.return_window,
    budget: p.budget_tokens, snippetChars: undefined, snippetCap: 0, op: 'recall', fitted: await fittedBudget(ctx, p),
  });
}

const recall: Operation = {
  name: 'recall',
  mutating: false,
  idempotent: true,
  outputRedaction: { retrieval: { localVerbatim: ['facts'] } },
  description: 'Facts by entity, since or session_id; `query` also searches pages; for a period: since + until. Remote: world facts only. Card: entity; reasoning: synthesize.',
  params: {
    entity: { type: 'string', description: 'Entity slug.' },
    question: { type: 'string', description: 'As query, in prose.' },
    query: { type: 'string', description: 'Search pages and rank facts.' },
    budget_tokens: { type: 'number', description: 'Token budget (facts first).' },
    budget_policy: { type: 'string', enum: ['facts_first', 'query_first'], description: 'Default facts_first.', fullSurfaceOnly: true },
    source_id: { type: 'string', description: 'One source.' },
    source_ids: { ...SOURCE_IDS_PARAM, fullSurfaceOnly: true },
    since: { type: 'string', description: 'ISO 8601 or 8 hours ago.' },
    until: { type: 'string', description: 'Period end; its pages come first.' },
    include_undated: { type: 'boolean', description: 'With since: also facts with no event date saved inside the window.', fullSurfaceOnly: true },
    since_by: { type: 'string', enum: ['event', 'saved'], description: 'With since: event time (default) or save time, oldest page first; resume_after gives the next page.', fullSurfaceOnly: true },
    after_fact_id: { type: 'integer', description: 'resume_after.after_fact_id of the previous since_by saved page.', fullSurfaceOnly: true },
    session_id: { type: 'string', description: "This session's facts." },
    include_expired: { type: 'boolean', description: 'Also expired; question ranks them.', fullSurfaceOnly: true },
    supersessions: { type: 'boolean', description: 'Supersession log only.', fullSurfaceOnly: true },
    limit: { type: 'number', description: 'Per-arm max (default 50, cap 100).', fullSurfaceOnly: true },
    grep: { type: 'string', description: 'Text substring.', fullSurfaceOnly: true },
    include_pending: { type: 'boolean', description: 'Pending count.', fullSurfaceOnly: true },
    return_unit: { type: 'string', enum: ['chunk', 'window', 'section', 'page', 'auto'], description: 'results[] unit (see search).', fullSurfaceOnly: true },
    return_window: { type: 'number', description: 'Window 1-3.', fullSurfaceOnly: true },
    include_meta: INCLUDE_META_PARAM,
    min_trust: MIN_TRUST_PARAM,
    cursor: ROWS_CURSOR_PARAM,
    max_chars: { type: 'integer', minimum: MEMORY_RECALL_MAX_CHARS.min, description: `Cap on fact (then results) text, ${MEMORY_RECALL_MAX_CHARS.min}-${MEMORY_RECALL_MAX_CHARS.max}; whole items only, truncated says if cut.`, fullSurfaceOnly: true },
    ...LIBRARY_QUERY_PARAMS,
  },
  scope: 'read',
  verb: true,
  annotations: { title: 'recall (memory read)', readOnlyHint: true },
  handler: async (ctx, p) => {
    refuseUnknownCursor(ctx, 'recall', p);
    const maxChars = p.max_chars === undefined || p.max_chars === null ? null : parseMaxChars(p.max_chars);
    const sourceId = ctx.sourceId ?? 'default';
    const limit = clampRecallLimit(p.limit);
    const includeExpired = p.include_expired === true;
    const grep = typeof p.grep === 'string' ? p.grep.toLowerCase() : null;

    // Federated grants (cathedral-6): the fact arms honor the SAME scope
    // ladder as every other read-side op — federated array > scalar >
    // default — via federatedSearchScope, never a hand-rolled filter. The engine
    // fact APIs are scalar-source, so a federated grant fans out per granted
    // source and merges newest-first; a single-source caller takes exactly
    // the pre-v1 single-query path. A trusted-local `__all__` ({}) has no
    // enumerable grant and keeps the resolved-scalar behavior.
    let sourceIdParam: string | undefined;
    let scope: ReturnType<typeof sourceScopeOpts>;
    try {
      sourceIdParam = parseSourceIdParam(p.source_id, 'recall');
      // The facts arms widen an unqualified no-grant caller across the transport-computed
      // federated set, exactly like the page-search arm below and every sibling read op.
      scope = await requestSourceScope(ctx, sourceIdParam, parseSourceIdsParam(ctx, 'recall', p.source_ids));
    } catch (error) {
      if (!(error instanceof OperationError) || ((p.source_id === undefined || p.source_id === null) && (p.source_ids === undefined || p.source_ids === null))) throw error;
      const code = error.code === 'permission_denied' ? 'scope_denied'
        : error.code === 'unknown_source' ? 'not_found'
          : error.code === 'invalid_params' ? 'invalid_params' : null;
      if (code === null) throw error;
      throw Object.assign(verbError(code, error.message,
        error.suggestion ?? 'Choose a permitted active source, or omit source_id to use your existing scope.',
        error.detail ?? error.code), error.fix ? { fix: error.fix } : {});
    }
    // Set-dedupe: a grant carrying a repeated id (or the scalar source again)
    // must not fan out the same source twice into the merge.
    const readsNoSource = scope.sourceIds?.length === 0;
    const factSources: string[] = readsNoSource ? [] : [...new Set(
      scope.sourceIds && scope.sourceIds.length > 0 ? scope.sourceIds
        : scope.sourceId ? [scope.sourceId]
          : [sourceId],
    )];
    const scalarSource = factSources.length === 1 ? factSources[0] : undefined;

    // Visibility filter: remote callers see world-only facts; the local CLI and (GST-2059) the brain owner see all.
    const { resolveExcludePrivatePages, worldOnlyFacts } = await import('../search/private-visibility.ts');
    const worldOnly = worldOnlyFacts(ctx.remote);
    const visibility = worldOnly ? ['world'] as ('private' | 'world')[] : undefined;
    const excludePrivate = await resolveExcludePrivatePages(ctx.engine, ctx.remote); // #4352: fact and page arms alike
    const eligibility = await resolveReadEligibility(ctx, { minTrust: p.min_trust }); // #5575 floor + quarantine/rederive hiding
    const factScope = { sourceIds: factSources, worldOnly, excludePrivate, minTrust: eligibility.floor, suppressFlagged: eligibility.suppressFlagged };

    type FactRows = Array<Awaited<ReturnType<typeof ctx.engine.listFactsByEntity>>[number] & { entity_slugs?: string[]; collapsed_count?: number; quoted?: 'transcript' }>;
    type FactRowItem = FactRows[number];
    // Per-arm merge key: each arm's engine query ORDERs by a different column
    // (supersessions by COALESCE(expired_at, valid_until) — #3014, entity by
    // valid_from, the rest by
    // created_at) — the cross-source merge must sort by the SAME key or the
    // truncation at `limit` silently drops the wrong rows. Decorate-sort-
    // undecorate: the key is computed once per row.
    const mergeNewest = (lists: FactRows[], keyOf: (rec: Record<string, unknown>) => unknown): FactRows => {
      if (lists.length === 1) return lists[0];
      const toTime = (v: unknown): number => {
        const t = v instanceof Date ? v.getTime() : v ? new Date(String(v)).getTime() : 0;
        return Number.isFinite(t) ? t : 0;
      };
      const decorated = lists.flat().map((r: FactRowItem) => ({
        r,
        k: toTime(keyOf(r as unknown as Record<string, unknown>)),
      }));
      decorated.sort((a, b) => b.k - a.k);
      return decorated.slice(0, MAX_SEARCH_LIMIT).map(d => d.r);
    };
    const byCreated = (rec: Record<string, unknown>) => rec.created_at ?? rec.since_date;
    // The since-arms below pass eventTime:true (COALESCE(valid_from,
    // created_at) — see FactListOpts.eventTime), so their per-source ORDER BY
    // is event time, not creation time. The federated merge key has to match
    // or truncation at `limit` drops the wrong rows across sources.
    const byEventTime = (rec: Record<string, unknown>) => rec.valid_from ?? rec.created_at;

    let rows: FactRows = [];
    let ambiguousEntity: EntityCandidate[] | null = null, mergedSources: [string, string] | null = null;

    // `since` is parsed once, up front, and a value that does not parse is
    // rejected instead of silently widening the window: a caller that asked
    // for "facts since T" must never receive every fact (or none) because
    // T was malformed.
    const sinceDate = p.since !== undefined ? parseSinceParam(p.since) : null;
    if (p.since !== undefined && !sinceDate) {
      throw verbError(
        'invalid_params',
        `since is not a parseable timestamp or duration: "${String(p.since).slice(0, 60)}"`,
        'Pass an ISO 8601 datetime (e.g. "2026-08-11T00:00:00Z"), Unix epoch millis, a duration such as "8 hours ago" / "2d", or a relative phrase such as "6 weeks ago" / "last month".',
      );
    }
    const { since, pageDates } = recallPeriod(sinceDate, p.until);
    const entityParam = typeof p.entity === 'string' && p.entity.length > 0 ? (p.entity as string) : null;
    const sessionParam = typeof p.session_id === 'string' && p.session_id.length > 0 ? (p.session_id as string) : null;
    const queryText = typeof p.query === 'string' && p.query.trim().length > 0 ? p.query.trim() : null;
    const explicitQuestion = parseQuestionParam(p);
    const opOpts = { sourceId: typeof p.source_id === 'string' ? p.source_id : undefined, protocolVersion: MEMORY_VERBS_VERSION };
    const queryOps = queryText ? parseAndValidateQueryOperators(queryText, 'recall', opOpts) : undefined;
    if (queryOps) emitQueryOperatorNotices(ctx, queryOps);
    const activeFactOps = queryOps;
    // #10225 + GST-5929: unqualified query ranks facts; unqualified question also searches pages (literal prose, no operator syntax).
    const noFactSelector = !entityParam && !sessionParam && !since && !grep && p.supersessions !== true;
    const question = explicitQuestion ?? (queryOps && !entityParam && !sessionParam && !since && p.supersessions !== true && !lacksRawSql(ctx.engine)
      ? queryOps.cleanQuery.slice(0, QUESTION_MAX_CHARS) : null);
    const pageQuery = queryText ?? (explicitQuestion && noFactSelector ? explicitQuestion : null);
    requirePagesForUntil(p, pageQuery !== null);
    let ranking: QuestionRecall | null = null;
    const savedStart = savedWindowStart(p, since, question);
    let savedWindow: SavedWindow | null = null;
    // Shared per-source opts for the fact-list arms (visibility, grep and the
    // audit exclusion all filter at the ENGINE level, before each source's
    // LIMIT, so a hidden newest row never consumes a slot).
    const listOpts = {
      activeOnly: !includeExpired, limit: MAX_SEARCH_LIMIT,
      visibility, excludePrivate,
      grep: grep ?? undefined,
      excludeAuditRows: true, eligibility,
    };

    if (question !== null && !readsNoSource) {
      ranking = await rankFactsByQuestion(ctx, { question, params: p, factSources, limit, entity: entityParam, sessionId: sessionParam, since, grep, includeExpired, scope: factScope, fromQuery: explicitQuestion === null, includeUndated: p.include_undated === true, operators: activeFactOps });
      ({ rows, ambiguousEntity } = ranking); mergedSources = ranking.mergedSources ?? null;
      for (const notice of questionRecallNotices(ranking, ctx.brainId)) ctx.emitNotice?.(notice);
    } else if (p.supersessions === true) {
      // Visibility filters at the ENGINE level (before each source's LIMIT),
      // same as the sibling fact-list arms — a post-merge filter would let a
      // private newest row consume a limit slot and hide an older world row.
      rows = mergeNewest(
        await Promise.all(factSources.map(src =>
          ctx.engine.listSupersessions(src, { since: since ?? undefined, limit: activeFactOps?.hasExclusions ? Math.min(limit * 2, MAX_SEARCH_LIMIT) : limit, visibility, excludePrivate, eligibility }),
        )),
        // v0.46 (#3014): matches the engine's ORDER BY COALESCE(expired_at,
        // valid_until) — ontology supersessions carry valid_until only.
        (rec) => rec.expired_at ?? rec.valid_until ?? rec.created_at,
      );
    } else if (savedStart) {
      savedWindow = await readSavedWindow(ctx, factSources, savedStart, limit, entityParam, { ...listOpts, sessionId: sessionParam ?? undefined });
      ({ rows, ambiguousEntity, mergedSources } = savedWindow);
    } else if (since) {
      // Composed window: `since` ANDs onto `entity` and/or `session_id` in
      // ONE engine query, so the time cutoff lands before the SQL LIMIT. The
      // window is measured on EVENT time, COALESCE(valid_from, created_at),
      // exactly like the since-only arm: "what happened to this entity (or
      // in this session) since T" is a question about when the underlying
      // events occurred, not about when a batch extraction wrote the rows.
      const { resolveEntityForCaller } = await import('../entities/resolve.ts');
      const resolvedLists = await Promise.all(factSources.map(async (src) => {
        const entitySlug = entityParam ? ((await resolveEntityForCaller(ctx.engine, src, entityParam, { excludePrivate }))?.slug ?? entityParam) : undefined;
        const rows = await readEntityFacts(ctx, src, entitySlug, entityParam, MAX_SEARCH_LIMIT,
          s => ctx.engine.listFactsSince(src, since, { ...listOpts, eventTime: true, includeUndated: p.include_undated === true, entitySlug: s, sessionId: sessionParam ?? undefined }));
        return { slug: entitySlug, rows };
      }));
      ({ ambiguousEntity, mergedSources } = await namesakesOrMerge(ctx, entityParam ? await unlinkedNamesakes(ctx.engine, resolvedLists.map(l => l.rows.map(r => ({ ...r, entity_slug: l.slug ?? r.entity_slug })))) : null));
      rows = ambiguousEntity ? [] : mergeNewest(resolvedLists.map(l => l.rows), byEventTime);
    } else if (entityParam) {
      const { resolveEntityForCaller } = await import('../entities/resolve.ts');
      const resolvedLists = await Promise.all(factSources.map(async (src) => {
        const slug = (await resolveEntityForCaller(ctx.engine, src, entityParam, { excludePrivate }))?.slug ?? entityParam;
        return { slug, rows: await readEntityFacts(ctx, src, slug, entityParam, MAX_SEARCH_LIMIT, s => ctx.engine.listFactsByEntity(src, s!, { ...listOpts, sessionId: sessionParam ?? undefined })) };
      }));
      ({ ambiguousEntity, mergedSources } = await namesakesOrMerge(ctx, await unlinkedNamesakes(ctx.engine, resolvedLists.map(l => l.rows.map(r => ({ ...r, entity_slug: l.slug }))))));
      rows = ambiguousEntity ? [] : mergeNewest(resolvedLists.map(l => l.rows), (rec) => rec.valid_from ?? rec.created_at);
    } else if (sessionParam) {
      rows = mergeNewest(
        await Promise.all(factSources.map(src =>
          ctx.engine.listFactsBySession(src, sessionParam, listOpts),
        )),
        byCreated,
      );
    } else {
      // No filter: return recent across the granted source(s).
      rows = mergeNewest(
        await Promise.all(factSources.map(src =>
          ctx.engine.listFactsSince(src, EARLIEST_FACT_EVENT_TIME, { ...listOpts, eventTime: true, includeUndated: true }),
        )),
        byEventTime,
      );
    }

    // extract-conversation-facts writes durable audit checkpoint rows
    // (source = TERMINAL_AUDIT_SOURCE / NON_EXTRACTABLE_AUDIT_SOURCE) into
    // the facts table. They are checkpoints, not user facts. Every arm
    // above already passes excludeAuditRows: true (SQL-level, both
    // engines, keyed on `source` not `fact` text) — this client-side
    // filter is belt-and-braces defense in depth, not the primary guard.
    rows = rows.filter((r) => !(AUDIT_ROW_SOURCES as readonly string[]).includes(r.source));
    if (p.supersessions !== true && !ranking) rows = await applySlotEnds(ctx.engine, factScope, rows, { activeOnly: !includeExpired && !savedWindow, entities: entityParam ? factSources.map(src => ({ source_id: src, slugs: [...new Set(rows.flatMap(r => (r.source_id === src && r.entity_slug ? [r.entity_slug] : [])))] })) : undefined }); // GST-3170: read-time slot ends

    // Engines apply grep in SQL (pre-limit). This client-side pass stays only
    // as the filter for the supersessions branch, which bypasses FactListOpts.
    if (grep && p.supersessions === true) rows = rows.filter(r => r.fact.toLowerCase().includes(grep));
    if (!ranking && activeFactOps?.hasExclusions) rows = rows.filter(r => !matchesNegativeFilter(r.fact, activeFactOps));
    if (!ranking) rows = (await collapseFactReads(ctx.engine, rows)).slice(0, limit);
    // v0.32: optional pending-consolidation count piggy-backed on the recall
    // response. Single round trip on thin-client; omitted when not requested
    // so existing callers see no shape change. Sums over the SAME factSources
    // set the fact arms fan out across — a federated caller's pending count
    // must cover every granted source, not just the scalar sourceId.
    let pending_consolidation_count: number | undefined;
    if (p.include_pending === true) {
      try {
        const counts = await Promise.all(
          factSources.map(src => ctx.engine.countUnconsolidatedFacts(src)),
        );
        pending_consolidation_count = counts.reduce((a, b) => a + b, 0);
      } catch (e) {
        // Best-effort: if the count query fails we still return facts. Field
        // stays undefined so callers can tell the difference between "0
        // pending" and "we couldn't ask."
        process.stderr.write(
          `[recall] countUnconsolidatedFacts failed: ${(e as Error).message}\n`,
        );
      }
    }

    // ── MEMORY_VERBS v1 — query arm (G1B superset). Hybrid search over pages
    // when `query` is present; degrades to keyword-only with a note (never an
    // error) when no embedding provider is configured [F-B].
    const budgetTokens =
      typeof p.budget_tokens === 'number' && Number.isFinite(p.budget_tokens) && p.budget_tokens > 0
        ? Math.floor(p.budget_tokens)
        : null;

    let searchResults: SearchResult[] = [];
    let searchDegraded: string | undefined;
    let pageSearchCounted = false;
    let delivery: DeliveryMeta | undefined, chunkDateHeader = false, chunkDateUnavailable = false;
    const evidencePlan = pageQuery ? await recallEvidencePlan(ctx, p) : null;
    const rankCutOpts: Pick<HybridSearchOpts, 'pageRankCut'> = evidencePlan?.rankCut ? { pageRankCut: evidencePlan.rankCut } : {};
    if (pageQuery && !readsNoSource) {
      // #3242 parity (#4707): widen unqualified callers across federated sources; #4352: enforce private visibility.
      const searchScope = { ...scope, ...(eligibility.floor ? { minTrust: eligibility.floor } : {}), ...(eligibility.suppressFlagged ? { suppressFlagged: true } : {}) };
      const pageCleanQuery = queryOps?.cleanQuery ?? pageQuery;
      ({ rows: searchResults, keywordOnly: searchDegraded, searched: pageSearchCounted } = await recallPageRows(ctx, pageQuery, limit, excludePrivate, searchScope, rankCutOpts, pageDates, queryOps));
      bumpLastRetrievedAt(ctx.engine, searchResults.map(r => r.page_id));
      const readScope = { ...searchScope, excludePrivate, requireSafeChunks: appliesRemoteReadPolicy(ctx.remote) };
      let passages: ReadonlySet<number> | undefined;
      if ((await withLongPagePolicy(ctx.engine, evidencePlan))?.passages) ({ results: searchResults, passages } = await showMatchingPassages(ctx.engine, searchResults, pageCleanQuery, readScope, RECALL_PASSAGES, { fitted: evidencePlan?.answerTokens !== undefined, summarizeCalls: appliesRemoteReadPolicy(ctx.remote) }));
      const applied = recallDeliveryPlan(effectivePlan(evidencePlan, searchResults), p.budget_policy, queryText, budgetTokens, rows);
      if (applied) {
        ({ results: searchResults, delivery } = await deliverEvidence(ctx.engine, searchResults, applied, readScope, { query: pageCleanQuery, ...(passages ? { passages } : {}) }));
        if (queryOps?.hasExclusions) searchResults = filterExcludedRows(searchResults, queryOps, delivery?.date_header === true);
      }
      searchResults = await stampPageTrust(ctx.engine, searchResults, eligibility.floor, undefined, worldOnlyFacts(ctx.remote), delivery?.date_header === true);
      if (!applied && searchResults.length > 0) ({ rows: searchResults, dateHeader: chunkDateHeader, unavailable: chunkDateUnavailable } = await attachChunkDateHeaders(ctx.engine, searchResults));
    } else if (activeFactOps) { const opMeta = safeOperatorsMeta(activeFactOps); if (opMeta) ctx.emitResponseMeta?.('retrieval', { operators: opMeta }); }

    // Pack what is delivered: results redacted for all; facts for remote only (localVerbatim).
    const view = redactRetrievalOutput([{ facts: rows.map(r => ({ fact: r.fact, context: r.context, source: r.source })), results: searchResults }], {}).results[0];
    searchResults = view.results;
    const quoted = await quoteRecall(ctx, rows, view.facts, searchResults, delivery, chunkDateHeader); rows = quoted.facts; searchResults = quoted.results;
    if (quoted.withheld) delete savedWindow?.fields.resume_after;

    let packedFacts = rows;
    let packedResults = searchResults;
    let budgetUsed: number | undefined;
    let droppedCount: number | undefined;
    const queryFirst = p.budget_policy === 'query_first' && queryText !== null && budgetTokens !== null;
    if (queryFirst) {
      const resultsPack = budgetTokens > 0
        ? packToBudget(searchResults, recallResultCost(delivery), budgetTokens)
        : { items: [] as SearchResult[], meta: { used: 0, dropped: searchResults.length } };
      packedResults = resultsPack.items;
      const remaining = budgetTokens - resultsPack.meta.used;
      const factsPack = remaining > 0
        ? packToBudget(rows, r => estimateTokens(r.fact), remaining)
        : { items: [] as FactRows, meta: { used: 0, dropped: rows.length } };
      packedFacts = factsPack.items;
      budgetUsed = resultsPack.meta.used + factsPack.meta.used;
      droppedCount = resultsPack.meta.dropped + factsPack.meta.dropped;
    } else if (budgetTokens !== null) {
      const factsPack = packToBudget(rows, r => estimateTokens(r.fact), budgetTokens);
      packedFacts = factsPack.items;
      const remaining = budgetTokens - factsPack.meta.used;
      const resultsPack =
        remaining > 0
          ? packToBudget(searchResults, recallResultCost(delivery), remaining)
          : { items: [] as SearchResult[], meta: { budget: 0, used: 0, dropped: searchResults.length, kept: 0 } };
      packedResults = resultsPack.items;
      budgetUsed = factsPack.meta.used + resultsPack.meta.used;
      droppedCount = factsPack.meta.dropped + resultsPack.meta.dropped;
    }

    const grouped = ranking?.groupByEntity ? groupFactsByEntity(packedFacts, ranking, p, ctx.emitNotice) : null; if (grouped) packedFacts = grouped.rows; // #2953: reorders delivered facts only
    const budgetPacking = recallBudgetPacking(p.budget_policy, queryText, budgetTokens, { rows, packedFacts, searchResults, packedResults }, recallResultCost(delivery)), contested: ContestedLookup = {};

    let observedUnavailable = false;
    const fullMeta = includeFullMeta(ctx, p);
    const out = {
      facts: await withDecideContested(ctx.engine, await withFactDateHeaders(ctx.engine, await stampRowTrust(ctx.engine, 'facts', packedFacts.map(r => ({ // #5575 A6 trust labels; GBRA-216 dp contested
        id: r.id,
        fact: r.fact,
        kind: r.kind,
        entity_slug: r.entity_slug,
        source_id: r.source_id,
        visibility: r.visibility,
        // v0.31.2: notability surfaced to recall consumers (CLI, MCP, admin).
        // Pre-v46 brains return 'medium' via the row mapper's fallback so the
        // contract stays total.
        notability: r.notability,
        valid_from: r.valid_from?.toISOString() ?? null,
        valid_until: r.valid_until?.toISOString() ?? null,
        expired_at: r.expired_at?.toISOString() ?? null,
        superseded_by: r.superseded_by,
        consolidated_at: r.consolidated_at?.toISOString() ?? null,
        consolidated_into: r.consolidated_into,
        source: r.source,
        source_session: r.source_session,
        // #4206: provenance context (e.g. extract_facts' source_slug) rides
        // the recall projection like every other provenance field.
        context: r.context,
        confidence: r.confidence,
        created_at: r.created_at.toISOString(),
        // MEMORY_VERBS v1 additive fields (G1B). `fact_id` is the opaque
        // STRING id the `forget` verb accepts (legacy numeric `id` stays for
        // pre-v1 consumers — legacy fields are frozen byte-equal). `provenance`
        // is the protocol name for the stored source attribution.
        fact_id: String(r.id),
        provenance: r.source, ...(r.attributed_to ? { attributed_to: r.attributed_to } : {}), ...(r.quoted ? { quoted: r.quoted } : {}), ...recallClaimColumns(r),
        ...(r.entity_slugs ? { entity_slugs: r.entity_slugs } : {}), ...(r.collapsed_count ? { collapsed_count: r.collapsed_count } : {}),
        ...(ranking ? { relevance: ranking.relevance.get(r.id), ...(ranking.weighting ? { rank_score: ranking.weighting.rank.get(r.id), confidence_factor: ranking.weighting.factor.get(r.id) } : {}) } : {}),
      })), f => f.id), { excludePrivate, minTrust: eligibility.floor, suppressFlagged: eligibility.suppressFlagged }, () => { observedUnavailable = true; }), { remote: worldOnlyFacts(ctx.remote), excludePrivate, eligibility }, contested),
      total: packedFacts.length,
      facts_order: ranking ? 'relevance' : 'newest', ...savedWindow?.fields,
      ...(quoted.withheld ? { facts_degraded: { reason: 'saved_facts_withheld' } } : ranking?.degraded || contested.degraded || observedUnavailable
        ? { facts_degraded: { ...(observedUnavailable ? { reason: 'fact_observed_date_unavailable' } : {}), ...contested.degraded, ...ranking?.degraded } } : {}),
      ...(chunkDateUnavailable ? { date_header_unavailable: true } : {}), ...(ranking?.calibration ? { facts_calibration: ranking.calibration } : {}), ...(ranking?.belowFloor ? { facts_below_floor: ranking.belowFloor } : {}),
      ...grouped?.fields, ...(ambiguousEntity ? { ambiguous_entity: { candidates: ambiguousEntity, suggestion: AMBIGUOUS_ENTITY_SUGGESTION } } : {}),
      ...(mergedSources ? { merged_sources: mergedSources } : {}), // GST-2898 D3-B: the facts carry each source_id
      ...(pending_consolidation_count !== undefined ? { pending_consolidation_count } : {}),
      // MEMORY_VERBS v1 envelope (G1B superset — additive on every response).
      protocol_version: MEMORY_VERBS_VERSION,
      ...(queryText || searchResults.length > 0
        ? {
            results: packedResults.map(r => {
              const delivered = recallDeliveredField(r.delivered, fullMeta);
              const contentDate = contentChunkDate(r);
              return {
                slug: r.slug, title: r.title, chunk: r.chunk_text, evidence: r.evidence, create_safety: r.create_safety, provenance: r.slug,
                ...(contentDate ? { effective_date: contentDate, effective_date_source: r.effective_date_source } : {}),
                ...((r.source_id ?? scalarSource) ? { source_id: r.source_id ?? scalarSource } : {}), // #4830: scalar source or absent on federated
                ...(delivered ? { delivered } : {}), ...(r.quoted ? { quoted: r.quoted } : {}),
                ...(r.matched_alias ? { matched_alias: r.matched_alias } : {}),
                ...(r.more_matches ? { more_matches: r.more_matches } : {}),
                ...(r.relational ? { relational: r.relational } : {}),
                ...(r.superseded ? { superseded: true, ...(r.superseded_by ? { superseded_by: r.superseded_by } : {}) } : {}), ...(r.superseded_claim ? { superseded_claim: r.superseded_claim } : {}),
                ...(r.trust_tier ? { trust_tier: r.trust_tier, origin: r.origin, ...(r.unconfirmed ? { unconfirmed: true } : {}) } : {}),
              };
            }),
            ...(searchDegraded ? { search_degraded: searchDegraded } : {}),
            ...(searchDegraded ? {} : await searchAnswerFeedback(ctx, 'recall', packedResults)),
          }
        : {}),
      ...(budgetTokens !== null
        ? { budget_tokens: budgetTokens, budget_used: budgetUsed, dropped_count: droppedCount }
        : {}),
      ...(budgetPacking ? { budget_packing: budgetPacking } : {}),
      ...(delivery && (fullMeta || shouldKeepDeliveryMeta(delivery)) ? { delivery } : {}),
      ...((await searchAttachedLibrariesForOp(ctx, p, { queryText: queryText ?? '', trustFloor: eligibility.floor }).then((lb) => (lb ? { library_evidence: lb } : {})))),
    };
    recordRecallOutcome(out);
    if (!pageSearchCounted) recordLookupTelemetry(ctx.engine, RECALL_TELEMETRY_MODE);
    return maxChars === null ? out : boundRecallChars(out, maxChars);
  },
};

/**
 * One source's facts about an entity, read under every slug they may be saved
 * under (the page, its identity siblings, its bare subject slug and the key of `named`, the name asked for,
 * mentions/siblings.ts), newest event first, cut at `limit`.
 */
async function readEntityFacts<R extends { valid_from?: Date | string | null; created_at?: Date | string | null }>(ctx: OperationContext, src: string,
  slug: string | undefined, named: string | null | undefined, limit: number, read: (slug: string | undefined) => Promise<R[]>): Promise<R[]> {
  const { factEntitySlugs } = await import('../mentions/siblings.ts');
  const slugs = slug ? await factEntitySlugs(ctx.engine, src, slug, { named, excludePrivate: appliesRemoteReadPolicy(ctx.remote) }).catch(() => [slug]) : [undefined];
  const time = (r: R) => { const v = r.valid_from ?? r.created_at; return (v instanceof Date ? v.getTime() : v ? Date.parse(String(v)) : 0) || 0; };
  return (await Promise.all(slugs.map(read))).flat().sort((a, b) => time(b) - time(a)).slice(0, limit);
}

const AMBIGUOUS_ENTITY_SUGGESTION = 'These are different entities in different sources. Pass source_id to read one, or link them with entity_identity_link if they are the same.';

const ENTITIES_ANY_OF: ParamDef[] = [{ type: 'array', items: { type: 'string' } }, { type: 'string' }];
function parseEntityList(v: unknown, op = 'context_pack'): string[] {
  const list = typeof v === 'string' ? parseJsonStringArray(v) ?? v.split(',') : v ?? [];
  if (Array.isArray(list) && list.every((x) => typeof x === 'string')) return list.map((x) => x.trim()).filter(Boolean);
  throw verbError('invalid_params', `${op}: entities must be an array of strings or a comma-separated string.`, 'Pass entities as a string array, e.g. ["people/alice-example", "companies/acme-example"], or as "people/alice-example, companies/acme-example".');
}

// #4761: price the RENDERED line (+ newline), never raw fields; packToBudget treats <= 0 as uncapped, so drop explicitly.
const lineCost = (line: string) => estimateTokens(line + '\n');
const dropAll = <T>(items: T[]) => ({ items: [] as T[], meta: { budget: 0, used: 0, dropped: items.length, kept: 0 } });

/**
 * #6146: the stored provenance (`facts.source`, what `remember --provenance`
 * wrote) of the facts a pack or delta delivers, in one batched read keyed by
 * the facts' own ids, so hot memory (and every MCP `_meta`) stays unchanged.
 * Fail-soft like the rest of the pack: a failed read leaves `provenance` null.
 */
async function withProvenance<T extends { id: number }>(engine: BrainEngine, sourceScope: string | readonly string[], facts: T[]): Promise<Array<T & { provenance: string | null }>> {
  if (facts.length === 0) return [];
  const rows = await engine.executeRaw<{ id: number | string; source: string | null }>(
    Array.isArray(sourceScope) ? 'SELECT id, source FROM facts WHERE source_id = ANY($1::text[]) AND id = ANY($2::bigint[])' : 'SELECT id, source FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[])',
    [Array.isArray(sourceScope) ? [...sourceScope] : sourceScope, facts.map((f) => f.id)],
  ).catch(() => []);
  const byId = new Map(rows.map((r) => [Number(r.id), r.source]));
  return facts.map((f) => ({ ...f, provenance: byId.get(f.id) ?? null }));
}

/** context_pack `intent` values; pinned equal to proactive-brief.ts BRIEF_INTENTS by test (kept literal so this module stays import-light). */
export const BRIEF_INTENTS = ['meeting', 'reply'] as const;

const context_pack: Operation = {
  name: 'context_pack',
  mutating: false,
  idempotent: true,
  outputRedaction: { retrieval: { localVerbatim: ['facts'] } },
  description: 'Core memory, cards, threads, facts (max 8 entities, zero LLM). Call at session start or compaction.',
  params: {
    entities: { type: 'string', anyOf: ENTITIES_ANY_OF, description: 'Slugs/names as array or CSV (max 8).' },
    budget_tokens: { type: 'number', description: 'Token cap.' },
    since: { type: 'string', description: 'Open-thread events after this ISO time.', fullSurfaceOnly: true },
    session_id: { type: 'string', description: 'Opaque session id.', fullSurfaceOnly: true },
    include_private: { type: 'boolean', description: 'false leaves out private notes; only the brain owner gets them.', fullSurfaceOnly: true },
    min_trust: MIN_TRUST_PARAM,
    include_quarantined: { type: 'boolean', description: 'Admin or memory_confirm: quarantined cards.', fullSurfaceOnly: true },
    counterparty: { type: 'string', description: 'Person or company (name or slug): adds a pulled brief of dated items about them.', fullSurfaceOnly: true },
    intent: { type: 'string', enum: [...BRIEF_INTENTS], description: 'With counterparty: the task the brief is for.', fullSurfaceOnly: true },
    source_id: { type: 'string', description: 'Resolve entities in this source only. Default: your source first, then every source you can read.', fullSurfaceOnly: true },
    source_ids: { ...SOURCE_IDS_PARAM, description: 'Resolve entities in these sources only.', fullSurfaceOnly: true },
    entity_refs: { type: 'array', items: { type: 'object', properties: { source_id: { type: 'string' }, slug: { type: 'string' } } },
      description: 'Source-qualified entities: [{"source_id":"wiki","slug":"people/alice-example"}].', fullSurfaceOnly: true },
    prefer_source_id: { type: 'string', description: 'Source to try first (thin clients send .gbrain-source here); never narrows.', fullSurfaceOnly: true },
    profile: { type: 'boolean', description: 'true: add your own profile (facets, constraints, relationships, preferences).', fullSurfaceOnly: true },
    include_rules: { type: 'boolean', description: 'true: add your confirmed standing rules (rules field).', fullSurfaceOnly: true, actsWhenTrue: true },
    at_risk: { type: 'boolean', description: 'true: add what needs you this week at home and on your teams (at_risk field).', fullSurfaceOnly: true, actsWhenTrue: true },
    project: { type: 'string', description: 'Authorized project scope for project-scoped bounded memory items.', fullSurfaceOnly: true },
    window: { type: 'string', description: "For session hooks: recent 'user:'/'assistant:' turns. Only the brain owner's connection gets the notes that fit; session says whose it is.", fullSurfaceOnly: true },
    prior_context: { type: 'string', description: 'With window: context already shown, not repeated.', fullSurfaceOnly: true },
  },
  scope: 'read',
  verb: true,
  cliHints: { name: 'context-pack' },
  annotations: { title: 'context_pack (boundary bundle)', readOnlyHint: true },
  handler: async (ctx, p) => typeof p.window === 'string' && appliesRemoteReadPolicy(ctx.remote) ? (await import('../context/own-session.ts')).ownerTurn(ctx, p.window, p) : (await import('../context/own-session.ts')).withPackPrivacy(ctx, p.include_private, async (includePrivate, declined, asOwner) => {
    const { assembleContextPack, renderPack, isThreadAfter, PACK_DEFAULT_MAX_ENTITIES, renderCardLine, renderThreadLine, renderFactLine, packHeaderCost,
      renderNewerMentionLines, ENTITY_FACTS_HEADER } = await import('../context/turn-context.ts');
    const { NEWER_MENTIONS_HEADER } = await import('../mentions/newer-mentions.ts');
    const rawSince = typeof p.since === 'string' && p.since.trim() ? p.since : undefined;
    if (rawSince !== undefined && !Number.isFinite(Date.parse(rawSince))) {
      throw verbError(
        'invalid_params',
        `context_pack: since is not a parseable timestamp: "${rawSince.slice(0, 60)}"`,
        `Pass an ISO 8601 datetime, e.g. ${paramUse(ctx, 'since', '2026-08-11T00:00:00Z')}.`,
      );
    }
    // Normalize to ISO (red-team F4): the filter + rendered text use it.
    const since = rawSince !== undefined ? new Date(Date.parse(rawSince)).toISOString() : undefined;
    // Echo the CAPPED list (pre-landing review): the assembler bundles at most
    // PACK_DEFAULT_MAX_ENTITIES, so echoing more would claim entities were
    // bundled that produced no cards.
    const allNames = parseEntityList(p.entities);
    const names = allNames.slice(0, PACK_DEFAULT_MAX_ENTITIES);
    // #6723: names resolve across the readable sources (home first) unless source_id or source_ids names them; entity_refs name their source.
    const { ambientMissNotice, entityRefs, entitySources } = await import('../verbs/entity-source.ts');
    const walk = await entitySources(ctx, p, 'context_pack');
    const named = (await import('../access/scope-read.ts')).currentReadMode() !== undefined;
    const sourceId = named ? walk.home : readHomeSource(ctx);
    const allRefs = await entityRefs(ctx, p.entity_refs, PACK_DEFAULT_MAX_ENTITIES);
    const refs = allRefs.slice(0, PACK_DEFAULT_MAX_ENTITIES - names.length);
    const entities = [...names, ...refs.map((r) => r.name)];
    const budgetTokens =
      typeof p.budget_tokens === 'number' && Number.isFinite(p.budget_tokens) && p.budget_tokens > 0
        ? Math.floor(p.budget_tokens)
        : null;
    const boundedMod = await import('../context/context-pack-bounded.ts');
    const preAuthOpaque = await boundedMod.precheckPackBoundedAuth(ctx, { protocolVersion: MEMORY_VERBS_VERSION, requestedSources: [...walk.sources, ...refs.map((r) => r.sourceId)], entities, budgetTokens });
    if (preAuthOpaque) return preAuthOpaque;
    const packNotices: Notice[] = [];
    const eligibility = await proactiveEligibility(ctx, 'context_pack', { minTrust: p.min_trust });
    const includeQuarantined = p.include_quarantined === true && (!appliesRemoteReadPolicy(ctx.remote) || hasScope(ctx.auth?.scopes ?? [], 'admin') || hasScope(ctx.auth?.scopes ?? [], MEMORY_CONFIRM_SCOPE));
    // Wave 5 D5 pull brief: only when the caller names a counterparty (the
    // push switch is not read; nothing changes for a caller that does not
    // pass it). Open loops are trusted-local only; the change arm is
    // world-only except for the brain owner.
    const pullBrief = await (await import('../context/pack-brief.ts')).contextPackBrief(ctx, p, { sourceId, includePrivate, eligibility });
    const res = entities.length === 0
      ? { cards: [], facts: [], text: '', pointers: [], factsCount: 0 } as unknown as Awaited<ReturnType<typeof assembleContextPack>>
      : await assembleContextPack(ctx.engine, {
        sourceId,
        since,
        // Past the cap too: the assembler reads the first ones and its text names the rest.
        entities: allNames,
        sources: walk.sources,
        entityRefs: allRefs,
        sessionId: typeof p.session_id === 'string' ? p.session_id : ctx.sessionId,
        includePrivate,
        maxEntities: PACK_DEFAULT_MAX_ENTITIES,
        eligibility,
        // #5575 ENG-15: same rule as get_page: quarantined cards only on an authorized explicit ask.
        includeQuarantined,
        untrusted: appliesRemoteReadPolicy(ctx.remote),
        fallbackToKeyword: true, boundedMemory: { enabled: false, surface: 'context_pack_pull' },
      });
    // Always-loaded core tier (core-memory.ts): owner-designated pages of
    // `default` plus this source, inside the caller's grant; it packs first.
    const { loadCoreBlock } = await import('../core-memory.ts');
    const allowed = named ? [sourceId] : ctx.auth?.allowedSources?.length ? ctx.auth.allowedSources : ctx.auth?.hasSourceGrant === true ? [sourceId]
      : appliesRemoteReadPolicy(ctx.remote) ? (ctx.localFederatedSourceIds ?? [sourceId]) : null;
    const core = await loadCoreBlock(ctx.engine, { sessionSourceId: sourceId, allowedSources: allowed, excludePrivate: !includePrivate, forCaller: true, eligibility, remote: appliesRemoteReadPolicy(ctx.remote) })
      .catch(() => null);
    // budget_tokens bounds the core block and the brief in `text`; the core and brief fields keep them whole.
    const { briefText, coreText } = (await import('../context/core-budget.ts')).packHeadWithinBudget(pullBrief?.text ?? '', core, budgetTokens === null ? null : budgetTokens - packHeaderCost());
    const headTokens = estimateTokens(coreText) + estimateTokens(briefText);
    const withheld = (res.suppressed?.withheld ?? 0) + (core?.activation_withheld ?? 0);
    const suppressionNotice = activationSuppressionNotice(withheld, 'this context pack');
    if (suppressionNotice) packNotices.push(suppressionNotice);
    const rawFacts = await withProvenance(ctx.engine, sourceId, res.facts ?? []);
    const { readPackReferences, renderRecordLines, RECORDS_HEADER } = await import('../verbs/entity-references.ts');
    type PackRefs = Awaited<ReturnType<typeof readPackReferences>>;
    const packRefs: PackRefs = await readPackReferences(ctx.engine, sourceId, res.cards ?? [], { remote: !includePrivate, eligibility, surfaceCeiling: ctx.surfaceCeiling,
      emitNotice: (n) => packNotices.push(n) }).catch((): PackRefs => ({ bySlug: new Map(), notice: null }));
    if (packRefs.notice) packNotices.push(packRefs.notice);
    const ambientNotice = ambientMissNotice('context_pack', walk, (res.cards ?? []).filter((c) => c.entity.source_id !== walk.ambient?.sourceId && !refs.some((r) => r.sourceId === c.entity.source_id && r.name === c.entity.slug))
      .map((c) => ({ name: c.entity.title, foundIn: c.entity.source_id })));
    if (ambientNotice) packNotices.push(ambientNotice);
    // F3 (`entity.row_page_status`, default on): each card and newer-mentions row carries its page's frontmatter `status` (pull verb only).
    const { readRowPageStatus } = await import('../entity-references-config.ts');
    const { readPageStatusByRef } = await import('../mentions/referrers.ts');
    // #6723: every card, and its newer-mention rows, reads its own source.
    const statusRefs = (res.cards ?? []).flatMap((c) => [c.entity.slug, ...(c.newer_mentions?.rows ?? []).map((r) => r.slug)].map((slug) => ({ source_id: c.entity.source_id, slug })));
    const { resolveExcludePrivatePages } = await import('../search/private-visibility.ts');
    const pageStatus = statusRefs.length && await readRowPageStatus(ctx.engine)
      ? await readPageStatusByRef(ctx.engine, statusRefs, { excludePrivate: await resolveExcludePrivatePages(ctx.engine, includePrivate ? false : undefined), includeQuarantined })
        .catch(() => new Map<string, string>())
      : new Map<string, string>();
    const statusOf = (src: string, slug: string) => { const value = pageStatus.get(`${src}:${slug}`); return value ? { page_status: value } : {}; };
    const withRefs = (res.cards ?? []).map((c) => ({
      ...c, ...packRefs.bySlug.get(`${c.entity.source_id}:${c.entity.slug}`), ...statusOf(c.entity.source_id, c.entity.slug),
      ...(c.newer_mentions ? { newer_mentions: { ...c.newer_mentions, rows: c.newer_mentions.rows.map((r) => ({ ...r, ...statusOf(c.entity.source_id, r.slug) })) } } : {}),
    }));
    // #6724: the packed cards' own facts (each read in its card's source, world-only for a remote caller).
    const rawEntityFacts = res.entityFacts ?? [];
    const view = redactRetrievalOutput([{ cards: withRefs, facts: rawFacts, entity_facts: rawEntityFacts }], {}).results[0];
    let cards = view.cards;
    let facts = view.facts;
    let entityFacts = view.entity_facts;
    // The SAME since filter the assembler applied (pre-landing review: the raw
    // flatMap silently dropped the documented `since` contract from the
    // structured array whenever budget packing ran) — shared with the card
    // cost below, since a card's rendered threads ride its budget.
    const threadsOf = (c: (typeof cards)[number]) =>
      (c.open_threads ?? []).filter((t) => !since || isThreadAfter(t, since));
    let droppedCount: number | undefined;
    const profilePack = p.profile === true ? await (await import('../profile/read.ts')).contextPackProfile(ctx, walk.sources, budgetTokens === null ? null : budgetTokens - packHeaderCost() - headTokens, eligibility, declined, asOwner) : null;
    let gapLine = res.gapLine;
    if (budgetTokens !== null) {
      // #4761: reserve the envelope + headers, then price each card as its
      // rendered line plus its rendered (since-filtered) thread lines.
      const room = budgetTokens - packHeaderCost() - headTokens - (profilePack?.used ?? 0);
      // #13257: what was not read is said inside the budget too. What only did not fit is counted in dropped_count.
      const gapCost = gapLine ? lineCost('') + lineCost(gapLine) : 0;
      if (gapCost > room) gapLine = undefined;
      const itemBudget = gapLine ? room - gapCost : room;
      const cardCost = (c: (typeof cards)[number]) =>
        lineCost(renderCardLine(c, walk.home, appliesRemoteReadPolicy(ctx.remote))) + threadsOf(c).reduce((n, t) => n + lineCost(renderThreadLine(t)), 0);
      const cardPack = itemBudget > 0 ? packToBudget(cards, cardCost, itemBudget) : dropAll(cards);
      cards = cardPack.items;
      // #6724: a dropped card's facts go with it; entity facts pack before hot memory, and a fact in both is priced once.
      const packed = new Set(cards.map((c) => `${c.entity.source_id}:${c.entity.slug}`));
      const ofPacked = entityFacts.filter((e) => packed.has(`${e.source_id}:${e.slug}`));
      const entityBudget = itemBudget - cardPack.meta.used - (ofPacked.length ? lineCost('') + lineCost(ENTITY_FACTS_HEADER) : 0);
      const entityPack = entityBudget > 0 ? packToBudget(ofPacked, (e) => lineCost(renderFactLine(e)), entityBudget) : dropAll(ofPacked);
      entityFacts = entityPack.items;
      const shown = new Set(entityFacts.map((e) => e.id));
      const remaining = entityBudget - entityPack.meta.used;
      const factPack = remaining > 0 ? packToBudget(facts, (f) => (shown.has(f.id) ? 0 : lineCost(renderFactLine(f))), remaining) : dropAll(facts);
      facts = factPack.items;
      // Newer mentions pack last, into what cards and facts left; a card whose block does not fit keeps its card line.
      const mentionBudget = remaining - factPack.meta.used - lineCost('') - lineCost(NEWER_MENTIONS_HEADER);
      const withMentions = cards.filter((c) => c.newer_mentions);
      const mentionPack = mentionBudget > 0
        ? packToBudget(withMentions, (c) => renderNewerMentionLines(c, walk.home, appliesRemoteReadPolicy(ctx.remote)).reduce((n, l) => n + lineCost(l), 0), mentionBudget)
        : dropAll(withMentions);
      const keptMentions = new Set(mentionPack.items);
      cards = cards.map((c) => (c.newer_mentions && !keptMentions.has(c) ? { ...c, newer_mentions: undefined } : c));
      // Records pack last, into what everything else left; a card whose records do not fit keeps its count.
      const recordBudget = mentionBudget - mentionPack.meta.used - lineCost('') - lineCost(RECORDS_HEADER);
      const withRecords = cards.filter((c) => renderRecordLines(c).length);
      const recordPack = recordBudget > 0
        ? packToBudget(withRecords, (c) => renderRecordLines(c).reduce((n, l) => n + lineCost(l), 0), recordBudget)
        : dropAll(withRecords);
      const keptRecords = new Set(recordPack.items);
      cards = cards.map((c) => (renderRecordLines(c).length && !keptRecords.has(c) ? { ...c, records: undefined, sibling_records: undefined } : c));
      droppedCount = cardPack.meta.dropped + (view.entity_facts.length - entityFacts.length) + factPack.meta.dropped;
    }
    const open_threads = cards.flatMap(threadsOf);
    // Re-render the injectable block from the FINAL sets (adversarial review):
    // `text` is what harnesses inject, so it must honor the same budget the
    // structured arrays report — the assembler's pre-budget rendering would
    // overrun the declared budget_tokens. budget_used reports that text.
    const recordLines = cards.flatMap(renderRecordLines);
    const basePack = entities.length === 0 ? '' : budgetTokens !== null ? renderPack(cards, open_threads, facts, undefined, walk.home, entityFacts, appliesRemoteReadPolicy(ctx.remote), gapLine) : res.text;
    const packText = recordLines.length ? [basePack, ['', RECORDS_HEADER, ...recordLines].join('\n')].filter(Boolean).join('\n') : basePack;
    const text = [coreText, briefText, profilePack?.text ?? '', packText].filter(Boolean).join('\n\n');
    const budgetUsed = budgetTokens !== null ? estimateTokens(text) : undefined;

    return boundedMod.finalizePackOpWithBoundedMemory(ctx, {
      protocol_version: MEMORY_VERBS_VERSION,
      entities,
      cards: cards.map((c) => ({
        slug: c.entity.slug,
        source_id: c.entity.source_id,
        title: c.entity.title,
        type: c.entity.type,
        ...(c.page_status ? { page_status: c.page_status } : {}),
        summary: c.quarantined && c.summary ? renderTrustedText(c.summary, { trust_tier: 'external_untrusted', origin: 'quarantined' }) : c.summary,
        open_threads: c.open_threads,
        edges: c.edges,
        backlink_count: c.backlink_count,
        ...(c.relationship_note ? { relationship_note: c.relationship_note } : {}),
        ...(c.trust_tier ? { trust_tier: c.trust_tier, origin: c.origin } : {}),
        ...(c.quarantined ? { quarantined: true } : {}),
        ...(c.unconfirmed ? { unconfirmed: true } : {}),
        ...(c.newer_mentions ? { newer_mentions: c.newer_mentions } : {}),
        ...(c.referenced_by_count !== undefined ? { referenced_by_count: c.referenced_by_count } : {}),
        ...(c.records ? { records: c.records } : {}),
        ...(c.sibling_records ? { sibling_records: c.sibling_records } : {}),
        ...(c.references_unavailable ? { references_unavailable: c.references_unavailable } : {}),
      })),
      open_threads,
      facts: (!appliesRemoteReadPolicy(ctx.remote) ? (() => { const byId = new Map(rawFacts.map((r) => [r.id, r])); return facts.map((f) => byId.get(f.id) ?? f); })() : facts).map((f) => ({
        fact: f.fact,
        kind: f.kind,
        entity_slug: f.entity_slug,
        valid_from: f.valid_from,
        // #4206: provenance context (parity with the recall projection).
        context: f.context ?? null,
        confidence: f.confidence,
        // #6146: recall's v1 names, so a packed fact traces back to its record.
        fact_id: String(f.id),
        provenance: f.provenance,
        ...(f.trust_tier ? { trust_tier: f.trust_tier, origin: f.origin } : {}),
        ...(f.quoted ? { quoted: f.quoted } : {}),
        ...(f.lane ? { lane: f.lane } : {}),
        ...(f.reinforced_days ? { reinforced_days: f.reinforced_days } : {}),
      })),
      entity_facts: entityFacts.map((f) => ({
        source_id: f.source_id, slug: f.slug, fact_id: String(f.id), fact: f.fact, kind: f.kind, entity_slug: f.entity_slug, valid_from: f.valid_from,
        context: f.context ?? null, confidence: f.confidence, attributed_to: f.attributed_to ?? null, provenance: f.provenance,
        ...(f.trust_tier ? { trust_tier: f.trust_tier, origin: f.origin } : {}),
        ...(f.quoted ? { quoted: f.quoted } : {}),
      })),
      text, ...(profilePack ? { profile: profilePack.block } : {}),
      ...(pullBrief ? { brief: pullBrief.view } : {}),
      ...(withheld ? { suppressed: suppressionSummary(withheld) } : {}),
      ...(core && core.enabled ? { core: { text: core.text, chars_used: core.chars_used, chars_limit: core.chars_limit, pages: core.pages,
        truncated: core.truncated, revision: core.revision } } : {}),
      ...(res.degradedReason ? { degraded_reason: res.degradedReason } : {}),
      ...(budgetTokens !== null
        ? { budget_tokens: budgetTokens, budget_used: budgetUsed, dropped_count: droppedCount }
        : {}),
      // C4: optional pinned answers (fresh sentences) and the withheld count (src/core/questions/service.ts).
      // An answer can rest on private evidence, so a caller that declined private notes gets none.
      ...(declined ? null : await (await import('../questions/service.ts')).pinnedAnswersForPack(ctx, (res.cards ?? []).map((c) => ({ source_id: c.entity.source_id, slug: c.entity.slug })))
        .catch(() => null)),
      ...(await (await import('../policy/check.ts')).policyStateForPack(ctx.engine, appliesRemoteReadPolicy(ctx.remote)).catch(() => null)),
      ...(p.include_rules === true ? await (await import('../rules/section.ts')).rulesForPack(ctx, p.source_id).catch(() => ({ rules_error: 'rules_unavailable' })) : {}),
      ...(p.at_risk === true ? { at_risk: await (await import('../household/at-risk.ts')).atRiskForPack(ctx, walk.sources, eligibility, includePrivate) } : {}),
    }, { res, sourceId, allowedSources: walk.sources, refSources: refs.map((r) => r.sourceId), entities, includePrivate, includeQuarantined, eligibility, project: typeof p.project === 'string' && p.project.trim() ? p.project.trim() : undefined, budgetTokens, droppedCount, cards, facts, entityFacts, brief: pullBrief?.view, bufferedNotices: packNotices });
  }),
};

const delta: Operation = {
  name: 'delta',
  mutating: false,
  idempotent: true,
  outputRedaction: { retrieval: { localVerbatim: ['facts'] } },
  description: 'Pages, facts, thread events changed since a cursor, zero LLM. Pass session_id, cursor or since.',
  params: {
    since: { type: 'string', description: 'ISO 8601 start time.' },
    since_slug: { type: 'string', description: 'Legacy: next_cursor.slug.', fullSurfaceOnly: true },
    cursor: { type: 'string', description: 'next_cursor.cursor (exact).' },
    entities: { type: 'string', anyOf: ENTITIES_ANY_OF, description: 'Entities for thread events (array or CSV, max 8).', fullSurfaceOnly: true },
    budget_tokens: { type: 'number', description: 'Token budget; pages pack first.' },
    session_id: { type: 'string', description: 'Session id; keeps a cursor.' },
    include_private: { type: 'boolean', description: 'false leaves out private notes; only the brain owner gets them.', fullSurfaceOnly: true },
    min_trust: MIN_TRUST_PARAM,
    beliefs: { type: 'boolean', fullSurfaceOnly: true, description: 'Add `beliefs`: each belief that changed in the window, before and after, with cause and evidence (belief ledger); entities narrows it.' },
  },
  scope: 'read',
  verb: true,
  cliHints: { name: 'delta' },
  annotations: { title: 'delta (what changed since)', readOnlyHint: true },
  handler: async (ctx, p) => {
    // Read before withPackPrivacy, whose world view drops the person a call speaks for.
    const clientId = !appliesRemoteReadPolicy(ctx.remote) ? null : callerSessionKey(ctx.remote === false ? `as_preview:${[...currentCallerAccess().identity].sort().join(',') || 'anonymous'}` : ctx.auth?.clientId?.trim() || 'remote');
    return (await import('../context/own-session.ts')).withPackPrivacy(ctx, p.include_private, async (includePrivate) => {
    const { assembleDeltaContext, renderDelta, PACK_DEFAULT_MAX_ENTITIES, renderPageLine, renderFactLine, renderThreadLine, deltaHeaderCost, TURN_CONTEXT_ENVELOPE } =
      await import('../context/turn-context.ts');
    const { readDeltaSessionState, upsertSessionContextState, gcSessionContextState } = await import('../context/session-state.ts');
    const cur = await import('../context/delta-cursor.ts');
    const sourceId = readHomeSource(ctx);
    const rawSince = typeof p.since === 'string' && p.since.trim() ? p.since : null;
    // NORMALIZE to ISO immediately (red-team F4): the raw string is echoed
    // into the injectable `text` block, so an attacker-shaped-but-parseable
    // `since` must never reach rendering verbatim. A value already in the
    // canonical microsecond shape `listPages` projects (`next_cursor.since`
    // passed back) is kept verbatim. Date.parse normalizes Feb 31 into March
    // and accepts years 0 and 10000+ that Postgres timestamptz refuses, so the
    // calendar date and the 0001-9999 range are checked on the parsed value.
    let explicitSince: string | null = null;
    if (rawSince !== null) {
      const checked = cur.checkDeltaTimestamp(rawSince);
      if (!checked.ok) {
        throw verbError(
          'invalid_params',
          checked.why === 'unparseable'
            ? `delta: since is not a parseable timestamp: "${rawSince.slice(0, 60)}"`
            : checked.why === 'calendar'
              ? `delta: since is not a valid ISO 8601 calendar timestamp: "${rawSince.slice(0, 60)}"`
              : `delta: since is outside the accepted range ${cur.DELTA_TIMESTAMP_RANGE}: "${rawSince.slice(0, 60)}"`,
          checked.why === 'unparseable'
            ? `Pass an ISO 8601 datetime, e.g. ${paramUse(ctx, 'since', '2026-08-11T00:00:00Z')}.`
            : `Pass a real calendar datetime between years 0001 and 9999, e.g. ${paramUse(ctx, 'since', '2026-08-11T00:00:00Z')}.`,
        );
      }
      explicitSince = checked.value;
    }
    const rawCursor = typeof p.cursor === 'string' && p.cursor.trim() ? p.cursor.trim() : null;
    let cursorPos: import('../context/delta-cursor.ts').DeltaPosition | null = null;
    if (rawCursor !== null) {
      const decoded = cur.decodeDeltaCursor(rawCursor);
      if (!decoded.ok) {
        throw verbError(
          'invalid_params',
          `delta: cursor is invalid: ${decoded.why}`,
          `Pass next_cursor.cursor from a previous delta response unchanged, or omit cursor and pass ${paramUse(ctx, 'since', '2026-08-11T00:00:00Z')}.`,
        );
      }
      cursorPos = decoded.pos;
    }
    const sessionId = typeof p.session_id === 'string' && p.session_id.trim() ? p.session_id : null;
    // Cursor namespace (pre-landing review, fail-closed): 'local' is RESERVED
    // for the trusted CLI/hook lane, gated on STRICT ctx.remote === false —
    // anything else (true, undefined via cast bypass) is remote. Remote callers
    // use their auth client id; an auth-LESS or blank-id remote (stdio MCP)
    // gets the shared 'remote' sentinel — never collapsed into 'local'. GST-359: plus the person an attested or audience call serves.
        const budgetTokens = typeof p.budget_tokens === 'number' && Number.isFinite(p.budget_tokens) && p.budget_tokens > 0 ? Math.floor(p.budget_tokens) : null;
    const explicitSlug = typeof p.since_slug === 'string' ? p.since_slug : undefined;
    const read = sessionId ? await readDeltaSessionState(ctx.engine, sourceId, clientId, sessionId) : null;

    // Start position. Explicit overrides replace WHOLE tuples: `cursor` sets
    // both arms; `since` sets both arms to "strictly after since" with only the
    // slug the caller supplied (never the session's slug for another time).
    type Pos = import('../context/delta-cursor.ts').DeltaPosition;
    const start: Pos | null = cur.resolveDeltaStart({ cursorPos, explicitSince, explicitSlug, session: read?.status === 'loaded' ? read.state : null });
    const stateful = sessionId !== null;
    const allEntityNames = parseEntityList(p.entities, 'delta');
    const entityNames = allEntityNames.slice(0, PACK_DEFAULT_MAX_ENTITIES);
    const retryArgs: Record<string, unknown> = {
      ...(stateful ? { session_id: sessionId } : { cursor: start ? cur.encodeDeltaCursor(start) : undefined }),
      ...(typeof p.entities === 'string' ? { entities: p.entities } : allEntityNames.length ? { entities: allEntityNames } : {}),
      ...(budgetTokens !== null ? { budget_tokens: budgetTokens } : {}),
      ...(typeof p.include_private === 'boolean' ? { include_private: p.include_private } : {}),
    };
    const emitIncomplete = (reason: string, consecutive: number) =>
      ctx.emitNotice?.(incompleteNotice(reason, stateful && consecutive >= DELTA_ESCALATE_AFTER, consecutive, retryArgs));

    if (!start) {
      if (!sessionId) {
        throw verbError(
          'invalid_params',
          'delta requires `since` (ISO 8601), a `cursor`, or a `session_id` with an established cursor.',
          `Pass ${paramUse(ctx, 'since', '2026-08-11T00:00:00Z')} for a stateless delta, or a stable ${paramUse(ctx, 'session_id', 'agent-main')} — the first call establishes the cursor and later calls return only newer changes.`,
        );
      }
      if (read?.status === 'unavailable') {
        // A failed state read is NOT a first wake: initializing at now would
        // drop everything since the session's checkpoint. With no position
        // there is nothing to deliver, so refuse retryably and move nothing.
        throw sessionUnavailableError(ctx, bumpLocalDegraded(sourceId, clientId, sessionId, true) >= DELTA_ESCALATE_AFTER, retryArgs);
      }
      // First wake (no row, including a GC-expired session): establish the
      // cursor at now and report an empty delta. Opportunistic GC on row
      // creation bounds session-row accumulation. AWAITED (v0.45.7): a
      // floating engine promise races the CLI lane's engine teardown.
      const now = new Date().toISOString();
      const first: Pos = { pages: { since: now }, facts: { at: now, id: null } };
      const wrote = await upsertSessionContextState(ctx.engine, sourceId, clientId, sessionId, {
        lastWakeAt: now, factsCursor: { at: now, id: null }, degradedWakes: 'reset',
      });
      await gcSessionContextState(ctx.engine);
      const roSession = !wrote.ok && wrote.error === 'read_only', firstCursor = cur.encodeDeltaCursor(first);
      ctx.emitNotice?.({
        code: 'empty_retrieval', kind: 'info',
        why: roSession ? `this connection is read-only, so delta did not persist the session cursor (${now}); pass next_cursor.cursor (or since) on later calls so changes are not skipped.` : `delta started this session's cursor now (${now}); this call and later calls return only changes after it. To read earlier changes, replay statelessly with since (no session_id), which leaves this cursor alone.`,
        fix: roSession ? { argv: ['gbrain', 'delta', '--cursor', firstCursor], mcp: { tool: 'delta', arguments: { cursor: firstCursor } }, consent: [], actor: 'agent', requires_exclusive: false, why: 'Passes the cursor explicitly on a read-only connection.', docs: DELTA_REPLAY_DOCS } : { argv: ['gbrain', 'delta', '--since', '<since>'], mcp: { tool: 'delta', arguments: { since: '<since>' } }, inputs: [{ name: 'since', how: 'the ISO 8601 time to read changes from, e.g. 24 hours ago' }], consent: [], actor: 'agent', requires_exclusive: false, why: 'Reads the changes before this session started without moving its cursor.', docs: DELTA_REPLAY_DOCS },
      });
      if (!wrote.ok && !roSession) emitIncomplete('session_state', bumpLocalDegraded(sourceId, clientId, sessionId, true));
      return {
        protocol_version: MEMORY_VERBS_VERSION,
        since: now, pages: [], facts: [], threads: [], text: '', has_more: false,
        next_cursor: { since: now, slug: '', cursor: firstCursor },
        ...(roSession ? { cursor_persisted: false } : {}),
        ...(!wrote.ok && !roSession ? { degraded_reason: 'session_state' } : {}),
        ...(budgetTokens !== null ? { budget_tokens: budgetTokens, budget_used: 0, dropped_count: 0 } : {}),
        ...(p.beliefs === true ? { beliefs: { source_id: sourceId, since: now, until: now, coverage_from: null, changes: [], truncated: false } } : {}),
      };
    }

    const effectiveSince = start.pages.since, deltaSources = !sessionId && ctx.remote === false ? localFederatedScope(ctx).sourceIds : undefined;
    const res = await assembleDeltaContext(ctx.engine, {
      sourceId, ...(deltaSources && deltaSources.length > 1 ? { sources: deltaSources } : {}),
      since: effectiveSince,
      ...(start.pages.slug !== undefined ? { sinceSlug: start.pages.slug } : {}),
      factsAfter: start.facts,
      entities: entityNames,
      sessionId: sessionId ?? undefined,
      includePrivate,
      maxEntities: PACK_DEFAULT_MAX_ENTITIES,
      eligibility: await resolveReadEligibility(ctx, { minTrust: p.min_trust }),
      untrusted: appliesRemoteReadPolicy(ctx.remote),
    });

    // Pages arrive OLDEST first by (updated_at, slug), facts OLDEST first by
    // (created_at, id). Pack, price and render the redacted presentation sets
    // (one echo dictionary). The cursors read the raw rows at the delivered
    // index and local callers get the delivered facts back raw below.
    const rawPages = res.deltaPages ?? [];
    const rawFacts = await withProvenance(ctx.engine, deltaSources && deltaSources.length > 1 ? deltaSources : sourceId, res.facts ?? []);
    const view = redactRetrievalOutput([{ pages: rawPages, facts: rawFacts, threads: res.openThreads ?? [] }], {}).results[0];
    let pages = view.pages;
    let facts = view.facts;
    // Threads are NEVER budget-dropped: they are the commitments a heartbeat
    // must not miss, and they have no keyset of their own to resume from.
    const threads = view.threads;
    let droppedCount: number | undefined;
    let factsDropped = 0;
    let itemBudget = 0;
    let beliefBudget = 0;
    const fetchedPages = pages.length;
    const fetchedFacts = facts.length;
    if (budgetTokens !== null) {
      // packToBudget keeps a contiguous PREFIX (for delivered-prefix cursors);
      // #4761 reserves envelope/headers/threads and costs each rendered line.
      itemBudget = budgetTokens - deltaHeaderCost(effectiveSince) - threads.reduce((n, t) => n + lineCost(renderThreadLine(t)), 0);
      const pageCost = (pg: (typeof pages)[number]) => lineCost(renderPageLine(pg));
      const rawPagePack = itemBudget > 0 ? packToBudget(pages, pageCost, itemBudget) : dropAll(pages);
      const pagePack = deltaSources && deltaSources.length > 1 ? cur.trimFederatedPagePack(rawPages, rawPagePack, pageCost) : rawPagePack;
      pages = pagePack.items;
      const remaining = itemBudget - pagePack.meta.used;
      const factPack = remaining > 0 ? packToBudget(facts, (f) => lineCost(renderFactLine(f)), remaining) : dropAll(facts);
      facts = factPack.items;
      beliefBudget = remaining - factPack.meta.used;
      droppedCount = pagePack.meta.dropped + factPack.meta.dropped;
      factsDropped = factPack.meta.dropped;
    }
    const most = await listingBytes(ctx);
    if (most !== null) {
      // #13137: what no agent's client would show waits for the next call too. The text says each one again.
      const room = most - LISTING_AROUND_BYTES - bytesOf(threads) - threads.reduce((n, t) => n + bytesOf(renderThreadLine(t)), 0);
      const pageBytes = (pg: (typeof pages)[number]) => bytesOf(pg) + bytesOf(renderPageLine(pg));
      const factBytes = (f: (typeof facts)[number]) => bytesOf(f) + bytesOf(renderFactLine(f));
      pages = pages.slice(0, howManyFit(pages, room, pageBytes));
      const left = room - pages.reduce((n, pg) => n + pageBytes(pg) + 1, 0);
      facts = pages.length > 0 && facts[0] && factBytes(facts[0]) > left ? [] : facts.slice(0, howManyFit(facts, left, factBytes));
      factsDropped = fetchedFacts - facts.length;
      if (droppedCount !== undefined) droppedCount = fetchedPages - pages.length + factsDropped;
    }
    const pagesDropped = fetchedPages - pages.length;
    const factsOverflowRow = res.deltaFactsOverflowRow ?? null;
    // has_more: more content is waiting (fetch-limit overflow on either arm or
    // a budget drop). Failure is signalled by degraded_reason + the notice.
    const hasMore = res.deltaOverflow === true || factsOverflowRow !== null || pagesDropped > 0 || factsDropped > 0;

    // Per-arm advance (at-least-once): each arm moves through the prefix it
    // DELIVERED and never past now() - lag; an arm whose read failed or never
    // finished holds. Thread events follow the pages' time cursor, so an
    // incomplete threads arm holds the pages arm too.
    const arms = res.deltaArms ?? { pages: 'unknown', facts: 'unknown', threads: 'unknown' };
    const horizon = cur.horizonIso();
    const pagesNext = cur.nextPagesPos({
      start: start.pages,
      complete: arms.pages === 'ok' && arms.threads === 'ok',
      delivered: rawPages.slice(0, pages.length),
      undelivered: res.deltaOverflow === true || pagesDropped > 0,
      horizon,
      advanceOnEmpty: stateful,
    });
    const deliveredRepIds = new Set(rawFacts.slice(0, facts.length).map((f) => f.id));
    const { next: factsNext, oldestUndelivered } = cur.nextFactsPos({
      start: start.facts,
      complete: arms.facts === 'ok',
      raw: res.deltaFactsRaw ?? [],
      overflowRow: factsOverflowRow,
      deliveredRepIds,
      horizon,
      advanceOnEmpty: stateful,
    });
    const next: Pos = { pages: pagesNext, facts: factsNext };

    // Conservative legacy `since`/`slug` for clients that do not send `cursor`.
    const incomplete = res.degradedReason !== undefined;
    const { legacy, clamped } = cur.legacyDeltaCursor({
      start, pagesNext, factsNext, oldestUndelivered, incomplete,
      pagesDelivered: pages.length, factsDelivered: facts.length,
      pagesQuiet: res.deltaOverflow !== true && pagesDropped === 0,
    });
    if (clamped && !stateful && cursorPos === null && cur.comparePages(legacy, start.pages) <= 0) {
      // A legacy stateless caller at a boundary it cannot page (more undelivered
      // facts at one timestamp than the fetch limit): advancing would skip
      // them and holding would loop forever. Only the opaque cursor can page it.
      const exact = cur.encodeDeltaCursor(next);
      const e = opError(
        'delta_cursor_upgrade_required',
        'delta: more undelivered facts share one timestamp than a since/since_slug cursor can page.',
        `Repeat the call with ${paramUse(ctx, 'cursor', exact)} instead of since/since_slug.`,
        {
          why: 'The legacy cursor is a single timestamp; facts that share it can only be paged by fact id, which the opaque cursor carries. Nothing was skipped and no cursor moved.',
          fix: { argv: deltaArgv({ cursor: exact }), mcp: { tool: 'delta', arguments: { cursor: exact } }, consent: [], actor: 'agent', requires_exclusive: false,
            why: 'Resumes both arms exactly; keep passing next_cursor.cursor on later calls.', docs: DELTA_REPLAY_DOCS },
        },
      );
      e.protocolVersion = MEMORY_VERBS_VERSION;
      throw e;
    }

    let degradedReason = res.degradedReason, cursorPersisted = true;
    if (sessionId) {
      const wrote = await upsertSessionContextState(ctx.engine, sourceId, clientId, sessionId, {
        lastWakeAt: pagesNext.since, cursorSlug: pagesNext.slug ?? '', factsCursor: { at: factsNext.at, id: factsNext.id }, degradedWakes: incomplete ? 'increment' : 'reset',
      });
      if (!wrote.ok && wrote.error === 'read_only') {
        cursorPersisted = false;
        const exactNext = cur.encodeDeltaCursor(next);
        ctx.emitNotice?.({ code: 'empty_retrieval', kind: 'info', why: 'this connection is read-only, so delta did not advance the stored session cursor; pass next_cursor.cursor on the next call to avoid replaying this window.', fix: { argv: deltaArgv({ cursor: exactNext }), mcp: { tool: 'delta', arguments: { cursor: exactNext } }, consent: [], actor: 'agent', requires_exclusive: false, why: 'Advances statelessly from next_cursor.cursor on a read-only connection.', docs: DELTA_REPLAY_DOCS } });
      } else if (!wrote.ok) degradedReason = degradedReason ? `${degradedReason},session_state` : 'session_state';
      const consecutive = wrote.ok ? (bumpLocalDegraded(sourceId, clientId, sessionId, false), wrote.degradedWakes) : wrote.error === 'read_only' ? 1 : bumpLocalDegraded(sourceId, clientId, sessionId, true);
      if (degradedReason) emitIncomplete(degradedReason, consecutive);
    } else if (degradedReason) emitIncomplete(degradedReason, 1);

    // A budget too small for even ONE waiting item would return has_more
    // forever; say so with the budget that fits the next item.
    if (budgetTokens !== null && pages.length === 0 && facts.length === 0 && (pagesDropped > 0 || factsDropped > 0)) {
      const nextItem = fetchedPages > 0 ? cur.leadingPageGroupCost(rawPages, view.pages, Boolean(deltaSources && deltaSources.length > 1), (pg) => lineCost(renderPageLine(pg))) : fetchedFacts > 0 ? lineCost(renderFactLine(view.facts[0])) : 0;
      const needed = budgetTokens - itemBudget + nextItem;
      const bigger = { ...retryArgs, budget_tokens: needed };
      ctx.emitNotice?.({
        code: 'delta_incomplete',
        kind: 'degraded',
        why: `budget_tokens ${budgetTokens} cannot fit even one waiting item (the next one needs ${needed}); repeating the call with the same budget returns has_more forever.`,
        fix: { argv: deltaArgv(bigger), mcp: { tool: 'delta', arguments: bigger }, consent: [], actor: 'agent', requires_exclusive: false,
          why: `Repeat with budget_tokens ${needed} or more; nothing was skipped and no cursor moved.` },
      });
    }

    // Re-render the injectable block from the FINAL sets (adversarial review):
    // `text` must honor the budget AND the boundary-tie exclusion the
    // structured arrays reflect — the assembler's render predates both.
    let text = renderDelta(pages, facts, threads, effectiveSince);
    const diff = p.beliefs === true ? await (await import('../belief/changes.ts')).deltaBeliefs(ctx.engine, { sourceId, since: effectiveSince, until: horizon,
      remote: !includePrivate, worldOnly: (await import('../search/private-visibility.ts')).worldOnlyFacts(ctx.remote), takesHolders: readHolders(ctx), entities: allEntityNames }, budgetTokens !== null ? beliefBudget : null, text, TURN_CONTEXT_ENVELOPE) : null;
    if (diff) text = diff.text;
    const budgetUsed = budgetTokens !== null ? estimateTokens(text) : undefined;

    return {
      protocol_version: MEMORY_VERBS_VERSION,
      since: effectiveSince,
      pages,
      facts: (!appliesRemoteReadPolicy(ctx.remote) ? rawFacts.slice(0, facts.length) : facts).map((f) => ({
        id: f.id,
        fact: f.fact,
        kind: f.kind,
        entity_slug: f.entity_slug,
        valid_from: f.valid_from,
        // #4206: provenance context (parity with the recall projection).
        context: f.context ?? null,
        confidence: f.confidence,
        // #6146: recall's v1 names, so a packed fact traces back to its record.
        fact_id: String(f.id),
        provenance: f.provenance,
        ...(f.trust_tier ? { trust_tier: f.trust_tier, origin: f.origin } : {}),
        ...(f.quoted ? { quoted: f.quoted } : {}),
      })),
      threads,
      text,
      has_more: hasMore,
      // Stateless resume: pass `cursor` back (exact, both arms). Older clients
      // pass `since` + `since_slug` (conservative: may re-see, never skips).
      next_cursor: { since: legacy.since, slug: legacy.slug ?? '', cursor: cur.encodeDeltaCursor(next) },
      ...(cursorPersisted ? {} : { cursor_persisted: false }),
      // Replay audit trail: where each arm started and where it resumes.
      cursor_arms: {
        pages: { start: { since: start.pages.since, slug: start.pages.slug ?? null }, next: { since: pagesNext.since, slug: pagesNext.slug ?? null } },
        facts: { start: { since: start.facts.at, id: start.facts.id }, next: { since: factsNext.at, id: factsNext.id } },
      },
      ...(degradedReason ? { degraded_reason: degradedReason } : {}),
      ...(budgetTokens !== null
        ? { budget_tokens: budgetTokens, budget_used: budgetUsed, dropped_count: droppedCount }
        : {}),
      ...(diff ? { beliefs: diff.beliefs } : {}),
    };
    });
  },
};

/** delta: consecutive incomplete wakes before the notice escalates from `wait` to `report`. */
const DELTA_ESCALATE_AFTER = 3;
const DELTA_RETRY_SECONDS = 30;
const DELTA_REPLAY_DOCS = 'docs/guides/ambient-recall.md#replay-after-a-degraded-wake';

/** The delta_incomplete notice: retry the same call after a short wait, or report once it keeps failing. */
function incompleteNotice(reason: string, escalate: boolean, consecutive: number, retryArgs: Record<string, unknown>): Notice {
  return {
    code: 'delta_incomplete',
    kind: 'degraded',
    why: escalate
      ? `delta has been incomplete on ${consecutive} consecutive wakes (${reason}); no cursor moved past content it did not deliver, but the store is not recovering on its own.`
      : `delta could not complete this read (${reason}); no cursor moved past content it did not deliver. Retry the same call in about ${DELTA_RETRY_SECONDS} seconds and the held cursor re-reads the same window.`,
    fix: escalate
      ? { consent: [], actor: 'agent', requires_exclusive: false,
          why: 'Tell the user delta keeps failing, then run gbrain doctor --json to find the failing store.',
          verify: { argv: ['gbrain', 'doctor', '--json'] }, docs: DELTA_REPLAY_DOCS }
      : { argv: deltaArgv(retryArgs), mcp: { tool: 'delta', arguments: retryArgs }, consent: [], actor: 'provider', requires_exclusive: false,
          why: `Retry the same read after about ${DELTA_RETRY_SECONDS} seconds; nothing was skipped.`, docs: DELTA_REPLAY_DOCS },
  };
}

/** A failed session-state read is NOT a first wake: refuse retryably, move nothing. */
function sessionUnavailableError(ctx: OperationContext, escalate: boolean, retryArgs: Record<string, unknown>): OperationError {
  const e = opError(
    'unavailable',
    'delta: the session cursor could not be read, so this wake delivered nothing and moved nothing.',
    escalate
      ? 'The session store has failed on several consecutive wakes: tell the user and run `gbrain doctor --json`.'
      : `Retry the same call in about ${DELTA_RETRY_SECONDS} seconds, or replay statelessly with ${paramUse(ctx, 'since', '2026-08-11T00:00:00Z')}.`,
    {
      reason: 'session_state',
      why: 'Treating a failed read as a new session would restart the cursor at now and silently skip everything since its checkpoint.',
      fix: escalate
        ? { consent: [], actor: 'agent', requires_exclusive: false, why: 'Tell the user the session store keeps failing, then run gbrain doctor --json.', verify: { argv: ['gbrain', 'doctor', '--json'] }, docs: DELTA_REPLAY_DOCS }
        : { argv: deltaArgv(retryArgs), mcp: { tool: 'delta', arguments: retryArgs }, consent: [], actor: 'provider', requires_exclusive: false,
            why: `Retry the same read after about ${DELTA_RETRY_SECONDS} seconds; the checkpoint is intact.`, docs: DELTA_REPLAY_DOCS },
    },
  );
  e.protocolVersion = MEMORY_VERBS_VERSION;
  return e;
}

/** CLI form of a delta call (flags mirror the params). */
function deltaArgv(args: Record<string, unknown>): string[] {
  const argv = ['gbrain', 'delta'];
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    const flag = `--${k.replace(/_/g, '-')}`;
    if (v === true) argv.push(flag);
    else argv.push(flag, Array.isArray(v) ? JSON.stringify(v) : String(v));
  }
  return argv;
}

/**
 * In-process consecutive-incomplete counter: the fallback when the session
 * store itself is down (the durable counter lives in session_context_state).
 * Bounded; returns the count after the update.
 */
const localDegraded = new Map<string, number>();
function bumpLocalDegraded(sourceId: string, clientId: string | null, sessionId: string, incomplete: boolean): number {
  const key = `${sourceId}|${clientId ?? 'local'}|${sessionId}`;
  if (!incomplete) {
    localDegraded.delete(key);
    return 0;
  }
  const n = (localDegraded.get(key) ?? 0) + 1;
  localDegraded.delete(key);
  localDegraded.set(key, n);
  if (localDegraded.size > 1_000) localDegraded.delete(localDegraded.keys().next().value!);
  return n;
}

const forget_fact: Operation = {
  name: 'forget_fact',
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Forget a fact by recording a durable withdrawal in its source and visibility. Strikes the Markdown facts fence when writable; otherwise keeps the withdrawal in the database. Stale imports cannot reactivate the same normalized claim. This retracts memory; original prose, files and backups may retain the text. Idempotent on already-expired or unknown ids.',
  params: {
    request_id: WRITE_REQUEST_PARAM,
    id: { type: 'number', required: true, description: 'Fact id to forget.' },
    reason: { type: 'string', required: false, description: 'Optional reason; written to the fence row\'s context cell as "forgotten: <reason>". Default: "forgotten".' },
  },
  mutating: true,
  scope: 'write',
  handler: async (ctx, p) => {
    if (ctx.dryRun) return { dry_run: true, action: 'forget_fact', id: p.id };
    const { submitForgetMutation } = await import('../persistence/memory-mutations.ts');
    const out = await submitForgetMutation(ctx, 'forget_fact', p);
    recordFunnelEvent('withdrawal');
    return out;
  },
};

/**
 * recall's per-arm limit clamp — applied ONCE, before the per-source fan-out.
 * The doc contract is "Default 50, cap 100": each engine clamps its own query,
 * but the cross-source merge slices with THIS value, so an unclamped limit
 * (e.g. 150 across two granted sources) would return up to 200 rows.
 * Invalid input (undefined / NaN / non-positive / non-integer) → default 50;
 * valid positive integers clamp to [1, 100]. Exported for the unit suite.
 */
export function clampRecallLimit(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return 50;
  return Math.min(raw, 100);
}

export { parseSinceParam } from '../facts/since-parse.ts';

/**
 * MEMORY_VERBS v1 — parse the `remember` verb's `ttl` param into a
 * `valid_until` Date. Sibling of parseSinceParam, pointed FORWARD.
 *
 * Accepted forms (frozen in docs/protocol/MEMORY_VERBS_v1.md):
 *   - relative duration shorthand: '30d', '12h', '45m', '90s' (also
 *     spelled-out: '30 days', '12 hours') → now + duration
 *   - absolute ISO 8601 date or datetime: '2026-07-12', '2026-07-12T00:00:00Z'
 *
 * Explicitly REJECTED with a self-correcting suggestion: ISO-8601 duration
 * syntax ('P30D', 'PT12H') — agents that read "ISO 8601" as durations get a
 * fix, not a mystery. Returns null for null/undefined/empty (= never expires).
 * Throws verbError('invalid_params') on anything unparseable.
 */
export function parseTtlParam(raw: unknown): Date | null {
  // Grammar lives in the dependency-free leaf (core/facts/ttl-parse.ts — E1,
  // ambient-writeback wave) so the engine-free hook lane shares it without
  // importing this module's gateway-reaching graph. This wrapper owns the
  // wire contract: the verbError copy below is byte-identical to the
  // pre-extraction messages.
  const parsed = parseTtlShorthand(raw);
  if (parsed.ok) return parsed.validUntil;
  if (parsed.code === 'not_string') {
    throw verbError(
      'invalid_params',
      `ttl must be a string, got ${typeof raw}.`,
      'Pass a duration like "30d" or "12h", or an absolute ISO 8601 timestamp like "2026-07-12T00:00:00Z".',
    );
  }
  if (parsed.code === 'iso_duration') {
    const s = parsed.input;
    throw verbError(
      'invalid_params',
      `ttl "${s}" looks like an ISO-8601 duration, which is not accepted.`,
      `Use the shorthand form instead (e.g. "${s.replace(/^PT?/i, '').toLowerCase()}" style: "30d", "12h"), or an absolute ISO 8601 expiry timestamp.`,
    );
  }
  throw verbError(
    'invalid_params',
    `Cannot parse ttl "${parsed.input}".`,
    'Pass a duration like "30d" or "12h", or an absolute ISO 8601 timestamp like "2026-07-12T00:00:00Z". Omit ttl for a fact that never expires.',
  );
}

const meteredRecall: Operation = { ...recall, handler: (ctx, p) => withSearchOutcome('recall', ctx, p, c => recall.handler(c, p)) };
export const factsOperations: Operation[] = [
  extract_facts, meteredRecall, context_pack, delta, forget_fact,
];

/** Why recall's page-search arm runs keyword-only, or null: the brain opted out (no query text sent), or no provider. */
async function recallKeywordOnlyReason(ctx: OperationContext): Promise<string | null> {
  const { factEmbeddingDisabled } = await import('../embedding-disabled.ts');
  if (await factEmbeddingDisabled(ctx.engine, ctx.config)) return (await import('../interop-notices.ts')).RECALL_KEYWORD_ONLY_OPTED_OUT;
  return isAvailable('embedding') ? null : 'keyword_only_no_embedding_provider';
}

/**
 * recall's page arm: keyword-only when the brain opted out of embedding or has no provider (`keywordOnly` names
 * why), otherwise hybrid, plus the pages that use another name of the subject asked about, like search. GBRA-200: its degraded stages (an embed timeout, a failed arm, the keyword rank bound)
 * ride _meta.retrieval.degraded like search's, so a partial recall is stamped instead of silent.
 */
async function recallPageRows(
  ctx: OperationContext, queryText: string, limit: number, excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean }, rankCutOpts: Pick<HybridSearchOpts, 'pageRankCut'>,
  dates: DateBounds, operators?: ParsedQueryOperators,
): Promise<{ rows: SearchResult[]; keywordOnly?: string; searched: boolean }> {
  const keywordOnly = await recallKeywordOnlyReason(ctx);
  const stages: DegradedStageEntry[] = [];
  const searched = !keywordOnly || await keylessChainQuestion(ctx, operators?.cleanQuery ?? queryText);
  const takesHoldersAllowList = readHolders(ctx);
  const search = async (bounds: DateBounds) => searched
    ? await hybridSearchCached(ctx.engine, queryText, {
      ...(operators ? {} : LITERAL_QUERY_OPERATORS),
      limit, expansion: false, excludePrivate, requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
      takesHoldersAllowList, ...searchScope, ...bounds, ...rankCutOpts,
      onMeta: m => { stages.push(...(m.degraded ?? [])); if (m.cache?.status === 'hit') markSearchOutcomeCacheHit(); },
    })
    : await (await import('./recall-collapse.ts')).recallKeylessKeywordRows(ctx, queryText, limit, excludePrivate, { ...searchScope, ...bounds }, stages, operators, takesHoldersAllowList);
  const cleanQuery = operators?.cleanQuery ?? queryText;
  const { recallRowsUnderOtherNames } = await import('./recall-collapse.ts');
  const { startEntityResolution } = await import('./search.ts');
  const resolving = startEntityResolution(ctx, cleanQuery, { ...searchScope, excludePrivate });
  let rows = await search({});
  if (searched && rows.some(r => r.superseded && r.superseded_by)) {
    rows = await (await import('./recall-collapse.ts')).promoteRecallSuperseders(ctx, rows, limit, excludePrivate, searchScope, stages, operators, takesHoldersAllowList);
  }
  rows = await recallRowsUnderOtherNames(ctx, rows, cleanQuery, limit, excludePrivate, searchScope, resolving, operators);
  if (dates.beforeDate) rows = (await import('./recall-collapse.ts')).periodFirst(await search(dates), rows, limit);
  const opMeta = operators ? safeOperatorsMeta(operators) : undefined;
  if (stages.length) recordSearchOutcomeRetrievalMeta({ degraded: stages }); if (stages.length || opMeta) ctx.emitResponseMeta?.('retrieval', { ...(stages.length ? { degraded: stages } : {}), ...(opMeta ? { operators: opMeta } : {}) });
  return { rows, searched, ...(keywordOnly ? { keywordOnly } : {}) };
}

/** Keyless recall routes a planned multi-relation question through the relational chain when the planner is on. */
async function keylessChainQuestion(ctx: OperationContext, queryText: string): Promise<boolean> {
  if (parseRelationalPlan(queryText).kind !== 'plan') return false;
  const modeInput = await loadSearchModeConfig(ctx.engine);
  return resolveSearchMode({ mode: modeInput.mode, overrides: modeInput.overrides }).relational_planner;
}
