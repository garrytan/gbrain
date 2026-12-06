/**
 * 3-mode retrieval diagnostic runner and comparator for temporal & changing-facts
 * benchmarks (blm, bg1, memory-qa).
 *
 * Implements the R149 retrieval diagnostic decomposition:
 *   - `no-retrieval` : parametric prior / zero retrieved context
 *   - `cutoff`       : cutoff-isolated memory retrieval up to each question's temporal cutoff
 *   - `oracle`       : gold evidence context upper bound
 *
 * Decomposition metrics (computed on the exact same three-way matched eligible denominator
 * with cluster-bootstrapped 95% CIs and cluster sign-flip p-values from stats/paired.ts):
 *   - `retrieval_gain`     = cutoff - no_retrieval
 *   - `retrieval_headroom` = oracle - cutoff
 *   - `reader_ceiling`     = oracle
 *
 * Fail-closed temporal isolation guard:
 *   - Refuses live web search and historical web search date filters (such as Exa
 *     `published_date` / `endPublishedDate`, which exhibited ~54% post-cutoff leakage
 *     per R149).
 *   - Requires either a SHA-256-pinned frozen local corpus (`frozen-corpus`) or an
 *     Epochal Time Portal immutable pre-cutoff snapshot (`epochal-time-portal`).
 *   - Verifies zero retrieved context in `no-retrieval` mode and `evidence.ts <= cutoff_ts`
 *     in `cutoff` mode.
 */
import { clusteredPairedDelta, pairObservations, seededRandom, type Observation, type PairedDelta } from './stats/paired.ts';
import { blmEventId, type BlmWorld } from './blm/types.ts';

export const RETRIEVAL_3MODE_SCHEMA = 'gbrain-evals/retrieval-3mode/v1' as const;

export const RETRIEVAL_DIAGNOSTIC_MODES = ['no-retrieval', 'cutoff', 'oracle'] as const;
export type RetrievalDiagnosticMode = (typeof RETRIEVAL_DIAGNOSTIC_MODES)[number];

export const SUPPORTED_TEMPORAL_BENCHMARKS = ['blm', 'bg1', 'memory-qa'] as const;
export type TemporalBenchmarkId = (typeof SUPPORTED_TEMPORAL_BENCHMARKS)[number];

/** Measured post-cutoff leak rate of Exa historical published_date filtering (R149). */
export const EXA_PUBLISHED_DATE_LEAK_RATE = 0.54;

export const DEFAULT_DIAGNOSTIC_SEED = 20261206;
export const DEFAULT_BOOTSTRAP_DRAWS = 2000;

export type TemporalLeakGuardCode =
  | 'FORBIDDEN_CORPUS_SOURCE'
  | 'HISTORICAL_WEB_DATE_FILTER'
  | 'MISSING_CORPUS_PIN'
  | 'INVALID_CUTOFF_TIMESTAMP'
  | 'SNAPSHOT_AFTER_QUESTION_CUTOFF'
  | 'POST_CUTOFF_EVIDENCE_LEAK'
  | 'UNDATED_CUTOFF_EVIDENCE'
  | 'NO_RETRIEVAL_CONTEXT_LEAK'
  | 'UNSUPPORTED_BENCHMARK'
  | 'SLICE_MISMATCH'
  | 'INVALID_SCORE';

export class TemporalLeakGuardError extends Error {
  constructor(
    readonly code: TemporalLeakGuardCode,
    message: string,
    readonly fix: string,
  ) {
    super(message);
    this.name = 'TemporalLeakGuardError';
  }
}

export interface FrozenCorpusProvenance {
  kind: 'frozen-corpus';
  corpus_id: string;
  /** 64-character lowercase/uppercase SHA-256 digest pinning the frozen corpus. */
  corpus_sha256: string;
  description?: string;
  /** Optional search configuration audited against historical web date-filter leakage. */
  search_config?: Record<string, unknown>;
}

export interface EpochalTimePortalProvenance {
  kind: 'epochal-time-portal';
  snapshot_id: string;
  /** ISO-8601 UTC timestamp at which the Time Portal snapshot was frozen. */
  snapshot_cutoff_iso: string;
  /** Optional 64-character SHA-256 digest pinning the snapshot artifact. */
  snapshot_sha256?: string;
  description?: string;
  /** Optional search configuration audited against historical web date-filter leakage. */
  search_config?: Record<string, unknown>;
}

export type CorpusProvenance = FrozenCorpusProvenance | EpochalTimePortalProvenance;

export interface DiagnosticEvidenceSpan {
  id: string;
  text: string;
  /** ISO-8601 UTC timestamp when dated; checked <= cutoff_ts in cutoff mode. */
  timestamp?: string | null;
  source_id?: string;
  /** Optional channel/source metadata preserved for multi-channel oracle attribution (e.g. BLM S6). */
  channel?: string;
}

export interface DiagnosticItem {
  id: string;
  /** Cluster identifier for paired clustered inference (e.g. world_id or conversation_id). */
  cluster: string;
  benchmark: TemporalBenchmarkId;
  /** Optional slice/stratum identifier (e.g. S1..S8, changed, multi-session). */
  slice?: string;
  prompt: string;
  /** ISO-8601 UTC temporal cutoff for this question (e.g. query_time). */
  cutoff_ts: string;
  /** Gold evidence context supplied exclusively in oracle mode. */
  gold_evidence: readonly DiagnosticEvidenceSpan[];
}

export interface ModeOutcome {
  item_id: string;
  cluster: string;
  mode: RetrievalDiagnosticMode;
  slice?: string;
  /** ISO-8601 UTC temporal cutoff for this item (audited against retrieved_evidence in cutoff mode). */
  cutoff_ts?: string;
  /** Metric value in [0, 1] when eligible, null when ineligible. */
  score: number | null;
  eligible: boolean;
  ineligible_reason?: string;
  cost_usd?: number;
  latency_ms?: number;
  retrieved_tokens?: number;
  retrieved_evidence?: readonly DiagnosticEvidenceSpan[];
  /** Optional request/tool params audited by the temporal leak guard. */
  search_params?: Record<string, unknown>;
  answer?: string;
}

export interface ModeRunnerOutput {
  score: number | null;
  eligible?: boolean;
  ineligible_reason?: string;
  cost_usd?: number;
  latency_ms?: number;
  retrieved_tokens?: number;
  retrieved_evidence?: readonly DiagnosticEvidenceSpan[];
  search_params?: Record<string, unknown>;
  answer?: string;
}

export interface ModeSummary {
  mode: RetrievalDiagnosticMode;
  n_eligible: number;
  n_clusters: number;
  mean: number;
  ci95: [number, number] | null;
  se_cluster: number | null;
  mean_cost_usd: number | null;
  mean_latency_ms: number | null;
  mean_retrieved_tokens: number | null;
}

export interface PairedMetricEstimate {
  estimate: number;
  mean_a: number;
  mean_b: number;
  ci95: [number, number] | null;
  se_cluster: number | null;
  p_two_sided: number;
  p_greater: number;
  p_less: number;
  p_method: PairedDelta['p_method'];
  n_pairs: number;
  n_clusters: number;
}

export interface CeilingEstimate {
  estimate: number;
  ci95: [number, number] | null;
  se_cluster: number | null;
  n_items: number;
  n_clusters: number;
}

export type BottleneckDiagnosis = 'retrieval-bound' | 'reader-bound' | 'balanced' | 'saturated';

export interface Retrieval3ModeDecomposition {
  n_items: number;
  n_eligible: number;
  n_clusters: number;
  excluded: Array<{ id: string; reason: string }>;
  modes: Record<RetrievalDiagnosticMode, ModeSummary>;
  /** cutoff - no_retrieval (paired over identical eligible items and clusters). */
  retrieval_gain: PairedMetricEstimate;
  /** oracle - cutoff (remaining error recoverable by better retrieval alone). */
  retrieval_headroom: PairedMetricEstimate;
  /** oracle - no_retrieval (equals retrieval_gain + retrieval_headroom). */
  oracle_vs_no_retrieval: PairedMetricEstimate;
  /** oracle accuracy upper bound (reader ceiling with gold context). */
  reader_ceiling: CeilingEstimate;
  /** Share of (1 - cutoff) error attributable to retrieval headroom vs reader ceiling. */
  headroom_share_of_error: number;
  bottleneck_diagnosis: BottleneckDiagnosis;
}

export interface Retrieval3ModeComparison {
  schema: typeof RETRIEVAL_3MODE_SCHEMA;
  benchmark: TemporalBenchmarkId;
  corpus: CorpusProvenance;
  seed: number;
  bootstrap_draws: number;
  /** Count of cutoff-mode evidence spans lacking timestamps (only non-zero when strictCutoffTimestamps is explicitly false). */
  undated_cutoff_spans: number;
  overall: Retrieval3ModeDecomposition;
  by_slice: Record<string, Retrieval3ModeDecomposition>;
}

export interface Retrieval3ModeReport extends Retrieval3ModeComparison {
  outcomes: Record<RetrievalDiagnosticMode, ModeOutcome[]>;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ISO_TS_RE = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2}))?$/;

/** Parameter names used by Exa and other web search APIs for historical date filtering. */
const FORBIDDEN_DATE_FILTER_KEYS: ReadonlySet<string> = new Set([
  'published_date',
  'publisheddate',
  'start_published_date',
  'startpublisheddate',
  'end_published_date',
  'endpublisheddate',
  'max_published_date',
  'maxpublisheddate',
  'min_published_date',
  'minpublisheddate',
  'published_before',
  'publishedbefore',
  'published_after',
  'publishedafter',
  'start_crawl_date',
  'startcrawldate',
  'end_crawl_date',
  'endcrawldate',
  'before_date',
  'beforedate',
  'after_date',
  'afterdate',
  'web_date_filter',
  'webdatefilter',
]);

const FORBIDDEN_PROVIDER_RE = /(?:^|[\s/:._-])(exa(?:\.ai)?|api\.exa\.ai|exa[_-]search|live[_-]web[_-]search|web[_-]search(?:[_-]date[_-]filter)?|bing|tavily|brave(?:[_-]search)?|google(?:[_-]search)?|serp(?:api|er)?|perplexity)(?:$|[\s/:._-])/i;
const FORBIDDEN_URL_PARAM_RE = /[?&](?:start_?published_?date|end_?published_?date|published_?date|published_?before|start_?crawl_?date|end_?crawl_?date|tbs=cdr)(?:=|&|$)/i;
const GOOGLE_CDR_RE = /\bcdr:1\b|\bcd_(?:min|max):/i;

function normalizeKeyName(key: string): string {
  return key.replace(/[^a-z0-9_]/gi, '').toLowerCase();
}

/** Strict ISO-8601 calendar-validated UTC millisecond parser. */
export function parseIsoTimestamp(ts: string, label = 'timestamp'): number {
  if (typeof ts !== 'string' || !ts.trim()) {
    throw new TemporalLeakGuardError(
      'INVALID_CUTOFF_TIMESTAMP',
      `${label} must be a non-empty ISO-8601 timestamp`,
      'supply a valid ISO-8601 date or UTC timestamp such as 2026-12-01T00:00:00Z',
    );
  }
  const trimmed = ts.trim();
  const match = ISO_TS_RE.exec(trimmed);
  if (!match) {
    throw new TemporalLeakGuardError(
      'INVALID_CUTOFF_TIMESTAMP',
      `${label} ${JSON.stringify(ts)} is not a valid ISO-8601 date or timestamp`,
      'format timestamps as YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ',
    );
  }
  const datePart = match[1]!;
  const [y, m, d] = datePart.split('-').map(Number);
  const checkDate = new Date(Date.UTC(y!, m! - 1, d!));
  if (
    checkDate.getUTCFullYear() !== y ||
    checkDate.getUTCMonth() + 1 !== m ||
    checkDate.getUTCDate() !== d
  ) {
    throw new TemporalLeakGuardError(
      'INVALID_CUTOFF_TIMESTAMP',
      `${label} ${JSON.stringify(ts)} contains an impossible calendar date`,
      'use a real calendar date in YYYY-MM-DD or ISO-8601 UTC format',
    );
  }
  const normalized = trimmed.includes('T') ? trimmed : `${datePart}T00:00:00Z`;
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw new TemporalLeakGuardError(
      'INVALID_CUTOFF_TIMESTAMP',
      `${label} ${JSON.stringify(ts)} could not be parsed as an ISO-8601 timestamp`,
      'use a valid ISO-8601 UTC timestamp',
    );
  }
  return parsed;
}

/**
 * Recursively audits any config, tool call, or request payload and rejects historical
 * web search date filters (including Exa published_date / endPublishedDate and live
 * web search endpoints).
 */
export function assertNoHistoricalDateFilterLeak(payload: unknown, path = 'config'): void {
  const seen = new WeakSet<object>();

  const walk = (node: unknown, curPath: string): void => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (FORBIDDEN_URL_PARAM_RE.test(node) || GOOGLE_CDR_RE.test(node) || /(?:^|https?:\/\/)api\.exa\.ai\b/i.test(node)) {
        throw new TemporalLeakGuardError(
          'HISTORICAL_WEB_DATE_FILTER',
          `refused historical web search date filter at ${curPath}: Exa/web date filters leak post-cutoff content (~${Math.round(EXA_PUBLISHED_DATE_LEAK_RATE * 100)}% leak rate per R149)`,
          'replace web search date filters with a SHA-256-pinned frozen-corpus or an epochal-time-portal snapshot',
        );
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) walk(node[i], `${curPath}[${i}]`);
      return;
    }

    const record = node as Record<string, unknown>;
    const providerVal = typeof record.provider === 'string'
      ? record.provider
      : typeof record.engine === 'string'
        ? record.engine
        : typeof record.tool === 'string'
          ? record.tool
          : '';
    const isWebProvider = /web[_-]?search|exa|brave|bing|google|serp|tavily|perplexity/i.test(providerVal);

    for (const [k, v] of Object.entries(record)) {
      const nextPath = `${curPath}.${k}`;
      const norm = normalizeKeyName(k);

      if (FORBIDDEN_DATE_FILTER_KEYS.has(norm) && v !== undefined && v !== null && v !== false && v !== '') {
        throw new TemporalLeakGuardError(
          'HISTORICAL_WEB_DATE_FILTER',
          `refused historical web search date filter key "${k}" at ${nextPath}: date-filtered web search leaks post-cutoff content (~${Math.round(EXA_PUBLISHED_DATE_LEAK_RATE * 100)}% leak rate for Exa published_date per R149)`,
          'use a SHA-256-pinned frozen-corpus or an epochal-time-portal snapshot instead of historical web search date filters',
        );
      }

      if (
        (norm === 'provider' || norm === 'engine' || norm === 'tool' || norm === 'endpoint' || norm === 'url' || norm === 'baseurl') &&
        typeof v === 'string' &&
        FORBIDDEN_PROVIDER_RE.test(v)
      ) {
        throw new TemporalLeakGuardError(
          'HISTORICAL_WEB_DATE_FILTER',
          `refused web search provider/endpoint ${JSON.stringify(v)} at ${nextPath}: historical web search is disallowed in temporal cutoff diagnostics`,
          'switch corpus provenance to frozen-corpus (with corpus_sha256) or epochal-time-portal (with snapshot_id and snapshot_cutoff_iso)',
        );
      }

      if (isWebProvider && (norm === 'tbs' || norm === 'freshness' || norm === 'date_filter' || norm === 'datefilter') && v !== undefined && v !== null && v !== '') {
        throw new TemporalLeakGuardError(
          'HISTORICAL_WEB_DATE_FILTER',
          `refused web search date filter "${k}" on provider ${JSON.stringify(providerVal)} at ${nextPath}`,
          'use a SHA-256-pinned frozen-corpus or an epochal-time-portal snapshot',
        );
      }

      walk(v, nextPath);
    }
  };

  walk(payload, path);
}

/**
 * Enforces R149 temporal corpus isolation: allows ONLY SHA-256-pinned frozen corpora
 * or Epochal Time Portal snapshots, and rejects web search date filters everywhere in
 * the provenance or search configuration.
 */
export function assertTemporalCorpusIsolation(provenance: CorpusProvenance | Record<string, unknown>): CorpusProvenance {
  if (!provenance || typeof provenance !== 'object') {
    throw new TemporalLeakGuardError(
      'FORBIDDEN_CORPUS_SOURCE',
      'corpus provenance is required for 3-mode temporal diagnostics',
      'pass { kind: "frozen-corpus", corpus_id, corpus_sha256 } or { kind: "epochal-time-portal", snapshot_id, snapshot_cutoff_iso }',
    );
  }
  assertNoHistoricalDateFilterLeak(provenance, 'corpus');

  const rec = provenance as Record<string, unknown>;
  const kind = rec.kind;
  if (kind === 'frozen-corpus') {
    if (typeof rec.corpus_id !== 'string' || !rec.corpus_id.trim()) {
      throw new TemporalLeakGuardError(
        'MISSING_CORPUS_PIN',
        'frozen-corpus provenance requires a non-empty corpus_id',
        'set corpus_id to the pinned benchmark corpus identifier',
      );
    }
    if (typeof rec.corpus_sha256 !== 'string' || !SHA256_HEX_RE.test(rec.corpus_sha256)) {
      throw new TemporalLeakGuardError(
        'MISSING_CORPUS_PIN',
        `frozen-corpus provenance requires a 64-hex SHA-256 corpus_sha256 (got ${JSON.stringify(rec.corpus_sha256)})`,
        'pin the corpus archive digest with a 64-character hex SHA-256 hash',
      );
    }
    return provenance as FrozenCorpusProvenance;
  }

  if (kind === 'epochal-time-portal') {
    if (typeof rec.snapshot_id !== 'string' || !rec.snapshot_id.trim()) {
      throw new TemporalLeakGuardError(
        'MISSING_CORPUS_PIN',
        'epochal-time-portal provenance requires a non-empty snapshot_id',
        'pass the immutable Epochal Time Portal snapshot_id',
      );
    }
    parseIsoTimestamp(String(rec.snapshot_cutoff_iso ?? ''), 'corpus.snapshot_cutoff_iso');
    if (rec.snapshot_sha256 !== undefined && (typeof rec.snapshot_sha256 !== 'string' || !SHA256_HEX_RE.test(rec.snapshot_sha256))) {
      throw new TemporalLeakGuardError(
        'MISSING_CORPUS_PIN',
        `epochal-time-portal snapshot_sha256 must be 64 hex chars when provided (got ${JSON.stringify(rec.snapshot_sha256)})`,
        'supply a valid 64-hex SHA-256 digest or omit snapshot_sha256',
      );
    }
    return provenance as EpochalTimePortalProvenance;
  }

  throw new TemporalLeakGuardError(
    'FORBIDDEN_CORPUS_SOURCE',
    `refused corpus provenance kind ${JSON.stringify(kind)}: temporal diagnostics require "frozen-corpus" or "epochal-time-portal" (live/date-filtered web search is forbidden)`,
    'use a SHA-256-pinned frozen-corpus or an epochal-time-portal snapshot',
  );
}

function assertSupportedBenchmark(benchmark: string): TemporalBenchmarkId {
  if (!(SUPPORTED_TEMPORAL_BENCHMARKS as readonly string[]).includes(benchmark)) {
    throw new TemporalLeakGuardError(
      'UNSUPPORTED_BENCHMARK',
      `unsupported temporal benchmark ${JSON.stringify(benchmark)}; expected one of ${SUPPORTED_TEMPORAL_BENCHMARKS.join(', ')}`,
      `use one of: ${SUPPORTED_TEMPORAL_BENCHMARKS.join(', ')}`,
    );
  }
  return benchmark as TemporalBenchmarkId;
}

function toPairedMetric(delta: PairedDelta): PairedMetricEstimate {
  return {
    estimate: delta.delta,
    mean_a: delta.mean_a,
    mean_b: delta.mean_b,
    ci95: delta.ci95,
    se_cluster: delta.se_cluster,
    p_two_sided: delta.p_two_sided,
    p_greater: delta.p_greater,
    p_less: delta.p_less,
    p_method: delta.p_method,
    n_pairs: delta.n_pairs,
    n_clusters: delta.n_clusters,
  };
}

interface ClusterPoint {
  cluster: string;
  value: number;
}

/** Cluster-bootstrapped 95% percentile CI and cluster SE for a single-arm proportion/mean. */
function summarizeSingleModeMetric(
  points: readonly ClusterPoint[],
  opts: { seed: number; draws: number },
): { mean: number; ci95: [number, number] | null; se_cluster: number | null; n_items: number; n_clusters: number } {
  const n = points.length;
  if (n === 0) {
    throw new Error('cannot summarize empty outcome set');
  }
  const byCluster = new Map<string, { sum: number; count: number }>();
  let total = 0;
  for (const p of points) {
    total += p.value;
    const c = byCluster.get(p.cluster) ?? { sum: 0, count: 0 };
    c.sum += p.value;
    c.count += 1;
    byCluster.set(p.cluster, c);
  }
  const mean = total / n;
  const clusters = [...byCluster.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, c]) => c);
  const g = clusters.length;

  if (g < 2) {
    return { mean, ci95: null, se_cluster: null, n_items: n, n_clusters: g };
  }

  let sq = 0;
  for (const c of clusters) {
    const residual = c.sum - c.count * mean;
    sq += residual * residual;
  }
  const seCluster = Math.sqrt((g / (g - 1)) * sq) / n;

  const allEqual = clusters.every(c => Math.abs(c.sum / c.count - mean) <= 1e-12);
  if (allEqual) {
    return { mean, ci95: [mean, mean], se_cluster: seCluster, n_items: n, n_clusters: g };
  }

  const rng = seededRandom(opts.seed);
  const boot = new Array<number>(opts.draws);
  for (let i = 0; i < opts.draws; i++) {
    let sum = 0;
    let count = 0;
    for (let j = 0; j < g; j++) {
      const c = clusters[Math.floor(rng() * g)]!;
      sum += c.sum;
      count += c.count;
    }
    boot[i] = sum / count;
  }
  boot.sort((a, b) => a - b);
  const ci95: [number, number] = [
    boot[Math.floor(opts.draws * 0.025)]!,
    boot[Math.ceil(opts.draws * 0.975) - 1]!,
  ];
  return { mean, ci95, se_cluster: seCluster, n_items: n, n_clusters: g };
}

function optionalMean(values: Array<number | undefined>): number | null {
  const finite = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (!finite.length) return null;
  return finite.reduce((s, v) => s + v, 0) / finite.length;
}

function diagnoseBottleneck(cutoffMean: number, oracleMean: number, headroom: number): BottleneckDiagnosis {
  if (oracleMean >= 0.95 && cutoffMean >= 0.95) return 'saturated';
  const readerGap = Math.max(0, 1 - oracleMean);
  const retrievalGap = Math.max(0, headroom);
  const diff = retrievalGap - readerGap;
  if (Math.abs(diff) <= 0.03) return 'balanced';
  return diff > 0 ? 'retrieval-bound' : 'reader-bound';
}

function validateScoresInUnitInterval(rows: readonly ModeOutcome[], mode: RetrievalDiagnosticMode): void {
  for (const r of rows) {
    if (r.mode !== mode) {
      throw new TemporalLeakGuardError(
        'INVALID_SCORE',
        `outcome ${r.item_id} has mode ${JSON.stringify(r.mode)} inside ${mode} array`,
        'pass each mode outcome in its corresponding mode array',
      );
    }
    if (r.eligible) {
      if (typeof r.score !== 'number' || !Number.isFinite(r.score) || r.score < 0 || r.score > 1) {
        throw new TemporalLeakGuardError(
          'INVALID_SCORE',
          `eligible ${mode} outcome ${r.item_id} must have a finite score in [0, 1], got ${String(r.score)}`,
          'normalize item scores to [0, 1] before computing 3-mode decomposition',
        );
      }
    }
  }
}

function decomposeMatchedRows(
  noRetrieval: readonly ModeOutcome[],
  cutoff: readonly ModeOutcome[],
  oracle: readonly ModeOutcome[],
  opts: { seed: number; draws: number },
): Retrieval3ModeDecomposition {
  const toObs = (rows: readonly ModeOutcome[]): Observation[] =>
    rows.map(r => ({
      id: r.item_id,
      cluster: r.cluster,
      value: r.eligible ? r.score : null,
      eligible: r.eligible,
      reason: r.ineligible_reason,
    }));

  const nrVsCutoff = pairObservations(toObs(noRetrieval), toObs(cutoff));
  const cutoffVsOracle = pairObservations(toObs(cutoff), toObs(oracle));
  const nrVsOracle = pairObservations(toObs(noRetrieval), toObs(oracle));

  const gainDelta = clusteredPairedDelta(nrVsCutoff.pairs, { seed: opts.seed, draws: opts.draws });
  const headroomDelta = clusteredPairedDelta(cutoffVsOracle.pairs, { seed: opts.seed + 1, draws: opts.draws });
  const totalDelta = clusteredPairedDelta(nrVsOracle.pairs, { seed: opts.seed + 2, draws: opts.draws });

  const eligibleIds = new Set(nrVsCutoff.pairs.map(p => p.id));
  const nrEligible = noRetrieval.filter(r => eligibleIds.has(r.item_id));
  const cutEligible = cutoff.filter(r => eligibleIds.has(r.item_id));
  const oraEligible = oracle.filter(r => eligibleIds.has(r.item_id));

  const nrStat = summarizeSingleModeMetric(
    nrVsCutoff.pairs.map(p => ({ cluster: p.cluster, value: p.a })),
    { seed: opts.seed + 10, draws: opts.draws },
  );
  const cutStat = summarizeSingleModeMetric(
    nrVsCutoff.pairs.map(p => ({ cluster: p.cluster, value: p.b })),
    { seed: opts.seed + 11, draws: opts.draws },
  );
  const oraStat = summarizeSingleModeMetric(
    cutoffVsOracle.pairs.map(p => ({ cluster: p.cluster, value: p.b })),
    { seed: opts.seed + 12, draws: opts.draws },
  );

  const remainingError = Math.max(0, 1 - cutStat.mean);
  const headroomShare = remainingError > 1e-12
    ? Math.max(0, Math.min(1, headroomDelta.delta / remainingError))
    : 0;

  return {
    n_items: noRetrieval.length,
    n_eligible: nrVsCutoff.pairs.length,
    n_clusters: gainDelta.n_clusters,
    excluded: nrVsCutoff.excluded,
    modes: {
      'no-retrieval': {
        mode: 'no-retrieval',
        n_eligible: nrStat.n_items,
        n_clusters: nrStat.n_clusters,
        mean: nrStat.mean,
        ci95: nrStat.ci95,
        se_cluster: nrStat.se_cluster,
        mean_cost_usd: optionalMean(nrEligible.map(r => r.cost_usd)),
        mean_latency_ms: optionalMean(nrEligible.map(r => r.latency_ms)),
        mean_retrieved_tokens: optionalMean(nrEligible.map(r => r.retrieved_tokens)),
      },
      cutoff: {
        mode: 'cutoff',
        n_eligible: cutStat.n_items,
        n_clusters: cutStat.n_clusters,
        mean: cutStat.mean,
        ci95: cutStat.ci95,
        se_cluster: cutStat.se_cluster,
        mean_cost_usd: optionalMean(cutEligible.map(r => r.cost_usd)),
        mean_latency_ms: optionalMean(cutEligible.map(r => r.latency_ms)),
        mean_retrieved_tokens: optionalMean(cutEligible.map(r => r.retrieved_tokens)),
      },
      oracle: {
        mode: 'oracle',
        n_eligible: oraStat.n_items,
        n_clusters: oraStat.n_clusters,
        mean: oraStat.mean,
        ci95: oraStat.ci95,
        se_cluster: oraStat.se_cluster,
        mean_cost_usd: optionalMean(oraEligible.map(r => r.cost_usd)),
        mean_latency_ms: optionalMean(oraEligible.map(r => r.latency_ms)),
        mean_retrieved_tokens: optionalMean(oraEligible.map(r => r.retrieved_tokens)),
      },
    },
    retrieval_gain: toPairedMetric(gainDelta),
    retrieval_headroom: toPairedMetric(headroomDelta),
    oracle_vs_no_retrieval: toPairedMetric(totalDelta),
    reader_ceiling: {
      estimate: oraStat.mean,
      ci95: oraStat.ci95,
      se_cluster: oraStat.se_cluster,
      n_items: oraStat.n_items,
      n_clusters: oraStat.n_clusters,
    },
    headroom_share_of_error: headroomShare,
    bottleneck_diagnosis: diagnoseBottleneck(cutStat.mean, oraStat.mean, headroomDelta.delta),
  };
}

export interface CompareRetrieval3ModeInput {
  benchmark: TemporalBenchmarkId;
  /** Required corpus provenance (frozen-corpus with SHA-256 or epochal-time-portal snapshot). */
  corpus: CorpusProvenance | Record<string, unknown>;
  noRetrieval: readonly ModeOutcome[];
  cutoff: readonly ModeOutcome[];
  oracle: readonly ModeOutcome[];
  /** Optional item_id -> ISO cutoff_ts map used to audit cutoff evidence when rows omit cutoff_ts. */
  cutoffByItemId?: Readonly<Record<string, string>>;
  /** When true (default, fail-closed), cutoff-mode retrieved spans without timestamps are refused. */
  strictCutoffTimestamps?: boolean;
  seed?: number;
  bootstrapDraws?: number;
}

function auditModeOutcomes(input: {
  corpus: CorpusProvenance;
  noRetrieval: readonly ModeOutcome[];
  cutoff: readonly ModeOutcome[];
  oracle: readonly ModeOutcome[];
  cutoffByItemId?: Readonly<Record<string, string>>;
  strictCutoffTimestamps: boolean;
}): { undatedCutoffSpans: number } {
  const snapshotCutoffMs = input.corpus.kind === 'epochal-time-portal'
    ? parseIsoTimestamp(input.corpus.snapshot_cutoff_iso, 'corpus.snapshot_cutoff_iso')
    : null;

  for (const row of input.noRetrieval) {
    if (row.search_params) assertNoHistoricalDateFilterLeak(row.search_params, `noRetrieval(${row.item_id}).search_params`);
    if ((row.retrieved_evidence && row.retrieved_evidence.length > 0) || (row.retrieved_tokens ?? 0) > 0) {
      throw new TemporalLeakGuardError(
        'NO_RETRIEVAL_CONTEXT_LEAK',
        `no-retrieval mode for ${row.item_id} returned non-empty retrieved context (${row.retrieved_evidence?.length ?? 0} spans, ${row.retrieved_tokens ?? 0} tokens)`,
        'ensure the no-retrieval runner passes zero memory/corpus context to the reader',
      );
    }
  }

  let undatedCutoffSpans = 0;
  for (const row of input.cutoff) {
    if (row.search_params) assertNoHistoricalDateFilterLeak(row.search_params, `cutoff(${row.item_id}).search_params`);
    const authCutoff = input.cutoffByItemId?.[row.item_id];
    if (authCutoff !== undefined && row.cutoff_ts !== undefined) {
      const authMs = parseIsoTimestamp(authCutoff, `cutoffByItemId(${row.item_id})`);
      const rowMs = parseIsoTimestamp(row.cutoff_ts, `cutoff(${row.item_id}).cutoff_ts`);
      if (authMs !== rowMs) {
        throw new TemporalLeakGuardError(
          'INVALID_CUTOFF_TIMESTAMP',
          `cutoff(${row.item_id}).cutoff_ts (${row.cutoff_ts}) disagrees with authoritative cutoffByItemId (${authCutoff})`,
          'preserve the authoritative question cutoff_ts across saved mode outcomes',
        );
      }
    }
    const cutoffStr = authCutoff ?? row.cutoff_ts;
    const spans = row.retrieved_evidence ?? [];
    const usedContext = spans.length > 0 || (row.retrieved_tokens ?? 0) > 0;
    if (input.strictCutoffTimestamps && (row.retrieved_tokens ?? 0) > 0 && spans.length === 0) {
      throw new TemporalLeakGuardError(
        'UNDATED_CUTOFF_EVIDENCE',
        `cutoff mode for ${row.item_id} reported ${row.retrieved_tokens} retrieved tokens without an auditable retrieved_evidence trace`,
        'attach retrieved_evidence spans with ISO-8601 timestamps whenever cutoff retrieval returns context',
      );
    }
    if (cutoffStr === undefined && (usedContext || input.corpus.kind === 'epochal-time-portal')) {
      throw new TemporalLeakGuardError(
        'INVALID_CUTOFF_TIMESTAMP',
        `cutoff mode for ${row.item_id} lacks cutoff_ts (and cutoffByItemId entry) required to audit retrieved context or Time Portal causality`,
        'supply cutoff_ts on every cutoff row or pass an authoritative cutoffByItemId map to compareRetrieval3Mode',
      );
    }
    const cutoffMs = cutoffStr !== undefined ? parseIsoTimestamp(cutoffStr, `cutoff(${row.item_id}).cutoff_ts`) : null;
    if (snapshotCutoffMs !== null && cutoffMs !== null && snapshotCutoffMs > cutoffMs) {
      throw new TemporalLeakGuardError(
        'SNAPSHOT_AFTER_QUESTION_CUTOFF',
        `epochal-time-portal snapshot (${input.corpus.kind === 'epochal-time-portal' ? input.corpus.snapshot_cutoff_iso : ''}) is after question ${row.item_id} cutoff (${cutoffStr})`,
        'use a Time Portal snapshot frozen at or before the earliest question cutoff_ts',
      );
    }
    for (const span of spans) {
      if (!span.timestamp) {
        if (input.strictCutoffTimestamps) {
          throw new TemporalLeakGuardError(
            'UNDATED_CUTOFF_EVIDENCE',
            `cutoff mode retrieved undated span ${span.id} on item ${row.item_id} under strictCutoffTimestamps`,
            'attach ISO-8601 event timestamps to every retrieved span in cutoff mode',
          );
        }
        undatedCutoffSpans += 1;
        continue;
      }
      const spanMs = parseIsoTimestamp(span.timestamp, `cutoff(${row.item_id}).evidence(${span.id}).timestamp`);
      if (cutoffMs !== null && spanMs > cutoffMs) {
        throw new TemporalLeakGuardError(
          'POST_CUTOFF_EVIDENCE_LEAK',
          `cutoff mode leaked post-cutoff evidence ${span.id} (${span.timestamp} > cutoff ${cutoffStr}) on item ${row.item_id}`,
          'filter memory retrieval strictly to documents with timestamp <= question.cutoff_ts',
        );
      }
    }
  }

  for (const row of input.oracle) {
    if (row.search_params) assertNoHistoricalDateFilterLeak(row.search_params, `oracle(${row.item_id}).search_params`);
    const authCutoff = input.cutoffByItemId?.[row.item_id];
    if (authCutoff !== undefined && row.cutoff_ts !== undefined) {
      const authMs = parseIsoTimestamp(authCutoff, `cutoffByItemId(${row.item_id})`);
      const rowMs = parseIsoTimestamp(row.cutoff_ts, `oracle(${row.item_id}).cutoff_ts`);
      if (authMs !== rowMs) {
        throw new TemporalLeakGuardError(
          'INVALID_CUTOFF_TIMESTAMP',
          `oracle(${row.item_id}).cutoff_ts (${row.cutoff_ts}) disagrees with authoritative cutoffByItemId (${authCutoff})`,
          'preserve the authoritative question cutoff_ts across saved mode outcomes',
        );
      }
    }
  }

  return { undatedCutoffSpans };
}

/**
 * Pure comparator for 3-mode retrieval diagnostics (`no-retrieval` / `cutoff` / `oracle`).
 * Enforces fail-closed corpus provenance, per-row temporal/context isolation, and three-way
 * matched items, clusters, and eligibility.
 */
export function compareRetrieval3Mode(input: CompareRetrieval3ModeInput): Retrieval3ModeComparison {
  const benchmark = assertSupportedBenchmark(input.benchmark);
  const corpus = assertTemporalCorpusIsolation(input.corpus);
  validateScoresInUnitInterval(input.noRetrieval, 'no-retrieval');
  validateScoresInUnitInterval(input.cutoff, 'cutoff');
  validateScoresInUnitInterval(input.oracle, 'oracle');

  const strictCutoff = input.strictCutoffTimestamps ?? true;
  const { undatedCutoffSpans } = auditModeOutcomes({
    corpus,
    noRetrieval: input.noRetrieval,
    cutoff: input.cutoff,
    oracle: input.oracle,
    cutoffByItemId: input.cutoffByItemId,
    strictCutoffTimestamps: strictCutoff,
  });

  const seed = input.seed ?? DEFAULT_DIAGNOSTIC_SEED;
  const draws = input.bootstrapDraws ?? DEFAULT_BOOTSTRAP_DRAWS;

  const overall = decomposeMatchedRows(input.noRetrieval, input.cutoff, input.oracle, { seed, draws });

  const nrById = new Map(input.noRetrieval.map(r => [r.item_id, r]));
  const cutById = new Map(input.cutoff.map(r => [r.item_id, r]));
  const oraById = new Map(input.oracle.map(r => [r.item_id, r]));
  const sliceGroups = new Map<string, { nr: ModeOutcome[]; cut: ModeOutcome[]; ora: ModeOutcome[] }>();

  for (const id of [...nrById.keys()].sort()) {
    const nr = nrById.get(id)!;
    const cut = cutById.get(id)!;
    const ora = oraById.get(id)!;
    const s1 = nr.slice ?? '';
    const s2 = cut.slice ?? '';
    const s3 = ora.slice ?? '';
    if (s1 !== s2 || s2 !== s3) {
      throw new TemporalLeakGuardError(
        'SLICE_MISMATCH',
        `slice differs across modes for ${id}: no-retrieval=${JSON.stringify(s1)}, cutoff=${JSON.stringify(s2)}, oracle=${JSON.stringify(s3)}`,
        'assign the same slice tag to each item across all three diagnostic modes',
      );
    }
    if (!s1) continue;
    const bucket = sliceGroups.get(s1) ?? { nr: [], cut: [], ora: [] };
    bucket.nr.push(nr);
    bucket.cut.push(cut);
    bucket.ora.push(ora);
    sliceGroups.set(s1, bucket);
  }

  const bySlice: Record<string, Retrieval3ModeDecomposition> = {};
  let sliceIdx = 0;
  for (const slice of [...sliceGroups.keys()].sort()) {
    const group = sliceGroups.get(slice)!;
    if (!group.nr.some(r => r.eligible)) continue;
    bySlice[slice] = decomposeMatchedRows(group.nr, group.cut, group.ora, {
      seed: seed + 1000 + sliceIdx * 17,
      draws,
    });
    sliceIdx += 1;
  }

  return {
    schema: RETRIEVAL_3MODE_SCHEMA,
    benchmark,
    corpus,
    seed,
    bootstrap_draws: draws,
    undated_cutoff_spans: undatedCutoffSpans,
    overall,
    by_slice: bySlice,
  };
}

export interface RunRetrieval3ModeOptions {
  benchmark: TemporalBenchmarkId;
  corpus: CorpusProvenance | Record<string, unknown>;
  items: readonly DiagnosticItem[];
  runners: {
    noRetrieval: (item: Omit<DiagnosticItem, 'gold_evidence'>) => Promise<ModeRunnerOutput> | ModeRunnerOutput;
    cutoff: (item: Omit<DiagnosticItem, 'gold_evidence'>, ctx: { cutoff_ts: string }) => Promise<ModeRunnerOutput> | ModeRunnerOutput;
    oracle: (
      item: DiagnosticItem,
      ctx: { gold_evidence: readonly DiagnosticEvidenceSpan[]; cutoff_ts: string },
    ) => Promise<ModeRunnerOutput> | ModeRunnerOutput;
  };
  /** When true (default, fail-closed), cutoff-mode retrieved evidence without a timestamp is refused. */
  strictCutoffTimestamps?: boolean;
  seed?: number;
  bootstrapDraws?: number;
}

/**
 * Executes all three diagnostic modes (`no-retrieval`, `cutoff`, `oracle`) over a temporal
 * benchmark item set with fail-closed corpus, cutoff, and zero-context isolation guards.
 */
export async function runRetrieval3Mode(opts: RunRetrieval3ModeOptions): Promise<Retrieval3ModeReport> {
  const benchmark = assertSupportedBenchmark(opts.benchmark);
  const corpus = assertTemporalCorpusIsolation(opts.corpus);
  if (!opts.items.length) {
    throw new Error('runRetrieval3Mode requires at least one diagnostic item');
  }

  const snapshotCutoffMs = corpus.kind === 'epochal-time-portal'
    ? parseIsoTimestamp(corpus.snapshot_cutoff_iso, 'corpus.snapshot_cutoff_iso')
    : null;

  const seenIds = new Set<string>();
  const cutoffMsById = new Map<string, number>();
  for (const item of opts.items) {
    if (!item.id) throw new Error('diagnostic item missing id');
    if (seenIds.has(item.id)) throw new Error(`duplicate diagnostic item id ${item.id}`);
    seenIds.add(item.id);
    if (!item.cluster) throw new Error(`diagnostic item ${item.id} missing cluster`);
    if (item.benchmark !== benchmark) {
      throw new TemporalLeakGuardError(
        'UNSUPPORTED_BENCHMARK',
        `item ${item.id} declares benchmark ${JSON.stringify(item.benchmark)} inside a ${JSON.stringify(benchmark)} run`,
        'keep all items within one benchmark per 3-mode diagnostic run',
      );
    }
    const cutoffMs = parseIsoTimestamp(item.cutoff_ts, `item(${item.id}).cutoff_ts`);
    if (snapshotCutoffMs !== null && snapshotCutoffMs > cutoffMs) {
      throw new TemporalLeakGuardError(
        'SNAPSHOT_AFTER_QUESTION_CUTOFF',
        `epochal-time-portal snapshot (${corpus.kind === 'epochal-time-portal' ? corpus.snapshot_cutoff_iso : ''}) is after question ${item.id} cutoff (${item.cutoff_ts})`,
        'use a Time Portal snapshot frozen at or before the earliest question cutoff_ts',
      );
    }
    for (const span of item.gold_evidence) {
      if (span.timestamp) {
        const spanMs = parseIsoTimestamp(span.timestamp, `item(${item.id}).gold_evidence(${span.id}).timestamp`);
        if (spanMs > cutoffMs) {
          throw new TemporalLeakGuardError(
            'POST_CUTOFF_EVIDENCE_LEAK',
            `gold evidence ${span.id} (${span.timestamp}) on item ${item.id} is after cutoff_ts (${item.cutoff_ts})`,
            'ensure gold evidence timestamps are on or before the question cutoff_ts',
          );
        }
      }
    }
    cutoffMsById.set(item.id, cutoffMs);
  }

  const noRetrievalOutcomes: ModeOutcome[] = [];
  const cutoffOutcomes: ModeOutcome[] = [];
  const oracleOutcomes: ModeOutcome[] = [];

  const cutoffByItemId: Record<string, string> = {};
  for (const item of opts.items) {
    cutoffByItemId[item.id] = item.cutoff_ts;
    const cutoffMs = cutoffMsById.get(item.id)!;
    // Runtime strip gold_evidence so non-oracle callbacks cannot serialize or read oracle spans.
    const { gold_evidence: _stripGold, ...blindItem } = item;
    const frozenBlindItem = Object.freeze({ ...blindItem });

    const nrRaw = await opts.runners.noRetrieval(frozenBlindItem);
    if (nrRaw.search_params) assertNoHistoricalDateFilterLeak(nrRaw.search_params, `noRetrieval(${item.id}).search_params`);
    if ((nrRaw.retrieved_evidence && nrRaw.retrieved_evidence.length > 0) || (nrRaw.retrieved_tokens ?? 0) > 0) {
      throw new TemporalLeakGuardError(
        'NO_RETRIEVAL_CONTEXT_LEAK',
        `no-retrieval mode for ${item.id} returned non-empty retrieved context (${nrRaw.retrieved_evidence?.length ?? 0} spans, ${nrRaw.retrieved_tokens ?? 0} tokens)`,
        'ensure the no-retrieval runner passes zero memory/corpus context to the reader',
      );
    }
    noRetrievalOutcomes.push({
      item_id: item.id,
      cluster: item.cluster,
      mode: 'no-retrieval',
      ...(item.slice ? { slice: item.slice } : {}),
      score: nrRaw.score,
      eligible: nrRaw.eligible ?? true,
      ...(nrRaw.ineligible_reason ? { ineligible_reason: nrRaw.ineligible_reason } : {}),
      ...(nrRaw.cost_usd !== undefined ? { cost_usd: nrRaw.cost_usd } : {}),
      ...(nrRaw.latency_ms !== undefined ? { latency_ms: nrRaw.latency_ms } : {}),
      retrieved_tokens: 0,
      retrieved_evidence: [],
      ...(nrRaw.answer !== undefined ? { answer: nrRaw.answer } : {}),
    });

    const strictCutoff = opts.strictCutoffTimestamps ?? true;
    const cutRaw = await opts.runners.cutoff(frozenBlindItem, { cutoff_ts: item.cutoff_ts });
    if (cutRaw.search_params) assertNoHistoricalDateFilterLeak(cutRaw.search_params, `cutoff(${item.id}).search_params`);
    for (const span of cutRaw.retrieved_evidence ?? []) {
      if (!span.timestamp) {
        if (strictCutoff) {
          throw new TemporalLeakGuardError(
            'UNDATED_CUTOFF_EVIDENCE',
            `cutoff mode retrieved undated span ${span.id} on item ${item.id} under strictCutoffTimestamps`,
            'attach ISO-8601 event timestamps to every retrieved span in cutoff mode',
          );
        }
        continue;
      }
      const spanMs = parseIsoTimestamp(span.timestamp, `cutoff(${item.id}).evidence(${span.id}).timestamp`);
      if (spanMs > cutoffMs) {
        throw new TemporalLeakGuardError(
          'POST_CUTOFF_EVIDENCE_LEAK',
          `cutoff mode leaked post-cutoff evidence ${span.id} (${span.timestamp} > cutoff ${item.cutoff_ts}) on item ${item.id}`,
          'filter memory retrieval strictly to documents with timestamp <= question.cutoff_ts',
        );
      }
    }
    cutoffOutcomes.push({
      item_id: item.id,
      cluster: item.cluster,
      mode: 'cutoff',
      cutoff_ts: item.cutoff_ts,
      ...(item.slice ? { slice: item.slice } : {}),
      score: cutRaw.score,
      eligible: cutRaw.eligible ?? true,
      ...(cutRaw.ineligible_reason ? { ineligible_reason: cutRaw.ineligible_reason } : {}),
      ...(cutRaw.cost_usd !== undefined ? { cost_usd: cutRaw.cost_usd } : {}),
      ...(cutRaw.latency_ms !== undefined ? { latency_ms: cutRaw.latency_ms } : {}),
      ...(cutRaw.retrieved_tokens !== undefined ? { retrieved_tokens: cutRaw.retrieved_tokens } : {}),
      ...(cutRaw.retrieved_evidence !== undefined ? { retrieved_evidence: cutRaw.retrieved_evidence } : {}),
      ...(cutRaw.search_params !== undefined ? { search_params: cutRaw.search_params } : {}),
      ...(cutRaw.answer !== undefined ? { answer: cutRaw.answer } : {}),
    });

    const oraRaw = await opts.runners.oracle(item, {
      gold_evidence: item.gold_evidence,
      cutoff_ts: item.cutoff_ts,
    });
    if (oraRaw.search_params) assertNoHistoricalDateFilterLeak(oraRaw.search_params, `oracle(${item.id}).search_params`);
    oracleOutcomes.push({
      item_id: item.id,
      cluster: item.cluster,
      mode: 'oracle',
      cutoff_ts: item.cutoff_ts,
      ...(item.slice ? { slice: item.slice } : {}),
      score: oraRaw.score,
      eligible: oraRaw.eligible ?? true,
      ...(oraRaw.ineligible_reason ? { ineligible_reason: oraRaw.ineligible_reason } : {}),
      ...(oraRaw.cost_usd !== undefined ? { cost_usd: oraRaw.cost_usd } : {}),
      ...(oraRaw.latency_ms !== undefined ? { latency_ms: oraRaw.latency_ms } : {}),
      ...(oraRaw.retrieved_tokens !== undefined ? { retrieved_tokens: oraRaw.retrieved_tokens } : {}),
      ...(oraRaw.retrieved_evidence !== undefined ? { retrieved_evidence: oraRaw.retrieved_evidence } : {}),
      ...(oraRaw.search_params !== undefined ? { search_params: oraRaw.search_params } : {}),
      ...(oraRaw.answer !== undefined ? { answer: oraRaw.answer } : {}),
    });
  }

  const comparison = compareRetrieval3Mode({
    benchmark,
    corpus,
    noRetrieval: noRetrievalOutcomes,
    cutoff: cutoffOutcomes,
    oracle: oracleOutcomes,
    cutoffByItemId,
    strictCutoffTimestamps: opts.strictCutoffTimestamps ?? true,
    seed: opts.seed,
    bootstrapDraws: opts.bootstrapDraws,
  });

  return {
    ...comparison,
    outcomes: {
      'no-retrieval': noRetrievalOutcomes,
      cutoff: cutoffOutcomes,
      oracle: oracleOutcomes,
    },
  };
}

/**
 * Converts a canonical BLM world into 3-mode diagnostic items, extracting exact
 * gold turn evidence from `gold_events` (falling back to `gold_sessions`).
 */
export function blmWorldToDiagnosticItems(world: BlmWorld): DiagnosticItem[] {
  const sessionById = new Map(world.sessions.map(s => [s.session_id, s]));
  return world.questions.map(q => {
    const goldEventSet = new Set(q.gold_events);
    const goldEvidence: DiagnosticEvidenceSpan[] = [];
    for (const sid of q.gold_sessions) {
      const session = sessionById.get(sid);
      if (!session) continue;
      const matchingTurns = goldEventSet.size > 0
        ? session.turns.filter(t => goldEventSet.has(blmEventId(sid, t.seq)))
        : session.turns;
      for (const turn of matchingTurns) {
        goldEvidence.push({
          id: blmEventId(sid, turn.seq),
          source_id: sid,
          channel: session.channel,
          timestamp: turn.ts,
          text: `[channel=${session.channel}] ${turn.speaker}: ${turn.text}`,
        });
      }
    }
    return {
      id: q.question_id,
      cluster: q.world_id,
      benchmark: 'blm' as const,
      slice: q.stratum,
      prompt: q.prompt,
      cutoff_ts: q.query_time,
      gold_evidence: goldEvidence,
    };
  });
}
