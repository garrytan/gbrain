/**
 * LongMemEval strict-recall metrics: raw-id join, recall_all@k / recall_any@k,
 * per-type buckets, the schema-v2 by_type_summary, and the per-question row
 * assembler.
 *
 * INVARIANT: pure. No engine, no I/O, no LLM. Every function here is a
 * deterministic transform over search rows + dataset fields, so the harness
 * (src/commands/eval-longmemeval.ts) and the tests score the same bytes.
 *
 * INVARIANT: the join is on RAW session ids. `haystackToPages` builds OPAQUE
 * slugs (`chat/s-<10 hex>`, adapter.ts `sessionSlug`) so no gold label reaches
 * the system, so a slug-tail never matches `answer_session_ids`.
 * `buildSlugToRawMap` is the private per-question inverse and
 * `distinctRetrievedSessions` joins through it; `normalizeSessionId` exists
 * only for legacy-row rawification, never for the gold compare.
 *
 * INVARIANT: k semantics. `recall_*@k` is scored over the DISTINCT sessions
 * among the top-k CHUNK rows returned at `limit: k` (the receipt's
 * "distinct sessions in the top 5" reading), not over k distinct sessions.
 * The caller slices `results.slice(0, k)` BEFORE calling `scoreRecall`.
 */

import type { SearchResult } from '../../core/types.ts';
import {
  normalizeSessions,
  sanitizeSessionIdForSlug,
  sessionSlug,
  type LongMemEvalQuestion,
} from './adapter.ts';

/** Slug prefix `haystackToPages` stamps on every session page. */
export const SESSION_SLUG_PREFIX = 'chat/';

/**
 * Slug-side normalization of a raw session id. Identical to the adapter's
 * `sanitizeSessionIdForSlug` — kept under a metrics-facing name so call sites
 * that build a slug for a raw id say what they mean. NOT for gold comparison.
 */
export const normalizeSessionId: (sessionId: string) => string = sanitizeSessionIdForSlug;

/**
 * Slug tail after `chat/`. Falls back to the tail after the first `/`, then to
 * the slug itself, so a non-`chat/` slug still yields a stable id. Returns the
 * OPAQUE id the system and the reader see; use `distinctRetrievedSessions` with
 * a `SlugToRawMap` to recover the raw dataset id.
 */
export function sessionIdFromSlug(slug: string): string {
  if (slug.startsWith(SESSION_SLUG_PREFIX)) return slug.slice(SESSION_SLUG_PREFIX.length);
  const idx = slug.indexOf('/');
  return idx >= 0 ? slug.slice(idx + 1) : slug;
}

/** LongMemEval abstention questions carry an `_abs` suffix on question_id. */
export function isAbstentionQuestion(questionId: string): boolean {
  return /_abs$/.test(questionId);
}

/** `chat/<opaque>` slug -> the raw session id(s) that produced it (haystack order, deduped). */
export type SlugToRawMap = Map<string, string[]>;

/**
 * Per-question inverse of the slug construction in `haystackToPages`: every
 * haystack session's raw id is filed under the slug it imports as. Two raw
 * ids that normalize to the same slug (`a_b` / `a-b`, `Foo` / `foo`) share one
 * entry; identical raw ids repeated in the haystack are deduped (that is a
 * duplicate page, not a join ambiguity).
 */
export function buildSlugToRawMap(question: LongMemEvalQuestion): SlugToRawMap {
  const map: SlugToRawMap = new Map();
  for (const session of normalizeSessions(question)) {
    const slug = sessionSlug(question.question_id, session.session_id);
    const list = map.get(slug);
    if (!list) map.set(slug, [session.session_id]);
    else if (!list.includes(session.session_id)) list.push(session.session_id);
  }
  return map;
}

/** Slugs that more than one distinct raw session id normalizes to (sorted). */
export function detectSlugCollisions(map: SlugToRawMap): string[] {
  const out: string[] = [];
  for (const [slug, raws] of map) if (raws.length > 1) out.push(slug);
  return out.sort();
}

/**
 * Colliding slugs whose raw-id set contains a gold id. A collision here makes
 * the join ambiguous for the metric, so the harness emits an error row for
 * the question instead of scoring it (plan D32).
 */
export function collisionsTouchingGold(map: SlugToRawMap, goldRaw: readonly string[]): string[] {
  const gold = new Set(goldRaw);
  return detectSlugCollisions(map).filter(slug => (map.get(slug) ?? []).some(r => gold.has(r)));
}

/** Gold raw ids that no haystack session carries (dataset defect, counted per row + in the summary). */
export function goldMissingFromHaystack(map: SlugToRawMap, goldRaw: readonly string[]): string[] {
  const present = new Set<string>();
  for (const raws of map.values()) for (const r of raws) present.add(r);
  return uniq(goldRaw).filter(g => !present.has(g));
}

export interface RetrievedSession {
  /** RAW dataset session id when the slug is in the map; normalized slug tail otherwise. */
  session_id: string;
  /** 1-based rank over DISTINCT sessions in first-occurrence order. */
  rank: number;
  /** Score of the session's best (first-seen) chunk row. */
  score: number;
  rerank_score?: number;
}

/**
 * Collapse chunk rows to distinct sessions in first-occurrence order. The
 * session id is resolved through `slugToRaw` (raw dataset id); a slug absent
 * from the map (or no map) falls back to the normalized slug tail. On a
 * colliding slug the FIRST raw id in haystack order is reported — the harness
 * refuses to score gold-touching collisions, so this only affects non-gold
 * sessions in replay rows.
 */
export function distinctRetrievedSessions(
  results: readonly SearchResult[],
  slugToRaw?: SlugToRawMap,
): RetrievedSession[] {
  const seen = new Set<string>();
  const out: RetrievedSession[] = [];
  for (const r of results) {
    const sid = rawSessionId(r.slug, slugToRaw);
    if (seen.has(sid)) continue;
    seen.add(sid);
    const entry: RetrievedSession = { session_id: sid, rank: out.length + 1, score: r.score };
    if (Number.isFinite(r.rerank_score)) entry.rerank_score = r.rerank_score;
    out.push(entry);
  }
  return out;
}

export interface RecallScore {
  /** Every gold session is among the distinct sessions (false when gold is empty). */
  recall_all_hit: boolean;
  /** At least one gold session is among the distinct sessions. */
  recall_any_hit: boolean;
  /** Distinct gold ids. */
  gold_total: number;
  /** Gold ids found among the distinct retrieved sessions. */
  gold_found: number;
  /** Distinct sessions among the top-k chunk rows (0 when nothing was retrieved). */
  distinct_sessions_in_top_k: number;
}

/**
 * Score recall_all@k / recall_any@k.
 *
 * `retrievedRawIds` is the DISTINCT session list (first-occurrence order)
 * derived from the top-k CHUNK rows — the caller passes
 * `distinctRetrievedSessions(results.slice(0, k), map)` ids. `k` is a guard
 * only: the list can never exceed k entries when the caller sliced rows
 * first, and a k larger than the row count simply scores what came back.
 * Empty gold scores both hits false (NOT vacuously true); the harness keeps
 * such rows out of the recall denominator.
 */
export function scoreRecall(
  retrievedRawIds: readonly string[],
  goldRaw: readonly string[],
  k: number,
): RecallScore {
  if (!Number.isInteger(k) || k < 1) throw new RangeError(`scoreRecall: k must be a positive integer (got ${k})`);
  const distinct = uniq(retrievedRawIds).slice(0, k);
  const retrieved = new Set(distinct);
  const gold = uniq(goldRaw);
  const found = gold.filter(g => retrieved.has(g)).length;
  return {
    recall_all_hit: gold.length > 0 && found === gold.length,
    recall_any_hit: found > 0,
    gold_total: gold.length,
    gold_found: found,
    distinct_sessions_in_top_k: distinct.length,
  };
}

export interface RecallBucket {
  total: number;
  any_hit: number;
  all_hit: number;
  /** Rows that carried only the deprecated `recall_hit` (any-only; no all_hit contribution). */
  legacy_rows: number;
}

export function newBucket(): RecallBucket {
  return { total: 0, any_hit: 0, all_hit: 0, legacy_rows: 0 };
}

export type BucketAddOutcome = 'scored' | 'legacy' | 'skipped';

/**
 * Fold one per-question row into a bucket. A v2 row (`recall_all_hit` +
 * `recall_any_hit` booleans) counts toward both; a legacy row with only
 * `recall_hit` counts toward `total` + `any_hit` and bumps `legacy_rows`
 * (its all_rate is therefore a lower bound); a row with neither is skipped
 * (no gold — not in the denominator).
 */
export function addRowToBucket(
  bucket: RecallBucket,
  row: { recall_all_hit?: unknown; recall_any_hit?: unknown; recall_hit?: unknown },
): BucketAddOutcome {
  if (typeof row.recall_all_hit === 'boolean' && typeof row.recall_any_hit === 'boolean') {
    bucket.total++;
    if (row.recall_any_hit) bucket.any_hit++;
    if (row.recall_all_hit) bucket.all_hit++;
    return 'scored';
  }
  const legacyAny = typeof row.recall_any_hit === 'boolean' ? row.recall_any_hit
    : typeof row.recall_hit === 'boolean' ? row.recall_hit
    : undefined;
  if (legacyAny === undefined) return 'skipped';
  bucket.total++;
  bucket.legacy_rows++;
  if (legacyAny) bucket.any_hit++;
  return 'legacy';
}

export interface RecallTypeStats {
  total: number;
  all_hit: number;
  all_rate: number | null;
  any_hit: number;
  any_rate: number | null;
}

/**
 * Minimum shape of the judged-answer block on the summary. The full block is
 * `QaAccuracyBlock` (./qa-accuracy.ts) — a type alias, so it satisfies this
 * index-signature interface structurally.
 */
export interface QaAccuracySummary {
  judged: number;
  correct: number;
  accuracy: number | null;
  judge_errors: number;
  [extra: string]: unknown;
}

/** Canonical deterministic token-counter basis for LongMemEval retrieved_context_tokens. */
export const RETRIEVED_CONTEXT_TOKEN_BASIS = 'estimate_tokens_cjk_char4' as const;

export type MemScoreEngineKind = 'pglite' | 'postgres' | 'rust' | 'mixed' | 'unknown';

export interface MemScoreAxisStats {
  n_expected: number;
  n_observed: number;
  n_missing: number;
  p50: number | null;
  p95: number | null;
  mean: number | null;
}

export interface MemScoreLatencyStats extends MemScoreAxisStats {
  engine_kind: MemScoreEngineKind;
}

export interface MemScoreContextTokenStats extends MemScoreAxisStats {
  basis: string;
}

export interface MemScoreReaderTokenStats extends MemScoreAxisStats {
  basis: 'provider_reader_input_tokens';
  n_not_applicable: number;
  n_no_reader_abstentions: number;
}

export interface MemScoreQualityStats {
  n_expected: number;
  n_observed: number;
  n_missing: number;
  value: number | null;
}

export interface MemScoreSummary {
  quality_metric: 'qa_accuracy' | `recall_all@${number}`;
  quality_label: 'QA' | `recall_all@${number}`;
  quality: MemScoreQualityStats;
  search_latency_ms: MemScoreLatencyStats;
  retrieved_context_tokens: MemScoreContextTokenStats;
  reader_input_tokens: MemScoreReaderTokenStats;
  pre_search_failures: number;
  selected_questions_expected: number;
  selected_questions_observed: number;
  engine_kind: MemScoreEngineKind;
  complete: boolean;
  incomplete_reasons: string[];
  formatted: string;
}

export interface BuildMemScoreContext {
  k: number;
  aggregateRecall: RecallTypeStats;
  qa?: QaAccuracySummary;
  selectedQuestionIds?: ReadonlySet<string>;
  selectedRecallEligibleIds?: ReadonlySet<string>;
  includeAbstention?: boolean;
  retrievalOnly?: boolean;
  expectedRetrievalConfigHash?: string;
  expectedExpansionReplay?: boolean;
  mixedConfig?: boolean;
  defaultEngineKind?: string;
}

export interface ByTypeSummaryV2 {
  schema_version: 2;
  kind: 'by_type_summary';
  metric: 'recall_all@k';
  k: number;
  /** Abstention (`_abs`) rows kept out of the recall denominators. */
  excluded_abstention: number;
  recall_by_type: Record<string, RecallTypeStats>;
  aggregate: RecallTypeStats;
  /** Rows folded from the deprecated any-only `recall_hit` (0 on a fresh v2 run). */
  legacy_rows: number;
  /** Questions whose gold names a session absent from their haystack. */
  gold_missing_from_haystack: number;
  /** Questions with at least one slug collision. */
  slug_collisions: number;
  mean_distinct_sessions?: number;
  run_config: Record<string, unknown>;
  qa_accuracy?: QaAccuracySummary;
  memscore?: MemScoreSummary;
}

export interface ByTypeSummaryContext {
  k: number;
  excludedAbstention: number;
  goldMissingFromHaystack: number;
  slugCollisions: number;
  runConfig: Record<string, unknown>;
  /** Per-scored-row `distinct_sessions_in_top_k`; mean emitted when non-empty. */
  distinctSessionsInTopK?: readonly number[];
  qa?: QaAccuracySummary;
  memscore?: MemScoreSummary;
}

/** Schema-v2 by_type_summary (replaces v1; sorted type keys; null rates on empty buckets). */
export function buildByTypeSummaryV2(
  buckets: Record<string, RecallBucket>,
  ctx: ByTypeSummaryContext,
): ByTypeSummaryV2 {
  const recall: Record<string, RecallTypeStats> = {};
  const agg = newBucket();
  for (const type of Object.keys(buckets).sort()) {
    const b = buckets[type];
    recall[type] = bucketStats(b);
    agg.total += b.total;
    agg.any_hit += b.any_hit;
    agg.all_hit += b.all_hit;
    agg.legacy_rows += b.legacy_rows;
  }
  const summary: ByTypeSummaryV2 = {
    schema_version: 2,
    kind: 'by_type_summary',
    metric: 'recall_all@k',
    k: ctx.k,
    excluded_abstention: ctx.excludedAbstention,
    recall_by_type: recall,
    aggregate: bucketStats(agg),
    legacy_rows: agg.legacy_rows,
    gold_missing_from_haystack: ctx.goldMissingFromHaystack,
    slug_collisions: ctx.slugCollisions,
    run_config: ctx.runConfig,
  };
  if (ctx.distinctSessionsInTopK && ctx.distinctSessionsInTopK.length > 0) {
    const xs = ctx.distinctSessionsInTopK;
    summary.mean_distinct_sessions = xs.reduce((a, b) => a + b, 0) / xs.length;
  }
  if (ctx.qa) summary.qa_accuracy = ctx.qa;
  if (ctx.memscore) summary.memscore = ctx.memscore;
  return summary;
}

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function percentileNearestRank(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

function axisStats(values: readonly number[], expected: number): MemScoreAxisStats {
  const nObserved = values.length;
  const nExpected = Math.max(expected, nObserved);
  const nMissing = Math.max(0, nExpected - nObserved);
  if (nObserved === 0) {
    return { n_expected: nExpected, n_observed: 0, n_missing: nMissing, p50: null, p95: null, mean: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((acc, x) => acc + x, 0) / nObserved;
  return {
    n_expected: nExpected,
    n_observed: nObserved,
    n_missing: nMissing,
    p50: round3(percentileNearestRank(sorted, 0.5)!),
    p95: round3(percentileNearestRank(sorted, 0.95)!),
    mean: round3(mean),
  };
}

function normalizeMemScoreEngineKind(raw: unknown): 'pglite' | 'postgres' | 'rust' | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'pglite' || s === 'postgres' || s === 'rust') return s;
  if (s === 'postgresql' || s === 'pg') return 'postgres';
  return null;
}

function isPreSearchFailureRow(row: Record<string, unknown>): boolean {
  if (row.pre_search_failure === true) return true;
  const hasError = typeof row.error === 'string' && (!row.hypothesis || row.hypothesis === '');
  if (!hasError) return false;
  const hasRetrievalEvidence =
    isFiniteNonNeg(row.search_latency_ms) ||
    isFiniteNonNeg(row.retrieved_context_tokens) ||
    Array.isArray(row.retrieved) ||
    Array.isArray(row.retrieved_session_ids) ||
    typeof row.reader_finish_reason === 'string' ||
    typeof row.reader_model === 'string';
  return !hasRetrievalEvidence;
}

function isDeterministicNoReaderAbstention(row: Record<string, unknown>): boolean {
  const decide = row.decide as { reader_abstained?: unknown } | null | undefined;
  return decide?.reader_abstained === true;
}

function readerInputTokensOf(row: Record<string, unknown>): number | null {
  if (isFiniteNonNeg(row.reader_input_tokens)) return row.reader_input_tokens > 0 ? row.reader_input_tokens : null;
  if (row.reader_input_tokens === null) return null;
  const usage = row.reader_usage as { total_input_tokens?: unknown } | null | undefined;
  if (isFiniteNonNeg(usage?.total_input_tokens) && usage.total_input_tokens > 0) return usage.total_input_tokens;
  return null;
}

function fmtLatencyMs(ms: number | null): string {
  if (ms === null) return 'n/a';
  return ms >= 10 ? `${Math.round(ms)}ms` : `${ms.toFixed(1)}ms`;
}

/** One-line stderr / JSON MemScore summary with explicit QA vs recall_all@k label. */
export function formatMemScoreLine(summary: Omit<MemScoreSummary, 'formatted'>): string {
  const q = summary.quality.value === null ? 'n/a' : `${(summary.quality.value * 100).toFixed(1)}%`;
  const lat = summary.search_latency_ms.p50 === null ? 'n/a' : `${fmtLatencyMs(summary.search_latency_ms.p50)} p50`;
  const tok = summary.retrieved_context_tokens.mean === null ? 'n/a' : `${Math.round(summary.retrieved_context_tokens.mean)}tok`;
  const reader = summary.reader_input_tokens.mean === null ? '' : ` [reader: ${Math.round(summary.reader_input_tokens.mean)}tok]`;
  const status = summary.complete ? '' : ' [incomplete]';
  return `MemScore (${summary.quality_label}): ${q} / ${lat} / ${tok}${reader}${status}`;
}

/**
 * Compute the additive LongMemEval MemScore 3-tuple summary over deduped
 * per-question rows (last-wins per question_id). Never imputes missing legacy
 * latency as 0, never mixes retrieved_context_tokens with reader_input_tokens,
 * and suppresses complete=true whenever telemetry or selected questions are
 * missing or configs/token bases/engines are mixed.
 */
export function buildMemScoreSummary(
  rows: ReadonlyArray<Record<string, unknown>>,
  ctx: BuildMemScoreContext,
): MemScoreSummary {
  const byQid = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.kind === 'by_type_summary' || typeof row.question_id !== 'string') continue;
    if (ctx.selectedQuestionIds && !ctx.selectedQuestionIds.has(row.question_id)) continue;
    byQid.set(row.question_id, row);
  }
  const deduped = [...byQid.values()];

  let missingSelected = 0;
  if (ctx.selectedQuestionIds) {
    for (const qid of ctx.selectedQuestionIds) {
      if (!byQid.has(qid)) missingSelected++;
    }
  }
  const selectedExpected = ctx.selectedQuestionIds ? ctx.selectedQuestionIds.size : deduped.length;
  const selectedObserved = ctx.selectedQuestionIds ? selectedExpected - missingSelected : deduped.length;

  let preSearchFailures = 0;
  const searchLatencies: number[] = [];
  const retrievedTokens: number[] = [];
  const tokenBases = new Set<string>();
  let unstampedBasisRows = 0;

  const readerTokens: number[] = [];
  let readerExpectedRows = 0;
  let readerNotApplicable = 0;
  let noReaderAbstentions = 0;

  const observedHashes = new Set<string>();
  let unstampedHashRows = 0;
  const observedEngines = new Set<'pglite' | 'postgres' | 'rust'>();
  let missingEngineRows = 0;
  let recallExpectedFromRows = 0;
  let replayedLatencyRows = 0;
  let nonReplayedLatencyRows = 0;

  for (const row of deduped) {
    const qid = row.question_id as string;
    const h = row.retrieval_config_hash;
    if (typeof h === 'string' && h.length > 0) observedHashes.add(h);
    else unstampedHashRows++;

    const ek = normalizeMemScoreEngineKind(row.engine_kind);
    if (ek) observedEngines.add(ek);
    else missingEngineRows++;

    const abstention = isAbstentionQuestion(qid) || row.abstention === true;
    const excludedFromRecall = abstention && !ctx.includeAbstention;
    if (!excludedFromRecall && row.gold_total !== 0) recallExpectedFromRows++;

    if (isPreSearchFailureRow(row)) {
      preSearchFailures++;
      continue;
    }

    if (isFiniteNonNeg(row.search_latency_ms)) {
      searchLatencies.push(row.search_latency_ms);
      if (row.expansion_replayed === true) replayedLatencyRows++;
      else nonReplayedLatencyRows++;
    }

    if (isFiniteNonNeg(row.retrieved_context_tokens)) {
      retrievedTokens.push(row.retrieved_context_tokens);
      const b = typeof row.retrieved_context_token_basis === 'string' && row.retrieved_context_token_basis.trim().length > 0
        ? row.retrieved_context_token_basis.trim()
        : null;
      if (b) tokenBases.add(b);
      else unstampedBasisRows++;
    }

    if (isDeterministicNoReaderAbstention(row)) {
      noReaderAbstentions++;
      readerNotApplicable++;
    } else if (ctx.retrievalOnly === true || row.retrieval_only === true) {
      readerNotApplicable++;
    } else {
      const hasReaderMetadata =
        row.reader_input_tokens !== undefined ||
        row.reader_usage !== undefined ||
        typeof row.reader_model === 'string' ||
        typeof row.reader_config_hash === 'string' ||
        typeof row.reader_prompt_sha === 'string' ||
        typeof row.reader_finish_reason === 'string';
      if (ctx.retrievalOnly === false || hasReaderMetadata) {
        readerExpectedRows++;
        const tok = readerInputTokensOf(row);
        if (tok !== null) readerTokens.push(tok);
      } else {
        readerNotApplicable++;
      }
    }
  }

  const searchEligibleCount = deduped.length - preSearchFailures;
  const searchExpected = searchEligibleCount + missingSelected;
  const readerExpected = readerExpectedRows + (ctx.retrievalOnly === false ? missingSelected : 0);

  let engineKind: MemScoreEngineKind;
  let mixedEngine = false;
  if (observedEngines.size > 1 || (observedEngines.size === 1 && missingEngineRows > 0)) {
    engineKind = 'mixed';
    mixedEngine = true;
  } else if (observedEngines.size === 1) {
    engineKind = [...observedEngines][0]!;
  } else {
    engineKind = normalizeMemScoreEngineKind(ctx.defaultEngineKind) ?? 'unknown';
  }

  const mixedTokenBasis = tokenBases.size > 1 || (tokenBases.size >= 1 && unstampedBasisRows > 0);
  const tokenBasis = mixedTokenBasis
    ? 'mixed'
    : tokenBases.size === 1 && unstampedBasisRows === 0
      ? [...tokenBases][0]!
      : 'unknown';

  const mixedConfig =
    ctx.mixedConfig === true ||
    observedHashes.size > 1 ||
    (observedHashes.size >= 1 && unstampedHashRows > 0) ||
    (typeof ctx.expectedRetrievalConfigHash === 'string' &&
      observedHashes.size > 0 &&
      [...observedHashes].some((h) => h !== ctx.expectedRetrievalConfigHash));

  const latencyStats: MemScoreLatencyStats = {
    ...axisStats(searchLatencies, searchExpected),
    engine_kind: engineKind,
  };
  const contextTokenStats: MemScoreContextTokenStats = {
    ...axisStats(retrievedTokens, searchExpected),
    basis: tokenBasis,
  };
  const readerTokenStats: MemScoreReaderTokenStats = {
    ...axisStats(readerTokens, readerExpected),
    basis: 'provider_reader_input_tokens',
    n_not_applicable: readerNotApplicable,
    n_no_reader_abstentions: noReaderAbstentions,
  };

  let qualityMetric: MemScoreSummary['quality_metric'];
  let qualityLabel: MemScoreSummary['quality_label'];
  let qualityStats: MemScoreQualityStats;
  const incompleteReasons: string[] = [];

  if (ctx.qa) {
    qualityMetric = 'qa_accuracy';
    qualityLabel = 'QA';
    const headline = typeof ctx.qa.accuracy_headline === 'number'
      ? ctx.qa.accuracy_headline
      : typeof ctx.qa.accuracy === 'number'
        ? ctx.qa.accuracy
        : null;
    const qaTotal = typeof ctx.qa.total_questions === 'number' ? ctx.qa.total_questions : deduped.length;
    const qExpected = Math.max(qaTotal, deduped.length) + missingSelected;
    const qObserved = ctx.qa.judged;
    qualityStats = {
      n_expected: qExpected,
      n_observed: qObserved,
      n_missing: Math.max(0, qExpected - qObserved),
      value: headline,
    };
    const qaComplete = typeof ctx.qa.complete === 'boolean' ? ctx.qa.complete : (ctx.qa.judge_errors === 0 && qObserved >= qExpected);
    if (!qaComplete || qualityStats.n_missing > 0) incompleteReasons.push('incomplete_qa_accuracy');
    if (ctx.qa.mixed_judge_config === true) incompleteReasons.push('mixed_judge_config');
  } else {
    qualityMetric = `recall_all@${ctx.k}`;
    qualityLabel = `recall_all@${ctx.k}`;
    const qObserved = ctx.aggregateRecall.total;
    const qExpected = ctx.selectedRecallEligibleIds
      ? Math.max(qObserved, ctx.selectedRecallEligibleIds.size)
      : Math.max(qObserved, recallExpectedFromRows);
    qualityStats = {
      n_expected: qExpected,
      n_observed: qObserved,
      n_missing: Math.max(0, qExpected - qObserved),
      value: ctx.aggregateRecall.all_rate,
    };
    if (qualityStats.n_missing > 0) incompleteReasons.push('incomplete_recall');
  }

  if (qualityStats.value === null && !incompleteReasons.includes('incomplete_qa_accuracy') && !incompleteReasons.includes('incomplete_recall')) {
    incompleteReasons.push('missing_quality');
  }
  if (deduped.length === 0 || selectedExpected === 0) incompleteReasons.push('no_rows');
  if (missingSelected > 0) incompleteReasons.push('missing_selected_questions');
  if (preSearchFailures > 0) incompleteReasons.push('pre_search_failures');
  if (latencyStats.n_missing > 0 || (searchExpected > 0 && latencyStats.n_observed === 0)) {
    incompleteReasons.push('missing_search_latency');
  }
  if (contextTokenStats.n_missing > 0 || (searchExpected > 0 && contextTokenStats.n_observed === 0)) {
    incompleteReasons.push('missing_retrieved_context_tokens');
  }
  if (readerTokenStats.n_expected > 0 && readerTokenStats.n_missing > 0) {
    incompleteReasons.push('missing_reader_input_tokens');
  }
  if (mixedConfig) incompleteReasons.push('mixed_run_config');
  if (
    (replayedLatencyRows > 0 && nonReplayedLatencyRows > 0) ||
    (ctx.expectedExpansionReplay === false && replayedLatencyRows > 0) ||
    (ctx.expectedExpansionReplay === true && nonReplayedLatencyRows > 0)
  ) incompleteReasons.push('mixed_expansion_replay');
  if (mixedTokenBasis) incompleteReasons.push('mixed_token_basis');
  else if (contextTokenStats.n_observed > 0 && tokenBasis === 'unknown') incompleteReasons.push('unknown_token_basis');
  if (mixedEngine) incompleteReasons.push('mixed_engine_kind');

  const partial: Omit<MemScoreSummary, 'formatted'> = {
    quality_metric: qualityMetric,
    quality_label: qualityLabel,
    quality: qualityStats,
    search_latency_ms: latencyStats,
    retrieved_context_tokens: contextTokenStats,
    reader_input_tokens: readerTokenStats,
    pre_search_failures: preSearchFailures,
    selected_questions_expected: selectedExpected,
    selected_questions_observed: selectedObserved,
    engine_kind: engineKind,
    complete: incompleteReasons.length === 0,
    incomplete_reasons: incompleteReasons,
  };
  return {
    ...partial,
    formatted: formatMemScoreLine(partial),
  };
}

export interface QuestionTelemetry {
  search_latency_ms?: number;
  retrieved_context_tokens?: number;
  retrieved_context_token_basis?: string;
  engine_kind?: string;
}

export function roundLatencyMs(ms: number): number {
  return Math.max(0, Math.round(ms * 1000) / 1000);
}

/** Aggregate recall stats across all per-type buckets without constructing a full summary. */
export function aggregateRecallBuckets(buckets: Record<string, RecallBucket>): RecallTypeStats {
  const agg = newBucket();
  for (const b of Object.values(buckets)) {
    agg.total += b.total;
    agg.any_hit += b.any_hit;
    agg.all_hit += b.all_hit;
    agg.legacy_rows += b.legacy_rows;
  }
  return bucketStats(agg);
}

/** Build an emitted error row preserving completed post-search telemetry or tagging pre-search aborts. */
export function buildQuestionErrorRow(input: {
  question_id: string;
  question: string;
  question_type: string;
  error: string;
  retrieval_config_hash: string;
  question_fingerprint?: string;
  engine_kind: string;
  telemetry?: QuestionTelemetry;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const t = input.telemetry;
  const hasSearch = typeof t?.search_latency_ms === 'number';
  return {
    question_id: input.question_id,
    question: input.question,
    question_type: input.question_type,
    hypothesis: '',
    error: input.error,
    retrieval_config_hash: input.retrieval_config_hash,
    ...(input.question_fingerprint ? { question_fingerprint: input.question_fingerprint } : {}),
    engine_kind: t?.engine_kind ?? input.engine_kind,
    ...(hasSearch
      ? {
          search_latency_ms: t!.search_latency_ms,
          retrieved_context_tokens: t!.retrieved_context_tokens,
          retrieved_context_token_basis: t!.retrieved_context_token_basis,
          reader_input_tokens: null,
        }
      : { pre_search_failure: true }),
    ...(input.extra ?? {}),
  };
}

export interface RetrievedRow {
  slug: string;
  chunk_id: number;
  /** RAW session id via the map (normalized tail when unmapped). */
  session_id: string;
  /** 1-based rank over CHUNK rows. */
  rank: number;
  score: number;
  rerank_score?: number;
  alias_hit?: boolean;
}

export interface BuildRowInput {
  question: LongMemEvalQuestion;
  hypothesis: string;
  /** Chunk rows returned at `limit: k`, in returned order (NOT pre-sliced; buildRow slices). */
  results: readonly SearchResult[];
  k: number;
  slugToRaw: SlugToRawMap;
  mode?: string;
  /** Harness-owned passthrough fields (trajectory, search_meta, run_config_hash, ...). */
  extra?: Record<string, unknown>;
}

export interface LongMemEvalRow {
  question_id: string;
  question: string;
  question_type: string;
  answer?: string;
  /** Dataset `question_date` when present, so downstream judges evaluate relative dates against it (#7501). */
  question_date?: string;
  hypothesis: string;
  abstention: boolean;
  /** Present only when the question has gold session ids. */
  recall_all_hit?: boolean;
  recall_any_hit?: boolean;
  /** Deprecated alias of `recall_any_hit` (back-compat for v1 readers). */
  recall_hit?: boolean;
  gold_total: number;
  gold_found: number;
  distinct_sessions_in_top_k: number;
  /** Every returned chunk row, rank 1-based. */
  retrieved: RetrievedRow[];
  /** Distinct RAW session ids in first-occurrence order over ALL returned rows. */
  retrieved_session_ids: string[];
  gold_missing_from_haystack: string[];
  /** Number of colliding slugs in this question's haystack. */
  slug_collision: number;
  mode?: string;
  /** Isolated retrieval latency in milliseconds (excludes import, synopsis, reader, judge). */
  search_latency_ms?: number;
  /** Deterministic estimated tokens over the canonical rendered retrieved context. */
  retrieved_context_tokens?: number;
  /** Token-counter basis identifier for retrieved_context_tokens. */
  retrieved_context_token_basis?: string;
  /** Exact provider-reported reader input tokens (null when no reader ran or none reported). */
  reader_input_tokens?: number | null;
  /** Engine kind that executed retrieval ('pglite' | 'postgres' | 'rust'). */
  engine_kind?: string;
  /** True when the question failed before search completed. */
  pre_search_failure?: true;
  [extra: string]: unknown;
}

/**
 * Assemble the per-question JSONL row. Recall fields are scored over the
 * distinct sessions in `results.slice(0, k)`; `retrieved` /
 * `retrieved_session_ids` cover every returned row so replay can re-score at
 * any k' <= rows. `extra` keys are spread last but never override the scored
 * fields.
 */
export function buildRow(input: BuildRowInput): LongMemEvalRow {
  const { question: q, results, k, slugToRaw } = input;
  const goldRaw = q.answer_session_ids ?? [];
  const topK = results.slice(0, k);
  const distinct = distinctRetrievedSessions(topK, slugToRaw);
  const score = scoreRecall(distinct.map(s => s.session_id), goldRaw, k);
  const retrieved: RetrievedRow[] = results.map((r, i) => {
    const row: RetrievedRow = {
      slug: r.slug,
      chunk_id: r.chunk_id,
      session_id: rawSessionId(r.slug, slugToRaw),
      rank: i + 1,
      score: r.score,
    };
    if (Number.isFinite(r.rerank_score)) row.rerank_score = r.rerank_score;
    if (r.alias_hit === true) row.alias_hit = true;
    return row;
  });
  const scored: LongMemEvalRow = {
    ...(input.extra ?? {}),
    question_id: q.question_id,
    question: q.question,
    question_type: q.question_type,
    ...(q.answer !== undefined ? { answer: q.answer } : {}),
    ...(typeof q.question_date === 'string' && q.question_date.trim().length > 0 ? { question_date: q.question_date.trim() } : {}),
    hypothesis: input.hypothesis,
    abstention: isAbstentionQuestion(q.question_id),
    ...(score.gold_total > 0
      ? { recall_all_hit: score.recall_all_hit, recall_any_hit: score.recall_any_hit, recall_hit: score.recall_any_hit }
      : {}),
    gold_total: score.gold_total,
    gold_found: score.gold_found,
    answer_session_ids: goldRaw,
    distinct_sessions_in_top_k: score.distinct_sessions_in_top_k,
    retrieved,
    retrieved_session_ids: distinctRetrievedSessions(results, slugToRaw).map(s => s.session_id),
    gold_missing_from_haystack: goldMissingFromHaystack(slugToRaw, goldRaw),
    slug_collision: detectSlugCollisions(slugToRaw).length,
    ...(input.mode ? { mode: input.mode } : {}),
  };
  return scored;
}

/**
 * RAW dataset session id for a slug through the per-question map; the
 * normalized slug tail when the slug is unmapped (or no map is given). On a
 * colliding slug the FIRST raw id in haystack order is returned. The ONE
 * slug→raw resolver: the reader, the capture receipt and the miss
 * diagnostics all join through this function.
 */
export function rawSessionId(slug: string, slugToRaw?: SlugToRawMap): string {
  const raws = slugToRaw?.get(slug);
  return raws && raws.length > 0 ? raws[0] : sessionIdFromSlug(slug);
}

// ---------------------------------------------------------------------------

function bucketStats(b: RecallBucket): RecallTypeStats {
  return {
    total: b.total,
    all_hit: b.all_hit,
    all_rate: b.total === 0 ? null : b.all_hit / b.total,
    any_hit: b.any_hit,
    any_rate: b.total === 0 ? null : b.any_hit / b.total,
  };
}

function uniq<T>(xs: readonly T[]): T[] {
  return Array.from(new Set(xs));
}

/** `--by-type-floor` gate: one line per question_type whose rate is below `floor`. */
export function floorBreaches(summary: ByTypeSummaryV2, floor: number, metric: 'recall_all' | 'recall_any'): string[] {
  const breaches: string[] = [];
  for (const [t, v] of Object.entries(summary.recall_by_type)) {
    const rate = metric === 'recall_all' ? v.all_rate : v.any_rate;
    // null = empty bucket; JS `null < F` is true, so guard explicitly.
    if (rate !== null && rate < floor) breaches.push(`${t}: ${metric} ${(rate * 100).toFixed(1)}% < ${(floor * 100).toFixed(1)}%`);
  }
  return breaches;
}
