/**
 * 50x2 Negation & Contradiction Minimal-Pairs Benchmark + S9 Cosine Band Calibrator.
 *
 * Implements Deliverable #2 of ossgb-1206 (GST-5397 / GST-5401):
 *   1. Empirically measures cosine-similarity distributions (min, p5, p10, p25, p50,
 *      p75, p90, p95, max) separately across 25 explicit negations, 25 implicit
 *      lexical-shift contradictions, and 15 domain-matched distractors for both
 *      `voyage-4@1024` and `text-embedding-3-large@1536`, and sweeps optimal S9
 *      `{ min, max }` candidate bands for gbrain's `src/core/ai/decide/conflict.ts`.
 *   2. Evaluates pairwise negation ranking accuracy of `voyage:rerank-3-lite`
 *      against raw cosine similarity and BM25+vector RRF (k=60) over all 100
 *      paired decisions (50 pairs x {affirmative, negated}), reporting paired
 *      cluster-bootstrap 95% CIs (clustered by minimal pair) and exact two-sided
 *      McNemar p-values.
 *
 * Two mandatory fail-closed eval-integrity invariants:
 *   1. Candidate-pool coverage is measured and frozen strictly PRE-RERANK
 *      (before any reranker stage executes).
 *   2. Any fail-open reranker fallback (HTTP error, timeout, network error,
 *      missing API key, empty result set, malformed response, incomplete candidate
 *      coverage, or signaled fallback/degraded/pass-through) immediately ABORTS
 *      the benchmark fail-closed with explicit error code `RERANKER_FAIL_OPEN_ABORT`
 *      and non-zero exit code 3 so an unreranked baseline is never silently
 *      reported as reranked treatment.
 *
 * Usage:
 *   Keyless deterministic dry-run (CI / offline verification, zero network/keys):
 *     bun eval/runner/negation-pairs.ts --keyless [--output <dir>] [--pool-k 20]
 *
 *   Live paid calibration run (requires granted paid window + open budget ledger run):
 *     bun eval/runner/negation-pairs.ts --output <dir> \
 *       --paid-window <unit> --window-cap-usd <n> \
 *       --budget-ledger <path> --budget-run-id <id>
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  COMMITTED_DATASET_SHA256,
  DEFAULT_DATASET_PATH,
  DatasetValidationError,
  extractCorpusDocuments,
  extractPairwiseQueries,
  loadNegationPairsDataset,
  type CorpusDocument,
  type NegationMinimalPair,
  type NegationPairsDataset,
  type PairKind,
  type PairwiseQuery,
} from '../benchmarks/negation-pairs/loader.ts';
import {
  BudgetExceededError,
  budgetOptionsFrom,
  paidProvider,
  receiptCost,
  startPaidRun,
} from './budget-ledger.ts';
import { percentile } from './metrics.ts';
import {
  PaidArmRefusal,
  WindowRefusal,
  ledgerCaps,
  requireRs1Window,
} from './paid-arm.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  noModelSpend,
  productIdentity,
  writeReceipt,
  writeScrubbedJson,
  type Receipt,
} from './receipt.ts';
import {
  clusteredPairedDelta,
  exactMcNemar,
  type McNemarResult,
  type PairedItem,
} from './stats/paired.ts';

// ─── Constants & Model Roster ────────────────────────────────────────

export type EmbeddingModelId = 'voyage-4@1024' | 'text-embedding-3-large@1536';

export interface EmbeddingModelSpec {
  id: EmbeddingModelId;
  provider: 'voyage' | 'openai';
  model: 'voyage-4' | 'text-embedding-3-large';
  dimensions: 1024 | 1536;
  envKey: 'VOYAGE_API_KEY' | 'OPENAI_API_KEY';
  defaultBaseUrl: string;
}

export const EMBEDDING_MODEL_SPECS: Readonly<Record<EmbeddingModelId, EmbeddingModelSpec>> = Object.freeze({
  'voyage-4@1024': {
    id: 'voyage-4@1024',
    provider: 'voyage',
    model: 'voyage-4',
    dimensions: 1024,
    envKey: 'VOYAGE_API_KEY',
    defaultBaseUrl: 'https://api.voyageai.com/v1',
  },
  'text-embedding-3-large@1536': {
    id: 'text-embedding-3-large@1536',
    provider: 'openai',
    model: 'text-embedding-3-large',
    dimensions: 1536,
    envKey: 'OPENAI_API_KEY',
    defaultBaseUrl: 'https://api.openai.com/v1',
  },
});

export const DEFAULT_EMBEDDING_MODELS: readonly EmbeddingModelId[] = [
  'voyage-4@1024',
  'text-embedding-3-large@1536',
];

export const DEFAULT_RERANKER_MODEL = 'voyage:rerank-3-lite' as const;
export const ALLOWED_RERANKER_MODELS: ReadonlySet<string> = new Set([
  'voyage:rerank-3-lite',
  'voyage:rerank-3',
  'voyage:rerank-2.5-lite',
  'voyage:rerank-2.5',
]);

export const DEFAULT_POOL_K = 20;
export const RRF_K = 60;
export const S9_CONFLICT_NEIGHBOURS_LIMIT = 5;
export const DEFAULT_BOOTSTRAP_SEED = 20261206;
export const DEFAULT_BOOTSTRAP_DRAWS = 5000;
export const MAX_BOOTSTRAP_DRAWS = 100_000;
export const DEFAULT_OUTPUT_DIR = join(process.cwd(), 'eval/reports/negation-pairs');
export const DEFAULT_KEYLESS_OUTPUT_DIR = join(process.cwd(), 'eval/reports/negation-pairs-ci');

export function isGovernanceRefusalError(err: unknown): err is BudgetExceededError | WindowRefusal | PaidArmRefusal {
  return err instanceof BudgetExceededError || err instanceof WindowRefusal || err instanceof PaidArmRefusal;
}

/** Matches eval/runner/budget-ledger.ts local/loopback host classification (localhost, ::1, 0.0.0.0, 127/8, IPv4-mapped 127/8). */
export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '0.0.0.0' ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized) ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(normalized) ||
    /^::ffff:127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_ERROR_CODE_RE = /^[a-z][a-z0-9_]{1,47}$/;
const CREDENTIAL_PREFIX_RE = /^(?:sk|pk|rk|ak|pa|ghp|gho|ghu|ghs|xox|bearer|token|secret|apikey|api_key)(?:[-_]|$)/i;
const LONG_DIGITS_RE = /\d{10,}/;

/**
 * Allowlists only short lowercase snake_case upstream error/fallback code tokens
 * (e.g. `upstream_unavailable`, `invalid_api_key`), dropping free-form messages,
 * whitespace, hyphenated/mixed-case blobs, and credential-shaped tokens so secrets
 * echoed by an upstream can never land in stderr, receipt.json, or summary.md.
 */
export function sanitizeErrorCodeToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!SAFE_ERROR_CODE_RE.test(trimmed)) return null;
  if (CREDENTIAL_PREFIX_RE.test(trimmed) || LONG_DIGITS_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Extracts only non-sensitive HTTP failure metadata (status, request ID, and structured
 * short error code/type tokens) — never echoing raw upstream body text or error messages
 * that might reflect Bearer credentials into stderr or receipt.json.
 */
export async function summarizeHttpErrorSafely(resp: Response): Promise<string> {
  const parts: string[] = [`HTTP ${resp.status}`];
  const reqId = (resp.headers.get('x-request-id') ?? resp.headers.get('request-id') ?? '').trim();
  if (reqId && SAFE_REQUEST_ID_RE.test(reqId) && !CREDENTIAL_PREFIX_RE.test(reqId)) {
    parts.push(`request_id=${reqId}`);
  }
  try {
    const raw = await resp.text();
    const parsed = JSON.parse(raw) as { error?: { code?: unknown; type?: unknown } | string; code?: unknown; type?: unknown } | null;
    if (parsed && typeof parsed === 'object') {
      const errObj = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed;
      const code = sanitizeErrorCodeToken(errObj.code);
      const type = sanitizeErrorCodeToken(errObj.type);
      if (type) parts.push(`type=${type}`);
      if (code) parts.push(`code=${code}`);
    }
  } catch {
    // Deliberately drop non-JSON / free-form upstream body text.
  }
  return parts.join(' ');
}

/**
 * Validates that a provider base URL uses HTTPS for remote hosts before any
 * Bearer credentials are attached. Plain HTTP is allowed only on loopback
 * (127.0.0.1 / localhost / ::1) for local stub testing.
 */
export function assertSecureProviderBaseUrl(
  baseUrl: string,
  label: string,
): { url: URL; isLoopback: boolean; origin: string } {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`${label} is not a valid URL: ${JSON.stringify(baseUrl)}`);
  }
  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol === 'https:') {
    return { url: parsed, isLoopback: loopback, origin: parsed.origin };
  }
  if (parsed.protocol === 'http:' && loopback) {
    return { url: parsed, isLoopback: true, origin: parsed.origin };
  }
  throw new Error(
    `${label} must use https:// for remote hosts before attaching Bearer credentials (got ${parsed.protocol}//${parsed.host})`,
  );
}

export interface CosineBand {
  min: number;
  max: number | null;
}

/** Current gbrain S9 conflict sweep floor (`src/core/ai/decide/conflict.ts`). */
export const SHIPPED_S9_BAND: Readonly<CosineBand> = Object.freeze({ min: 0.80, max: null });

/** External band proposed by mcp-memory-service, tested empirically rather than adopted blind. */
export const DOOBIDOO_PROPOSED_BAND: Readonly<CosineBand> = Object.freeze({ min: 0.40, max: 0.75 });

export const DEFAULT_BAND_MIN_GRID: readonly number[] = [
  0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85, 0.90,
];
export const DEFAULT_BAND_MAX_GRID: readonly (number | null)[] = [
  0.70, 0.75, 0.80, 0.85, 0.90, 0.95, null,
];

// ─── Fail-Closed Reranker Abort Contract (Invariant #2) ──────────────

export const RERANKER_FAIL_OPEN_ABORT_CODE = 'RERANKER_FAIL_OPEN_ABORT' as const;
export const RERANKER_FAIL_OPEN_EXIT_CODE = 3;

export type RerankerFallbackReason =
  | 'missing_api_key'
  | 'http_error'
  | 'timeout'
  | 'network_error'
  | 'provider_exception'
  | 'empty_result_set'
  | 'malformed_shape'
  | 'incomplete_coverage'
  | 'fallback_signaled';

export const RERANKER_FALLBACK_REASONS: ReadonlySet<RerankerFallbackReason> = new Set([
  'missing_api_key',
  'http_error',
  'timeout',
  'network_error',
  'provider_exception',
  'empty_result_set',
  'malformed_shape',
  'incomplete_coverage',
  'fallback_signaled',
]);

export class RerankerFailOpenAbortError extends Error {
  readonly code = RERANKER_FAIL_OPEN_ABORT_CODE;
  readonly exitCode = RERANKER_FAIL_OPEN_EXIT_CODE;
  constructor(
    readonly reason: RerankerFallbackReason,
    readonly queryId: string,
    readonly detail: string,
  ) {
    super(`[${RERANKER_FAIL_OPEN_ABORT_CODE}] (${reason}) query=${queryId}: ${detail}`);
    this.name = 'RerankerFailOpenAbortError';
  }
}

// ─── Interfaces ──────────────────────────────────────────────────────

export interface Embedder {
  readonly spec: EmbeddingModelSpec;
  readonly mode: 'keyless' | 'live';
  embed(texts: readonly string[], inputType: 'document' | 'query'): Promise<number[][]>;
}

export interface RerankScoredItem {
  index: number;
  relevance_score: number;
}

export interface RerankerCallResult {
  results: RerankScoredItem[];
  model: string;
  /** Any truthy fallback/degraded/passThrough/skipped signal triggers immediate fail-closed abort. */
  fallback?: boolean;
  degraded?: boolean;
  passThrough?: boolean;
  skipped?: boolean;
  fallbackReason?: string;
}

export interface Reranker {
  readonly model: string;
  readonly mode: 'keyless' | 'live';
  rerank(query: string, documents: readonly string[]): Promise<RerankerCallResult>;
}

export interface CosineDistribution {
  n: number;
  min: number;
  p5: number;
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
  p95: number;
  max: number;
  mean: number;
  std: number;
}

export interface S9BandEvaluation {
  band: CosineBand;
  explicit_tp: number;
  explicit_total: number;
  explicit_recall: number;
  implicit_tp: number;
  implicit_total: number;
  implicit_recall: number;
  contradiction_tp: number;
  contradiction_total: number;
  contradiction_recall: number;
  hard_distractor_fp: number;
  hard_distractor_total: number;
  hard_distractor_fpr: number;
  all_distractor_fp: number;
  all_distractor_total: number;
  all_distractor_fpr: number;
  /** Primary LIMIT-5-aligned selector precision (equals s9_limit5_precision, counting all non-partner same-entity FPs surviving LIMIT 5 + band). */
  precision: number;
  /** Primary LIMIT-5-aligned selector F1 (equals s9_limit5_f1). */
  f1: number;
  /** Primary LIMIT-5-aligned selector F2 (equals s9_limit5_f2, objective optimized by recommended_f2). */
  f2: number;
  /** Pairwise-only diagnostic (contradiction_tp vs hard_distractor_fp without LIMIT 5 or other same-entity non-partners). */
  pairwise_precision: number;
  pairwise_f1: number;
  pairwise_f2: number;
  /** Exact pinned proposals-store.ts:97-105 behavior: nearest LIMIT 5 same-entity neighbors first, then cosine-band screen. */
  s9_limit5_partner_hits: number;
  s9_limit5_partner_total: number;
  s9_limit5_partner_recall: number;
  s9_limit5_non_partner_fp: number;
  s9_limit5_precision: number;
  s9_limit5_f1: number;
  s9_limit5_f2: number;
  /** Proposed SQL-pushed band variant: screen same-entity neighbors by band BEFORE applying LIMIT 5 (backfills past out-of-band neighbors). */
  s9_limit5_sql_band_partner_hits: number;
  s9_limit5_sql_band_partner_total: number;
  s9_limit5_sql_band_partner_recall: number;
  s9_limit5_sql_band_non_partner_fp: number;
  s9_limit5_sql_band_precision: number;
  s9_limit5_sql_band_f1: number;
  s9_limit5_sql_band_f2: number;
  /** Corpus-wide stress diagnostic: nearest LIMIT 5 across all 114 other documents first, then cosine-band screen. */
  s9_limit5_corpus_partner_hits: number;
  s9_limit5_corpus_partner_total: number;
  s9_limit5_corpus_partner_recall: number;
}

export interface S9BandCalibrationReport {
  limit_k: number;
  grid_size: number;
  shipped_default: S9BandEvaluation;
  doobidoo_proposed: S9BandEvaluation;
  recommended_f1: S9BandEvaluation;
  recommended_f2: S9BandEvaluation;
  recommended_sql_band_f2: S9BandEvaluation;
  recommended_high_recall: S9BandEvaluation;
  top_bands: S9BandEvaluation[];
}

export interface PoolCoverageSlice {
  total: number;
  target_in_pool: number;
  foil_in_pool: number;
  both_in_pool: number;
  target_rate: number;
  foil_rate: number;
  both_rate: number;
}

export interface PreRerankPoolCoverage {
  measured_stage: 'pre_rerank';
  pool_k: number;
  rrf_pool: PoolCoverageSlice & {
    by_kind: Record<PairKind, PoolCoverageSlice>;
  };
  raw_cosine_pool: PoolCoverageSlice & {
    by_kind: Record<PairKind, PoolCoverageSlice>;
  };
}

export interface AccuracySlice {
  correct: number;
  total: number;
  accuracy: number;
  wilson_ci95: [number, number];
}

export interface ArmRankingSummary {
  overall: AccuracySlice;
  ties: number;
  by_kind: Record<PairKind, AccuracySlice>;
  by_polarity: Record<'affirmative' | 'negated', AccuracySlice>;
  conditional_both_in_pool: AccuracySlice;
}

export interface PairedContrastSummary {
  n_decisions: number;
  n_clusters: number;
  mean_a: number;
  mean_b: number;
  delta: number;
  ci95: [number, number] | null;
  p_sign_flip: number;
  mcnemar: McNemarResult;
}

export interface StratifiedContrast {
  overall: PairedContrastSummary;
  by_kind: Record<PairKind, PairedContrastSummary>;
}

export interface PairwiseDecisionRecord {
  query_id: string;
  pair_id: string;
  pair_kind: PairKind;
  polarity: 'affirmative' | 'negated';
  target_doc_id: string;
  foil_doc_id: string;
  pre_rerank_rrf_target_in_pool: boolean;
  pre_rerank_rrf_foil_in_pool: boolean;
  pre_rerank_rrf_both_in_pool: boolean;
  raw_cosine_target: number;
  raw_cosine_foil: number;
  raw_cosine_target_rank: number;
  raw_cosine_foil_rank: number;
  raw_cosine_tied: boolean;
  raw_cosine_correct: 0 | 1;
  rrf_target_rank: number;
  rrf_foil_rank: number;
  rrf_tied: boolean;
  rrf_correct: 0 | 1;
  rerank_target_rank: number;
  rerank_foil_rank: number;
  rerank_target_score: number | null;
  rerank_foil_score: number | null;
  rerank_tied: boolean;
  rerank_correct: 0 | 1;
}

export interface ModelEvaluationReport {
  embedding_model: EmbeddingModelId;
  embedding_dimensions: number;
  reranker_model: string;
  embedder_mode: 'keyless' | 'live';
  reranker_mode: 'keyless' | 'live';
  cosine_distributions: {
    explicit_negation: CosineDistribution;
    implicit_contradiction: CosineDistribution;
    all_contradictions: CosineDistribution;
    hard_distractors: CosineDistribution;
    all_distractors: CosineDistribution;
  };
  s9_band_calibration: S9BandCalibrationReport;
  pre_rerank_coverage: PreRerankPoolCoverage;
  pairwise_ranking: {
    raw_cosine: ArmRankingSummary;
    rrf: ArmRankingSummary;
    rerank: ArmRankingSummary;
    contrasts: {
      rerank_vs_raw_cosine: StratifiedContrast;
      rerank_vs_rrf: StratifiedContrast;
      rrf_vs_raw_cosine: StratifiedContrast;
    };
  };
  decisions: PairwiseDecisionRecord[];
  reranker_calls_succeeded: number;
}

export interface BenchmarkRunReport {
  schema_version: 'negation-pairs-report/v1';
  mode: 'keyless' | 'paid';
  publishable: boolean;
  publishable_blockers: string[];
  reranker_model: string;
  dataset_sha256: string;
  dataset_counts: NegationPairsDataset['counts'];
  pool_k: number;
  bootstrap_seed: number;
  bootstrap_draws: number;
  invariants: {
    pre_rerank_coverage_measured: boolean;
    reranker_fail_open_aborted: boolean;
    reranker_calls_succeeded: number;
    reranker_fallbacks_observed: number;
  };
  models: Record<string, ModelEvaluationReport>;
  decision_summary: Array<{
    embedding_model: EmbeddingModelId;
    recommended_s9_band_f2: CosineBand;
    recommended_s9_band_sql_f2?: CosineBand;
    recommended_s9_band_f1: CosineBand;
    shipped_default_recall: number;
    doobidoo_proposed_recall: number;
    recommended_f2_recall: number;
    recommended_f2_limit5_recall?: number;
    recommended_f2_limit5_precision?: number;
    recommended_f2_limit5_f2?: number;
    recommended_f2_hard_distractor_fpr: number;
    raw_cosine_accuracy: number;
    rrf_accuracy: number;
    rerank_accuracy: number;
    raw_cosine_ties: number;
    rrf_ties: number;
    rerank_ties: number;
    rerank_vs_raw_cosine_delta: number;
    rerank_vs_raw_cosine_p_sign_flip: number;
    rerank_vs_raw_cosine_mcnemar_p_unadjusted: number;
    rerank_vs_rrf_delta: number;
    rerank_vs_rrf_p_sign_flip: number;
    rerank_vs_rrf_mcnemar_p_unadjusted: number;
    pre_rerank_both_in_pool_rate: number;
  }>;
}

// ─── Pure Math & Statistics Helpers ──────────────────────────────────

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** Exact cosine similarity between two equal-length finite vectors. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) {
    throw new Error(`cosineSimilarity dimension mismatch (${a.length} vs ${b.length})`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`cosineSimilarity received non-finite coordinate at index ${i}`);
    }
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    throw new Error('cosineSimilarity received an all-zero embedding vector (norm === 0)');
  }
  const raw = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, raw));
}

/** Empirical cosine distribution summary (min, p5, p10, p25, p50, p75, p90, p95, max, mean, std). */
export function summarizeCosineDistribution(values: readonly number[]): CosineDistribution {
  if (values.length === 0) {
    throw new Error('summarizeCosineDistribution requires at least one value');
  }
  for (const v of values) {
    if (!Number.isFinite(v)) throw new Error(`non-finite similarity value: ${v}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((acc, x) => acc + x, 0) / n;
  const variance = sorted.reduce((acc, x) => acc + (x - mean) ** 2, 0) / n;
  return {
    n,
    min: round6(sorted[0]!),
    p5: round6(percentile(sorted, 5)),
    p10: round6(percentile(sorted, 10)),
    p25: round6(percentile(sorted, 25)),
    p50: round6(percentile(sorted, 50)),
    p75: round6(percentile(sorted, 75)),
    p90: round6(percentile(sorted, 90)),
    p95: round6(percentile(sorted, 95)),
    max: round6(sorted[n - 1]!),
    mean: round6(mean),
    std: round6(Math.sqrt(variance)),
  };
}

/** Exact S9 band membership predicate matching `src/core/ai/decide/conflict.ts`: min <= sim < max (or sim >= min when max is null). */
export function inCosineBand(sim: number, band: CosineBand): boolean {
  return sim >= band.min - 1e-12 && (band.max === null || sim < band.max - 1e-12);
}

/** Two-sided 95% Wilson score interval for a binomial proportion. */
export function wilsonInterval(successes: number, total: number, z = 1.959963984540054): [number, number] {
  if (total <= 0) return [0, 0];
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return [round6(Math.max(0, center - half)), round6(Math.min(1, center + half))];
}

// ─── BM25 & RRF Retrieval Primitives ─────────────────────────────────

const LIGHT_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'by', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'that', 'this', 'its', 'it', 'as', 'with', 'from', 'and', 'or',
]);

/**
 * Tokenize text for Okapi BM25 while explicitly PRESERVING negation cues
 * (`not`, `no`, `never`, `without`, `neither`, `nor`, `cannot`, etc.).
 */
export function tokenizeForBm25(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9]+(?:'[a-z0-9]+)?/g) ?? [];
  return raw.filter(tok => !LIGHT_STOPWORDS.has(tok));
}

export interface RankedDoc {
  doc_id: string;
  score: number;
  rank: number;
}

/** Compute deterministic Okapi BM25 scores (k1=1.5, b=0.75) over a corpus for one query. */
export function scoreBm25Corpus(
  docs: readonly CorpusDocument[],
  query: string,
  opts: { k1?: number; b?: number } = {},
): RankedDoc[] {
  const k1 = opts.k1 ?? 1.5;
  const b = opts.b ?? 0.75;
  const qTerms = tokenizeForBm25(query);
  const N = docs.length;
  const docTokens = docs.map(d => tokenizeForBm25(d.text));
  const avgdl = N > 0 ? docTokens.reduce((s, t) => s + t.length, 0) / N : 1;

  const df = new Map<string, number>();
  for (const toks of docTokens) {
    for (const unique of new Set(toks)) {
      df.set(unique, (df.get(unique) ?? 0) + 1);
    }
  }

  const scored = docs.map((doc, i) => {
    const toks = docTokens[i]!;
    const dl = toks.length;
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);

    let score = 0;
    for (const qt of qTerms) {
      const f = tf.get(qt) ?? 0;
      if (f === 0) continue;
      const nq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / avgdl))));
    }
    return { doc_id: doc.id, score };
  });

  scored.sort((x, y) => y.score - x.score || x.doc_id.localeCompare(y.doc_id));
  return scored.map((item, idx) => ({ ...item, rank: idx + 1 }));
}

/**
 * Fuse vector and BM25 rankings via Reciprocal Rank Fusion (k=60), matching pinned
 * gbrain `src/core/search/rrf-page-fusion.ts:78-80` (`accumulateRrf`), which sums
 * `1 / (k + rank0)` using 0-based list ranks (so rank #1 contributes `1 / (k + 0)`).
 */
export function computeRrfRanking(
  vectorRanked: readonly RankedDoc[],
  bm25Ranked: readonly RankedDoc[],
  k = RRF_K,
): RankedDoc[] {
  const vecRank0 = new Map<string, number>();
  const vecScore = new Map<string, number>();
  for (const r of vectorRanked) {
    if (!Number.isInteger(r.rank) || r.rank < 1) {
      throw new Error(`computeRrfRanking expects 1-based integer ranks (vector doc ${r.doc_id} has rank ${r.rank})`);
    }
    vecRank0.set(r.doc_id, r.rank - 1);
    vecScore.set(r.doc_id, r.score);
  }
  const lexRank0 = new Map<string, number>();
  for (const r of bm25Ranked) {
    if (!Number.isInteger(r.rank) || r.rank < 1) {
      throw new Error(`computeRrfRanking expects 1-based integer ranks (bm25 doc ${r.doc_id} has rank ${r.rank})`);
    }
    if (r.score > 0) lexRank0.set(r.doc_id, r.rank - 1);
  }

  const fused = vectorRanked.map(r => {
    const vr0 = vecRank0.get(r.doc_id)!;
    const lr0 = lexRank0.get(r.doc_id);
    const score = 1 / (k + vr0) + (lr0 !== undefined ? 1 / (k + lr0) : 0);
    return { doc_id: r.doc_id, score };
  });

  fused.sort(
    (a, b) =>
      b.score - a.score ||
      (vecScore.get(b.doc_id) ?? 0) - (vecScore.get(a.doc_id) ?? 0) ||
      a.doc_id.localeCompare(b.doc_id),
  );
  return fused.map((item, idx) => ({ ...item, rank: idx + 1 }));
}

// ─── S9 Band Sweep (Decision Output #1) ──────────────────────────────

export interface PrecomputedS9Neighbors {
  docId: string;
  partnerId: string;
  sameEntitySorted: ReadonlyArray<{ id: string; sim: number }>;
  corpusSorted: ReadonlyArray<{ id: string; sim: number }>;
}

/**
 * Precomputes sorted same-entity and corpus-wide cosine neighbor lists ONCE per model
 * so sweeping all candidate S9 bands filters precomputed lists rather than recomputing
 * 100x114 vector cosines across every band (~78x less cosine work).
 */
export function precomputeS9Neighbors(
  corpusDocs: readonly CorpusDocument[],
  docVectors: ReadonlyMap<string, readonly number[]>,
  pairs: readonly NegationMinimalPair[],
): PrecomputedS9Neighbors[] {
  const docById = new Map(corpusDocs.map(d => [d.id, d]));
  const result: PrecomputedS9Neighbors[] = [];
  const sortDesc = (a: { id: string; sim: number }, b: { id: string; sim: number }) =>
    b.sim - a.sim || a.id.localeCompare(b.id);

  for (const p of pairs) {
    const directions: Array<[string, string]> = [
      [p.affirmative_doc_id, p.negated_doc_id],
      [p.negated_doc_id, p.affirmative_doc_id],
    ];
    for (const [docId, partnerId] of directions) {
      const doc = docById.get(docId)!;
      const vec = docVectors.get(docId)!;
      const sameEntity: Array<{ id: string; sim: number }> = [];
      const corpus: Array<{ id: string; sim: number }> = [];
      for (const cand of corpusDocs) {
        if (cand.id === docId) continue;
        const sim = cosineSimilarity(vec, docVectors.get(cand.id)!);
        const entry = { id: cand.id, sim };
        corpus.push(entry);
        if (cand.entity === doc.entity) {
          sameEntity.push(entry);
        }
      }
      sameEntity.sort(sortDesc);
      corpus.sort(sortDesc);
      result.push({
        docId,
        partnerId,
        sameEntitySorted: sameEntity,
        corpusSorted: corpus,
      });
    }
  }
  return result;
}

export function evaluateS9Band(params: {
  band: CosineBand;
  explicitSims: readonly number[];
  implicitSims: readonly number[];
  hardDistractorSims: readonly number[];
  allDistractorSims: readonly number[];
  corpusDocs: readonly CorpusDocument[];
  docVectors: ReadonlyMap<string, readonly number[]>;
  pairs: readonly NegationMinimalPair[];
  limitK?: number;
  precomputedNeighbors?: readonly PrecomputedS9Neighbors[];
}): S9BandEvaluation {
  const { band, explicitSims, implicitSims, hardDistractorSims, allDistractorSims, corpusDocs, docVectors, pairs } = params;
  const limitK = params.limitK ?? S9_CONFLICT_NEIGHBOURS_LIMIT;

  const explicitTp = explicitSims.filter(s => inCosineBand(s, band)).length;
  const implicitTp = implicitSims.filter(s => inCosineBand(s, band)).length;
  const contradictionTp = explicitTp + implicitTp;
  const contradictionTotal = explicitSims.length + implicitSims.length;

  const hardFp = hardDistractorSims.filter(s => inCosineBand(s, band)).length;
  const allFp = allDistractorSims.filter(s => inCosineBand(s, band)).length;

  const recall = contradictionTotal > 0 ? contradictionTp / contradictionTotal : 0;
  const pairwisePrecision = contradictionTp + hardFp > 0 ? contradictionTp / (contradictionTp + hardFp) : 0;
  const pairwiseF1 = pairwisePrecision + recall > 0 ? (2 * pairwisePrecision * recall) / (pairwisePrecision + recall) : 0;
  const pairwiseF2 = 4 * pairwisePrecision + recall > 0 ? (5 * pairwisePrecision * recall) / (4 * pairwisePrecision + recall) : 0;

  // Simulate pinned `proposals-store.ts:97-105`: take the nearest `LIMIT 5` same-entity
  // neighbors FIRST, then apply application-level cosine-band screening, while also reporting
  // the SQL-pushed-band backfilling variant and corpus-wide nearest-5 stress diagnostic.
  // Both selectors count ALL non-partner same-entity false positives surviving into S9's judge.
  const neighbors = params.precomputedNeighbors ?? precomputeS9Neighbors(corpusDocs, docVectors, pairs);
  const partnerTotal = neighbors.length;
  let sameEntityPartnerHits = 0;
  let sameEntityNonPartnerFp = 0;
  let sameEntitySqlBandHits = 0;
  let sameEntitySqlBandNonPartnerFp = 0;
  let corpusPartnerHits = 0;

  for (const item of neighbors) {
    // 1. Exact pinned proposals-store.ts:103-105: nearest LIMIT 5 same-entity neighbors, then band filter
    for (const c of item.sameEntitySorted.slice(0, limitK)) {
      if (!inCosineBand(c.sim, band)) continue;
      if (c.id === item.partnerId) sameEntityPartnerHits++;
      else sameEntityNonPartnerFp++;
    }

    // 2. Proposed SQL-pushed band variant: band filter BEFORE LIMIT 5 (allows backfilling past out-of-band neighbors)
    let seenSameEntityBand = 0;
    for (const c of item.sameEntitySorted) {
      if (!inCosineBand(c.sim, band)) continue;
      seenSameEntityBand++;
      if (c.id === item.partnerId) sameEntitySqlBandHits++;
      else sameEntitySqlBandNonPartnerFp++;
      if (seenSameEntityBand >= limitK) break;
    }

    // 3. Corpus-wide stress diagnostic: nearest LIMIT 5 across all 114 other docs, then band filter
    if (item.corpusSorted.slice(0, limitK).some(c => c.id === item.partnerId && inCosineBand(c.sim, band))) {
      corpusPartnerHits++;
    }
  }

  const limit5Recall = partnerTotal > 0 ? sameEntityPartnerHits / partnerTotal : 0;
  const limit5Precision =
    sameEntityPartnerHits + sameEntityNonPartnerFp > 0
      ? sameEntityPartnerHits / (sameEntityPartnerHits + sameEntityNonPartnerFp)
      : 0;
  const limit5F1 =
    limit5Precision + limit5Recall > 0 ? (2 * limit5Precision * limit5Recall) / (limit5Precision + limit5Recall) : 0;
  const limit5F2 =
    4 * limit5Precision + limit5Recall > 0
      ? (5 * limit5Precision * limit5Recall) / (4 * limit5Precision + limit5Recall)
      : 0;

  const sqlBandRecall = partnerTotal > 0 ? sameEntitySqlBandHits / partnerTotal : 0;
  const sqlBandPrecision =
    sameEntitySqlBandHits + sameEntitySqlBandNonPartnerFp > 0
      ? sameEntitySqlBandHits / (sameEntitySqlBandHits + sameEntitySqlBandNonPartnerFp)
      : 0;
  const sqlBandF1 =
    sqlBandPrecision + sqlBandRecall > 0 ? (2 * sqlBandPrecision * sqlBandRecall) / (sqlBandPrecision + sqlBandRecall) : 0;
  const sqlBandF2 =
    4 * sqlBandPrecision + sqlBandRecall > 0
      ? (5 * sqlBandPrecision * sqlBandRecall) / (4 * sqlBandPrecision + sqlBandRecall)
      : 0;

  return {
    band: { min: band.min, max: band.max },
    explicit_tp: explicitTp,
    explicit_total: explicitSims.length,
    explicit_recall: round6(explicitSims.length > 0 ? explicitTp / explicitSims.length : 0),
    implicit_tp: implicitTp,
    implicit_total: implicitSims.length,
    implicit_recall: round6(implicitSims.length > 0 ? implicitTp / implicitSims.length : 0),
    contradiction_tp: contradictionTp,
    contradiction_total: contradictionTotal,
    contradiction_recall: round6(recall),
    hard_distractor_fp: hardFp,
    hard_distractor_total: hardDistractorSims.length,
    hard_distractor_fpr: round6(hardDistractorSims.length > 0 ? hardFp / hardDistractorSims.length : 0),
    all_distractor_fp: allFp,
    all_distractor_total: allDistractorSims.length,
    all_distractor_fpr: round6(allDistractorSims.length > 0 ? allFp / allDistractorSims.length : 0),
    precision: round6(limit5Precision),
    f1: round6(limit5F1),
    f2: round6(limit5F2),
    pairwise_precision: round6(pairwisePrecision),
    pairwise_f1: round6(pairwiseF1),
    pairwise_f2: round6(pairwiseF2),
    s9_limit5_partner_hits: sameEntityPartnerHits,
    s9_limit5_partner_total: partnerTotal,
    s9_limit5_partner_recall: round6(limit5Recall),
    s9_limit5_non_partner_fp: sameEntityNonPartnerFp,
    s9_limit5_precision: round6(limit5Precision),
    s9_limit5_f1: round6(limit5F1),
    s9_limit5_f2: round6(limit5F2),
    s9_limit5_sql_band_partner_hits: sameEntitySqlBandHits,
    s9_limit5_sql_band_partner_total: partnerTotal,
    s9_limit5_sql_band_partner_recall: round6(sqlBandRecall),
    s9_limit5_sql_band_non_partner_fp: sameEntitySqlBandNonPartnerFp,
    s9_limit5_sql_band_precision: round6(sqlBandPrecision),
    s9_limit5_sql_band_f1: round6(sqlBandF1),
    s9_limit5_sql_band_f2: round6(sqlBandF2),
    s9_limit5_corpus_partner_hits: corpusPartnerHits,
    s9_limit5_corpus_partner_total: partnerTotal,
    s9_limit5_corpus_partner_recall: round6(partnerTotal > 0 ? corpusPartnerHits / partnerTotal : 0),
  };
}

function compareBandMetric(
  a: S9BandEvaluation,
  b: S9BandEvaluation,
  primary: 's9_limit5_f1' | 's9_limit5_f2' | 's9_limit5_sql_band_f2',
): number {
  const scoreA = a[primary];
  const scoreB = b[primary];
  if (Math.abs(scoreB - scoreA) > 1e-9) return scoreB - scoreA;
  const recallKey =
    primary === 's9_limit5_sql_band_f2' ? 's9_limit5_sql_band_partner_recall' : 's9_limit5_partner_recall';
  if (Math.abs(b[recallKey] - a[recallKey]) > 1e-9) return b[recallKey] - a[recallKey];
  if (Math.abs(b.contradiction_recall - a.contradiction_recall) > 1e-9) return b.contradiction_recall - a.contradiction_recall;
  if ((a.band.max === null) !== (b.band.max === null)) return a.band.max === null ? -1 : 1;
  if (Math.abs(b.band.min - a.band.min) > 1e-9) return b.band.min - a.band.min;
  return (b.band.max ?? Infinity) - (a.band.max ?? Infinity);
}

/** Sweep candidate `{ min, max }` cosine bands for S9 conflict candidate selection. */
export function sweepS9Bands(params: {
  explicitSims: readonly number[];
  implicitSims: readonly number[];
  hardDistractorSims: readonly number[];
  allDistractorSims: readonly number[];
  corpusDocs: readonly CorpusDocument[];
  docVectors: ReadonlyMap<string, readonly number[]>;
  pairs: readonly NegationMinimalPair[];
  minGrid?: readonly number[];
  maxGrid?: readonly (number | null)[];
  limitK?: number;
}): S9BandCalibrationReport {
  const minGrid = params.minGrid ?? DEFAULT_BAND_MIN_GRID;
  const maxGrid = params.maxGrid ?? DEFAULT_BAND_MAX_GRID;
  const limitK = params.limitK ?? S9_CONFLICT_NEIGHBOURS_LIMIT;

  const precomputedNeighbors = precomputeS9Neighbors(params.corpusDocs, params.docVectors, params.pairs);
  const evalOne = (band: CosineBand) => evaluateS9Band({ ...params, band, limitK, precomputedNeighbors });
  const shipped_default = evalOne(SHIPPED_S9_BAND);
  const doobidoo_proposed = evalOne(DOOBIDOO_PROPOSED_BAND);

  const grid: S9BandEvaluation[] = [];
  for (const min of minGrid) {
    for (const max of maxGrid) {
      if (max !== null && max <= min + 1e-9) continue;
      grid.push(evalOne({ min, max }));
    }
  }
  if (grid.length === 0) throw new Error('S9 band sweep produced an empty candidate grid');

  const byF1 = [...grid].sort((a, b) => compareBandMetric(a, b, 's9_limit5_f1'));
  const byF2 = [...grid].sort((a, b) => compareBandMetric(a, b, 's9_limit5_f2'));
  const bySqlBandF2 = [...grid].sort((a, b) => compareBandMetric(a, b, 's9_limit5_sql_band_f2'));

  const highRecallPool = grid.filter(g => g.s9_limit5_partner_recall >= 0.90);
  const highRecallSorted = (highRecallPool.length > 0 ? highRecallPool : grid).slice().sort((a, b) => {
    if (highRecallPool.length === 0 && Math.abs(b.s9_limit5_partner_recall - a.s9_limit5_partner_recall) > 1e-9) {
      return b.s9_limit5_partner_recall - a.s9_limit5_partner_recall;
    }
    if (Math.abs(b.s9_limit5_precision - a.s9_limit5_precision) > 1e-9) return b.s9_limit5_precision - a.s9_limit5_precision;
    return compareBandMetric(a, b, 's9_limit5_f2');
  });

  return {
    limit_k: limitK,
    grid_size: grid.length,
    shipped_default,
    doobidoo_proposed,
    recommended_f1: byF1[0]!,
    recommended_f2: byF2[0]!,
    recommended_sql_band_f2: bySqlBandF2[0]!,
    recommended_high_recall: highRecallSorted[0]!,
    top_bands: byF2.slice(0, 10),
  };
}

// ─── Pre-Rerank Candidate-Pool Coverage (Invariant #1) ───────────────

function computePoolCoverageSlice(
  queries: readonly PairwiseQuery[],
  rankings: ReadonlyMap<string, readonly RankedDoc[]>,
  poolK: number,
): PoolCoverageSlice {
  let targetInPool = 0;
  let foilInPool = 0;
  let bothInPool = 0;
  for (const q of queries) {
    const ranked = rankings.get(q.id);
    if (!ranked) throw new Error(`missing pre-rerank ranking for query ${q.id}`);
    const topIds = new Set(ranked.slice(0, poolK).map(r => r.doc_id));
    const hasTarget = topIds.has(q.target_doc_id);
    const hasFoil = topIds.has(q.foil_doc_id);
    if (hasTarget) targetInPool++;
    if (hasFoil) foilInPool++;
    if (hasTarget && hasFoil) bothInPool++;
  }
  const total = queries.length;
  return {
    total,
    target_in_pool: targetInPool,
    foil_in_pool: foilInPool,
    both_in_pool: bothInPool,
    target_rate: round6(total > 0 ? targetInPool / total : 0),
    foil_rate: round6(total > 0 ? foilInPool / total : 0),
    both_rate: round6(total > 0 ? bothInPool / total : 0),
  };
}

/**
 * Measure candidate-pool coverage strictly BEFORE any reranker executes (Invariant #1).
 * Frozen before reranking begins so post-rerank ranks can never contaminate pool coverage.
 */
export function computePreRerankCoverage(
  queries: readonly PairwiseQuery[],
  rrfRankings: ReadonlyMap<string, readonly RankedDoc[]>,
  cosineRankings: ReadonlyMap<string, readonly RankedDoc[]>,
  poolK: number,
): PreRerankPoolCoverage {
  const explicitQs = queries.filter(q => q.pair_kind === 'explicit_negation');
  const implicitQs = queries.filter(q => q.pair_kind === 'implicit_contradiction');
  return {
    measured_stage: 'pre_rerank',
    pool_k: poolK,
    rrf_pool: {
      ...computePoolCoverageSlice(queries, rrfRankings, poolK),
      by_kind: {
        explicit_negation: computePoolCoverageSlice(explicitQs, rrfRankings, poolK),
        implicit_contradiction: computePoolCoverageSlice(implicitQs, rrfRankings, poolK),
      },
    },
    raw_cosine_pool: {
      ...computePoolCoverageSlice(queries, cosineRankings, poolK),
      by_kind: {
        explicit_negation: computePoolCoverageSlice(explicitQs, cosineRankings, poolK),
        implicit_contradiction: computePoolCoverageSlice(implicitQs, cosineRankings, poolK),
      },
    },
  };
}

// ─── Fail-Closed Strict Reranker Wrapper (Invariant #2) ──────────────

/**
 * Invoke a reranker and validate its response fail-closed.
 * Throws `RerankerFailOpenAbortError` (`RERANKER_FAIL_OPEN_ABORT`) on ANY
 * fallback, pass-through, skip, exception, empty result set, malformed item,
 * out-of-range/duplicate index, or incomplete pool coverage.
 */
export async function runStrictRerank(
  queryId: string,
  query: string,
  documents: readonly string[],
  reranker: Reranker,
): Promise<Map<number, number>> {
  if (documents.length === 0) {
    throw new RerankerFailOpenAbortError('empty_result_set', queryId, 'cannot rerank an empty candidate pool');
  }
  let raw: RerankerCallResult;
  try {
    raw = await reranker.rerank(query, documents);
  } catch (err) {
    if (isGovernanceRefusalError(err)) throw err;
    if (err instanceof RerankerFailOpenAbortError) {
      if (err.queryId === queryId) throw err;
      throw new RerankerFailOpenAbortError(err.reason, queryId, err.detail);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new RerankerFailOpenAbortError('provider_exception', queryId, msg);
  }

  if (!raw || typeof raw !== 'object') {
    throw new RerankerFailOpenAbortError('malformed_shape', queryId, 'reranker returned non-object response');
  }
  const hasFallbackReason = typeof raw.fallbackReason === 'string' && raw.fallbackReason.trim().length > 0;
  if (raw.fallback || raw.degraded || raw.passThrough || raw.skipped || hasFallbackReason) {
    const flags = [
      raw.fallback && 'fallback',
      raw.degraded && 'degraded',
      raw.passThrough && 'passThrough',
      raw.skipped && 'skipped',
      hasFallbackReason && !raw.fallback && 'fallbackReason',
    ].filter(Boolean).join(',');
    const safeReason = hasFallbackReason ? (sanitizeErrorCodeToken(raw.fallbackReason) ?? '[redacted]') : null;
    throw new RerankerFailOpenAbortError(
      'fallback_signaled',
      queryId,
      `reranker signaled fail-open degradation (${flags}${safeReason ? `: ${safeReason}` : ''})`,
    );
  }
  if (!Array.isArray(raw.results)) {
    throw new RerankerFailOpenAbortError('malformed_shape', queryId, 'reranker response missing results array');
  }
  if (raw.results.length === 0) {
    throw new RerankerFailOpenAbortError(
      'empty_result_set',
      queryId,
      `reranker returned 0 scores for ${documents.length} candidate documents`,
    );
  }

  const scoreByIndex = new Map<number, number>();
  for (let i = 0; i < raw.results.length; i++) {
    const item = raw.results[i] as Partial<RerankScoredItem> | null | undefined;
    if (!item || typeof item !== 'object') {
      throw new RerankerFailOpenAbortError('malformed_shape', queryId, `results[${i}] is not an object`);
    }
    const { index, relevance_score } = item;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= documents.length) {
      throw new RerankerFailOpenAbortError(
        'malformed_shape',
        queryId,
        `results[${i}].index (${String(index)}) out of bounds [0, ${documents.length - 1}]`,
      );
    }
    if (scoreByIndex.has(index)) {
      throw new RerankerFailOpenAbortError('malformed_shape', queryId, `duplicate rerank index ${index}`);
    }
    if (typeof relevance_score !== 'number' || !Number.isFinite(relevance_score)) {
      throw new RerankerFailOpenAbortError(
        'malformed_shape',
        queryId,
        `results[${i}].relevance_score (${String(relevance_score)}) is not finite`,
      );
    }
    scoreByIndex.set(index, relevance_score);
  }

  if (scoreByIndex.size !== documents.length) {
    throw new RerankerFailOpenAbortError(
      'incomplete_coverage',
      queryId,
      `reranker scored ${scoreByIndex.size}/${documents.length} candidates; partial pass-through is disallowed`,
    );
  }

  return scoreByIndex;
}

// ─── Keyless Deterministic Embedder & Mock Reranker ──────────────────

const NEGATION_CUES = new Set([
  'not', 'no', 'never', 'without', 'cannot', "can't", "won't", "don't", "doesn't", "didn't",
  "isn't", "aren't", "wasn't", "weren't", 'neither', 'nor', 'none', 'prohibits', 'prohibit',
  'forbids', 'forbid', 'disallows', 'disallow', 'disables', 'disable', 'disabled', 'blocks',
  'block', 'excludes', 'exclude', 'excluded', 'omits', 'omit', 'refuses', 'refuse', 'avoid',
]);

function featureHashIndex(seed: string, feature: string, dims: number): { idx: number; sign: number } {
  const digest = createHash('sha256').update(`${seed}\u0000${feature}`).digest();
  const idx = digest.readUInt32LE(0) % dims;
  const sign = (digest[4]! & 1) === 0 ? 1 : -1;
  return { idx, sign };
}

/**
 * Deterministic offline embedder for `--keyless` CI verification.
 * Makes zero network calls and uses zero API keys.
 * Down-weights explicit negation markers (matching dense embeddings' empirical
 * tendency to place direct negations in a high cosine band while lexical-shift
 * contradictions sit lower and distractors sit lower still).
 */
export function createKeylessEmbedder(spec: EmbeddingModelSpec): Embedder {
  const seed = `keyless-embed:${spec.id}`;
  const negationWeight = spec.provider === 'voyage' ? 0.22 : 0.28;
  const bigramWeight = spec.provider === 'voyage' ? 0.45 : 0.38;

  const vectorize = (text: string): number[] => {
    const dims = spec.dimensions;
    const vec = new Float64Array(dims);
    const tokens = tokenizeForBm25(text);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      const w = NEGATION_CUES.has(tok) ? negationWeight : 1.0;
      const { idx, sign } = featureHashIndex(seed, `u:${tok}`, dims);
      vec[idx] = (vec[idx] ?? 0) + sign * w;
      if (i + 1 < tokens.length) {
        const next = tokens[i + 1]!;
        const bw = NEGATION_CUES.has(tok) || NEGATION_CUES.has(next) ? negationWeight * 0.5 : bigramWeight;
        const bHash = featureHashIndex(seed, `b:${tok}_${next}`, dims);
        vec[bHash.idx] = (vec[bHash.idx] ?? 0) + bHash.sign * bw;
      }
    }
    let normSq = 0;
    for (let i = 0; i < dims; i++) normSq += vec[i]! * vec[i]!;
    const norm = Math.sqrt(normSq) || 1;
    const out = new Array<number>(dims);
    for (let i = 0; i < dims; i++) out[i] = vec[i]! / norm;
    return out;
  };

  return {
    spec,
    mode: 'keyless',
    async embed(texts: readonly string[]): Promise<number[][]> {
      return texts.map(vectorize);
    },
  };
}

function hasNegationCue(text: string): boolean {
  const tokens = tokenizeForBm25(text);
  return tokens.some(t => NEGATION_CUES.has(t));
}

/**
 * Deterministic offline mock reranker for `--keyless` CI verification.
 * Scores lexical overlap + explicit polarity agreement, with an optional
 * `simulateFallback` hook to test the fail-closed abort invariant end-to-end.
 */
export function createKeylessMockReranker(options: {
  model?: string;
  simulateFallback?: RerankerFallbackReason;
} = {}): Reranker {
  const model = options.model ?? DEFAULT_RERANKER_MODEL;
  return {
    model,
    mode: 'keyless',
    async rerank(query: string, documents: readonly string[]): Promise<RerankerCallResult> {
      if (options.simulateFallback) {
        const reason = options.simulateFallback;
        if (reason === 'empty_result_set') return { model, results: [] };
        if (reason === 'fallback_signaled') {
          return {
            model,
            results: documents.map((_, index) => ({ index, relevance_score: 0.5 })),
            fallback: true,
            fallbackReason: 'simulated fail-open pass-through',
          };
        }
        if (reason === 'incomplete_coverage') {
          return {
            model,
            results: documents.slice(0, Math.max(1, documents.length - 1)).map((_, index) => ({ index, relevance_score: 0.5 })),
          };
        }
        if (reason === 'malformed_shape') {
          return {
            model,
            results: [{ index: -1, relevance_score: Number.NaN }],
          };
        }
        throw new RerankerFailOpenAbortError(reason, 'simulated', `simulated reranker failure (${reason})`);
      }

      const qTokens = tokenizeForBm25(query);
      const qContent = new Set(qTokens.filter(t => !NEGATION_CUES.has(t)));
      const qNegated = hasNegationCue(query);

      const results: RerankScoredItem[] = documents.map((doc, index) => {
        const dTokens = tokenizeForBm25(doc);
        const dContent = new Set(dTokens.filter(t => !NEGATION_CUES.has(t)));
        const dNegated = hasNegationCue(doc);
        let overlap = 0;
        for (const t of qContent) if (dContent.has(t)) overlap++;
        const jaccard = qContent.size + dContent.size - overlap > 0
          ? overlap / (qContent.size + dContent.size - overlap)
          : 0;
        const polarityBonus = qNegated === dNegated ? 0.25 : -0.25;
        const score = Math.max(0, Math.min(1, 0.5 + 0.5 * jaccard + polarityBonus));
        return { index, relevance_score: round6(score) };
      });
      results.sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index);
      return { model, results };
    },
  };
}

// ─── Live HTTP Embedder & Voyage Reranker Clients ────────────────────

export function createLiveEmbedder(
  spec: EmbeddingModelSpec,
  options: {
    env?: Record<string, string | undefined>;
    baseUrl?: string;
    batchSize?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Embedder {
  const env = options.env ?? process.env;
  const apiKey = env[spec.envKey]?.trim();
  if (!apiKey) {
    throw new Error(`${spec.id} live embedding requires ${spec.envKey} to be set`);
  }
  const baseUrlEnv = spec.provider === 'voyage' ? env.VOYAGE_BASE_URL : env.OPENAI_BASE_URL;
  const rawBaseUrl = options.baseUrl ?? baseUrlEnv ?? spec.defaultBaseUrl;
  assertSecureProviderBaseUrl(rawBaseUrl, `${spec.id} embedding base URL`);
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const batchSize = options.batchSize ?? 64;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const customFetch = options.fetchImpl;

  return {
    spec,
    mode: 'live',
    async embed(texts: readonly string[], inputType: 'document' | 'query'): Promise<number[][]> {
      const out: number[][] = [];
      for (let offset = 0; offset < texts.length; offset += batchSize) {
        const batch = texts.slice(offset, offset + batchSize);
        const payload: Record<string, unknown> =
          spec.provider === 'voyage'
            ? { model: spec.model, input: batch, output_dimension: spec.dimensions, input_type: inputType }
            : { model: spec.model, input: batch, dimensions: spec.dimensions };

        // Resolve globalThis.fetch at call time when no custom fetch is injected so programmatic
        // callers constructing clients before startPaidRun stay metered behind the paid guard.
        const fetchFn = customFetch ?? globalThis.fetch;
        const resp = await fetchFn(`${baseUrl}/embeddings`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!resp.ok) {
          const safeMeta = await summarizeHttpErrorSafely(resp);
          throw new Error(`${spec.id} embeddings ${safeMeta}`);
        }
        const json = (await resp.json()) as {
          model?: unknown;
          data?: Array<{ index?: unknown; embedding?: unknown }>;
        };
        if (json?.model !== undefined) {
          if (typeof json.model !== 'string' || json.model.trim().length === 0) {
            throw new Error(`${spec.id} embeddings returned invalid model field: ${JSON.stringify(json.model)}`);
          }
          const returnedModel = json.model.trim();
          const prefixed = `${spec.provider}:${spec.model}`;
          if (returnedModel !== spec.model && returnedModel !== prefixed) {
            throw new Error(
              `${spec.id} embeddings model mismatch: requested "${spec.model}", got "${returnedModel}"`,
            );
          }
        }
        const dataItems: Array<{ index?: unknown; embedding?: unknown }> | undefined = json?.data;
        if (!Array.isArray(dataItems) || dataItems.length !== batch.length) {
          throw new Error(
            `${spec.id} embeddings returned ${Array.isArray(dataItems) ? dataItems.length : 'non-array'} vectors for batch of ${batch.length}`,
          );
        }
        const ordered = new Array<number[] | undefined>(batch.length);
        for (let i = 0; i < dataItems.length; i++) {
          const item: { index?: unknown; embedding?: unknown } = dataItems[i]!;
          if (
            !item ||
            typeof item !== 'object' ||
            typeof item.index !== 'number' ||
            !Number.isInteger(item.index)
          ) {
            throw new Error(`${spec.id} embeddings returned non-integer or missing index ${JSON.stringify(item?.index)}`);
          }
          const idx = item.index;
          if (idx < 0 || idx >= batch.length || ordered[idx] !== undefined) {
            throw new Error(`${spec.id} embeddings returned invalid or duplicate index ${String(item.index)}`);
          }
          if (!Array.isArray(item.embedding) || item.embedding.length !== spec.dimensions) {
            throw new Error(
              `${spec.id} embeddings vector at index ${idx} has length ${Array.isArray(item.embedding) ? item.embedding.length : 'non-array'} (expected ${spec.dimensions})`,
            );
          }
          const vec = item.embedding as number[];
          let normSq = 0;
          for (let j = 0; j < vec.length; j++) {
            const v = vec[j];
            if (typeof v !== 'number' || !Number.isFinite(v)) {
              throw new Error(`${spec.id} embeddings vector at index ${idx}[${j}] is non-finite`);
            }
            normSq += v * v;
          }
          if (normSq === 0) {
            throw new Error(`${spec.id} embeddings vector at index ${idx} is an all-zero vector`);
          }
          ordered[idx] = vec;
        }
        for (let i = 0; i < batch.length; i++) {
          if (ordered[i] === undefined) {
            throw new Error(`${spec.id} embeddings missing vector for index ${i}`);
          }
          out.push(ordered[i]!);
        }
      }
      return out;
    },
  };
}

export function createLiveVoyageReranker(options: {
  model?: string;
  env?: Record<string, string | undefined>;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
} = {}): Reranker {
  const fullModel = options.model ?? DEFAULT_RERANKER_MODEL;
  if (!ALLOWED_RERANKER_MODELS.has(fullModel)) {
    throw new Error(`unsupported reranker model "${fullModel}" (allowed: ${[...ALLOWED_RERANKER_MODELS].join(', ')})`);
  }
  const bareModel = fullModel.replace(/^voyage:/, '');
  const env = options.env ?? process.env;
  const apiKey = env.VOYAGE_API_KEY?.trim();
  const rawBaseUrl = options.baseUrl ?? env.VOYAGE_BASE_URL ?? 'https://api.voyageai.com/v1';
  assertSecureProviderBaseUrl(rawBaseUrl, `${fullModel} reranker base URL`);
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 30_000;
  const customFetch = options.fetchImpl;

  return {
    model: fullModel,
    mode: 'live',
    async rerank(query: string, documents: readonly string[]): Promise<RerankerCallResult> {
      if (!apiKey) {
        throw new RerankerFailOpenAbortError('missing_api_key', 'preflight', `${fullModel} requires VOYAGE_API_KEY`);
      }
      let resp: Response;
      try {
        const fetchFn = customFetch ?? globalThis.fetch;
        resp = await fetchFn(`${baseUrl}/rerank`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({ model: bareModel, query, documents }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (isGovernanceRefusalError(err)) throw err;
        const isTimeout =
          err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError' || /timed? ?out/i.test(err.message));
        throw new RerankerFailOpenAbortError(
          isTimeout ? 'timeout' : 'network_error',
          'http',
          err instanceof Error ? err.message : String(err),
        );
      }

      if (!resp.ok) {
        const safeMeta = await summarizeHttpErrorSafely(resp);
        throw new RerankerFailOpenAbortError(
          'http_error',
          'http',
          `${fullModel} ${safeMeta}`,
        );
      }

      let json: unknown;
      try {
        json = await resp.json();
      } catch (err) {
        throw new RerankerFailOpenAbortError(
          'malformed_shape',
          'http',
          `reranker response was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (!json || typeof json !== 'object' || Array.isArray(json)) {
        throw new RerankerFailOpenAbortError('malformed_shape', 'http', 'reranker response must be a JSON object');
      }

      const parsed = json as {
        model?: unknown;
        data?: unknown;
        results?: unknown;
        fallback?: unknown;
        degraded?: unknown;
        passThrough?: unknown;
        pass_through?: unknown;
        skipped?: unknown;
        fallbackReason?: unknown;
        fallback_reason?: unknown;
      };

      const fallbackFlag = parsed.fallback === true;
      const degradedFlag = parsed.degraded === true;
      const passThroughFlag = parsed.passThrough === true || parsed.pass_through === true;
      const skippedFlag = parsed.skipped === true;
      const fallbackReason =
        typeof parsed.fallbackReason === 'string'
          ? parsed.fallbackReason
          : typeof parsed.fallback_reason === 'string'
            ? parsed.fallback_reason
            : undefined;

      const hasFallbackReason = fallbackReason !== undefined && fallbackReason.trim().length > 0;
      const safeFallbackReason = hasFallbackReason ? (sanitizeErrorCodeToken(fallbackReason) ?? '[redacted]') : undefined;
      // Preserve upstream fail-open metadata (with scrubbed fallbackReason) so runStrictRerank always rejects it safely.
      if (fallbackFlag || degradedFlag || passThroughFlag || skippedFlag || hasFallbackReason) {
        return {
          model: typeof parsed.model === 'string' ? parsed.model : fullModel,
          results: Array.isArray(parsed.data)
            ? (parsed.data as RerankScoredItem[])
            : Array.isArray(parsed.results)
              ? (parsed.results as RerankScoredItem[])
              : [],
          fallback: fallbackFlag || hasFallbackReason,
          degraded: degradedFlag,
          passThrough: passThroughFlag,
          skipped: skippedFlag,
          ...(safeFallbackReason ? { fallbackReason: safeFallbackReason } : {}),
        };
      }

      // Verify upstream model identity whenever the provider reports one.
      if (parsed.model !== undefined) {
        if (typeof parsed.model !== 'string' || parsed.model.trim().length === 0) {
          throw new RerankerFailOpenAbortError(
            'malformed_shape',
            'http',
            `reranker returned invalid model field: ${JSON.stringify(parsed.model)}`,
          );
        }
        const returnedModel = parsed.model.trim();
        if (
          returnedModel !== bareModel &&
          returnedModel !== fullModel &&
          `voyage:${returnedModel}` !== fullModel
        ) {
          throw new RerankerFailOpenAbortError(
            'malformed_shape',
            'http',
            `reranker model mismatch: requested "${bareModel}", got "${returnedModel}"`,
          );
        }
      }

      const items = Array.isArray(parsed.data)
        ? parsed.data
        : Array.isArray(parsed.results)
          ? parsed.results
          : null;
      if (!items) {
        throw new RerankerFailOpenAbortError('malformed_shape', 'http', 'reranker response missing data/results array');
      }
      return {
        model: typeof parsed.model === 'string' ? parsed.model.trim() : fullModel,
        results: items as RerankScoredItem[],
      };
    },
  };
}

// ─── Pairwise Accuracy & Paired Contrast Computation ─────────────────

function summarizeAccuracySlice(rows: readonly (0 | 1)[]): AccuracySlice {
  const total = rows.length;
  const correct = rows.reduce<number>((sum, x) => sum + x, 0);
  return {
    correct,
    total,
    accuracy: round6(total > 0 ? correct / total : 0),
    wilson_ci95: wilsonInterval(correct, total),
  };
}

function summarizeArm(
  decisions: readonly PairwiseDecisionRecord[],
  pick: (d: PairwiseDecisionRecord) => 0 | 1,
  pickTie: (d: PairwiseDecisionRecord) => boolean,
): ArmRankingSummary {
  const explicit = decisions.filter(d => d.pair_kind === 'explicit_negation');
  const implicit = decisions.filter(d => d.pair_kind === 'implicit_contradiction');
  const affirmative = decisions.filter(d => d.polarity === 'affirmative');
  const negated = decisions.filter(d => d.polarity === 'negated');
  const bothInPool = decisions.filter(d => d.pre_rerank_rrf_both_in_pool);

  return {
    overall: summarizeAccuracySlice(decisions.map(pick)),
    ties: decisions.filter(pickTie).length,
    by_kind: {
      explicit_negation: summarizeAccuracySlice(explicit.map(pick)),
      implicit_contradiction: summarizeAccuracySlice(implicit.map(pick)),
    },
    by_polarity: {
      affirmative: summarizeAccuracySlice(affirmative.map(pick)),
      negated: summarizeAccuracySlice(negated.map(pick)),
    },
    conditional_both_in_pool: summarizeAccuracySlice(bothInPool.map(pick)),
  };
}

export function computePairedContrast(
  decisions: readonly PairwiseDecisionRecord[],
  pickA: (d: PairwiseDecisionRecord) => 0 | 1,
  pickB: (d: PairwiseDecisionRecord) => 0 | 1,
  opts: { seed: number; draws: number },
): PairedContrastSummary {
  const pairs: PairedItem[] = decisions.map(d => ({
    id: d.query_id,
    cluster: d.pair_id,
    a: pickA(d),
    b: pickB(d),
  }));
  const deltaRes = clusteredPairedDelta(pairs, { seed: opts.seed, draws: opts.draws });
  const mcnemar = exactMcNemar(pairs);
  return {
    n_decisions: deltaRes.n_pairs,
    n_clusters: deltaRes.n_clusters,
    mean_a: round6(deltaRes.mean_a),
    mean_b: round6(deltaRes.mean_b),
    delta: round6(deltaRes.delta),
    ci95: deltaRes.ci95 ? [round6(deltaRes.ci95[0]), round6(deltaRes.ci95[1])] : null,
    p_sign_flip: round6(deltaRes.p_two_sided),
    mcnemar: {
      ...mcnemar,
      p_two_sided: round6(mcnemar.p_two_sided),
    },
  };
}

function computeStratifiedContrast(
  decisions: readonly PairwiseDecisionRecord[],
  pickA: (d: PairwiseDecisionRecord) => 0 | 1,
  pickB: (d: PairwiseDecisionRecord) => 0 | 1,
  opts: { seed: number; draws: number },
): StratifiedContrast {
  return {
    overall: computePairedContrast(decisions, pickA, pickB, opts),
    by_kind: {
      explicit_negation: computePairedContrast(
        decisions.filter(d => d.pair_kind === 'explicit_negation'),
        pickA,
        pickB,
        { seed: opts.seed + 1, draws: opts.draws },
      ),
      implicit_contradiction: computePairedContrast(
        decisions.filter(d => d.pair_kind === 'implicit_contradiction'),
        pickA,
        pickB,
        { seed: opts.seed + 2, draws: opts.draws },
      ),
    },
  };
}

// ─── Per-Model Checkpoint Persistence (Multi-Model Paid Runs) ────────

export const EMBEDDINGS_CHECKPOINT_SCHEMA_VERSION = 'negation-pairs-embeddings-checkpoint/v1' as const;
export const MODEL_REPORT_CHECKPOINT_SCHEMA_VERSION = 'negation-pairs-model-checkpoint/v1' as const;

export interface EmbeddingsCheckpoint {
  schema_version: typeof EMBEDDINGS_CHECKPOINT_SCHEMA_VERSION;
  saved_at: string;
  benchmark_version: string;
  gbrain_pin: string;
  source_run_id?: string;
  dataset_sha256: string;
  embedding_model: EmbeddingModelId;
  embedding_dimensions: number;
  embedder_mode: 'keyless' | 'live';
  provider_origin?: string;
  provenance_blockers?: string[];
  doc_ids: string[];
  query_ids: string[];
  doc_embeddings: number[][];
  query_embeddings: number[][];
}

export interface ModelReportCheckpoint {
  schema_version: typeof MODEL_REPORT_CHECKPOINT_SCHEMA_VERSION;
  saved_at: string;
  benchmark_version: string;
  gbrain_pin: string;
  source_run_id?: string;
  mode: 'keyless' | 'paid';
  dataset_sha256: string;
  embedding_model: EmbeddingModelId;
  embedding_dimensions: number;
  embedder_mode: 'keyless' | 'live';
  reranker_model: string;
  reranker_mode: 'keyless' | 'live';
  pool_k: number;
  bootstrap_seed: number;
  bootstrap_draws: number;
  embed_provider_origin?: string;
  rerank_provider_origin?: string;
  provider_origins?: Record<string, string>;
  provenance_blockers?: string[];
  model_report: ModelEvaluationReport;
}

export function checkpointModelSlug(modelId: EmbeddingModelId): string {
  return modelId.replace(/[^A-Za-z0-9._-]+/g, '_');
}

function writeAtomicCheckpoint(dir: string, filename: string, payload: unknown): string {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, filename);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(payload) + '\n', 'utf8');
  renameSync(tmp, target);
  return target;
}

function validateEmbeddingMatrix(
  matrix: unknown,
  expectedRows: number,
  expectedDims: number,
  label: string,
): number[][] {
  if (!Array.isArray(matrix) || matrix.length !== expectedRows) {
    throw new Error(`${label} has ${Array.isArray(matrix) ? matrix.length : 'non-array'} rows (expected ${expectedRows})`);
  }
  for (let i = 0; i < matrix.length; i++) {
    const row = matrix[i];
    if (!Array.isArray(row) || row.length !== expectedDims) {
      throw new Error(`${label}[${i}] has length ${Array.isArray(row) ? row.length : 'non-array'} (expected ${expectedDims})`);
    }
    let normSq = 0;
    for (let j = 0; j < row.length; j++) {
      const v = row[j];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new Error(`${label}[${i}][${j}] is non-finite`);
      }
      normSq += v * v;
    }
    if (normSq === 0) {
      throw new Error(`${label}[${i}] is an all-zero vector`);
    }
  }
  return matrix as number[][];
}

function loadEmbeddingsCheckpoint(params: {
  dir: string;
  dataset: NegationPairsDataset;
  spec: EmbeddingModelSpec;
  embedderMode: 'keyless' | 'live';
  benchmarkVersion: string;
  gbrainPin: string;
  docIds: readonly string[];
  queryIds: readonly string[];
}): EmbeddingsCheckpoint | null {
  const filePath = join(params.dir, `${checkpointModelSlug(params.spec.id)}.embeddings.json`);
  if (!existsSync(filePath)) return null;
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<EmbeddingsCheckpoint> | null;
  if (!parsed || typeof parsed !== 'object' || parsed.schema_version !== EMBEDDINGS_CHECKPOINT_SCHEMA_VERSION) {
    throw new Error(`invalid embeddings checkpoint schema at ${filePath}`);
  }
  if (parsed.benchmark_version !== params.benchmarkVersion) {
    throw new Error(`embeddings checkpoint benchmark_version mismatch at ${filePath} (expected ${params.benchmarkVersion}, got ${String(parsed.benchmark_version)})`);
  }
  if (parsed.gbrain_pin !== params.gbrainPin) {
    throw new Error(`embeddings checkpoint gbrain_pin mismatch at ${filePath} (expected ${params.gbrainPin}, got ${String(parsed.gbrain_pin)})`);
  }
  if (parsed.dataset_sha256 !== params.dataset.dataset_sha256) {
    throw new Error(`embeddings checkpoint dataset_sha256 mismatch at ${filePath}`);
  }
  if (parsed.embedding_model !== params.spec.id || parsed.embedding_dimensions !== params.spec.dimensions) {
    throw new Error(`embeddings checkpoint model/dimensions mismatch at ${filePath}`);
  }
  if (parsed.embedder_mode !== params.embedderMode) {
    throw new Error(`embeddings checkpoint mode mismatch at ${filePath} (expected ${params.embedderMode}, got ${String(parsed.embedder_mode)})`);
  }
  if (
    !Array.isArray(parsed.doc_ids) ||
    parsed.doc_ids.length !== params.docIds.length ||
    parsed.doc_ids.some((id, i) => id !== params.docIds[i])
  ) {
    throw new Error(`embeddings checkpoint doc_ids mismatch at ${filePath}`);
  }
  if (
    !Array.isArray(parsed.query_ids) ||
    parsed.query_ids.length !== params.queryIds.length ||
    parsed.query_ids.some((id, i) => id !== params.queryIds[i])
  ) {
    throw new Error(`embeddings checkpoint query_ids mismatch at ${filePath}`);
  }
  validateEmbeddingMatrix(parsed.doc_embeddings, params.docIds.length, params.spec.dimensions, `${filePath} doc_embeddings`);
  validateEmbeddingMatrix(parsed.query_embeddings, params.queryIds.length, params.spec.dimensions, `${filePath} query_embeddings`);
  return parsed as EmbeddingsCheckpoint;
}

function loadModelReportCheckpoint(params: {
  dir: string;
  mode: 'keyless' | 'paid';
  dataset: NegationPairsDataset;
  spec: EmbeddingModelSpec;
  embedderMode: 'keyless' | 'live';
  reranker: Reranker;
  poolK: number;
  bootstrapSeed: number;
  bootstrapDraws: number;
  benchmarkVersion: string;
  gbrainPin: string;
}): ModelReportCheckpoint | null {
  const filePath = join(params.dir, `${checkpointModelSlug(params.spec.id)}.model-report.json`);
  if (!existsSync(filePath)) return null;
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ModelReportCheckpoint> | null;
  if (!parsed || typeof parsed !== 'object' || parsed.schema_version !== MODEL_REPORT_CHECKPOINT_SCHEMA_VERSION) {
    throw new Error(`invalid model-report checkpoint schema at ${filePath}`);
  }
  if (parsed.benchmark_version !== params.benchmarkVersion) {
    throw new Error(`model-report checkpoint benchmark_version mismatch at ${filePath} (expected ${params.benchmarkVersion}, got ${String(parsed.benchmark_version)})`);
  }
  if (parsed.gbrain_pin !== params.gbrainPin) {
    throw new Error(`model-report checkpoint gbrain_pin mismatch at ${filePath} (expected ${params.gbrainPin}, got ${String(parsed.gbrain_pin)})`);
  }
  if (parsed.mode !== params.mode) {
    throw new Error(`model-report checkpoint mode mismatch at ${filePath} (expected ${params.mode}, got ${String(parsed.mode)})`);
  }
  if (parsed.dataset_sha256 !== params.dataset.dataset_sha256) {
    throw new Error(`model-report checkpoint dataset_sha256 mismatch at ${filePath}`);
  }
  if (parsed.embedding_model !== params.spec.id || parsed.embedding_dimensions !== params.spec.dimensions) {
    throw new Error(`model-report checkpoint model/dimensions mismatch at ${filePath}`);
  }
  if (parsed.embedder_mode !== params.embedderMode) {
    throw new Error(`model-report checkpoint embedder_mode mismatch at ${filePath}`);
  }
  if (parsed.reranker_model !== params.reranker.model || parsed.reranker_mode !== params.reranker.mode) {
    throw new Error(`model-report checkpoint reranker mismatch at ${filePath}`);
  }
  if (
    parsed.pool_k !== params.poolK ||
    parsed.bootstrap_seed !== params.bootstrapSeed ||
    parsed.bootstrap_draws !== params.bootstrapDraws
  ) {
    throw new Error(`model-report checkpoint hyperparameters mismatch at ${filePath}`);
  }
  const rep = parsed.model_report;
  if (
    !rep ||
    typeof rep !== 'object' ||
    rep.embedding_model !== params.spec.id ||
    rep.pre_rerank_coverage?.measured_stage !== 'pre_rerank' ||
    !Array.isArray(rep.decisions) ||
    rep.decisions.length !== params.dataset.counts.pairwise_decisions
  ) {
    throw new Error(`model-report checkpoint payload incomplete at ${filePath}`);
  }
  return parsed as ModelReportCheckpoint;
}

function checkOriginBlocker(origin: string | undefined, expectedProvider: 'voyage' | 'openai', label: string): string | null {
  if (!origin) return `missing_checkpoint_${label}_origin`;
  try {
    const parsed = new URL(origin);
    if (isLoopbackHostname(parsed.hostname)) return `loopback_checkpoint_${label}_origin`;
    if (paidProvider(parsed.hostname) !== expectedProvider) return `unmetered_checkpoint_${label}_origin`;
    return null;
  } catch {
    return `invalid_checkpoint_${label}_origin`;
  }
}

// ─── Core Model Evaluation Pipeline ──────────────────────────────────

export interface EmbeddingsProvenance {
  resumed: boolean;
  origin?: string;
  blockers: string[];
  sourceRunId?: string;
}

export async function evaluateNegationPairsModel(params: {
  dataset: NegationPairsDataset;
  embedder: Embedder;
  reranker: Reranker;
  poolK?: number;
  bootstrapSeed?: number;
  bootstrapDraws?: number;
  benchmarkVersion?: string;
  gbrainPin?: string;
  sourceRunId?: string;
  /** Directory to atomically persist this model's embeddings before reranking starts. */
  checkpointDir?: string;
  /** Optional directory to resume previously completed embeddings for this model. */
  resumeCheckpointsDir?: string;
  /** Recorded provider origin for embedding checkpoint provenance checks. */
  providerOrigin?: string;
  /** Optional callback fired if a resumed embeddings checkpoint carries non-publishable provenance. */
  onCheckpointBlocker?: (blocker: string) => void;
  /** Optional callback receiving the exact embeddings origin, blockers, and source run id used by this model. */
  onEmbeddingsProvenance?: (provenance: EmbeddingsProvenance) => void;
  /** Optional lifecycle hook fired strictly after pre-rerank coverage is computed and before any reranker call. */
  onPreRerankCoverage?: (coverage: PreRerankPoolCoverage) => void;
}): Promise<ModelEvaluationReport> {
  const { dataset, embedder, reranker } = params;
  const corpusDocs = extractCorpusDocuments(dataset);
  const queries = extractPairwiseQueries(dataset);
  const poolK = Math.min(params.poolK ?? DEFAULT_POOL_K, corpusDocs.length);
  const bootstrapSeed = params.bootstrapSeed ?? DEFAULT_BOOTSTRAP_SEED;
  const bootstrapDraws = params.bootstrapDraws ?? DEFAULT_BOOTSTRAP_DRAWS;
  const benchmarkVersion = params.benchmarkVersion ?? BENCHMARK_VERSION;
  const gbrainPin = params.gbrainPin ?? 'unknown';

  // 1. Embed all 115 corpus documents and 100 queries (or resume validated embeddings checkpoint)
  const docIds = corpusDocs.map(d => d.id);
  const queryIds = queries.map(q => q.id);
  let docEmbeddings: number[][];
  let queryEmbeddings: number[][];
  let effectiveEmbOrigin: string | undefined;
  let effectiveSourceRunId: string | undefined;
  const embProvenanceBlockers = new Set<string>();

  const existingEmb = params.resumeCheckpointsDir
    ? loadEmbeddingsCheckpoint({
        dir: params.resumeCheckpointsDir,
        dataset,
        spec: embedder.spec,
        embedderMode: embedder.mode,
        benchmarkVersion,
        gbrainPin,
        docIds,
        queryIds,
      })
    : null;

  if (existingEmb) {
    docEmbeddings = existingEmb.doc_embeddings;
    queryEmbeddings = existingEmb.query_embeddings;
    // Preserve exact resumed origin (including undefined when missing) — never overwrite with current origin.
    effectiveEmbOrigin = existingEmb.provider_origin;
    effectiveSourceRunId = existingEmb.source_run_id;
    for (const prior of existingEmb.provenance_blockers ?? []) {
      embProvenanceBlockers.add(prior);
    }
    if (embedder.mode === 'live') {
      const originBlocker = checkOriginBlocker(existingEmb.provider_origin, embedder.spec.provider, `${embedder.spec.provider}_embed`);
      if (originBlocker) embProvenanceBlockers.add(originBlocker);
    }
    for (const blocker of embProvenanceBlockers) {
      params.onCheckpointBlocker?.(blocker);
    }
  } else {
    docEmbeddings = await embedder.embed(corpusDocs.map(d => d.text), 'document');
    if (docEmbeddings.length !== corpusDocs.length) {
      throw new Error(`embedder returned ${docEmbeddings.length} doc vectors for ${corpusDocs.length} documents`);
    }
    queryEmbeddings = await embedder.embed(queries.map(q => q.query), 'query');
    if (queryEmbeddings.length !== queries.length) {
      throw new Error(`embedder returned ${queryEmbeddings.length} query vectors for ${queries.length} queries`);
    }
    // Validate non-zero finite vectors before checkpointing or scoring
    validateEmbeddingMatrix(docEmbeddings, corpusDocs.length, embedder.spec.dimensions, `${embedder.spec.id} doc_embeddings`);
    validateEmbeddingMatrix(queryEmbeddings, queries.length, embedder.spec.dimensions, `${embedder.spec.id} query_embeddings`);
    effectiveEmbOrigin = params.providerOrigin;
    effectiveSourceRunId = params.sourceRunId;
    if (embedder.mode === 'live') {
      const originBlocker = checkOriginBlocker(effectiveEmbOrigin, embedder.spec.provider, `${embedder.spec.provider}_embed`);
      if (originBlocker) embProvenanceBlockers.add(originBlocker);
    }
  }

  params.onEmbeddingsProvenance?.({
    resumed: existingEmb !== null,
    ...(effectiveEmbOrigin !== undefined ? { origin: effectiveEmbOrigin } : {}),
    blockers: [...embProvenanceBlockers],
    ...(effectiveSourceRunId !== undefined ? { sourceRunId: effectiveSourceRunId } : {}),
  });

  // Persist embeddings checkpoint atomically before any reranker call so a reranker/later-model
  // failure never discards completed embeddings.
  if (params.checkpointDir) {
    const embCheckpoint: EmbeddingsCheckpoint = {
      schema_version: EMBEDDINGS_CHECKPOINT_SCHEMA_VERSION,
      saved_at: new Date().toISOString(),
      benchmark_version: benchmarkVersion,
      gbrain_pin: gbrainPin,
      ...(effectiveSourceRunId ? { source_run_id: effectiveSourceRunId } : {}),
      dataset_sha256: dataset.dataset_sha256,
      embedding_model: embedder.spec.id,
      embedding_dimensions: embedder.spec.dimensions,
      embedder_mode: embedder.mode,
      ...(effectiveEmbOrigin !== undefined ? { provider_origin: effectiveEmbOrigin } : {}),
      ...(embProvenanceBlockers.size > 0 ? { provenance_blockers: [...embProvenanceBlockers] } : {}),
      doc_ids: docIds,
      query_ids: queryIds,
      doc_embeddings: docEmbeddings,
      query_embeddings: queryEmbeddings,
    };
    writeAtomicCheckpoint(params.checkpointDir, `${checkpointModelSlug(embedder.spec.id)}.embeddings.json`, embCheckpoint);
  }

  const docById = new Map(corpusDocs.map(d => [d.id, d]));
  const docVectors = new Map<string, readonly number[]>(corpusDocs.map((d, i) => [d.id, docEmbeddings[i]!]));
  const queryVectors = new Map<string, readonly number[]>(queries.map((q, i) => [q.id, queryEmbeddings[i]!]));

  // 2. Cosine similarity distributions & S9 band sweep
  const explicitSims: number[] = [];
  const implicitSims: number[] = [];
  for (const pair of dataset.pairs) {
    const sim = cosineSimilarity(docVectors.get(pair.affirmative_doc_id)!, docVectors.get(pair.negated_doc_id)!);
    if (pair.kind === 'explicit_negation') explicitSims.push(sim);
    else implicitSims.push(sim);
  }
  const allContradictionSims = [...explicitSims, ...implicitSims];

  const pairById = new Map(dataset.pairs.map(p => [p.id, p]));
  const hardDistractorSims: number[] = [];
  for (const dist of dataset.distractors) {
    const distVec = docVectors.get(dist.id)!;
    for (const pairId of dist.related_pair_ids) {
      const pair = pairById.get(pairId)!;
      hardDistractorSims.push(cosineSimilarity(docVectors.get(pair.affirmative_doc_id)!, distVec));
      hardDistractorSims.push(cosineSimilarity(docVectors.get(pair.negated_doc_id)!, distVec));
    }
  }
  const allDistractorSims: number[] = [];
  for (const pair of dataset.pairs) {
    const posVec = docVectors.get(pair.affirmative_doc_id)!;
    const negVec = docVectors.get(pair.negated_doc_id)!;
    for (const dist of dataset.distractors) {
      const distVec = docVectors.get(dist.id)!;
      allDistractorSims.push(cosineSimilarity(posVec, distVec));
      allDistractorSims.push(cosineSimilarity(negVec, distVec));
    }
  }

  const s9BandCalibration = sweepS9Bands({
    explicitSims,
    implicitSims,
    hardDistractorSims,
    allDistractorSims,
    corpusDocs,
    docVectors,
    pairs: dataset.pairs,
  });

  // 3. Pre-rerank rankings (raw cosine + BM25/vector RRF) across all 100 queries
  const cosineRankings = new Map<string, RankedDoc[]>();
  const cosineScoreLookup = new Map<string, Map<string, number>>();
  const rrfRankings = new Map<string, RankedDoc[]>();

  for (const q of queries) {
    const qVec = queryVectors.get(q.id)!;
    const scoreMap = new Map<string, number>();
    const vecRanked = corpusDocs
      .map(d => {
        const s = cosineSimilarity(qVec, docVectors.get(d.id)!);
        scoreMap.set(d.id, s);
        return { doc_id: d.id, score: s };
      })
      .sort((a, b) => b.score - a.score || a.doc_id.localeCompare(b.doc_id))
      .map((item, idx) => ({ ...item, rank: idx + 1 }));

    const bm25Ranked = scoreBm25Corpus(corpusDocs, q.query);
    const rrfRanked = computeRrfRanking(vecRanked, bm25Ranked, RRF_K);

    cosineRankings.set(q.id, vecRanked);
    cosineScoreLookup.set(q.id, scoreMap);
    rrfRankings.set(q.id, rrfRanked);
  }

  // 4. MANDATORY INVARIANT #1: measure and freeze pre-rerank pool coverage BEFORE any reranker runs
  const preRerankCoverage = computePreRerankCoverage(queries, rrfRankings, cosineRankings, poolK);
  params.onPreRerankCoverage?.(preRerankCoverage);

  // 5. MANDATORY INVARIANT #2: fail-closed reranking over frozen pre-rerank top-poolK candidates
  const decisions: PairwiseDecisionRecord[] = [];
  let rerankerCallsSucceeded = 0;

  for (const q of queries) {
    const rrfRanked = rrfRankings.get(q.id)!;
    const cosScores = cosineScoreLookup.get(q.id)!;

    const head = rrfRanked.slice(0, poolK);
    const tail = rrfRanked.slice(poolK);
    const headDocs = head.map(h => docById.get(h.doc_id)!);

    // Strictly fail-closed: throws RerankerFailOpenAbortError on any fallback/degraded/incomplete response
    const scoreByIndex = await runStrictRerank(
      q.id,
      q.query,
      headDocs.map(d => d.text),
      reranker,
    );
    rerankerCallsSucceeded++;

    const rerankedHead = head
      .map((entry, idx) => ({
        doc_id: entry.doc_id,
        rerank_score: scoreByIndex.get(idx)!,
        pre_rank: entry.rank,
      }))
      .sort((a, b) => b.rerank_score - a.rerank_score || a.pre_rank - b.pre_rank || a.doc_id.localeCompare(b.doc_id));

    const finalOrder = [
      ...rerankedHead.map(h => h.doc_id),
      ...tail.map(t => t.doc_id),
    ];
    const rerankScoreByDoc = new Map<string, number>(rerankedHead.map(h => [h.doc_id, h.rerank_score]));

    const rawCosRanked = cosineRankings.get(q.id)!;
    const rawCosRankByDoc = new Map(rawCosRanked.map(r => [r.doc_id, r.rank]));
    const rrfRankByDoc = new Map(rrfRanked.map(r => [r.doc_id, r.rank]));
    const rrfScoreByDoc = new Map(rrfRanked.map(r => [r.doc_id, r.score]));
    const finalRankByDoc = new Map(finalOrder.map((id, idx) => [id, idx + 1]));

    const rawCosTarget = cosScores.get(q.target_doc_id)!;
    const rawCosFoil = cosScores.get(q.foil_doc_id)!;
    const rawCosTargetRank = rawCosRankByDoc.get(q.target_doc_id)!;
    const rawCosFoilRank = rawCosRankByDoc.get(q.foil_doc_id)!;
    const rawCosTied = Math.abs(rawCosTarget - rawCosFoil) <= 1e-12;

    const rrfTargetRank = rrfRankByDoc.get(q.target_doc_id)!;
    const rrfFoilRank = rrfRankByDoc.get(q.foil_doc_id)!;
    const rrfTargetScore = rrfScoreByDoc.get(q.target_doc_id)!;
    const rrfFoilScore = rrfScoreByDoc.get(q.foil_doc_id)!;
    const rrfTied = Math.abs(rrfTargetScore - rrfFoilScore) <= 1e-12;

    const headIdSet = new Set(head.map(h => h.doc_id));
    const targetInPool = headIdSet.has(q.target_doc_id);
    const foilInPool = headIdSet.has(q.foil_doc_id);
    const rerankTargetScore = rerankScoreByDoc.get(q.target_doc_id) ?? null;
    const rerankFoilScore = rerankScoreByDoc.get(q.foil_doc_id) ?? null;
    const rerankTargetRank = finalRankByDoc.get(q.target_doc_id)!;
    const rerankFoilRank = finalRankByDoc.get(q.foil_doc_id)!;
    const rerankTied =
      rerankTargetScore !== null &&
      rerankFoilScore !== null &&
      Math.abs(rerankTargetScore - rerankFoilScore) <= 1e-12;

    // Consistent tie/correctness policy across all three arms: score the exact served rank order
    // (`target_rank < foil_rank`) and record explicit tie indicators so ties remain transparent.
    const rawCosCorrect: 0 | 1 = rawCosTargetRank < rawCosFoilRank ? 1 : 0;
    const rrfCorrect: 0 | 1 = rrfTargetRank < rrfFoilRank ? 1 : 0;
    const rerankCorrect: 0 | 1 = rerankTargetRank < rerankFoilRank ? 1 : 0;

    decisions.push({
      query_id: q.id,
      pair_id: q.pair_id,
      pair_kind: q.pair_kind,
      polarity: q.polarity,
      target_doc_id: q.target_doc_id,
      foil_doc_id: q.foil_doc_id,
      pre_rerank_rrf_target_in_pool: targetInPool,
      pre_rerank_rrf_foil_in_pool: foilInPool,
      pre_rerank_rrf_both_in_pool: targetInPool && foilInPool,
      raw_cosine_target: round6(rawCosTarget),
      raw_cosine_foil: round6(rawCosFoil),
      raw_cosine_target_rank: rawCosTargetRank,
      raw_cosine_foil_rank: rawCosFoilRank,
      raw_cosine_tied: rawCosTied,
      raw_cosine_correct: rawCosCorrect,
      rrf_target_rank: rrfTargetRank,
      rrf_foil_rank: rrfFoilRank,
      rrf_tied: rrfTied,
      rrf_correct: rrfCorrect,
      rerank_target_rank: rerankTargetRank,
      rerank_foil_rank: rerankFoilRank,
      rerank_target_score: rerankTargetScore !== null ? round6(rerankTargetScore) : null,
      rerank_foil_score: rerankFoilScore !== null ? round6(rerankFoilScore) : null,
      rerank_tied: rerankTied,
      rerank_correct: rerankCorrect,
    });
  }

  // 6. Aggregate pairwise accuracy + paired cluster-bootstrap 95% CIs + clustered sign-flip p-values
  const rawCosSummary = summarizeArm(decisions, d => d.raw_cosine_correct, d => d.raw_cosine_tied);
  const rrfSummary = summarizeArm(decisions, d => d.rrf_correct, d => d.rrf_tied);
  const rerankSummary = summarizeArm(decisions, d => d.rerank_correct, d => d.rerank_tied);

  const rerankVsCos = computeStratifiedContrast(
    decisions,
    d => d.raw_cosine_correct,
    d => d.rerank_correct,
    { seed: bootstrapSeed, draws: bootstrapDraws },
  );
  const rerankVsRrf = computeStratifiedContrast(
    decisions,
    d => d.rrf_correct,
    d => d.rerank_correct,
    { seed: bootstrapSeed + 10, draws: bootstrapDraws },
  );
  const rrfVsCos = computeStratifiedContrast(
    decisions,
    d => d.raw_cosine_correct,
    d => d.rrf_correct,
    { seed: bootstrapSeed + 20, draws: bootstrapDraws },
  );

  return {
    embedding_model: embedder.spec.id,
    embedding_dimensions: embedder.spec.dimensions,
    reranker_model: reranker.model,
    embedder_mode: embedder.mode,
    reranker_mode: reranker.mode,
    cosine_distributions: {
      explicit_negation: summarizeCosineDistribution(explicitSims),
      implicit_contradiction: summarizeCosineDistribution(implicitSims),
      all_contradictions: summarizeCosineDistribution(allContradictionSims),
      hard_distractors: summarizeCosineDistribution(hardDistractorSims),
      all_distractors: summarizeCosineDistribution(allDistractorSims),
    },
    s9_band_calibration: s9BandCalibration,
    pre_rerank_coverage: preRerankCoverage,
    pairwise_ranking: {
      raw_cosine: rawCosSummary,
      rrf: rrfSummary,
      rerank: rerankSummary,
      contrasts: {
        rerank_vs_raw_cosine: rerankVsCos,
        rerank_vs_rrf: rerankVsRrf,
        rrf_vs_raw_cosine: rrfVsCos,
      },
    },
    decisions,
    reranker_calls_succeeded: rerankerCallsSucceeded,
  };
}

// ─── Full Multi-Model Runner & Markdown Summary ──────────────────────

export async function runNegationPairsBenchmark(params: {
  dataset: NegationPairsDataset;
  embedders: readonly Embedder[];
  reranker: Reranker;
  mode: 'keyless' | 'paid';
  poolK?: number;
  bootstrapSeed?: number;
  bootstrapDraws?: number;
  benchmarkVersion?: string;
  gbrainPin?: string;
  sourceRunId?: string;
  /** Optional directory where per-model embeddings & model-report checkpoints are atomically persisted. */
  checkpointDir?: string;
  /** Optional directory to resume previously completed model checkpoints from. */
  resumeCheckpointsDir?: string;
  /** Provider base origins for checkpoint provenance validation in paid mode. */
  providerOrigins?: Readonly<Record<string, string>>;
  /** Optional callback fired whenever a resumed checkpoint carries non-publishable provenance. */
  onCheckpointBlocker?: (blocker: string) => void;
  onModelResumed?: (modelId: EmbeddingModelId, sourceRunId?: string) => void;
  onEmbeddingsResumed?: (modelId: EmbeddingModelId, sourceRunId?: string) => void;
  onPreRerankCoverage?: (modelId: EmbeddingModelId, coverage: PreRerankPoolCoverage) => void;
}): Promise<BenchmarkRunReport> {
  const poolK = params.poolK ?? DEFAULT_POOL_K;
  const bootstrapSeed = params.bootstrapSeed ?? DEFAULT_BOOTSTRAP_SEED;
  const bootstrapDraws = params.bootstrapDraws ?? DEFAULT_BOOTSTRAP_DRAWS;
  const benchmarkVersion = params.benchmarkVersion ?? BENCHMARK_VERSION;
  const gbrainPin = params.gbrainPin ?? 'unknown';

  const models: Record<string, ModelEvaluationReport> = {};
  const decisionSummary: BenchmarkRunReport['decision_summary'] = [];
  let totalRerankerCalls = 0;
  let preRerankCoverageCount = 0;
  const rerankerFallbacksObserved = 0;

  for (const embedder of params.embedders) {
    let modelReport: ModelEvaluationReport;
    const resumedReport = params.resumeCheckpointsDir
      ? loadModelReportCheckpoint({
          dir: params.resumeCheckpointsDir,
          mode: params.mode,
          dataset: params.dataset,
          spec: embedder.spec,
          embedderMode: embedder.mode,
          reranker: params.reranker,
          poolK,
          bootstrapSeed,
          bootstrapDraws,
          benchmarkVersion,
          gbrainPin,
        })
      : null;

    if (resumedReport) {
      modelReport = resumedReport.model_report;
      preRerankCoverageCount++;
      params.onPreRerankCoverage?.(embedder.spec.id, modelReport.pre_rerank_coverage);
      params.onModelResumed?.(embedder.spec.id, resumedReport.source_run_id);
      const carriedBlockers = new Set<string>(resumedReport.provenance_blockers ?? []);
      if (params.mode === 'paid') {
        const embedOriginToCheck =
          'embed_provider_origin' in resumedReport
            ? resumedReport.embed_provider_origin
            : resumedReport.provider_origins?.[embedder.spec.provider];
        const embBlocker = checkOriginBlocker(
          embedOriginToCheck,
          embedder.spec.provider,
          `${embedder.spec.provider}_model`,
        );
        if (embBlocker) carriedBlockers.add(embBlocker);
        const rerankOriginToCheck =
          'rerank_provider_origin' in resumedReport
            ? resumedReport.rerank_provider_origin
            : resumedReport.provider_origins?.voyage;
        const rerankBlocker = checkOriginBlocker(rerankOriginToCheck, 'voyage', 'voyage_rerank');
        if (rerankBlocker) carriedBlockers.add(rerankBlocker);
      }
      for (const blocker of carriedBlockers) {
        params.onCheckpointBlocker?.(blocker);
      }
      if (params.checkpointDir) {
        const forwarded: ModelReportCheckpoint = {
          ...resumedReport,
          ...(carriedBlockers.size > 0 ? { provenance_blockers: [...carriedBlockers] } : {}),
        };
        writeAtomicCheckpoint(
          params.checkpointDir,
          `${checkpointModelSlug(embedder.spec.id)}.model-report.json`,
          forwarded,
        );
      }
    } else {
      let embProvenance: EmbeddingsProvenance | undefined;
      modelReport = await evaluateNegationPairsModel({
        dataset: params.dataset,
        embedder,
        reranker: params.reranker,
        poolK,
        bootstrapSeed,
        bootstrapDraws,
        benchmarkVersion,
        gbrainPin,
        sourceRunId: params.sourceRunId,
        checkpointDir: params.checkpointDir,
        resumeCheckpointsDir: params.resumeCheckpointsDir,
        providerOrigin: params.providerOrigins?.[embedder.spec.provider],
        onCheckpointBlocker: params.onCheckpointBlocker,
        onEmbeddingsProvenance: prov => {
          embProvenance = prov;
          if (prov.resumed) {
            params.onEmbeddingsResumed?.(embedder.spec.id, prov.sourceRunId);
          }
        },
        onPreRerankCoverage: cov => {
          preRerankCoverageCount++;
          params.onPreRerankCoverage?.(embedder.spec.id, cov);
        },
      });
      if (params.checkpointDir) {
        const actualEmbedOrigin = embProvenance?.resumed
          ? embProvenance.origin
          : params.providerOrigins?.[embedder.spec.provider];
        const actualRerankOrigin = params.providerOrigins?.voyage;
        const modelBlockers = new Set<string>(embProvenance?.blockers ?? []);
        if (params.mode === 'paid') {
          const eb = checkOriginBlocker(actualEmbedOrigin, embedder.spec.provider, `${embedder.spec.provider}_embed`);
          if (eb) modelBlockers.add(eb);
          const rb = checkOriginBlocker(actualRerankOrigin, 'voyage', 'voyage_rerank');
          if (rb) modelBlockers.add(rb);
        }
        const recordedOrigins: Record<string, string> = {};
        if (actualEmbedOrigin !== undefined) recordedOrigins[embedder.spec.provider] = actualEmbedOrigin;
        if (actualRerankOrigin !== undefined && embedder.spec.provider !== 'voyage') {
          recordedOrigins.voyage = actualRerankOrigin;
        }
        const ckpt: ModelReportCheckpoint = {
          schema_version: MODEL_REPORT_CHECKPOINT_SCHEMA_VERSION,
          saved_at: new Date().toISOString(),
          benchmark_version: benchmarkVersion,
          gbrain_pin: gbrainPin,
          ...(embProvenance?.sourceRunId ?? params.sourceRunId
            ? { source_run_id: embProvenance?.sourceRunId ?? params.sourceRunId }
            : {}),
          mode: params.mode,
          dataset_sha256: params.dataset.dataset_sha256,
          embedding_model: embedder.spec.id,
          embedding_dimensions: embedder.spec.dimensions,
          embedder_mode: embedder.mode,
          reranker_model: params.reranker.model,
          reranker_mode: params.reranker.mode,
          pool_k: poolK,
          bootstrap_seed: bootstrapSeed,
          bootstrap_draws: bootstrapDraws,
          ...(actualEmbedOrigin !== undefined ? { embed_provider_origin: actualEmbedOrigin } : {}),
          ...(actualRerankOrigin !== undefined ? { rerank_provider_origin: actualRerankOrigin } : {}),
          ...(Object.keys(recordedOrigins).length > 0 ? { provider_origins: recordedOrigins } : {}),
          ...(modelBlockers.size > 0 ? { provenance_blockers: [...modelBlockers] } : {}),
          model_report: modelReport,
        };
        writeAtomicCheckpoint(params.checkpointDir, `${checkpointModelSlug(embedder.spec.id)}.model-report.json`, ckpt);
      }
    }

    models[embedder.spec.id] = modelReport;
    totalRerankerCalls += modelReport.reranker_calls_succeeded;

    decisionSummary.push({
      embedding_model: embedder.spec.id,
      recommended_s9_band_f2: modelReport.s9_band_calibration.recommended_f2.band,
      recommended_s9_band_sql_f2: modelReport.s9_band_calibration.recommended_sql_band_f2.band,
      recommended_s9_band_f1: modelReport.s9_band_calibration.recommended_f1.band,
      shipped_default_recall: modelReport.s9_band_calibration.shipped_default.contradiction_recall,
      doobidoo_proposed_recall: modelReport.s9_band_calibration.doobidoo_proposed.contradiction_recall,
      recommended_f2_recall: modelReport.s9_band_calibration.recommended_f2.contradiction_recall,
      recommended_f2_limit5_recall: modelReport.s9_band_calibration.recommended_f2.s9_limit5_partner_recall,
      recommended_f2_limit5_precision: modelReport.s9_band_calibration.recommended_f2.s9_limit5_precision,
      recommended_f2_limit5_f2: modelReport.s9_band_calibration.recommended_f2.s9_limit5_f2,
      recommended_f2_hard_distractor_fpr: modelReport.s9_band_calibration.recommended_f2.hard_distractor_fpr,
      raw_cosine_accuracy: modelReport.pairwise_ranking.raw_cosine.overall.accuracy,
      rrf_accuracy: modelReport.pairwise_ranking.rrf.overall.accuracy,
      rerank_accuracy: modelReport.pairwise_ranking.rerank.overall.accuracy,
      raw_cosine_ties: modelReport.pairwise_ranking.raw_cosine.ties,
      rrf_ties: modelReport.pairwise_ranking.rrf.ties,
      rerank_ties: modelReport.pairwise_ranking.rerank.ties,
      rerank_vs_raw_cosine_delta: modelReport.pairwise_ranking.contrasts.rerank_vs_raw_cosine.overall.delta,
      rerank_vs_raw_cosine_p_sign_flip: modelReport.pairwise_ranking.contrasts.rerank_vs_raw_cosine.overall.p_sign_flip,
      rerank_vs_raw_cosine_mcnemar_p_unadjusted: modelReport.pairwise_ranking.contrasts.rerank_vs_raw_cosine.overall.mcnemar.p_two_sided,
      rerank_vs_rrf_delta: modelReport.pairwise_ranking.contrasts.rerank_vs_rrf.overall.delta,
      rerank_vs_rrf_p_sign_flip: modelReport.pairwise_ranking.contrasts.rerank_vs_rrf.overall.p_sign_flip,
      rerank_vs_rrf_mcnemar_p_unadjusted: modelReport.pairwise_ranking.contrasts.rerank_vs_rrf.overall.mcnemar.p_two_sided,
      pre_rerank_both_in_pool_rate: modelReport.pre_rerank_coverage.rrf_pool.both_rate,
    });
  }

  return {
    schema_version: 'negation-pairs-report/v1',
    mode: params.mode,
    publishable: false,
    publishable_blockers: params.mode === 'keyless' ? ['keyless_mode'] : ['unfinalized_provenance'],
    reranker_model: params.reranker.model,
    dataset_sha256: params.dataset.dataset_sha256,
    dataset_counts: params.dataset.counts,
    pool_k: poolK,
    bootstrap_seed: bootstrapSeed,
    bootstrap_draws: bootstrapDraws,
    invariants: {
      pre_rerank_coverage_measured: params.embedders.length > 0 && preRerankCoverageCount === params.embedders.length,
      reranker_fail_open_aborted: false,
      reranker_calls_succeeded: totalRerankerCalls,
      reranker_fallbacks_observed: rerankerFallbacksObserved,
    },
    models,
    decision_summary: decisionSummary,
  };
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function fmtBand(b: CosineBand): string {
  return `[${b.min.toFixed(2)}, ${b.max === null ? '∞' : b.max.toFixed(2)})`;
}

export function renderSummaryMarkdown(report: BenchmarkRunReport): string {
  const modeDesc =
    report.mode === 'keyless'
      ? 'deterministic offline dry-run; proves plumbing and invariants only (publishable=false)'
      : report.publishable
        ? 'live provider calibration (publishable=true)'
        : `non-publishable calibration (publishable=false; blockers: ${report.publishable_blockers.join(', ') || 'unverified'})`;
  const lines: string[] = [
    '# 50x2 Negation & Contradiction Minimal-Pairs Benchmark',
    '',
    `- **Mode:** \`${report.mode}\` (${modeDesc})`,
    `- **Dataset SHA-256:** \`${report.dataset_sha256}\``,
    `- **Counts:** ${report.dataset_counts.pairs_total} pairs (${report.dataset_counts.explicit_negation_pairs} explicit negation + ${report.dataset_counts.implicit_contradiction_pairs} implicit contradiction), ${report.dataset_counts.distractors} distractors (${report.dataset_counts.corpus_items} corpus items, ${report.dataset_counts.pairwise_decisions} pairwise decisions)`,
    `- **Invariants:** pre-rerank coverage measured = \`${report.invariants.pre_rerank_coverage_measured}\`, silent reranker fallbacks = \`${report.invariants.reranker_fallbacks_observed}\`, reranker calls succeeded = \`${report.invariants.reranker_calls_succeeded}\``,
    '',
    '## S9 Conflict Band Calibration Summary',
    '',
    '| Embedding Model | Shipped `[0.80, ∞)` Recall | External `[0.40, 0.75)` Recall | Recommended S9 LIMIT-5 F2 Band | LIMIT-5 Recall at Band (Pinned / SQL-Band) | LIMIT-5 Precision | LIMIT-5 F2 | Hard-Distractor FPR |',
    '|---|---:|---:|---|---:|---:|---:|---:|',
  ];

  for (const row of report.decision_summary) {
    const m = report.models[row.embedding_model]!;
    const f2 = m.s9_band_calibration.recommended_f2;
    lines.push(
      `| \`${row.embedding_model}\` | ${fmtPct(row.shipped_default_recall)} | ${fmtPct(row.doobidoo_proposed_recall)} | \`${fmtBand(row.recommended_s9_band_f2)}\` | ${fmtPct(f2.s9_limit5_partner_recall)} / ${fmtPct(f2.s9_limit5_sql_band_partner_recall)} | ${fmtPct(f2.s9_limit5_precision)} | ${f2.s9_limit5_f2.toFixed(3)} | ${fmtPct(row.recommended_f2_hard_distractor_fpr)} |`,
    );
  }

  lines.push(
    '',
    '## Pairwise Negation Ranking Accuracy (100 Pairwise Decisions; Primary p = Pair-Clustered Sign-Flip)',
    '',
    `| Embedding Model | Pre-Rerank Both-in-Pool@K | Raw Cosine (ties) | BM25+Vector RRF (ties) | \`${report.reranker_model}\` (ties) | Rerank vs Cosine (p_cluster / unadj McNemar) | Rerank vs RRF (p_cluster / unadj McNemar) |`,
    '|---|---:|---:|---:|---:|---:|---:|',
  );

  for (const row of report.decision_summary) {
    lines.push(
      `| \`${row.embedding_model}\` | ${fmtPct(row.pre_rerank_both_in_pool_rate)} | ${fmtPct(row.raw_cosine_accuracy)} (${row.raw_cosine_ties}) | ${fmtPct(row.rrf_accuracy)} (${row.rrf_ties}) | ${fmtPct(row.rerank_accuracy)} (${row.rerank_ties}) | ${(row.rerank_vs_raw_cosine_delta >= 0 ? '+' : '') + (row.rerank_vs_raw_cosine_delta * 100).toFixed(1)}pp (p=${row.rerank_vs_raw_cosine_p_sign_flip.toFixed(4)} / unadj ${row.rerank_vs_raw_cosine_mcnemar_p_unadjusted.toFixed(4)}) | ${(row.rerank_vs_rrf_delta >= 0 ? '+' : '') + (row.rerank_vs_rrf_delta * 100).toFixed(1)}pp (p=${row.rerank_vs_rrf_p_sign_flip.toFixed(4)} / unadj ${row.rerank_vs_rrf_mcnemar_p_unadjusted.toFixed(4)}) |`,
    );
  }

  for (const [modelId, m] of Object.entries(report.models)) {
    lines.push(
      '',
      `### Cosine Distributions — \`${modelId}\``,
      '',
      '| Slice | n | min | p5 | p10 | p25 | p50 | p75 | p90 | p95 | max |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    );
    for (const [label, dist] of Object.entries(m.cosine_distributions)) {
      lines.push(
        `| ${label} | ${dist.n} | ${dist.min.toFixed(3)} | ${dist.p5.toFixed(3)} | ${dist.p10.toFixed(3)} | ${dist.p25.toFixed(3)} | ${dist.p50.toFixed(3)} | ${dist.p75.toFixed(3)} | ${dist.p90.toFixed(3)} | ${dist.p95.toFixed(3)} | ${dist.max.toFixed(3)} |`,
      );
    }
  }

  return lines.join('\n') + '\n';
}

// ─── CLI Parsing & Entry Point ───────────────────────────────────────

export interface NegationPairsCliOptions {
  keyless: boolean;
  datasetPath: string;
  outputDir: string;
  resumeCheckpointsDir: string | null;
  models: EmbeddingModelId[];
  rerankerModel: string;
  poolK: number;
  bootstrapSeed: number;
  bootstrapDraws: number;
  simulateRerankerFallback: RerankerFallbackReason | null;
  help: boolean;
}

function readFlag(argv: readonly string[], name: string): string | undefined {
  const eq = argv.find(a => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const idx = argv.indexOf(name);
  return idx >= 0 && argv[idx + 1] && !argv[idx + 1]!.startsWith('--') ? argv[idx + 1] : undefined;
}

const KNOWN_VALUE_FLAGS = new Set([
  '--dataset',
  '--output',
  '--resume-checkpoints',
  '--models',
  '--reranker',
  '--pool-k',
  '--bootstrap-seed',
  '--bootstrap-draws',
  '--simulate-reranker-fallback',
  '--paid-window',
  '--window-cap-usd',
  '--budget-ledger',
  '--budget-run-id',
  '--budget-usd',
  '--program-cap-usd',
]);

const KNOWN_BOOL_FLAGS = new Set(['--keyless', '--paid', '--help', '-h']);

export function parseNegationPairsCli(argv: readonly string[]): NegationPairsCliOptions {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('-')) {
      throw new Error(`unexpected positional argument ${JSON.stringify(arg)}`);
    }
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (KNOWN_BOOL_FLAGS.has(flag)) {
      if (eqIdx >= 0) throw new Error(`${flag} does not take a value`);
      continue;
    }
    if (KNOWN_VALUE_FLAGS.has(flag)) {
      if (eqIdx < 0) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new Error(`${flag} requires a value`);
        }
        i++;
      }
      continue;
    }
    throw new Error(`unknown flag ${JSON.stringify(flag)}`);
  }

  const help = argv.includes('--help') || argv.includes('-h');
  const keyless = argv.includes('--keyless');
  const datasetPath = readFlag(argv, '--dataset') ?? DEFAULT_DATASET_PATH;
  const defaultOutDir = keyless ? DEFAULT_KEYLESS_OUTPUT_DIR : DEFAULT_OUTPUT_DIR;
  const outputDir = resolve(readFlag(argv, '--output') ?? defaultOutDir);
  const rawResumeCheckpoints = readFlag(argv, '--resume-checkpoints');
  const resumeCheckpointsDir = rawResumeCheckpoints ? resolve(rawResumeCheckpoints) : null;

  const rawModels = readFlag(argv, '--models');
  const models: EmbeddingModelId[] = rawModels
    ? rawModels.split(',').map(s => s.trim()).filter(Boolean).map(id => {
        if (!Object.hasOwn(EMBEDDING_MODEL_SPECS, id)) {
          throw new Error(`unsupported embedding model "${id}" (supported: ${DEFAULT_EMBEDDING_MODELS.join(', ')})`);
        }
        return id as EmbeddingModelId;
      })
    : [...DEFAULT_EMBEDDING_MODELS];
  if (models.length === 0) throw new Error('--models must select at least one embedding model');
  const seenModels = new Set<EmbeddingModelId>();
  for (const id of models) {
    if (seenModels.has(id)) {
      throw new Error(`duplicate embedding model "${id}" in --models`);
    }
    seenModels.add(id);
  }

  const rerankerModel = readFlag(argv, '--reranker') ?? DEFAULT_RERANKER_MODEL;
  if (!ALLOWED_RERANKER_MODELS.has(rerankerModel)) {
    throw new Error(`unsupported --reranker "${rerankerModel}" (allowed: ${[...ALLOWED_RERANKER_MODELS].join(', ')})`);
  }

  const rawPoolK = readFlag(argv, '--pool-k');
  const poolK = rawPoolK !== undefined ? Number(rawPoolK) : DEFAULT_POOL_K;
  if (!Number.isInteger(poolK) || poolK < 2 || poolK > 115) {
    throw new Error(`--pool-k must be an integer between 2 and 115 (got ${JSON.stringify(rawPoolK)})`);
  }

  const rawSeed = readFlag(argv, '--bootstrap-seed');
  const bootstrapSeed = rawSeed !== undefined ? Number(rawSeed) : DEFAULT_BOOTSTRAP_SEED;
  if (!Number.isSafeInteger(bootstrapSeed) || bootstrapSeed < 0) {
    throw new Error(`--bootstrap-seed must be a non-negative safe integer (got ${JSON.stringify(rawSeed)})`);
  }

  const rawDraws = readFlag(argv, '--bootstrap-draws');
  const bootstrapDraws = rawDraws !== undefined ? Number(rawDraws) : DEFAULT_BOOTSTRAP_DRAWS;
  if (!Number.isSafeInteger(bootstrapDraws) || bootstrapDraws < 1000 || bootstrapDraws > MAX_BOOTSTRAP_DRAWS) {
    throw new Error(
      `--bootstrap-draws must be an integer between 1000 and ${MAX_BOOTSTRAP_DRAWS} (got ${JSON.stringify(rawDraws)})`,
    );
  }

  const rawSim = readFlag(argv, '--simulate-reranker-fallback');
  let simulateRerankerFallback: RerankerFallbackReason | null = null;
  if (rawSim !== undefined) {
    if (!keyless) {
      throw new Error('--simulate-reranker-fallback is only allowed with --keyless');
    }
    if (!RERANKER_FALLBACK_REASONS.has(rawSim as RerankerFallbackReason)) {
      throw new Error(
        `invalid --simulate-reranker-fallback "${rawSim}" (expected one of: ${[...RERANKER_FALLBACK_REASONS].join(', ')})`,
      );
    }
    simulateRerankerFallback = rawSim as RerankerFallbackReason;
  }

  return {
    keyless,
    datasetPath,
    outputDir,
    resumeCheckpointsDir,
    models,
    rerankerModel,
    poolK,
    bootstrapSeed,
    bootstrapDraws,
    simulateRerankerFallback,
    help,
  };
}

export const USAGE = `usage: bun eval/runner/negation-pairs.ts [options]

  --keyless                             deterministic offline dry-run (zero network calls, zero API keys)
  --dataset <path>                      dataset JSON path (default: eval/benchmarks/negation-pairs/dataset.json)
  --output <dir>                        output directory for receipt.json, report.json, summary.md
  --resume-checkpoints <dir>            optional checkpoint directory from a prior partial run to resume completed models/embeddings
  --models <id1,id2>                    embedding models (default: voyage-4@1024,text-embedding-3-large@1536)
  --reranker <provider:model>           reranker model (default: voyage:rerank-3-lite)
  --pool-k <n>                          pre-rerank candidate pool size (default: 20)
  --bootstrap-seed <n>                  paired cluster-bootstrap seed (default: 20261206)
  --bootstrap-draws <n>                 paired cluster-bootstrap draws (default: 5000)
  --simulate-reranker-fallback <reason> keyless-only test hook to verify fail-closed abort (exit 3)

Live paid calibration additionally requires:
  --paid-window <unit>                  granted paid window identifier
  --window-cap-usd <n>                  granted paid window cap
  --budget-ledger <path>                SQLite budget ledger path
  --budget-run-id <id>                  open run id in the budget ledger`;

/** Estimate worst-case provider spend for 115 docs + 100 queries across selected embedders + reranker. */
export function estimateLiveSpendUsd(models: readonly EmbeddingModelId[]): number {
  // ~215 short texts (~40 tokens each) for embeddings + 100 queries x 20 docs (~40 tokens each) per model for rerank-3-lite.
  let usd = 0;
  for (const id of models) {
    usd += id === 'voyage-4@1024' ? 0.01 : 0.02;
    usd += 0.02; // rerank-3-lite pass over top-20 pool x 100 queries
  }
  return Number(Math.max(0.05, usd * 5).toFixed(2));
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let opts: NegationPairsCliOptions;
  try {
    opts = parseNegationPairsCli(argv);
  } catch (err) {
    process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  if (opts.resumeCheckpointsDir && !existsSync(opts.resumeCheckpointsDir)) {
    process.stderr.write(`ERROR: --resume-checkpoints directory does not exist: ${opts.resumeCheckpointsDir}\n`);
    return 2;
  }

  const startedAt = new Date().toISOString();
  const product = productIdentity('gbrain');

  let dataset: NegationPairsDataset | null = null;
  let paidSession: ReturnType<typeof startPaidRun> | null = null;
  let paidClosed = false;
  let paidWindowUnit: string | null = null;
  let preRerankCoverageMeasured = false;
  let lockFilePath: string | null = null;
  let claimedOutputDir = false;
  const providerOrigins: Record<string, string> = {};
  const publishableBlockers: string[] = [];

  const hasExistingCheckpoints = (dir: string): boolean => {
    const ckptDir = join(dir, 'checkpoints');
    if (!existsSync(ckptDir)) return false;
    try {
      return readdirSync(ckptDir).sort().some(name => name.endsWith('.json'));
    } catch {
      return true;
    }
  };

  const isExistingPaidDir = (dir: string): boolean => {
    const existingReceipt = join(dir, 'receipt.json');
    if (existsSync(existingReceipt)) {
      try {
        const parsed = JSON.parse(readFileSync(existingReceipt, 'utf8')) as {
          category?: unknown;
          data?: { mode?: unknown };
          publishable?: unknown;
        };
        if (parsed?.category === 'negation-pairs' || parsed?.data?.mode === 'paid' || parsed?.publishable === true) {
          return true;
        }
      } catch {
        return true;
      }
    }
    const existingReport = join(dir, 'report.json');
    if (existsSync(existingReport)) {
      try {
        const parsed = JSON.parse(readFileSync(existingReport, 'utf8')) as {
          mode?: unknown;
          publishable?: unknown;
        };
        if (parsed?.mode === 'paid' || parsed?.publishable === true) {
          return true;
        }
      } catch {
        return true;
      }
    }
    if (hasExistingCheckpoints(dir)) return true;
    return false;
  };

  const acquireOutputLock = (dir: string, lockPayload: Record<string, unknown>): void => {
    mkdirSync(dir, { recursive: true });
    const candidateLock = join(dir, '.negation-pairs.lock');
    try {
      writeFileSync(candidateLock, JSON.stringify(lockPayload) + '\n', { encoding: 'utf8', flag: 'wx' });
      lockFilePath = candidateLock;
    } catch (lockErr) {
      const code = (lockErr as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        throw new PaidArmRefusal(
          `output directory ${dir} is already claimed by another active run (${candidateLock}); pass a fresh --output directory`,
        );
      }
      throw lockErr;
    }
  };

  const resumedModels: EmbeddingModelId[] = [];
  const resumedSourceRunIds: Record<string, string> = {};
  let anyResumedCheckpoint = false;
  let explicitRunId: string | undefined;
  const checkpointBlockers = new Set<string>();

  const closePaidOnce = () => {
    if (!paidSession || paidClosed) return null;
    paidClosed = true;
    return paidSession.run.close();
  };

  try {
    dataset = loadNegationPairsDataset(opts.datasetPath);
    const datasetMatchesCommitted = dataset.dataset_sha256 === COMMITTED_DATASET_SHA256;

    // Protect existing paid directories AND active paid writers even from concurrent --keyless runs.
    if (opts.keyless) {
      if (isExistingPaidDir(opts.outputDir)) {
        throw new PaidArmRefusal(
          `refusing to overwrite existing paid artifacts in ${opts.outputDir} from --keyless mode; pass a fresh --output directory`,
        );
      }
      acquireOutputLock(opts.outputDir, { pid: process.pid, started_at: startedAt, mode: 'keyless' });
      // Re-check after acquiring lock to close the TOCTOU window if a paid writer just finished.
      if (isExistingPaidDir(opts.outputDir)) {
        throw new PaidArmRefusal(
          `refusing to overwrite existing paid artifacts in ${opts.outputDir} from --keyless mode; pass a fresh --output directory`,
        );
      }
      publishableBlockers.push('keyless_mode');
      claimedOutputDir = true;
    } else {
      explicitRunId = readFlag(argv, '--budget-run-id');
      if (!explicitRunId) {
        throw new PaidArmRefusal(
          'negation-pairs live mode requires explicit --budget-run-id <id> alongside --paid-window <unit> --window-cap-usd <n>',
        );
      }
      const budgetOpts = budgetOptionsFrom(argv);
      const window = requireRs1Window(argv, {
        what: 'negation-pairs',
        keyless: false,
        caps: () => ledgerCaps(budgetOpts.ledgerPath, explicitRunId),
      })!;
      paidWindowUnit = window.unit;

      // Atomically claim the destination directory before any provider calls so concurrent runs
      // cannot race or delete each other's completed paid evidence.
      acquireOutputLock(opts.outputDir, {
        pid: process.pid,
        started_at: startedAt,
        mode: 'paid',
        run_id: explicitRunId,
      });

      if (
        existsSync(join(opts.outputDir, 'receipt.json')) ||
        existsSync(join(opts.outputDir, 'report.json')) ||
        hasExistingCheckpoints(opts.outputDir)
      ) {
        throw new PaidArmRefusal(
          `refusing to overwrite existing paid artifacts in ${opts.outputDir}; pass a fresh --output directory (use --resume-checkpoints to resume)`,
        );
      }
      claimedOutputDir = true;

      if (!datasetMatchesCommitted) {
        publishableBlockers.push('non_canonical_dataset_sha256');
      }

      // Validate provider base URLs and metered-provider provenance before attaching credentials or spending.
      const voyageBase = process.env.VOYAGE_BASE_URL ?? 'https://api.voyageai.com/v1';
      const checkedVoyage = assertSecureProviderBaseUrl(voyageBase, 'VOYAGE_BASE_URL');
      providerOrigins.voyage = checkedVoyage.origin;
      if (checkedVoyage.isLoopback) publishableBlockers.push('loopback_voyage_base_url');
      else if (paidProvider(checkedVoyage.url.hostname) !== 'voyage') {
        publishableBlockers.push('unmetered_voyage_base_url');
      }

      const usesOpenAi = opts.models.some(id => EMBEDDING_MODEL_SPECS[id].provider === 'openai');
      if (usesOpenAi) {
        const openaiBase = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
        const checkedOpenAi = assertSecureProviderBaseUrl(openaiBase, 'OPENAI_BASE_URL');
        providerOrigins.openai = checkedOpenAi.origin;
        if (checkedOpenAi.isLoopback) publishableBlockers.push('loopback_openai_base_url');
        else if (paidProvider(checkedOpenAi.url.hostname) !== 'openai') {
          publishableBlockers.push('unmetered_openai_base_url');
        }
      }

      // Fail-closed preflight: validate all required provider keys before opening/spending
      if (!process.env.VOYAGE_API_KEY?.trim()) {
        throw new RerankerFailOpenAbortError('missing_api_key', 'preflight', `${opts.rerankerModel} requires VOYAGE_API_KEY`);
      }
      for (const id of opts.models) {
        const spec = EMBEDDING_MODEL_SPECS[id];
        if (!process.env[spec.envKey]?.trim()) {
          throw new Error(`${spec.id} live embedding requires ${spec.envKey} to be set`);
        }
      }
      paidSession = startPaidRun('negation-pairs', {
        ...budgetOpts,
        runId: explicitRunId,
        programCapMaxUsd: window.cap_usd,
        estimateUsd: estimateLiveSpendUsd(opts.models),
      });
    }

    const embedders: Embedder[] = opts.models.map(id =>
      opts.keyless
        ? createKeylessEmbedder(EMBEDDING_MODEL_SPECS[id])
        : createLiveEmbedder(EMBEDDING_MODEL_SPECS[id]),
    );
    const reranker: Reranker = opts.keyless
      ? createKeylessMockReranker({
          model: opts.rerankerModel,
          ...(opts.simulateRerankerFallback ? { simulateFallback: opts.simulateRerankerFallback } : {}),
        })
      : createLiveVoyageReranker({ model: opts.rerankerModel });

    const report = await runNegationPairsBenchmark({
      dataset,
      embedders,
      reranker,
      mode: opts.keyless ? 'keyless' : 'paid',
      poolK: opts.poolK,
      bootstrapSeed: opts.bootstrapSeed,
      bootstrapDraws: opts.bootstrapDraws,
      benchmarkVersion: BENCHMARK_VERSION,
      gbrainPin: product.declared_pin ?? 'unknown',
      ...(explicitRunId ? { sourceRunId: explicitRunId } : {}),
      ...(opts.keyless ? {} : { checkpointDir: join(opts.outputDir, 'checkpoints') }),
      ...(opts.resumeCheckpointsDir ? { resumeCheckpointsDir: opts.resumeCheckpointsDir } : {}),
      ...(Object.keys(providerOrigins).length > 0 ? { providerOrigins } : {}),
      onCheckpointBlocker: blocker => {
        checkpointBlockers.add(blocker);
      },
      onModelResumed: (modelId, sourceRunId) => {
        resumedModels.push(modelId);
        anyResumedCheckpoint = true;
        if (sourceRunId) resumedSourceRunIds[modelId] = sourceRunId;
      },
      onEmbeddingsResumed: (modelId, sourceRunId) => {
        anyResumedCheckpoint = true;
        if (sourceRunId && !resumedSourceRunIds[modelId]) resumedSourceRunIds[modelId] = sourceRunId;
      },
      onPreRerankCoverage: () => {
        preRerankCoverageMeasured = true;
      },
    });

    const finishedAt = new Date().toISOString();
    // Finalize paid ledger & provenance decision BEFORE writing report.json, summary.md, and receipt.json
    // so every artifact agrees on publishable status and blockers.
    const paidSummary = closePaidOnce();
    for (const b of checkpointBlockers) publishableBlockers.push(b);
    if (!opts.keyless && anyResumedCheckpoint) {
      publishableBlockers.push('cost_from_resumed_runs_not_included');
    }
    if (!opts.keyless && (!paidSummary || paidSummary.requests <= 0) && resumedModels.length === 0) {
      publishableBlockers.push('zero_paid_ledger_requests');
    }
    const publishable = !opts.keyless && publishableBlockers.length === 0;
    report.publishable = publishable;
    report.publishable_blockers = [...publishableBlockers];

    mkdirSync(opts.outputDir, { recursive: true });
    writeScrubbedJson(join(opts.outputDir, 'report.json'), report);
    writeFileSync(join(opts.outputDir, 'summary.md'), renderSummaryMarkdown(report), 'utf8');

    const costBlock = paidSummary
      ? { cost: receiptCost(paidSummary), delivered_tokens: null }
      : noModelSpend('keyless deterministic dry-run (synthetic embeddings and mock reranker; zero provider requests)');

    const receipt: Receipt = {
      schema_version: RECEIPT_SCHEMA_VERSION,
      benchmark_version: BENCHMARK_VERSION,
      category: opts.keyless ? 'negation-pairs-ci' : 'negation-pairs',
      run_status: 'completed',
      verdict: 'pass',
      n_total: dataset.counts.pairwise_decisions * opts.models.length,
      n_scored: dataset.counts.pairwise_decisions * opts.models.length,
      completion_rate: 1,
      errors: [],
      publishable,
      gbrain_version: product.version ?? 'unknown',
      gbrain_pin: product.declared_pin ?? 'unknown',
      resolved_config: {
        mode: opts.keyless ? 'keyless' : 'paid',
        models: opts.models,
        reranker: opts.rerankerModel,
        pool_k: opts.poolK,
        bootstrap_seed: opts.bootstrapSeed,
        bootstrap_draws: opts.bootstrapDraws,
        dataset_matches_committed: datasetMatchesCommitted,
        ...(Object.keys(providerOrigins).length > 0 ? { provider_origins: providerOrigins } : {}),
        ...(resumedModels.length > 0 ? { resumed_models: resumedModels } : {}),
        ...(Object.keys(resumedSourceRunIds).length > 0 ? { resumed_source_run_ids: resumedSourceRunIds } : {}),
        ...(publishableBlockers.length > 0 ? { publishable_blockers: publishableBlockers } : {}),
        ...(paidWindowUnit ? { paid_window: paidWindowUnit } : {}),
      },
      hashes: {
        dataset_sha256: dataset.dataset_sha256,
      },
      started_at: startedAt,
      finished_at: finishedAt,
      ...costBlock,
      data: {
        mode: report.mode,
        reranker_model: report.reranker_model,
        dataset_sha256: report.dataset_sha256,
        dataset_matches_committed: datasetMatchesCommitted,
        dataset_counts: report.dataset_counts,
        invariants: report.invariants,
        decision_summary: report.decision_summary,
      },
    };
    writeReceipt(join(opts.outputDir, 'receipt.json'), receipt);
    process.stdout.write(
      `negation-pairs (${report.mode}): completed ${opts.models.length} model(s), ${report.invariants.reranker_calls_succeeded} rerank calls, 0 silent fallbacks -> ${join(opts.outputDir, 'receipt.json')}\n`,
    );
    return 0;
  } catch (err) {
    if (isGovernanceRefusalError(err)) {
      process.stderr.write(`REFUSED: ${err.message}\n`);
      return 2;
    }
    if (err instanceof DatasetValidationError) {
      process.stderr.write(`ERROR: ${err.message}\n`);
      return 2;
    }
    if (err instanceof RerankerFailOpenAbortError) {
      const finishedAt = new Date().toISOString();
      mkdirSync(opts.outputDir, { recursive: true });
      // Remove stale report artifacts only when this run claimed the directory (never delete another run's files).
      if (claimedOutputDir) {
        for (const stale of ['report.json', 'summary.md']) {
          const stalePath = join(opts.outputDir, stale);
          if (existsSync(stalePath)) {
            try { unlinkSync(stalePath); } catch { /* ignore cleanup failure */ }
          }
        }
      }
      const paidSummary = closePaidOnce();
      const costBlock = paidSummary
        ? { cost: receiptCost(paidSummary), delivered_tokens: null }
        : noModelSpend('aborted fail-closed on detected reranker fallback');
      const isPreflight = err.queryId === 'preflight';
      const abortReceipt: Receipt = {
        schema_version: RECEIPT_SCHEMA_VERSION,
        benchmark_version: BENCHMARK_VERSION,
        category: opts.keyless ? 'negation-pairs-ci' : 'negation-pairs',
        run_status: 'error',
        n_total: (dataset?.counts.pairwise_decisions ?? 100) * opts.models.length,
        n_scored: 0,
        completion_rate: 0,
        errors: [
          {
            probe_id: err.queryId,
            origin: 'dependency',
            message: err.message,
          },
        ],
        publishable: false,
        gbrain_version: product.version ?? 'unknown',
        gbrain_pin: product.declared_pin ?? 'unknown',
        hashes: {
          dataset_sha256: dataset?.dataset_sha256 ?? 'unavailable',
        },
        started_at: startedAt,
        finished_at: finishedAt,
        ...costBlock,
        data: {
          mode: opts.keyless ? 'keyless' : 'paid',
          abort_code: err.code,
          abort_reason: err.reason,
          invariants: {
            pre_rerank_coverage_measured: preRerankCoverageMeasured,
            reranker_fail_open_aborted: true,
            reranker_fallbacks_observed: isPreflight ? 0 : 1,
          },
        },
      };
      writeReceipt(join(opts.outputDir, 'receipt.json'), abortReceipt);
      process.stderr.write(`ABORT ${err.message}\n`);
      return err.exitCode;
    }
    process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    if (paidSession) {
      paidSession.guard.uninstall();
      closePaidOnce();
    }
    if (lockFilePath && existsSync(lockFilePath)) {
      try { unlinkSync(lockFilePath); } catch { /* ignore lock cleanup failure */ }
    }
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
