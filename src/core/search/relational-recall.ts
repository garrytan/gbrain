/**
 * Relational recall arm (typed-edge retrieval, v0.43).
 *
 * Turns a relational query into a ranked list of edge-derived candidates that
 * hybridSearch injects as a FOURTH RRF arm (alongside keyword + vector), so a
 * relationship answer competes for ranking instead of relying on lexical or
 * vector similarity to surface it.
 *
 * Flow:  parseRelationalQuery → resolve seed entity(ies) (scope-aware,
 * confidence-gated) → engine.relationalFanout (within-source, deterministic)
 * → batch-hydrate to SearchResult rows (reinforcing each page's REAL canonical
 * chunk; page-level key for chunkless entity pages).
 *
 * Determinism: parses the ORIGINAL query (never an LLM-expanded variant);
 * traversal + resolution are deterministic. Fail-open: any error returns an
 * empty arm + an audit row, never breaking the search hot path.
 *
 * Federation (E2=A): resolves the seed in every in-scope source and fans out
 * from each; traversal stays WITHIN each source (no cross-boundary edges in
 * v1). Confidence gate (D3): a seed that only `fallback_slugify`-resolves is
 * dropped, so the arm never traverses from an invented slug. The tier-2
 * resolution-margin gate is a filed TODO.
 *
 * Tested in test/relational-recall.test.ts.
 */

import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { BrainEngine, TakeHit } from '../engine.ts';
import { clampSearchLimit } from '../engine.ts';
import type { SearchResult, PageType, RelationalFanoutRow, RelationalFanoutOpts, ChainHopOpts, ChainHopEdge, PageReadPolicy, GraphPath } from '../types.ts';
import { createAuditWriter } from '../audit/audit-writer.ts';
import { listSources } from '../sources-ops.ts';
import { truncateUtf8 } from '../text-safe.ts';
import { ALL_SOURCES } from '../source-id.ts';
import { resolveEntitySlugWithSource, retiredPageSql } from '../entities/resolve.ts';
import { buildHardExcludeClause, buildVisibilityClause } from './sql-ranking.ts';
import { isHardExcludedSlug, resolveHardExcludes } from './source-boost.ts';
import { hasReadPolicy, pageReadFilter } from './read-policy-sql.ts';
import { boundedProjectedPrefix } from '../page-window/document.ts';
import { boundedBodyPrefixSql, overlaidBoundedRows } from '../page-window/bounded-lead.ts';
import { parseRelationalQuery, type RelationalQuery, type RelationVocab } from './relational-intent.ts';
import { edgeValidityEnabled, normalizeStrictUtcTimestamp, parseStrictUtcMicros, strictUtcCutoffDay, temporalRelationshipFilterSql, type EdgeTemporalOpts } from '../link-validity.ts';
import { stampEvidence, type EvidenceOpts } from './evidence.ts';
import { chainHeadTypesWithPageTypes, chainLexiconWithLinkTypes, parseRelationalPlan, type LexEntry, type RelationalPlan } from './relational-plan.ts';
import { chainSignaturesWithLinkTypes, chainStoredEdge, DEFAULT_CHAIN_LIMITS, LINK_SIGNATURES, presentEdgeContext, resolveChainAnchors, runRelationalChain, mergeChainResults, type ChainAnchor, type ChainDiagnostics, type ChainStatus, type RelationalChainRow, type ChainSignatureMap } from './relational-chain.ts';
import { worldLinkContexts } from '../eligibility/fence-overlay.ts';
import { chunkGenerationProbe, chunkManifestReads, protectedBodyFilter, protectedTakesFilter, requiresSafeChunks, safeChunksFilter } from './safe-chunks.ts';
import { ownerOnlyTakeAllowedSql, ownerWidened, privatePagesFilterForCaller } from './private-visibility.ts';
import { rankingLinkSql } from '../link-ranking-policy.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { takeHitRowToHit } from '../utils.ts';
import { isTimeoutError } from './hybrid/degraded.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';

export interface RelationalArmOpts extends PageReadPolicy {
  sourceId?: string;
  sourceIds?: string[];
  depth?: number;
  limit?: number;
  vocab?: RelationVocab;
  /**
   * #4352 remediation — hide `visibility: private` pages from the arm's
   * hydrated candidates. hybridSearch threads the caller's resolved gate
   * (resolveExcludePrivatePages) here, same as the keyword/vector arms;
   * without it a remote relational query leaked private titles + snippets.
   */
  excludePrivate?: boolean;
  /** Multi-relation questions walk typed hop chains (search.relational_planner). */
  planner?: boolean;
  /** Typed one-hop walks also read edges written on the other page (search.relational_orient_onehop). */
  orientOneHop?: boolean;
  beforeDate?: string;
  beforeDateInclusive?: boolean;
  afterDate?: string;
  afterDateInclusive?: boolean;
  excludeSlugPrefixes?: string[];
  includeSlugPrefixes?: string[];
  onMeta?: (meta: RelationalArmMeta) => void;
}

export interface RelationalArmMeta {
  fired: boolean;
  kind: RelationalQuery['kind'] | 'chain' | null;
  seeds_resolved: number;
  candidates: number;
  errored: boolean;
  timed_out?: boolean;
  duration_ms: number;
  /** Multi-relation plan outcome, when the planner ran on a 2-3 relation question. */
  plan?: RelationalPlanMeta;
}

export interface RelationalPlanMeta {
  status: ChainStatus | 'unsupported';
  reason?: string;
  anchor?: string;
  anchor_slugs?: string[];
  hops?: Array<{ link_types: string[]; toward: 'object' | 'subject'; frontier: number; edges: number }>;
  answers?: number;
  cap_hit?: ChainDiagnostics['cap_hit'];
  empty_hop?: number;
}

interface RelationalFailureEvent {
  ts: string;
  error_summary: string;
  query_kind: string;
}

const failureWriter = createAuditWriter<RelationalFailureEvent>({
  featureName: 'relational-recall-failures',
  errorLabel: 'gbrain',
  errorTrailer: '; search continues',
});

/** Recent relational-arm fail-open events — consumed by doctor + search stats. */
export function readRecentRelationalFailures(days = 7, now: Date = new Date()): RelationalFailureEvent[] {
  return failureWriter.readRecent(days, now);
}

function truncate(msg: string, max = 200): string {
  return msg.length <= max ? msg : msg.slice(0, max - 1) + '…';
}

/** Sources to resolve a seed against. Federated → the set; scalar → [id].
 *
 *  Unscoped (trusted local; the `query` op resolves `__all__` to unscoped for
 *  local callers) → every non-archived source. The prior `['default']`
 *  fallback made `--source-id __all__` a shipped-contract bug on multi-source
 *  brains: the keyword and vector arms spanned every source while this arm
 *  answered from `default` alone. Cost: one resolver chain per non-archived
 *  source. Traversal is still WITHIN each seed's source (E2=A) — only seed
 *  RESOLUTION widens here, never the walk.
 *
 *  A literal `__all__` that reaches this arm comes from a caller whose scope
 *  was NOT resolved by a trusted-local path, so it must stay fail-closed:
 *  resolve no seeds (the arm no-ops) rather than widen to every source. */
async function scopeSources(engine: BrainEngine, opts: RelationalArmOpts): Promise<string[]> {
  if (opts.sourceIds && opts.sourceIds.length > 0) return opts.sourceIds;
  if (opts.sourceId === ALL_SOURCES) return [];
  if (opts.sourceId) return [opts.sourceId];
  const sources = await listSources(engine);
  return sources.map(s => s.id);
}

/** Page types a relation's seed may be besides an entity. The entity resolver
 *  never returns a meeting, so "Who attended <meeting title>?" needs its own
 *  exact-title tier. */
function titleSeedTypes(parsed: RelationalQuery): string[] {
  return parsed.direction === 'in' && parsed.linkTypes?.includes('attended')
    ? ['meeting', 'event', 'transcript', 'conversation', 'call'] : [];
}

/** Resolve a seed phrase to all in-scope (source_id, slug) pairs that
 *  resolve to a REAL page (confidence gate D3 tier-1: drop fallback_slugify).
 *  A live page of one of `titleTypes` whose title is exactly the phrase
 *  (case-insensitive, unique in the source) outranks a slugify, fuzzy, or
 *  prefix-expansion guess; exact-page and exact-alias identity hits win. */
function execRelationalRaw<T = Record<string, unknown>>(
  engine: BrainEngine,
  sql: string,
  params?: unknown[],
): Promise<T[]> {
  return engine.executeRaw<T>(sql, params);
}

const MIN_UTC_MICROS = parseStrictUtcMicros('0001-01-01T00:00:00Z', 'min').micros;
const MAX_UTC_MICROS = parseStrictUtcMicros('9999-12-31T23:59:59.999999Z', 'max').micros;

function cutoffAsOfDay(opts: Pick<RelationalArmOpts, 'beforeDate' | 'beforeDateInclusive'>): string | undefined {
  if (opts.beforeDate === undefined) return undefined;
  const { micros } = parseStrictUtcMicros(opts.beforeDate, 'beforeDate');
  if (!opts.beforeDateInclusive && micros <= MIN_UTC_MICROS) return undefined;
  return strictUtcCutoffDay(opts.beforeDate, opts.beforeDateInclusive, 'beforeDate');
}

function temporalBoundsClause(
  alias: string,
  opts: Pick<RelationalArmOpts, 'beforeDate' | 'beforeDateInclusive' | 'afterDate' | 'afterDateInclusive'>,
  params: unknown[],
): string {
  let clause = '';
  if (opts.beforeDate) {
    params.push(opts.beforeDate);
    clause += ` AND COALESCE(${alias}.effective_date, ${alias}.updated_at, ${alias}.created_at) ${opts.beforeDateInclusive ? '<=' : '<'} $${params.length}::text::timestamptz`;
  }
  if (opts.afterDate) {
    params.push(opts.afterDate);
    clause += ` AND COALESCE(${alias}.effective_date, ${alias}.updated_at, ${alias}.created_at) ${opts.afterDateInclusive ? '>=' : '>'} $${params.length}::text::timestamptz`;
  }
  return clause;
}

async function resolveSeedScoped(
  engine: BrainEngine,
  sources: string[],
  phrase: string,
  policy: PageReadPolicy & Pick<RelationalArmOpts, 'beforeDate' | 'beforeDateInclusive'>,
  titleTypes: string[] = [],
  includeLegacyAttendanceTypes = true,
): Promise<Array<{ source_id: string; slug: string }>> {
  const out: Array<{ source_id: string; slug: string }> = [];
  const seen = new Set<string>();
  const singleSourcePolicy: PageReadPolicy = { ...policy, sourceId: undefined, sourceIds: undefined };
  const resolveOpts = (policy.beforeDate || policy.excludePrivate || policy.minTrust || policy.suppressFlagged)
    ? {
      beforeDate: policy.beforeDate,
      beforeDateInclusive: policy.beforeDateInclusive,
      excludePrivate: policy.excludePrivate,
      forCaller: true,
      minTrust: policy.minTrust,
      suppressFlagged: policy.suppressFlagged,
      liveReadPolicy: true,
    }
    : undefined;
  const attendanceMetaClause = includeLegacyAttendanceTypes && titleTypes.includes('meeting')
    ? " OR (p.type = 'source' AND (lower(COALESCE(p.frontmatter->>'subtype','')) IN ('meeting','transcript','call') OR lower(COALESCE(p.frontmatter->>'legacy_type','')) IN ('meeting','transcript','call') OR lower(p.slug) LIKE 'meetings/%' OR lower(p.slug) LIKE 'meeting/%' OR lower(p.slug) LIKE 'transcripts/%' OR lower(p.slug) LIKE 'transcript/%' OR lower(p.slug) LIKE 'calls/%')) OR (p.type = 'note' AND lower(COALESCE(p.frontmatter->>'legacy_type','')) IN ('meeting','transcript','call'))"
    : '';
  const exactTypedTitle = async (sid: string): Promise<string | null> => {
    if (!titleTypes.length) return null;
    const titledParams: unknown[] = [sid, titleTypes, phrase.trim()];
    const titledFilter = pageReadFilter('p', singleSourcePolicy, titledParams, true);
    const titledCutoff = temporalBoundsClause('p', { beforeDate: policy.beforeDate, beforeDateInclusive: policy.beforeDateInclusive }, titledParams);
    const titled = await execRelationalRaw<{ slug: string }>(
      engine,
      `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND ${titledFilter}${titledCutoff} AND (p.type = ANY($2::text[])${attendanceMetaClause})
         AND lower(p.title) = lower($3) AND NOT ${retiredPageSql('p')} LIMIT 2`,
      titledParams,
    );
    return titled.length === 1 ? titled[0].slug : null;
  };
  const exactEntryType = async (sid: string, slug: string): Promise<boolean> => {
    if (!titleTypes.length) return true;
    const typeParams: unknown[] = [sid, slug, titleTypes];
    const typeFilter = pageReadFilter('p', singleSourcePolicy, typeParams, true);
    const typeCutoff = temporalBoundsClause('p', { beforeDate: policy.beforeDate, beforeDateInclusive: policy.beforeDateInclusive }, typeParams);
    const rows = await execRelationalRaw<{ slug: string }>(
      engine,
      `SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND ${typeFilter}${typeCutoff}
         AND (p.type = ANY($3::text[])${attendanceMetaClause}) AND NOT ${retiredPageSql('p')} LIMIT 1`,
      typeParams,
    );
    return rows.length === 1;
  };
  for (const sid of sources) {
    let r = await resolveEntitySlugWithSource(engine, sid, phrase, resolveOpts);
    const weakGuess = !r || r.source === 'fallback_slugify' || r.source === 'fuzzy_match' || r.source === 'prefix_expansion';
    const exactBasename = r?.exact_basename === true;
    const typedTitle = (weakGuess || exactBasename) ? await exactTypedTitle(sid) : null;
    // A unique exact title in the chain's entry types is stronger evidence
    // than a fuzzy/prefix guess or an invented fallback slug. A basename hit
    // is identity evidence only when that page can start the chain; otherwise
    // a same-titled page of the requested type is the better seed. Two typed
    // titles (LIMIT 2) remain ambiguous.
    if (typedTitle && (weakGuess || (exactBasename && !(await exactEntryType(sid, r!.slug))))) {
      r = { slug: typedTitle, source: 'exact_page' };
    }
    if (!r || r.source === 'fallback_slugify') continue;
    const key = `${sid}:${r.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ source_id: sid, slug: r.slug });
  }
  if (!out.length || (!hasReadPolicy(policy) && !policy.beforeDate)) return out;
  const params: unknown[] = [out.map(ref => ref.source_id), out.map(ref => ref.slug)];
  const filter = pageReadFilter('p', policy, params, true);
  const cutoff = temporalBoundsClause('p', { beforeDate: policy.beforeDate, beforeDateInclusive: policy.beforeDateInclusive }, params);
  const admitted = await engine.executeRaw<{ source_id: string; slug: string }>(
    `SELECT p.source_id, p.slug FROM pages p
     JOIN unnest($1::text[], $2::text[]) AS refs(source_id, slug)
       ON p.source_id = refs.source_id AND p.slug = refs.slug WHERE ${filter}${cutoff}`, params,
  );
  const allowed = new Set(admitted.map(ref => `${ref.source_id}:${ref.slug}`));
  return out.filter(ref => allowed.has(`${ref.source_id}:${ref.slug}`));
}

/** Batch-hydrate fanout rows into SearchResult rows in fanout (ranked) order.
 *  #4352 remediation: the SELECT surfaces titles + compiled_truth snippets, so
 *  it applies the full shared visibility clause (deleted + archived-source +
 *  quarantine, plus the private predicate when excludePrivate) — pre-fix it
 *  filtered on deleted_at alone and leaked private/archived pages. */
async function hydrate(
  engine: BrainEngine,
  rows: Array<RelationalFanoutRow & { seed_slug?: string }>,
  seedSlug: string,
  policy: PageReadPolicy & Pick<RelationalArmOpts, 'excludeSlugPrefixes' | 'includeSlugPrefixes' | 'beforeDate' | 'beforeDateInclusive' | 'afterDate' | 'afterDateInclusive'>,
): Promise<SearchResult[]> {
  if (rows.length === 0) return [];
  const params: unknown[] = [rows.map(r => r.source_id), rows.map(r => r.slug)];
  const filter = pageReadFilter('p', policy, params);
  const temporalClause = temporalBoundsClause('p', policy, params);
  const hardExcludes = resolveHardExcludes(policy.excludeSlugPrefixes, policy.includeSlugPrefixes);
  const hardExcludeClause = buildHardExcludeClause('p.slug', hardExcludes);
  const pageRows = await engine.executeRaw<{
    page_id: number; slug: string; source_id: string; title: string; type: string; synopsis: string | null;
  }>(
    `SELECT p.id AS page_id, p.slug, p.source_id, p.title, p.type,
            ${boundedBodyPrefixSql('p')} AS synopsis
     FROM pages p
     JOIN sources s ON s.id = p.source_id
     JOIN unnest($1::text[], $2::text[]) AS refs(source_id, slug)
       ON p.source_id = refs.source_id AND p.slug = refs.slug
     WHERE ${filter}${temporalClause} ${buildVisibilityClause('p', 's', { excludePrivate: policy.excludePrivate, requireSafeChunks: false })} ${hardExcludeClause}`,
    params,
  );
  // Large pages: a bounded, withdrawal-overlaid prefix per row is sanitized, never the whole body.
  const leads = await overlaidBoundedRows(engine, pageRows.map(pr => ({ slug: pr.slug, source_id: pr.source_id, compiled_truth: pr.synopsis })));
  const byKey = new Map<string, typeof pageRows[number]>();
  pageRows.forEach((pr, i) => byKey.set(`${pr.source_id}:${pr.slug}`, { ...pr, synopsis: leads[i].compiled_truth }));

  const out: SearchResult[] = [];
  for (const r of rows) {
    const pr = byKey.get(`${r.source_id}:${r.slug}`);
    if (!pr) continue;
    out.push({
      slug: r.slug,
      page_id: pr.page_id,
      title: pr.title,
      type: pr.type as PageType,
      chunk_text: truncateUtf8(boundedProjectedPrefix(pr.synopsis ?? r.slug), 240),
      chunk_source: 'compiled_truth',
      // E1: reinforce the page's REAL canonical chunk; F3: chunkless entity
      // pages key page-level (chunk_id 0 → rrfKey `source:slug:0`, stable and
      // collision-safe; SERIAL chunk ids start at 1 so 0 never aliases a real chunk).
      chunk_id: r.canonical_chunk_id ?? 0,
      chunk_index: 0,
      score: 0, // rank-based: RRF derives score from list position
      stale: false,
      source_id: r.source_id,
      relational_via_link_types: r.via_link_types,
      relational_seed: r.seed_slug ?? seedSlug,
      relational_hop: r.hop,
      relational_path: r.path,
      relational_path_edges: r.path_edges,
    });
  }
  return out;
}

/**
 * Rows that may claim a relational guarantee (pin, page-1 slot): one-hop rows
 * and chain answers. A chain's intermediate or origin page is evidence, not an
 * answer, so it never satisfies a guarantee meant for the answer.
 */
export function answerRows(list: readonly SearchResult[]): SearchResult[] {
  return list.filter(r => r.relational === undefined || r.relational.role === 'answer');
}

/**
 * #3995 — decision stamp for the guaranteed page-1 relational evidence slot.
 * Surfaced through HybridSearchMeta.relational_evidence_slot so `--explain`
 * consumers can audit why a low-fused-score row appears on the first page.
 */
export interface RelationalEvidenceSlotDecision {
  action: 'promoted' | 'injected' | 'chain_pinned';
  /** chain_pinned only: how many chain rows were placed at the top of page 1. */
  count?: number;
  slug: string;
  source_id: string;
  /** promoted only: the 0-based fused rank the row was lifted from. */
  from_rank?: number;
}

/**
 * #3995 — guarantee page-1 evidence for a FIRED relational arm.
 *
 * A relational answer is often lexically unrecoverable (unverified entity
 * stub, single-arm RRF score), so the fused row can land beyond the `limit`
 * slice (fusion overflow) or be dropped entirely by autocut (which only
 * preserves alias hits). When the arm fired, at least one of its pages must
 * survive to the first page or the feature silently no-ops.
 *
 * Pure (returns a new array; never mutates inputs). Page-level check on
 * `(source_id, slug)`:
 *   - some relational page already in the top-`limit` window → no-op;
 *   - best-ranked fused relational row sits beyond the window → PROMOTE it
 *     into slot `limit-1` (keeps its real fused score);
 *   - no relational page in the pool at all (autocut/trim dropped it) →
 *     INJECT `relationalList[0]` at slot `limit-1` (score clamped just below
 *     its new predecessor so ordering stays monotone).
 *
 * First page only: `offset > 0` is a pure no-op (paginating a guaranteed
 * slot is incoherent — the row would repeat on every page).
 */
export function ensureRelationalEvidenceSlot(
  pool: SearchResult[],
  relationalList: SearchResult[],
  limit: number,
  offset: number,
  evidenceOpts?: EvidenceOpts,
  chainSlots = 0,
): { pool: SearchResult[]; decision?: RelationalEvidenceSlotDecision } {
  if (chainSlots > 0 && offset === 0) {
    const pinned = pinChainRows(pool, relationalList, Math.min(chainSlots, limit), evidenceOpts);
    if (pinned) return pinned;
  }
  relationalList = answerRows(relationalList);
  if (offset > 0 || limit <= 0 || relationalList.length === 0) return { pool };
  const pageKey = (r: SearchResult) => `${r.source_id ?? 'default'}:${r.slug}`;
  const relKeys = new Set(relationalList.map(pageKey));

  const window = Math.min(limit, pool.length);
  for (let i = 0; i < window; i++) {
    if (relKeys.has(pageKey(pool[i]))) return { pool }; // evidence already on page 1
  }

  // Fusion overflow: the arm's best fused row survived ranking but sits past
  // the slice boundary — promote it into the last page-1 slot.
  for (let i = limit; i < pool.length; i++) {
    if (!relKeys.has(pageKey(pool[i]))) continue;
    const out = pool.slice();
    const [row] = out.splice(i, 1);
    out.splice(limit - 1, 0, row);
    return {
      pool: out,
      decision: { action: 'promoted', slug: row.slug, source_id: row.source_id ?? 'default', from_rank: i },
    };
  }

  // Dropped entirely (autocut / trim): re-inject the arm's top candidate.
  const out = pool.slice();
  const insertAt = Math.min(limit - 1, out.length);
  const prev = insertAt > 0 ? out[insertAt - 1] : undefined;
  const top = relationalList[0];
  // Clamp just below the predecessor when the raw arm score is non-positive
  // OR would exceed it — the returned page must stay monotone.
  const row =
    prev && (!(top.score > 0) || top.score > prev.score)
      ? { ...top, score: Math.max(0, prev.score * 0.999) }
      : { ...top };
  // The injected row is a raw arm row that never saw the pipeline's
  // stampEvidence pass (which runs before this slot) — stamp it here so every
  // page-1 row carries the evidence/create_safety contract.
  stampEvidence([row], evidenceOpts);
  out.splice(insertAt, 0, row);
  return {
    pool: out,
    decision: { action: 'injected', slug: row.slug, source_id: row.source_id ?? 'default' },
  };
}

/**
 * Chain slots: when a multi-hop chain fired, its rows (answers first, then the
 * evidence pages of their paths, in arm order) take the top of page 1, up to
 * `slots`. A chain answer is exact typed evidence for the question while the
 * lexical rows of a relationship question mostly match names, so the chain
 * leads; the rest of the pool follows in its own order. Returns null when no
 * chain fired (the single evidence slot then applies).
 */
function pinChainRows(
  pool: SearchResult[],
  relationalList: SearchResult[],
  slots: number,
  evidenceOpts?: EvidenceOpts,
): { pool: SearchResult[]; decision: RelationalEvidenceSlotDecision } | null {
  const chain = relationalList.filter(r => r.relational !== undefined).slice(0, slots);
  if (chain.length === 0) return null;
  const pageKey = (r: SearchResult) => `${r.source_id ?? 'default'}:${r.slug}`;
  const inPool = new Map<string, SearchResult>();
  for (const r of pool) if (!inPool.has(pageKey(r))) inPool.set(pageKey(r), r);
  const keys = new Set(chain.map(pageKey));
  const top = chain.map(r => {
    const fused = inPool.get(pageKey(r));
    if (fused) return { ...fused, relational: fused.relational ?? r.relational };
    const raw = { ...r };
    stampEvidence([raw], evidenceOpts);
    return raw;
  });
  const lead = pool[0]?.score ?? 0;
  const ordered = top.map((r, i) => ({ ...r, score: Math.max(r.score, lead) + (top.length - i) * 1e-6 }));
  return {
    pool: [...ordered, ...pool.filter(r => !keys.has(pageKey(r)))],
    decision: { action: 'chain_pinned', slug: chain[0].slug, source_id: chain[0].source_id ?? 'default', count: chain.length },
  };
}

/**
 * Build the relational recall arm. Returns an empty list (pure no-op) when the
 * query isn't relational or no seed resolves. Never throws.
 */
export async function buildRelationalArm(
  engine: BrainEngine,
  query: string,
  opts: RelationalArmOpts = {},
): Promise<SearchResult[]> {
  const startedAt = Date.now();
  const meta: RelationalArmMeta = {
    fired: false, kind: null, seeds_resolved: 0, candidates: 0, errored: false, duration_ms: 0,
  };
  const finish = (list: SearchResult[]) => {
    meta.candidates = list.length;
    meta.duration_ms = Date.now() - startedAt;
    opts.onMeta?.(meta);
    return list;
  };

  const bounds = normalizedTemporalBounds(opts);
  const hasBounds = Boolean(bounds.beforeDate || bounds.afterDate);

  if (opts.planner) {
    const planned = await planChain(engine, query, opts, meta);
    if (planned === 'unsupported') return finish([]);
    if (planned) return finish(planned);
  }

  const parsed = parseRelationalQuery(query, opts.vocab);
  if (!parsed) return finish([]);
  meta.kind = parsed.kind;
  if (hasBounds) requireLegacyPart5Sql(engine, 'buildRelationalArm');

  try {
    const scopedOpts: RelationalArmOpts = hasBounds ? { ...opts, ...bounds } : opts;
    const sources = await scopeSources(engine, scopedOpts);
    const asOf = cutoffAsOfDay(scopedOpts);
    const temporal = await edgeValidityEnabled(engine) ? { status: parsed.edgeStatus, ...(asOf ? { asOf } : {}) } : undefined;
    const hardExcludes = resolveHardExcludes(scopedOpts.excludeSlugPrefixes, scopedOpts.includeSlugPrefixes);
    const requestedLimit = scopedOpts.limit ?? 20;
    const fanoutLimit = hardExcludes.length > 0
      ? Math.min(Math.max(requestedLimit * 5, 100), 500)
      : scopedOpts.limit;
    const fanoutOpts: RelationalFanoutOpts = {
      temporal,
      sourceId: scopedOpts.sourceId,
      sourceIds: scopedOpts.sourceIds,
      excludePrivate: scopedOpts.excludePrivate,
      requireSafeChunks: scopedOpts.requireSafeChunks,
      takesHoldersAllowList: scopedOpts.takesHoldersAllowList,
      minTrust: scopedOpts.minTrust,
      suppressFlagged: scopedOpts.suppressFlagged,
      linkTypes: parsed.linkTypes,
      direction: parsed.direction,
      depth: scopedOpts.depth,
      limit: fanoutLimit,
    };
    const runFanout = (slugs: string[], seedRefs: Array<{ source_id: string; slug: string }>) =>
      hasBounds
        ? cutoffRelationalFanout(engine, slugs, { ...fanoutOpts, seedRefs }, bounds)
        : engine.relationalFanout(slugs, { ...fanoutOpts, seedRefs });

    if (parsed.kind === 'connects' && parsed.seeds.length === 2) {
      // Resolve both endpoints; both must resolve or the arm no-ops.
      const resA = await resolveSeedScoped(engine, sources, parsed.seeds[0], scopedOpts);
      const resB = await resolveSeedScoped(engine, sources, parsed.seeds[1], scopedOpts);
      if (resA.length === 0 || resB.length === 0) return finish([]);
      meta.seeds_resolved = resA.length + resB.length;

      const a = { slugs: [...new Set(resA.map(ref => ref.slug))], seedRefs: resA };
      const b = { slugs: [...new Set(resB.map(ref => ref.slug))], seedRefs: resB };
      const fanA = await runFanout(a.slugs, a.seedRefs);
      const fanB = await runFanout(b.slugs, b.seedRefs);
      // Shared midpoints: nodes reachable from BOTH endpoints (exclude the
      // endpoints themselves). Ordered by combined hop.
      const bByKey = new Map(fanB.map(r => [`${r.source_id}:${r.slug}`, r] as const));
      const endpointSlugs = new Set([...a.slugs, ...b.slugs]);
      const shared = fanA
        .filter(r => bByKey.has(`${r.source_id}:${r.slug}`) && !endpointSlugs.has(r.slug) && !isHardExcludedSlug(r.slug, hardExcludes))
        .map(r => ({ row: r, combined: r.hop + bByKey.get(`${r.source_id}:${r.slug}`)!.hop }))
        .sort((x, y) => x.combined - y.combined || x.row.slug.localeCompare(y.row.slug))
        .map(x => x.row)
        .slice(0, requestedLimit);
      const list = await hydrate(engine, shared, parsed.seeds.join(' ↔ '), scopedOpts);
      meta.fired = list.length > 0;
      return finish(list);
    }

    // who_rel / who_at / intro: single logical seed (may resolve in N sources).
    const resolved = await resolveSeedScoped(engine, sources, parsed.seeds[0], scopedOpts, titleSeedTypes(parsed));
    if (resolved.length === 0) return finish([]);
    meta.seeds_resolved = resolved.length;
    const slugs = Array.from(new Set(resolved.map(r => r.slug)));
    let rows = await runFanout(slugs, resolved);
    if (scopedOpts.orientOneHop && parsed.kind === 'who_rel' && parsed.direction !== 'both'
        && parsed.linkTypes?.length && parsed.linkTypes.every(lt => LINK_SIGNATURES[lt])) {
      rows = await withOrientedOneHop(engine, rows, resolved, parsed, temporal ? { ...scopedOpts, temporal } : scopedOpts);
    }
    if (hardExcludes.length > 0) {
      rows = rows.filter(r => !isHardExcludedSlug(r.slug, hardExcludes)).slice(0, requestedLimit);
    }
    const list = await hydrate(engine, rows, resolved[0].slug, scopedOpts);
    meta.fired = list.length > 0;
    return finish(list);
  } catch (err) {
    rethrowCapabilityRefusal(hasBounds ? err : null);
    const msg = err instanceof Error ? err.message : String(err);
    failureWriter.log({ error_summary: truncate(msg), query_kind: parsed.kind });
    meta.errored = true;
    meta.timed_out = isTimeoutError(err);
    return finish([]);
  }
}

/**
 * Multi-relation questions: plan, resolve the anchor, walk the chain, hydrate.
 * Returns the arm list when the chain found answers; `null` when the planner
 * does not apply or the chain found nothing (the one-hop path then runs as
 * before, so a plan can never remove a one-hop answer); `'unsupported'` when
 * the question chains relations in a way the planner refuses (coordination,
 * negation, time): no relational arm then, never a one-hop guess.
 */
async function planChain(
  engine: BrainEngine,
  query: string,
  opts: RelationalArmOpts,
  meta: RelationalArmMeta,
): Promise<SearchResult[] | null | 'unsupported'> {
  const bounds = normalizedTemporalBounds(opts);
  const hasBounds = Boolean(bounds.beforeDate || bounds.afterDate);
  if (hasBounds) requireLegacyPart5Sql(engine, 'buildRelationalArm');
  try {
    const scopedOpts: RelationalArmOpts = hasBounds ? { ...opts, ...bounds } : opts;
    const sources = await scopeSources(engine, scopedOpts);
    const groups = await chainPackGroups(engine, sources);
    const parsedGroups = groups.map(group => ({
      group,
      result: parseRelationalPlan(query, { signatures: group.signatures, extraLexicon: group.extraLexicon, headTypes: group.headTypes }),
    }));
    const planned = parsedGroups.flatMap(entry => entry.result.kind === 'plan' ? [{ group: entry.group, plan: entry.result.plan }] : []);
    if (planned.length === 0) {
      const unsupported = parsedGroups.find(entry => entry.result.kind === 'unsupported');
      if (!unsupported) return null;
      meta.kind = 'chain';
      meta.plan = { status: 'unsupported', reason: unsupported.result.kind === 'unsupported' ? unsupported.result.reason : undefined };
      return 'unsupported';
    }
    meta.kind = 'chain';

    const runs: Array<{
      rows: RelationalChainRow[];
      diagnostics: ChainDiagnostics;
      anchors: ChainAnchor[];
      plan: RelationalPlan;
    }> = [];
    // Pack-specific parses can differ, but identical structural plans are one
    // logical chain interpretation. Execute those once across their union of
    // sources so the frontier cap is global; per-source signatures still
    // partition orientation and vocabulary inside the coordinated walk.
    const executions = new Map<string, { plan: RelationalPlan; groups: ChainPackGroup[] }>();
    for (const { group, plan } of planned) {
      const key = JSON.stringify([plan.anchor, plan.excludeAnchor, plan.hops.map(h => [h.linkTypes, h.toward, h.nodeType ?? null, h.nodeTypes ?? null, h.status ?? null])]);
      const execution = executions.get(key) ?? { plan, groups: [] };
      execution.groups.push(group);
      executions.set(key, execution);
    }
    for (const { groups: planGroups, plan } of executions.values()) {
      const refsByKey = new Map<string, { source_id: string; slug: string }>();
      for (const group of planGroups) {
        for (const ref of await resolveSeedScoped(engine, group.sources, plan.anchor, scopedOpts, chainAnchorTypes(plan, group.signatures), false)) {
          refsByKey.set(`${ref.source_id}:${ref.slug}`, ref);
        }
      }
      const refs = [...refsByKey.values()].sort((a, b) => a.source_id.localeCompare(b.source_id) || a.slug.localeCompare(b.slug));
      const anchors: ChainAnchor[] = hasBounds
        ? await resolveCutoffChainAnchors(engine, refs, scopedOpts, bounds)
        : (await Promise.all(refs.map(ref => resolveChainAnchors(engine, ref.slug, { ...scopedOpts, sourceIds: undefined, sourceId: ref.source_id })))).flat();
      meta.seeds_resolved += anchors.length;
      // Live relationships by default; a tense marker on one relation ("formerly advised") sets that hop's status.
      const asOf = cutoffAsOfDay(scopedOpts);
      const temporal = await edgeValidityEnabled(engine) ? { status: 'live' as const, ...(asOf ? { asOf } : {}) } : undefined;
      let currentHop = 1;
      const chainEngine = hasBounds
        ? { relationalChainHop: (frontier: number[], hopOpts: ChainHopOpts) => cutoffChainHop(engine, frontier, hopOpts, bounds, currentHop === plan.hops.length) }
        : engine;
      const signaturesBySource = new Map<string, ChainSignatureMap>();
      for (const group of planGroups) for (const sourceId of group.sources) if (!signaturesBySource.has(sourceId)) signaturesBySource.set(sourceId, group.signatures);
      const unionSignatures = Object.freeze(Object.assign({}, ...planGroups.map(group => group.signatures))) as ChainSignatureMap;
      const run = await runRelationalChain(
        chainEngine, anchors, { hops: plan.hops, excludeAnchor: plan.excludeAnchor },
        temporal ? { ...scopedOpts, temporal } : scopedOpts, DEFAULT_CHAIN_LIMITS, unionSignatures,
        sourceId => signaturesBySource.get(sourceId),
        hasBounds ? { onHopStart: hopIndex => { currentHop = hopIndex; } } : undefined,
      );
      runs.push({ ...run, anchors, plan });
    }

    const merged = mergeChainResults(runs.map(({ rows, diagnostics }) => ({ rows, diagnostics })));
    const rows = merged.rows;
    const diagnostics = merged.diagnostics;
    const anchors = runs.flatMap(run => run.anchors);
    const first = runs[0];
    meta.plan = {
      status: diagnostics.status, anchor: first?.plan.anchor, anchor_slugs: anchors.map(a => a.slug),
      hops: diagnostics.per_hop, answers: rows.filter(r => r.role === 'answer').length,
      ...(diagnostics.cap_hit ? { cap_hit: diagnostics.cap_hit } : {}),
      ...(diagnostics.empty_hop ? { empty_hop: diagnostics.empty_hop } : {}),
    };
    if (rows.length === 0) return null;
    const list = await hydrateChain(engine, rows, anchors, scopedOpts);
    meta.fired = list.length > 0;
    return list.length > 0 ? list : null;
  } catch (err) {
    rethrowCapabilityRefusal(hasBounds ? err : null);
    const msg = err instanceof Error ? err.message : String(err);
    failureWriter.log({ error_summary: truncate(msg), query_kind: 'chain' });
    meta.errored = true;
    if (isTimeoutError(err)) meta.timed_out = true;
    return null;
  }
}

interface ChainPackGroup {
  sources: string[];
  signatures: ChainSignatureMap;
  extraLexicon: LexEntry[];
  headTypes: Record<string, string[]>;
}

/** Page types the chain starts from: subject types when walking toward the object, object types when walking back toward the subject. */
function chainAnchorTypes(plan: RelationalPlan, signatures: ChainSignatureMap): string[] {
  const hop = plan.hops[0];
  if (!hop) return [];
  const out = new Set<string>();
  for (const lt of hop.linkTypes) {
    const sig = signatures[lt];
    if (!sig) continue;
    for (const type of hop.toward === 'object' ? sig.subject : sig.object) out.add(type);
  }
  return [...out].sort();
}

/** Group the request's effective sources by their resolved schema-pack chain vocabulary. */
async function chainPackGroups(engine: BrainEngine, sources: string[]): Promise<ChainPackGroup[]> {
  const groups = new Map<string, ChainPackGroup>();
  await Promise.all(sources.map(async sourceId => {
    let key = 'core-chain-vocabulary';
    let signatures: ChainSignatureMap = LINK_SIGNATURES;
    let extraLexicon: LexEntry[] = [];
    let headTypes: Record<string, string[]> = {};
    try {
      const pack = await loadActivePackForEngine(engine, { remote: true, sourceId });
      key = pack.identity;
      signatures = chainSignaturesWithLinkTypes(pack.manifest.link_types);
      extraLexicon = chainLexiconWithLinkTypes(pack.manifest.link_types);
      headTypes = chainHeadTypesWithPageTypes(pack.manifest.page_types, signatures);
    } catch {
      // Pack resolution is best-effort on the search hot path; the core chain vocabulary remains available.
    }
    const group = groups.get(key) ?? { sources: [], signatures, extraLexicon, headTypes };
    group.sources.push(sourceId);
    groups.set(key, group);
  }));
  if (groups.size === 0) groups.set('core-chain-vocabulary', { sources: [], signatures: LINK_SIGNATURES, extraLexicon: [], headTypes: {} });
  return [...groups.values()].map(group => ({ ...group, sources: group.sources.sort() }))
    .sort((a, b) => (a.sources[0] ?? '').localeCompare(b.sources[0] ?? ''));
}

/** Answers first (up to the arm limit), then the evidence pages on their retained paths while room remains. */
async function hydrateChain(
  engine: BrainEngine,
  rows: RelationalChainRow[],
  anchors: ChainAnchor[],
  opts: RelationalArmOpts,
): Promise<SearchResult[]> {
  const limit = Math.max(1, opts.limit ?? 50);
  const hardExcludes = resolveHardExcludes(opts.excludeSlugPrefixes, opts.includeSlugPrefixes);
  const eligible = hardExcludes.length > 0
    ? rows.filter(r => !isHardExcludedSlug(r.slug, hardExcludes))
    : rows;
  const picked = eligible.slice(0, limit);
  const seed = anchors[0]?.slug ?? '';
  const fanoutShaped: Array<RelationalFanoutRow & { seed_slug?: string }> = picked.map(r => ({
    source_id: r.source_id, slug: r.slug, hop: r.hop, edge_count: r.path_count,
    via_link_types: [...new Set(r.best_path.edges.map(e => e.link_type))], path: r.best_path.nodes,
    seed_slug: r.seed_slug ?? r.best_path.nodes[0] ?? seed,
    canonical_chunk_id: r.canonical_chunk_id,
  }));
  const hydrated = await hydrate(engine, fanoutShaped, seed, opts);
  const remote = requiresSafeChunks(opts);
  const byKey = new Map(picked.map(r => [`${r.source_id}:${r.slug}`, r] as const));
  const shown = hydrated.map(h => byKey.get(`${h.source_id}:${h.slug}`)!);
  const contexts = (await worldLinkContexts(engine, remote,
    shown.flatMap(r => r.best_path.edges.slice(-3).map(e => ({ ...e, source_id: r.source_id }))), chainStoredEdge)).map(e => e.context);
  let next = 0;
  return hydrated.map((h, i) => {
    const r = shown[i]!;
    return {
      ...h,
      relational: {
        role: r.role, seed: r.seed_slug ?? r.best_path.nodes[0] ?? seed, hop: r.hop, path_count: r.path_count,
        edges: r.best_path.edges.slice(-3).map(e => ({ ...e, context: presentEdgeContext(contexts[next++] ?? null, remote) })),
      },
    };
  });
}

/**
 * Typed one-hop orientation: add the neighbors a relation reaches through
 * edges written on the other page (a company page saying "founded by X"),
 * after the stored-direction hop-1 rows and before deeper rows.
 */
async function withOrientedOneHop(
  engine: BrainEngine,
  rows: RelationalFanoutRow[],
  seeds: Array<{ source_id: string; slug: string }>,
  parsed: RelationalQuery,
  opts: RelationalArmOpts & { temporal?: EdgeTemporalOpts },
): Promise<RelationalFanoutRow[]> {
  const bounds = normalizedTemporalBounds(opts);
  const hasBounds = Boolean(bounds.beforeDate || bounds.afterDate);
  const anchors: ChainAnchor[] = hasBounds
    ? await resolveCutoffChainAnchors(engine, seeds, opts, bounds)
    : (await Promise.all(seeds.map(s => resolveChainAnchors(engine, s.slug, { ...opts, sourceIds: undefined, sourceId: s.source_id })))).flat();
  const toward = parsed.direction === 'in' ? 'subject' : 'object';
  const chainEngine = hasBounds
    ? { relationalChainHop: (frontier: number[], hopOpts: ChainHopOpts) => cutoffChainHop(engine, frontier, hopOpts, bounds, true) }
    : engine;
  const { rows: chain } = await runRelationalChain(chainEngine, anchors, { hops: [{ linkTypes: parsed.linkTypes!, toward }], excludeAnchor: true }, opts);
  const have = new Set(rows.map(r => `${r.source_id}:${r.slug}`));
  const extra: RelationalFanoutRow[] = chain
    .filter(r => r.role === 'answer' && !have.has(`${r.source_id}:${r.slug}`))
    .map(r => ({
      source_id: r.source_id, slug: r.slug, hop: 1, edge_count: 1, via_link_types: [...parsed.linkTypes!],
      path: r.best_path.nodes, canonical_chunk_id: r.canonical_chunk_id,
    }));
  if (extra.length === 0) return rows;
  const hop1 = rows.filter(r => r.hop <= 1);
  return [...hop1, ...extra, ...rows.filter(r => r.hop > 1)].slice(0, Math.max(rows.length, opts.limit ?? 50));
}

const CUTOFF_DEGREE_SATURATION = 300;
const CUTOFF_TRAVERSE_WALK_CAP = 5000;
const CUTOFF_TRAVERSE_PATH_CAP = 500;

interface TemporalBounds {
  beforeDate?: string;
  beforeDateInclusive?: boolean;
  afterDate?: string;
  afterDateInclusive?: boolean;
}

function normalizedTemporalBounds(opts: TemporalBounds): TemporalBounds {
  return {
    ...(opts.beforeDate !== undefined ? { beforeDate: normalizeStrictUtcTimestamp(opts.beforeDate, 'beforeDate'), beforeDateInclusive: opts.beforeDateInclusive } : {}),
    ...(opts.afterDate !== undefined ? { afterDate: normalizeStrictUtcTimestamp(opts.afterDate, 'afterDate'), afterDateInclusive: opts.afterDateInclusive } : {}),
  };
}

function upperOnlyBounds(bounds: TemporalBounds): TemporalBounds {
  return bounds.beforeDate ? { beforeDate: bounds.beforeDate, beforeDateInclusive: bounds.beforeDateInclusive } : {};
}

function originCutoffFilterSql(
  linkAlias: string,
  originAlias: string,
  policy: PageReadPolicy | undefined,
  bounds: TemporalBounds,
  params: unknown[],
): string {
  const filter = pageReadFilter(originAlias, policy, params, true);
  const boundSql = temporalBoundsClause(originAlias, upperOnlyBounds(bounds), params);
  return `EXISTS (SELECT 1 FROM (SELECT id, source_id, slug, type, title, deleted_at, frontmatter, trust_tier, effective_date, updated_at, created_at, page_readers, folder_rule_ids, body_storage, body_generation, text_projection_revision, knowledge_revision, chunker_version, body_flags FROM pages WHERE id = COALESCE(${linkAlias}.origin_page_id, ${linkAlias}.from_page_id) OFFSET 0) ${originAlias} WHERE ${filter}${boundSql})`;
}

function linkTemporalSql(
  linkAlias: string,
  temporal: EdgeTemporalOpts | undefined,
  bounds: TemporalBounds,
  excludePrivate: boolean | undefined,
  params: unknown[],
): string {
  if (!temporal) return '';
  const pred = temporalRelationshipFilterSql(linkAlias, {
    ...temporal,
    beforeDate: bounds.beforeDate,
    beforeDateInclusive: bounds.beforeDateInclusive,
    excludePrivate,
    ...(excludePrivate ? { originPublicFilter: privatePagesFilterForCaller } : {}),
  }, params);
  return pred === 'TRUE' ? '' : `AND ${pred}`;
}

async function cutoffRelationalFanout(
  engine: BrainEngine,
  seeds: string[],
  opts: RelationalFanoutOpts,
  bounds: TemporalBounds,
): Promise<RelationalFanoutRow[]> {
  if (!seeds.length) return [];
  const depth = Math.min(Math.max(1, opts.depth ?? 2), 3);
  const direction = opts.direction ?? 'both';
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200);
  const chunkManifest = await chunkManifestReads(engine);
  const params: unknown[] = [seeds, depth, limit];
  const policy = hasReadPolicy(opts) ? opts : undefined;
  const upperBounds = upperOnlyBounds(bounds);
  const seed = pageReadFilter('p', policy, params, true) + temporalBoundsClause('p', upperBounds, params);
  const step = pageReadFilter('p2', policy, params, true) + temporalBoundsClause('p2', upperBounds, params);
  const origin = originCutoffFilterSql('l', 'orig', policy, bounds, params);
  let seedIdentities = '';
  if (opts.seedRefs !== undefined) {
    params.push(opts.seedRefs.map(ref => ref.source_id), opts.seedRefs.map(ref => ref.slug));
    seedIdentities = `AND (p.source_id, p.slug) IN (SELECT * FROM unnest($${params.length - 1}::text[], $${params.length}::text[]))`;
  }
  let typeFilter = '';
  if (opts.linkTypes?.length) {
    params.push(opts.linkTypes);
    typeFilter = `AND l.link_type = ANY($${params.length}::text[])`;
  }
  const mentionsFilter = opts.includeMentions ? '' : `AND l.link_source IS DISTINCT FROM 'mentions'`;
  const edgeExpr = direction === 'out'
    ? `w.slug || '|' || l.link_type || '|' || p2.slug`
    : direction === 'in'
      ? `p2.slug || '|' || l.link_type || '|' || w.slug`
      : `CASE WHEN l.from_page_id = w.id THEN w.slug || '|' || l.link_type || '|' || p2.slug
              ELSE p2.slug || '|' || l.link_type || '|' || w.slug END`;
  const temporalFilter = linkTemporalSql('l', opts.temporal, bounds, opts.excludePrivate, params);
  const recurStep = direction === 'out'
    ? 'JOIN links l ON l.from_page_id = w.id JOIN pages p2 ON p2.id = l.to_page_id'
    : direction === 'in'
      ? 'JOIN links l ON l.to_page_id = w.id JOIN pages p2 ON p2.id = l.from_page_id'
      : `JOIN links l ON (l.from_page_id = w.id OR l.to_page_id = w.id)
         JOIN pages p2 ON p2.id = CASE WHEN l.from_page_id = w.id THEN l.to_page_id ELSE l.from_page_id END`;
  let outerAfterSql = '';
  if (bounds.afterDate) {
    params.push(bounds.afterDate);
    outerAfterSql = ` AND n.node_ts ${bounds.afterDateInclusive ? '>=' : '>'} $${params.length}::text::timestamptz`;
  }
  const rows = await execRelationalRaw<Record<string, unknown>>(engine, `
    WITH RECURSIVE walk AS (
      SELECT p.id, p.slug, p.source_id, 0::int AS depth,
        ARRAY[p.id] AS visited, ARRAY[p.slug] AS path,
        p.source_id AS seed_source, NULL::text AS last_link_type, ARRAY[]::text[] AS edges,
        COALESCE(p.effective_date, p.updated_at, p.created_at) AS node_ts
      FROM pages p WHERE p.slug = ANY($1::text[]) AND ${seed} ${seedIdentities}
      UNION ALL
      SELECT p2.id, p2.slug, p2.source_id, w.depth + 1,
        w.visited || p2.id, w.path || p2.slug, w.seed_source, l.link_type, w.edges || (${edgeExpr}),
        COALESCE(p2.effective_date, p2.updated_at, p2.created_at) AS node_ts
      FROM walk w ${recurStep}
      WHERE w.depth < $2 AND NOT (p2.id = ANY(w.visited))
        AND p2.source_id = w.seed_source AND ${step} AND ${origin}
        AND ${rankingLinkSql('l')} ${mentionsFilter} ${typeFilter} ${temporalFilter}
    )
    SELECT n.source_id, n.slug, MIN(n.depth) AS hop,
      COUNT(DISTINCT n.last_link_type) AS edge_count,
      array_agg(DISTINCT n.last_link_type) FILTER (WHERE n.last_link_type IS NOT NULL) AS via_link_types,
      (array_agg(array_to_string(n.path, chr(9)) ORDER BY n.depth ASC,
        array_length(n.path, 1) ASC, array_to_string(n.path, chr(9)) ASC))[1] AS path_str,
      (array_agg(array_to_string(n.edges, chr(9)) ORDER BY n.depth ASC,
        array_length(n.path, 1) ASC, array_to_string(n.path, chr(9)) ASC))[1] AS edges_str,
      (SELECT cc.id FROM content_chunks cc WHERE cc.page_id = n.id AND ${chunkGenerationProbe('cc', chunkManifest)}
        ${requiresSafeChunks(opts) ? `AND EXISTS (SELECT 1 FROM pages cp WHERE cp.id = n.id AND ${safeChunksFilter('cp')})` : ''}
        ORDER BY cc.chunk_index ASC LIMIT 1) AS canonical_chunk_id
    FROM walk n WHERE n.depth > 0${outerAfterSql} GROUP BY n.source_id, n.slug, n.id
    ORDER BY hop ASC, edge_count DESC, n.source_id ASC, n.slug ASC LIMIT $3`, params);
  return rows.map(row => ({
    source_id: row.source_id as string, slug: row.slug as string,
    hop: Number(row.hop), edge_count: Number(row.edge_count),
    via_link_types: Array.isArray(row.via_link_types) ? row.via_link_types as string[] : [],
    path: row.path_str ? String(row.path_str).split('\t') : [],
    path_edges: row.edges_str ? String(row.edges_str).split('\t') : [],
    canonical_chunk_id: row.canonical_chunk_id == null ? null : Number(row.canonical_chunk_id),
  }));
}

async function resolveCutoffChainAnchors(
  engine: BrainEngine,
  refs: Array<{ source_id: string; slug: string }>,
  policy: PageReadPolicy,
  bounds: TemporalBounds,
): Promise<ChainAnchor[]> {
  if (!refs.length) return [];
  const params: unknown[] = [refs.map(r => r.source_id), refs.map(r => r.slug)];
  const filter = pageReadFilter('p', policy, params, true);
  const boundSql = temporalBoundsClause('p', upperOnlyBounds(bounds), params);
  const rows = await execRelationalRaw<{ page_id: number; slug: string; source_id: string }>(
    engine,
    `SELECT p.id AS page_id, p.slug, p.source_id
     FROM pages p
     JOIN unnest($1::text[], $2::text[]) AS refs(source_id, slug)
       ON p.source_id = refs.source_id AND p.slug = refs.slug
     WHERE ${filter}${boundSql}
     ORDER BY p.source_id ASC, p.slug ASC`,
    params,
  );
  return rows.map(r => ({ page_id: Number(r.page_id), slug: r.slug, source_id: r.source_id }));
}

async function cutoffChainHop(
  engine: BrainEngine,
  frontier: number[],
  opts: ChainHopOpts,
  bounds: TemporalBounds,
  applyLowerBoundToTarget = false,
): Promise<ChainHopEdge[]> {
  if (!frontier.length || !opts.linkTypes.length) return [];
  const ids = [...new Set(frontier)].map(id => {
    if (!Number.isSafeInteger(id)) throw new TypeError(`cutoffChainHop: page id ${String(id)} is not an integer`);
    return id;
  });
  const chunkManifest = await chunkManifestReads(engine);
  const byId = (idExpr: string) => `(SELECT id, source_id, slug, type, title, deleted_at, frontmatter, trust_tier, effective_date, updated_at, created_at, page_readers, folder_rule_ids, body_storage, body_generation, text_projection_revision, knowledge_revision, chunker_version, body_flags FROM pages WHERE id = ${idExpr} OFFSET 0)`;
  const upperBounds = upperOnlyBounds(bounds);
  const policy: PageReadPolicy = opts;
  const params: unknown[] = [opts.linkTypes, opts.subjectTypes, opts.objectTypes, opts.degreeLinkTypes, Math.max(1, Math.min(opts.neighborCap, 1000)), ids];
  const branch = (frontierCol: 'from_page_id' | 'to_page_id', a: string) => {
    const pf = pageReadFilter(`${a}f`, policy, params, true) + temporalBoundsClause(`${a}f`, upperBounds, params);
    const pt = pageReadFilter(`${a}t`, policy, params, true) + temporalBoundsClause(`${a}t`, upperBounds, params);
    const origin = originCutoffFilterSql(`${a}l`, `${a}g`, policy, bounds, params);
    const live = linkTemporalSql(`${a}l`, opts.temporal, bounds, opts.excludePrivate, params);
    return `SELECT f.id AS fid, ${a}l.id AS lid, ${a}l.link_type, ${a}l.from_page_id, ${a}l.to_page_id, ${a}l.origin_page_id,
        ${a}l.link_source, ${a}f.type AS from_type, ${a}t.type AS to_type, ${a}f.source_id,
        COALESCE(${a}f.effective_date, ${a}f.updated_at, ${a}f.created_at) AS from_ts,
        COALESCE(${a}t.effective_date, ${a}t.updated_at, ${a}t.created_at) AS to_ts
      FROM f CROSS JOIN LATERAL (
        SELECT x.* FROM links x WHERE x.${frontierCol} = f.id AND x.link_type = ANY($1::text[])
          AND x.from_page_id <> x.to_page_id AND x.link_source IS DISTINCT FROM 'mentions' AND ${rankingLinkSql('x')}
        OFFSET 0
      ) ${a}l
      CROSS JOIN LATERAL ${byId(`${a}l.from_page_id`)} ${a}f
      CROSS JOIN LATERAL ${byId(`${a}l.to_page_id`)} ${a}t
      WHERE ${a}f.source_id = ${a}t.source_id AND ${pf} AND ${pt} AND ${origin} ${live}`;
  };
  const outBranch = branch('from_page_id', 'o');
  const inBranch = branch('to_page_id', 'i');
  const nb = pageReadFilter('nb', policy, params, true) + temporalBoundsClause('nb', upperBounds, params);
  const dgOrigin = originCutoffFilterSql('dn', 'dg', policy, bounds, params);
  const degreeLive = linkTemporalSql('dl', opts.temporal, bounds, opts.excludePrivate, params);
  const ev = pageReadFilter('ev', policy, params, true) + temporalBoundsClause('ev', upperBounds, params);
  const textGate = !requiresSafeChunks(policy) ? ''
    : !ownerWidened() ? `AND ${safeChunksFilter('ev')} AND NOT ${protectedBodyFilter('ev')}`
    : policy.takesHoldersAllowList === undefined ? '' : `AND ${safeChunksFilter('ev')} AND NOT ${protectedTakesFilter('ev')}`;
  params.push(opts.customLinkTypes ?? []);
  const customLinkTypes = `$${params.length}`;
  params.push(opts.toward);
  const toward = `$${params.length}`;
  let targetAfterSql = '';
  if (applyLowerBoundToTarget && bounds.afterDate) {
    params.push(bounds.afterDate);
    targetAfterSql = ` AND (CASE WHEN ${toward} = 'object' THEN s.object_ts ELSE s.subject_ts END) ${bounds.afterDateInclusive ? '>=' : '>'} $${params.length}::text::timestamptz`;
  }
  const rows = await execRelationalRaw<Record<string, unknown>>(engine, `
    WITH f AS (SELECT DISTINCT unnest($6::int[]) AS id),
    cand AS (${outBranch} UNION ${inBranch}),
    classified AS (
      SELECT c.*, CASE
          WHEN c.link_type = ANY(${customLinkTypes}::text[]) THEN CASE
            WHEN c.from_type = ANY($2::text[]) AND c.to_type = ANY($3::text[])
              AND c.to_type = ANY($2::text[]) AND c.from_type = ANY($3::text[]) THEN 'uncertain'
            WHEN c.from_type = ANY($2::text[]) AND c.to_type = ANY($3::text[]) THEN 'stored'
            WHEN c.to_type = ANY($2::text[]) AND c.from_type = ANY($3::text[]) THEN 'flipped'
          END
          WHEN c.link_source IN ('frontmatter', 'manual') OR (c.link_type = 'attended' AND c.origin_page_id IS NOT NULL)
            THEN CASE WHEN c.from_type = ANY($2::text[]) AND c.to_type = ANY($3::text[]) THEN 'canonical' END
          WHEN c.from_type = ANY($2::text[]) AND c.to_type = ANY($3::text[])
            AND c.to_type = ANY($2::text[]) AND c.from_type = ANY($3::text[]) THEN 'uncertain'
          WHEN c.from_type = ANY($2::text[]) AND c.to_type = ANY($3::text[]) THEN 'stored'
          WHEN c.to_type = ANY($2::text[]) AND c.from_type = ANY($3::text[]) THEN 'flipped'
        END AS orientation
      FROM cand c
    ),
    semantic AS (
      SELECT k.*,
        CASE WHEN k.orientation = 'flipped' THEN k.to_page_id ELSE k.from_page_id END AS subject_id,
        CASE WHEN k.orientation = 'flipped' THEN k.from_page_id ELSE k.to_page_id END AS object_id,
        CASE WHEN k.orientation = 'flipped' THEN k.to_ts ELSE k.from_ts END AS subject_ts,
        CASE WHEN k.orientation = 'flipped' THEN k.from_ts ELSE k.to_ts END AS object_ts
      FROM classified k WHERE k.orientation IS NOT NULL
    ),
    stepped AS (
      SELECT s.*, CASE WHEN ${toward} = 'object' THEN s.object_id ELSE s.subject_id END AS next_id,
        CASE s.orientation WHEN 'canonical' THEN 0 WHEN 'stored' THEN 1 WHEN 'flipped' THEN 2 ELSE 3 END AS orient_rank
      FROM semantic s
      WHERE (CASE WHEN ${toward} = 'object' THEN s.subject_id ELSE s.object_id END) = s.fid${targetAfterSql}
    ),
    logical AS (
      SELECT fid, next_id, MIN(source_id) AS source_id, MIN(lid) AS min_lid,
        array_agg(lid ORDER BY lid) AS link_ids,
        (array_agg(lid ORDER BY orient_rank, lid))[1] AS evidence_lid,
        (array_agg(orientation ORDER BY orient_rank, lid))[1] AS orientation
      FROM stepped GROUP BY fid, next_id
    ),
    ranked AS (
      SELECT g.*, ROW_NUMBER() OVER (PARTITION BY g.fid ORDER BY g.min_lid) AS rn,
        COUNT(*) OVER (PARTITION BY g.fid) AS per_frontier
      FROM logical g
    ),
    deg_rows AS (
      SELECT f.id AS fid, d.nb_id FROM f CROSS JOIN LATERAL (
        SELECT dn.nb_id FROM (
          SELECT CASE WHEN dl.from_page_id = f.id THEN dl.to_page_id ELSE dl.from_page_id END AS nb_id,
                 dl.id AS lid, dl.from_page_id, dl.origin_page_id
          FROM links dl
          WHERE (dl.from_page_id = f.id OR dl.to_page_id = f.id) AND dl.from_page_id <> dl.to_page_id
            AND dl.link_type = ANY($4::text[]) AND dl.link_source IS DISTINCT FROM 'mentions' AND ${rankingLinkSql('dl')} ${degreeLive}
          OFFSET 0
        ) dn
        CROSS JOIN LATERAL ${byId('dn.nb_id')} nb
        WHERE ${nb} AND ${dgOrigin}
        ORDER BY dn.lid LIMIT ${CUTOFF_DEGREE_SATURATION}
      ) d
    ),
    deg AS (
      SELECT f.id AS fid, CASE
        WHEN (SELECT COUNT(*) FROM deg_rows r WHERE r.fid = f.id) >= ${CUTOFF_DEGREE_SATURATION} THEN ${CUTOFF_DEGREE_SATURATION}
        ELSE (SELECT COUNT(DISTINCT r.nb_id) FROM deg_rows r WHERE r.fid = f.id)
      END AS degree FROM f
    )
    SELECT r.fid, r.next_id, np.slug AS next_slug, np.type AS next_type, r.source_id, el.link_type, r.orientation,
      r.link_ids, sf.slug AS stored_from_slug, st.slug AS stored_to_slug,
      CASE WHEN ev.id IS NOT NULL ${textGate} THEN el.context END AS context,
      el.origin_page_id, op.slug AS origin_slug, deg.degree AS from_degree, (r.per_frontier > $5) AS cap_hit,
      (SELECT cc.id FROM content_chunks cc WHERE cc.page_id = r.next_id AND ${chunkGenerationProbe('cc', chunkManifest)}
        ${requiresSafeChunks(policy) ? `AND EXISTS (SELECT 1 FROM pages cp WHERE cp.id = r.next_id AND ${safeChunksFilter('cp')})` : ''}
        ORDER BY cc.chunk_index ASC LIMIT 1) AS canonical_chunk_id
    FROM ranked r
    JOIN pages np ON np.id = r.next_id
    JOIN links el ON el.id = r.evidence_lid
    JOIN pages sf ON sf.id = el.from_page_id
    JOIN pages st ON st.id = el.to_page_id
    LEFT JOIN pages op ON op.id = el.origin_page_id
    LEFT JOIN pages ev ON ev.id = COALESCE(el.origin_page_id, el.from_page_id) AND ${ev}
    JOIN deg ON deg.fid = r.fid
    WHERE r.rn <= $5
    ORDER BY r.fid ASC, r.min_lid ASC`, params);
  return rows.map(row => ({
    from_page_id: Number(row.fid), to_page_id: Number(row.next_id), to_slug: row.next_slug as string,
    to_type: row.next_type as string, source_id: row.source_id as string, link_type: row.link_type as string,
    orientation: row.orientation as ChainHopEdge['orientation'],
    link_ids: (Array.isArray(row.link_ids) ? row.link_ids : []).map(Number),
    stored_from_slug: row.stored_from_slug as string, stored_to_slug: row.stored_to_slug as string,
    context: row.context == null ? null : String(row.context),
    origin_page_id: row.origin_page_id == null ? null : Number(row.origin_page_id),
    origin_slug: row.origin_slug == null ? null : String(row.origin_slug),
    canonical_chunk_id: row.canonical_chunk_id == null ? null : Number(row.canonical_chunk_id),
    from_degree: Number(row.from_degree ?? 0), neighbor_cap_hit: row.cap_hit === true,
  }));
}

const LEAP_YEAR_SQL_RE = '^([0-9]{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579][26])00)$';

function validTakeYmdSql(col: string): string {
  return `(substr(${col}, 1, 4) <> '0000' AND (
    (substr(${col}, 6, 2) IN ('01','03','05','07','08','10','12') AND substr(${col}, 9, 2) BETWEEN '01' AND '31')
    OR (substr(${col}, 6, 2) IN ('04','06','09','11') AND substr(${col}, 9, 2) BETWEEN '01' AND '30')
    OR (substr(${col}, 6, 2) = '02' AND (substr(${col}, 9, 2) BETWEEN '01' AND '28' OR (substr(${col}, 9, 2) = '29' AND substr(${col}, 1, 4) ~ '${LEAP_YEAR_SQL_RE}')))
  ))`;
}

function safeTakeTimestampSql(col: string, mode: 'start' | 'end'): string {
  const validYmd = validTakeYmdSql(col);
  const ymdCast = mode === 'start' ? `(${col} || 'T00:00:00Z')::timestamptz` : `(${col} || 'T23:59:59.999999Z')::timestamptz`;
  const ymCast = mode === 'start'
    ? `(${col} || '-01T00:00:00Z')::timestamptz`
    : `((((${col} || '-01')::date + interval '1 month') - interval '1 microsecond') AT TIME ZONE 'UTC')`;
  const yCast = mode === 'start' ? `(${col} || '-01-01T00:00:00Z')::timestamptz` : `(${col} || '-12-31T23:59:59.999999Z')::timestamptz`;
  const fallback = mode === 'start' ? 't.created_at' : 'NULL';
  return `(CASE
    WHEN ${col} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN CASE WHEN ${validYmd} THEN ${ymdCast} ELSE ${fallback} END
    WHEN ${col} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,9})?)?([Zz]|[+-](0[0-9]|1[0-5])(:?[0-5][0-9])?)$'
      THEN CASE WHEN ${validYmd} THEN (${col})::timestamptz ELSE ${fallback} END
    WHEN ${col} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,9})?)?$'
      THEN CASE WHEN ${validYmd} THEN (${col} || 'Z')::timestamptz ELSE ${fallback} END
    WHEN ${col} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' THEN CASE WHEN substr(${col}, 1, 4) <> '0000' THEN ${ymCast} ELSE ${fallback} END
    WHEN ${col} ~ '^[0-9]{4}$' THEN CASE WHEN ${col} <> '0000' THEN ${yCast} ELSE ${fallback} END
    ELSE ${fallback}
  END)`;
}

const TAKE_START_SQL = safeTakeTimestampSql('t.since_date', 'start');
const TAKE_END_SQL = safeTakeTimestampSql('t.until_date', 'end');

/** Pre-LIMIT cutoff-aware takes search (keyword or vector) for gather.ts; fails closed on engines without raw SQL. */
export async function searchTakesWithTemporalBounds(
  engine: BrainEngine,
  mode: { kind: 'keyword'; query: string } | { kind: 'vector'; embedding: Float32Array },
  opts: PageReadPolicy & TemporalBounds & { limit?: number },
): Promise<TakeHit[]> {
  requireLegacyPart5Sql(engine, mode.kind === 'vector' ? 'searchTakesVector' : 'searchTakes');
  const bounds = normalizedTemporalBounds(opts);
  if (bounds.afterDate && bounds.beforeDate) {
    const afterUs = parseStrictUtcMicros(bounds.afterDate, 'afterDate').micros;
    const beforeUs = parseStrictUtcMicros(bounds.beforeDate, 'beforeDate').micros;
    if (afterUs > beforeUs || (afterUs === beforeUs && !(bounds.afterDateInclusive && bounds.beforeDateInclusive))) {
      return [];
    }
  }
  const limit = clampSearchLimit(opts.limit, 30, 100);
  const params: unknown[] = [
    mode.kind === 'keyword' ? mode.query : `[${Array.from(mode.embedding).join(',')}]`,
    opts.takesHoldersAllowList ?? null,
    limit,
  ];
  const pageFilter = pageReadFilter('p', opts, params, true) + temporalBoundsClause('p', upperOnlyBounds(bounds), params);
  let takeTimeFilter = '';
  if (bounds.beforeDate) {
    params.push(bounds.beforeDate);
    takeTimeFilter += ` AND ${TAKE_START_SQL} ${bounds.beforeDateInclusive ? '<=' : '<'} $${params.length}::text::timestamptz`;
  }
  if (bounds.afterDate) {
    params.push(bounds.afterDate);
    takeTimeFilter += ` AND (t.until_date IS NULL OR ${TAKE_END_SQL} IS NULL OR ${TAKE_END_SQL} ${bounds.afterDateInclusive ? '>=' : '>'} $${params.length}::text::timestamptz)`;
  }
  const ownerOnlyTake = opts.excludePrivate ? ownerOnlyTakeAllowedSql('t') : '';
  const takeElig = `AND ${projectionEligibleSql('takes', 't', { floor: opts.minTrust, suppressFlagged: opts.suppressFlagged })}`;
  const matchSql = mode.kind === 'keyword'
    ? 'AND $1::text <% t.claim'
    : 'AND t.embedding IS NOT NULL';
  const scoreSql = mode.kind === 'keyword'
    ? 'word_similarity($1::text, t.claim)::real AS score'
    : '(1 - (t.embedding <=> $1::vector))::real AS score';
  const orderSql = mode.kind === 'keyword'
    ? 'ORDER BY score DESC, t.weight DESC'
    : 'ORDER BY t.embedding <=> $1::vector';
  const rows = await execRelationalRaw<Record<string, unknown>>(engine, `
    SELECT t.id AS take_id, t.page_id, p.slug AS page_slug, t.row_num,
           t.claim, t.kind, t.holder, t.weight, t.since_date, t.until_date, t.source,
           ${scoreSql}
    FROM takes t
    JOIN pages p ON p.id = t.page_id
    WHERE t.active
      ${matchSql}
      AND ${pageFilter}
      ${ownerOnlyTake}
      ${takeElig}
      ${takeTimeFilter}
      AND ($2::text[] IS NULL OR t.holder = ANY($2::text[]))
    ${orderSql}
    LIMIT $3`, params);
  return rows.map(r => takeHitRowToHit(r));
}

export interface WindowFloorPageRow {
  id: number;
  slug: string;
  source_id: string;
  title: string;
  type: string;
  effective_date: string | null;
  effective_date_source: string | null;
  lead: string | null;
}

/** Microsecond-exact ::text::timestamptz window floor query for gather.ts (avoids postgres.js OID 1184 ms truncation). */
export async function listWindowFloorPagesWithTemporalBounds(
  engine: BrainEngine,
  opts: PageReadPolicy & TemporalBounds & {
    windowStartMs?: number | null;
    windowEndMs?: number | null;
    limit?: number;
    excludeSlugPrefixes?: string[];
  },
): Promise<WindowFloorPageRow[]> {
  requireLegacyPart5Sql(engine, 'runGather');
  const bounds = normalizedTemporalBounds(opts);
  const limit = clampSearchLimit(opts.limit, 50, 200);
  let lower: { iso: string; inclusive: boolean; micros: bigint } | null = bounds.afterDate
    ? { iso: bounds.afterDate, inclusive: bounds.afterDateInclusive === true, micros: parseStrictUtcMicros(bounds.afterDate, 'afterDate').micros }
    : null;
  if (opts.windowStartMs !== undefined && opts.windowStartMs !== null && Number.isFinite(opts.windowStartMs)) {
    const startMs = Math.trunc(opts.windowStartMs);
    const startUs = BigInt(startMs) * 1000n;
    if (startUs > MAX_UTC_MICROS) return [];
    if (startUs >= MIN_UTC_MICROS) {
      const wIso = normalizeStrictUtcTimestamp(new Date(startMs).toISOString(), 'window.startMs');
      if (!lower || startUs > lower.micros) lower = { iso: wIso, inclusive: true, micros: startUs };
    }
  }
  let upper: { iso: string; inclusive: boolean; micros: bigint } | null = bounds.beforeDate
    ? { iso: bounds.beforeDate, inclusive: bounds.beforeDateInclusive === true, micros: parseStrictUtcMicros(bounds.beforeDate, 'beforeDate').micros }
    : null;
  if (opts.windowEndMs !== undefined && opts.windowEndMs !== null && Number.isFinite(opts.windowEndMs)) {
    const endMs = Math.trunc(opts.windowEndMs);
    const endUs = BigInt(endMs) * 1000n;
    if (endUs < MIN_UTC_MICROS) return [];
    const nextMsUs = endUs + 1000n;
    if (nextMsUs <= MAX_UTC_MICROS) {
      const wIso = normalizeStrictUtcTimestamp(new Date(endMs + 1).toISOString(), 'window.endMs');
      if (!upper || nextMsUs < upper.micros || (nextMsUs === upper.micros && upper.inclusive)) {
        upper = { iso: wIso, inclusive: false, micros: nextMsUs };
      }
    } else if (endUs <= MAX_UTC_MICROS && !upper) {
      upper = { iso: '9999-12-31T23:59:59.999999Z', inclusive: true, micros: MAX_UTC_MICROS };
    }
  }
  if (lower && upper && (lower.micros > upper.micros || (lower.micros === upper.micros && !(lower.inclusive && upper.inclusive)))) {
    return [];
  }
  const params: unknown[] = [limit];
  const filter = pageReadFilter('p', opts, params, true);
  const hardExclude = buildHardExcludeClause('p.slug', opts.excludeSlugPrefixes ?? []);
  let timeFilter = 'AND p.effective_date IS NOT NULL';
  if (lower) {
    params.push(lower.iso);
    timeFilter += ` AND p.effective_date ${lower.inclusive ? '>=' : '>'} $${params.length}::text::timestamptz`;
  }
  if (upper) {
    params.push(upper.iso);
    timeFilter += ` AND p.effective_date ${upper.inclusive ? '<=' : '<'} $${params.length}::text::timestamptz`;
  }
  const rows = await execRelationalRaw<{
    id: number; slug: string; source_id: string; title: string; type: string;
    effective_date_iso: string | null; effective_date_source: string | null; lead: string | null;
  }>(
    engine,
    `SELECT p.id, p.slug, p.source_id, p.title, p.type,
            to_char(p.effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS effective_date_iso,
            p.effective_date_source,
            ${boundedBodyPrefixSql('p')} AS lead
     FROM pages p
     WHERE ${filter} ${timeFilter} ${hardExclude}
     ORDER BY p.updated_at DESC, p.slug DESC, p.source_id DESC, p.id DESC
     LIMIT $1`,
    params,
  );
  return rows.map(r => ({
    id: Number(r.id),
    slug: r.slug,
    source_id: r.source_id,
    title: r.title,
    type: r.type,
    effective_date: r.effective_date_iso ?? null,
    effective_date_source: r.effective_date_source ?? null,
    lead: r.lead ?? null,
  }));
}

/** Microsecond-exact SQL temporal + read-policy filter over candidate (source_id, slug) page refs for gather.ts. */
export async function filterPageRefsByTemporalBounds(
  engine: BrainEngine,
  refs: Array<{ source_id: string; slug: string }>,
  opts: PageReadPolicy & TemporalBounds,
): Promise<Set<string>> {
  requireLegacyPart5Sql(engine, 'runGather');
  const dedup = new Map<string, { source_id: string; slug: string }>();
  for (const r of refs) dedup.set(`${r.source_id}::${r.slug}`, r);
  if (dedup.size === 0) return new Set();
  const bounds = normalizedTemporalBounds(opts);
  const items = [...dedup.values()];
  const params: unknown[] = [items.map(r => r.source_id), items.map(r => r.slug)];
  const filter = pageReadFilter('p', opts, params, true) + temporalBoundsClause('p', bounds, params);
  const rows = await execRelationalRaw<{ source_id: string; slug: string }>(
    engine,
    `SELECT p.source_id, p.slug
     FROM pages p
     JOIN unnest($1::text[], $2::text[]) AS refs(source_id, slug)
       ON p.source_id = refs.source_id AND p.slug = refs.slug
     WHERE ${filter}`,
    params,
  );
  return new Set(rows.map(r => `${r.source_id}::${r.slug}`));
}

/** Policy- and cutoff-enforcing anchor source lookup for gather.ts (excludes archived, quarantined, needs_rederive, private, out-of-bounds). */
function upperOnlyTemporalBounds(bounds: TemporalBounds): TemporalBounds {
  return bounds.beforeDate
    ? { beforeDate: bounds.beforeDate, beforeDateInclusive: bounds.beforeDateInclusive }
    : {};
}

export async function resolveAnchorSourceWithTemporalBounds(
  engine: BrainEngine,
  slug: string,
  opts: PageReadPolicy & TemporalBounds,
): Promise<string | null> {
  requireLegacyPart5Sql(engine, 'resolveAnchorPage');
  const bounds = normalizedTemporalBounds(opts);
  const upperOnly = upperOnlyTemporalBounds(bounds);
  const params: unknown[] = [slug];
  // Enforce upper cutoff only on the anchor entity so --since + --anchor still
  // resolves an older entity page while --until strictly blocks future anchors.
  const filter = pageReadFilter('p', opts, params, true) + temporalBoundsClause('p', upperOnly, params);
  const rows = await execRelationalRaw<{ source_id: string }>(
    engine,
    `SELECT p.source_id FROM pages p
     WHERE p.slug = $1 AND ${filter}
     ORDER BY CASE WHEN p.source_id = 'default' THEN 0 ELSE 1 END, p.source_id ASC
     LIMIT 1`,
    params,
  );
  return rows[0]?.source_id ?? null;
}

/** Frontier-deduplicated cutoff-aware BFS graph traversal for gather.ts (matches engine-sql/links.ts bfsWalkCtes semantics). */
export async function traversePathsWithTemporalBounds(
  engine: BrainEngine,
  slug: string,
  opts: PageReadPolicy & TemporalBounds & { depth?: number },
): Promise<GraphPath[]> {
  requireLegacyPart5Sql(engine, 'traversePaths');
  const bounds = normalizedTemporalBounds(opts);
  const upperOnly = upperOnlyTemporalBounds(bounds);
  const depth = Math.min(Math.max(1, opts.depth ?? 2), 5);
  const validityOn = await edgeValidityEnabled(engine);
  const params: unknown[] = [slug, depth];
  // Apply upperOnly bounds during seed + intermediate walk so an older anchor
  // or bridge entity created before --since still reaches in-window neighbors,
  // then filter returned edges so at least one endpoint satisfies afterDate.
  const seedFilter = pageReadFilter('p', opts, params, true) + temporalBoundsClause('p', upperOnly, params);
  const stepPage = pageReadFilter('p2', opts, params, true) + temporalBoundsClause('p2', upperOnly, params);
  const stepOrigin = originCutoffFilterSql('l', 'lo', opts, upperOnly, params);
  const stepTemporal = validityOn && upperOnly.beforeDate
    ? linkTemporalSql('l', { status: 'live' }, upperOnly, opts.excludePrivate, params)
    : '';
  const stepPred = `${stepPage} AND ${stepOrigin} ${stepTemporal}`;
  const edgePf = pageReadFilter('pf', opts, params, true) + temporalBoundsClause('pf', upperOnly, params);
  const edgePt = pageReadFilter('pt', opts, params, true) + temporalBoundsClause('pt', upperOnly, params);
  const edgeOrigin = originCutoffFilterSql('l', 'eo', opts, upperOnly, params);
  const edgeTemporal = validityOn && upperOnly.beforeDate
    ? linkTemporalSql('l', { status: 'live' }, upperOnly, opts.excludePrivate, params)
    : '';
  let edgeLowerBound = '';
  if (bounds.afterDate) {
    params.push(bounds.afterDate);
    const op = bounds.afterDateInclusive ? '>=' : '>';
    const ref = `$${params.length}::text::timestamptz`;
    edgeLowerBound = ` AND (COALESCE(pf.effective_date, pf.updated_at, pf.created_at) ${op} ${ref} OR COALESCE(pt.effective_date, pt.updated_at, pt.created_at) ${op} ${ref})`;
  }
  const rows = await execRelationalRaw<Record<string, unknown>>(engine, `
    WITH RECURSIVE bfs(depth, frontier, visited) AS (
      SELECT 0, array_agg(p.id ORDER BY p.slug, p.id), array_agg(p.id ORDER BY p.slug, p.id)
      FROM pages p
      WHERE p.slug = $1 AND ${seedFilter}
      HAVING count(*) > 0
      UNION ALL
      SELECT bfs.depth + 1, n.next, bfs.visited || n.next
      FROM bfs CROSS JOIN LATERAL (
        SELECT array_agg(c.id ORDER BY c.slug, c.id) AS next
        FROM (
          SELECT DISTINCT nb.id, nb.slug FROM (
            SELECT p2.id, p2.slug FROM unnest(bfs.frontier) f(id)
            JOIN links l ON l.from_page_id = f.id
            JOIN pages p2 ON p2.id = l.to_page_id
            WHERE ${stepPred}
            UNION ALL
            SELECT p2.id, p2.slug FROM unnest(bfs.frontier) f(id)
            JOIN links l ON l.to_page_id = f.id
            JOIN pages p2 ON p2.id = l.from_page_id
            WHERE ${stepPred}
          ) nb
          WHERE NOT EXISTS (SELECT 1 FROM unnest(bfs.visited) v(id) WHERE v.id = nb.id)
          ORDER BY nb.slug, nb.id
          LIMIT greatest(0, ${CUTOFF_TRAVERSE_WALK_CAP + 1}::int - cardinality(bfs.visited))
        ) c
      ) n
      WHERE bfs.depth < ($2 - 1) AND n.next IS NOT NULL
    ),
    walk AS (
      SELECT u.id, b.depth, row_number() OVER (ORDER BY b.depth, u.ord) AS pos
      FROM bfs b CROSS JOIN LATERAL unnest(b.frontier) WITH ORDINALITY u(id, ord)
    ),
    nodes AS (
      SELECT p.id, p.slug, p.source_id, w.depth
      FROM walk w JOIN pages p ON p.id = w.id
      WHERE w.pos <= ${CUTOFF_TRAVERSE_WALK_CAP}::int
    )
    SELECT pf.id AS from_id, pf.slug AS from_slug, pf.source_id AS from_source_id,
           pt.id AS to_id, pt.slug AS to_slug, pt.source_id AS to_source_id,
           l.link_type, l.context, e.depth + 1 AS depth
    FROM (
      SELECT l.id AS link_id, wf.depth FROM nodes wf
      JOIN links l ON l.from_page_id = wf.id
      LEFT JOIN nodes wt ON wt.id = l.to_page_id
      WHERE wt.id IS NULL OR wf.depth <= wt.depth
      UNION ALL
      SELECT l.id AS link_id, wt.depth FROM nodes wt
      JOIN links l ON l.to_page_id = wt.id
      LEFT JOIN nodes wf ON wf.id = l.from_page_id
      WHERE wf.id IS NULL OR wt.depth < wf.depth
    ) e
    JOIN links l ON l.id = e.link_id
    JOIN pages pf ON pf.id = l.from_page_id
    JOIN pages pt ON pt.id = l.to_page_id
    WHERE e.depth < $2
      AND ${edgePf}
      AND ${edgePt}
      AND ${edgeOrigin}
      ${edgeTemporal}
      ${edgeLowerBound}
    ORDER BY depth, from_slug, to_slug, from_source_id, to_source_id
    LIMIT ${CUTOFF_TRAVERSE_PATH_CAP + 1}`, params);
  const bounded = rows.slice(0, CUTOFF_TRAVERSE_PATH_CAP);
  const seen = new Set<string>();
  const out: GraphPath[] = [];
  for (const r of bounded) {
    const key = `${r.from_id}|${r.to_id}|${r.link_type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      from_slug: r.from_slug as string,
      from_source_id: r.from_source_id as string,
      to_slug: r.to_slug as string,
      to_source_id: r.to_source_id as string,
      link_type: r.link_type as string,
      context: (r.context as string) || '',
      depth: Number(r.depth),
    });
  }
  return out;
}

