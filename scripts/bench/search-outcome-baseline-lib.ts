/**
 * Pure deterministic helpers for the isolated PG16 synthetic search-outcome
 * baseline harness (OREGON-281393 PR A).
 *
 * 100% synthetic vocabulary, latent vector geometry, workload planning,
 * exact-oracle Recall@10 math, PG16 server-log 57014 SQL fingerprint parsing,
 * and dual-denominator cancellation-rate reporting. Zero network calls, zero
 * real/private data, zero hardcoded deployment profiles.
 */
import type { SearchOutcomeKind, SearchOutcomeRecord, SearchQueryFamily } from '../../src/core/search/outcome-telemetry.ts';

export interface QueryMixWeights {
  broad_unfiltered: number;
  broad_source_scoped: number;
  narrowed_filtered: number;
  keyword_only: number;
  recall: number;
}

export const DEFAULT_QUERY_MIX: QueryMixWeights = {
  broad_unfiltered: 0.35,
  broad_source_scoped: 0.25,
  narrowed_filtered: 0.15,
  keyword_only: 0.15,
  recall: 0.10,
};

export const SYNTHETIC_PAGE_TYPES = ['note', 'decision', 'meeting', 'project', 'spec'] as const;
export type SyntheticPageType = (typeof SYNTHETIC_PAGE_TYPES)[number];

/** High-frequency corpus words that intentionally create dense GIN posting lists. */
export const COMMON_CORPUS_TERMS = [
  'update', 'review', 'project', 'status', 'meeting', 'summary', 'notes', 'action',
  'timeline', 'roadmap', 'quarter', 'metrics', 'planning', 'milestone', 'architecture', 'release',
] as const;

/** Domain-clustered synthetic topic words (disjoint from common terms). */
export const SYNTHETIC_TOPICS = [
  'aurora', 'basalt', 'cobalt', 'delta', 'ember', 'flint', 'granite', 'helios',
  'iridium', 'jasper', 'kestrel', 'lumen', 'marble', 'nebula', 'obsidian', 'prism',
  'quartz', 'radon', 'solstice', 'topaz', 'umbra', 'veridian', 'willow', 'xenon',
  'yarrow', 'zenith', 'amber', 'banyan', 'cedar', 'drifter', 'equinox', 'falcon',
] as const;

export const SYNTHETIC_SUBTOPICS = [
  'scheduler', 'indexer', 'pipeline', 'cache', 'router', 'gateway', 'ledger', 'catalog',
  'planner', 'telemetry', 'snapshot', 'compactor', 'worker', 'broker', 'monitor', 'schema',
] as const;

export interface SyntheticQuerySpec {
  id: number;
  family: SearchQueryFamily;
  op: 'search' | 'query' | 'recall';
  query: string;
  topicIdx: number;
  subtopicIdx: number;
  sourceId?: string;
  types?: SyntheticPageType[];
  match?: 'keyword';
  expectEmpty?: boolean;
}

export interface LatencySummary {
  count: number;
  min_ms: number;
  mean_ms: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
}

export interface PgCancellationCounts {
  total_57014: number;
  ann_materialized: number;
  scope_scan: number;
  hnsw_candidates: number;
  ranked_chunks: number;
  other_search: number;
}

export interface DualDenominatorRates {
  comparable_searches: number;
  targeted_vector_keyword_57014: number;
  all_search_57014: number;
  targeted_per_1k: number;
  all_per_1k: number;
}

/** Deterministic mulberry32 PRNG. */
export class SeededRng {
  private state: number;
  private spare: number | null = null;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(maxExclusive: number): number {
    return Math.floor(this.next() * maxExclusive);
  }

  gaussian(): number {
    if (this.spare !== null) {
      const v = this.spare;
      this.spare = null;
      return v;
    }
    const u = Math.max(1e-12, this.next());
    const v = this.next();
    const mag = Math.sqrt(-2 * Math.log(u));
    this.spare = mag * Math.sin(2 * Math.PI * v);
    return mag * Math.cos(2 * Math.PI * v);
  }
}

export function hashSeed(...parts: number[]): number {
  let h = 0x811c9dc5;
  for (const p of parts) {
    h = Math.imul(h ^ (p >>> 0), 0x01000193);
    h ^= h >>> 15;
    h = Math.imul(h, 0x2c1b3c6d);
    h ^= h >>> 12;
  }
  return h >>> 0;
}

/** Deterministic 16-dim latent vector tiled across dims with Gaussian perturbation. */
export function syntheticEmbedding(
  dims: number,
  topicIdx: number,
  subtopicIdx: number,
  noiseSeed: number,
  noiseScale = 0.22,
): Float32Array {
  const LATENT = 16;
  const topicRng = new SeededRng(hashSeed(101, topicIdx));
  const subRng = new SeededRng(hashSeed(202, topicIdx, subtopicIdx));
  const noiseRng = new SeededRng(hashSeed(303, noiseSeed));

  const latent = new Float32Array(LATENT);
  for (let i = 0; i < LATENT; i++) {
    latent[i] = 0.65 * topicRng.gaussian() + 0.35 * subRng.gaussian();
  }

  const out = new Float32Array(dims);
  let normSq = 0;
  for (let i = 0; i < dims; i++) {
    const base = latent[i % LATENT]!;
    const v = base + noiseScale * noiseRng.gaussian();
    out[i] = v;
    normSq += v * v;
  }
  const invNorm = normSq > 0 ? 1 / Math.sqrt(normSq) : 1;
  for (let i = 0; i < dims; i++) out[i] *= invNorm;
  return out;
}

/** Deterministic query embedding mapped from synthetic query text (zero network). */
export function embedSyntheticQueryText(text: string, dims: number, seed: number): Float32Array {
  const lower = text.toLowerCase();
  let topicIdx = -1;
  for (let i = 0; i < SYNTHETIC_TOPICS.length; i++) {
    if (lower.includes(SYNTHETIC_TOPICS[i]!)) {
      topicIdx = i;
      break;
    }
  }
  let subtopicIdx = -1;
  for (let i = 0; i < SYNTHETIC_SUBTOPICS.length; i++) {
    if (lower.includes(SYNTHETIC_SUBTOPICS[i]!)) {
      subtopicIdx = i;
      break;
    }
  }
  let textHash = seed >>> 0;
  for (let i = 0; i < lower.length; i++) {
    textHash = Math.imul(textHash ^ lower.charCodeAt(i), 0x01000193) >>> 0;
  }
  if (topicIdx < 0) topicIdx = textHash % SYNTHETIC_TOPICS.length;
  if (subtopicIdx < 0) subtopicIdx = (textHash >>> 5) % SYNTHETIC_SUBTOPICS.length;
  return syntheticEmbedding(dims, topicIdx, subtopicIdx, hashSeed(909, textHash), 0.18);
}

/** Skewed multi-source share distribution summing to 1.0. */
export function buildSourceShares(sourceCount: number): number[] {
  const n = Math.max(1, Math.floor(sourceCount));
  const weights: number[] = [];
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const w = 1 / Math.pow(i + 1, 0.85);
    weights.push(w);
    sum += w;
  }
  return weights.map(w => w / sum);
}

/** Generate synthetic chunk prose with controlled common-term + topic-term density. */
export function buildSyntheticChunkText(
  pageIndex: number,
  chunkIndex: number,
  topicIdx: number,
  subtopicIdx: number,
  rng: SeededRng,
): string {
  const topic = SYNTHETIC_TOPICS[topicIdx % SYNTHETIC_TOPICS.length]!;
  const subtopic = SYNTHETIC_SUBTOPICS[subtopicIdx % SYNTHETIC_SUBTOPICS.length]!;
  const c1 = COMMON_CORPUS_TERMS[rng.int(COMMON_CORPUS_TERMS.length)]!;
  const c2 = COMMON_CORPUS_TERMS[rng.int(COMMON_CORPUS_TERMS.length)]!;
  const c3 = COMMON_CORPUS_TERMS[rng.int(COMMON_CORPUS_TERMS.length)]!;
  const c4 = COMMON_CORPUS_TERMS[rng.int(COMMON_CORPUS_TERMS.length)]!;
  return (
    "Synthetic " + topic + " " + subtopic + " " + c1 + " " + c2 +
    " record for doc-" + pageIndex + " segment-" + chunkIndex + ". Weekly " +
    c3 + " and " + c4 + " verify " + topic + " " + subtopic +
    " throughput, latency stability, and isolation across shard-" + (pageIndex % 17) + " batch-" + (chunkIndex % 7) + "."
  );
}

/** Build a deterministic workload matching the parameterized QueryMixWeights. */
export function buildQueryWorkload(
  totalQueries: number,
  sourceIds: string[],
  mix: QueryMixWeights,
  seed: number,
  emptyShare = 0.05,
): SyntheticQuerySpec[] {
  const rng = new SeededRng(hashSeed(777, seed));
  const entries: Array<[SearchQueryFamily, number]> = [
    ['broad_unfiltered', Math.max(0, mix.broad_unfiltered)],
    ['broad_source_scoped', Math.max(0, mix.broad_source_scoped)],
    ['narrowed_filtered', Math.max(0, mix.narrowed_filtered)],
    ['keyword_only', Math.max(0, mix.keyword_only)],
    ['recall', Math.max(0, mix.recall)],
  ];
  const weightSum = entries.reduce((acc, [, w]) => acc + w, 0) || 1;
  const cumulative: Array<{ family: SearchQueryFamily; hi: number }> = [];
  let running = 0;
  for (const [family, w] of entries) {
    running += w / weightSum;
    cumulative.push({ family, hi: running });
  }

  const specs: SyntheticQuerySpec[] = [];
  for (let i = 0; i < totalQueries; i++) {
    const r = rng.next();
    const family = cumulative.find(c => r <= c.hi)?.family ?? 'broad_unfiltered';
    const topicIdx = rng.int(SYNTHETIC_TOPICS.length);
    const subtopicIdx = rng.int(SYNTHETIC_SUBTOPICS.length);
    const topic = SYNTHETIC_TOPICS[topicIdx]!;
    const subtopic = SYNTHETIC_SUBTOPICS[subtopicIdx]!;
    const c1 = COMMON_CORPUS_TERMS[rng.int(COMMON_CORPUS_TERMS.length)]!;
    const c2 = COMMON_CORPUS_TERMS[rng.int(COMMON_CORPUS_TERMS.length)]!;
    const expectEmpty = rng.next() < emptyShare;

    const queryText = expectEmpty
      ? "unmatched_synthetic_token_" + seed + "_" + i
      : family === 'keyword_only'
        ? (i % 2 === 0 ? c1 + " " + c2 : c1 + " " + topic)
        : i % 3 === 0
          ? topic + " " + subtopic + " " + c1 + " " + c2
          : topic + " " + subtopic + " " + c1;

    if (family === 'recall') {
      specs.push({ id: i, family, op: 'recall', query: queryText, topicIdx, subtopicIdx, expectEmpty });
    } else if (family === 'keyword_only') {
      specs.push({ id: i, family, op: 'search', query: queryText, topicIdx, subtopicIdx, match: 'keyword', expectEmpty });
    } else if (family === 'narrowed_filtered') {
      const t = SYNTHETIC_PAGE_TYPES[rng.int(SYNTHETIC_PAGE_TYPES.length)]!;
      specs.push({ id: i, family, op: i % 2 === 0 ? 'query' : 'search', query: queryText, topicIdx, subtopicIdx, types: [t], expectEmpty });
    } else if (family === 'broad_source_scoped') {
      const sourceId = sourceIds[rng.int(sourceIds.length)]!;
      specs.push({ id: i, family, op: i % 2 === 0 ? 'search' : 'query', query: queryText, topicIdx, subtopicIdx, sourceId, expectEmpty });
    } else {
      specs.push({ id: i, family, op: i % 2 === 0 ? 'search' : 'query', query: queryText, topicIdx, subtopicIdx, expectEmpty });
    }
  }
  return specs;
}

export function summarizeLatencies(samples: number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, min_ms: 0, mean_ms: 0, p50_ms: 0, p95_ms: 0, p99_ms: 0, max_ms: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (q: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Math.round(sorted[idx]! * 10) / 10;
  };
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min_ms: Math.round(sorted[0]! * 10) / 10,
    mean_ms: Math.round((sum / sorted.length) * 10) / 10,
    p50_ms: pct(0.5),
    p95_ms: pct(0.95),
    p99_ms: pct(0.99),
    max_ms: Math.round(sorted[sorted.length - 1]! * 10) / 10,
  };
}

/** Parse PostgreSQL stderr log lines emitted under log_min_error_statement = error for 57014 fingerprints. */
export function parsePgTimeoutLog(logText: string): PgCancellationCounts {
  const counts: PgCancellationCounts = {
    total_57014: 0,
    ann_materialized: 0,
    scope_scan: 0,
    hnsw_candidates: 0,
    ranked_chunks: 0,
    other_search: 0,
  };
  const parsePrefix = (line: string): { pid: string | null; app: string | null } => {
    if (/^\s/.test(line)) return { pid: null, app: null };
    const m = /^[^\[]*\[(\d+)\](?:\s+\[([^\]]*)\])?/.exec(line);
    return { pid: m?.[1] ?? null, app: m?.[2] ?? null };
  };
  const lines = logText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.includes('canceling statement due to statement timeout')) continue;
    const { pid, app } = parsePrefix(line);
    if (app === 'gbrain_bench_worker') continue;
    let stmtBuf = '';
    let seenStatement = false;
    let continuationLines = 0;
    const scanLimit = Math.min(lines.length, i + (pid !== null ? 2_000 : 80));
    for (let j = i + 1; j < scanLimit; j++) {
      const next = lines[j]!;
      const nextMeta = parsePrefix(next);
      if (seenStatement) {
        if (
          nextMeta.pid !== null ||
          /\b(ERROR|FATAL|PANIC|LOG|WARNING|DETAIL|HINT|NOTICE|STATEMENT):/.test(next) ||
          continuationLines >= 200
        ) break;
        stmtBuf += next + '\n';
        continuationLines += 1;
        continue;
      }
      if (pid !== null && nextMeta.pid !== pid) continue;
      if (/\b(ERROR|FATAL|PANIC):/.test(next)) break;
      if (/\bSTATEMENT:/.test(next)) {
        seenStatement = true;
        stmtBuf += next + '\n';
      }
    }
    // Exclude non-search background write statements (INSERT/UPDATE/DELETE) if logged without worker app prefix.
    if (/STATEMENT:\s*(INSERT|UPDATE|DELETE)\b/i.test(stmtBuf) && !stmtBuf.includes('WITH ')) continue;
    counts.total_57014 += 1;
    if (/WITH ann AS (?:NOT )?MATERIALIZED/.test(stmtBuf)) {
      counts.ann_materialized += 1;
    } else if (stmtBuf.includes('WITH scope_scan AS MATERIALIZED')) {
      counts.scope_scan += 1;
    } else if (stmtBuf.includes('WITH hnsw_candidates AS')) {
      counts.hnsw_candidates += 1;
    } else if (stmtBuf.includes('WITH ranked_chunks AS') || stmtBuf.includes('score, bounded_rows FROM')) {
      counts.ranked_chunks += 1;
    } else {
      counts.other_search += 1;
    }
  }
  return counts;
}

/** Compute BOTH 90%-target denominators per 1,000 comparable searches. */
export function computeDualDenominatorRates(
  pgCounts: PgCancellationCounts,
  comparableSearches: number,
): DualDenominatorRates {
  const targeted = pgCounts.ann_materialized + pgCounts.scope_scan + pgCounts.hnsw_candidates + pgCounts.ranked_chunks;
  const all = pgCounts.total_57014;
  const denom = Math.max(1, comparableSearches);
  return {
    comparable_searches: comparableSearches,
    targeted_vector_keyword_57014: targeted,
    all_search_57014: all,
    targeted_per_1k: Math.round((targeted / denom) * 1000 * 100) / 100,
    all_per_1k: Math.round((all / denom) * 1000 * 100) / 100,
  };
}

/** Recall@K of returned page IDs against exact-oracle top-K page IDs. */
export function computeRecallAtK(oraclePageIds: number[], returnedPageIds: number[], k = 10): number {
  const truth = oraclePageIds.slice(0, k);
  if (truth.length === 0) return 1;
  const returnedSet = new Set(returnedPageIds.slice(0, k));
  let hits = 0;
  for (const id of truth) if (returnedSet.has(id)) hits += 1;
  return hits / truth.length;
}

/** Aggregate observed SearchOutcomeRecord[] into 5-bucket counts + per-family latency summaries. */
export function summarizeObservedOutcomes(records: SearchOutcomeRecord[]): {
  total: number;
  by_outcome: Record<SearchOutcomeKind, number>;
  speculative_index_walk_timeouts: number;
  speculative_scope_scan_timeouts: number;
  latency_overall: LatencySummary;
  by_family: Partial<Record<SearchQueryFamily, { total: number; by_outcome: Partial<Record<SearchOutcomeKind, number>>; latency: LatencySummary }>>;
} {
  const by_outcome: Record<SearchOutcomeKind, number> = {
    normal: 0,
    recovered: 0,
    partial_degraded: 0,
    empty_legitimate: 0,
    failed: 0,
  };
  let speculative_index_walk_timeouts = 0;
  let speculative_scope_scan_timeouts = 0;
  const allLatencies: number[] = [];
  const familyBuckets = new Map<SearchQueryFamily, { outcomes: Partial<Record<SearchOutcomeKind, number>>; latencies: number[] }>();

  for (const r of records) {
    by_outcome[r.outcome] += 1;
    if (r.speculative_index_walk_timed_out) speculative_index_walk_timeouts += 1;
    if (r.speculative_scope_scan_timed_out) speculative_scope_scan_timeouts += 1;
    allLatencies.push(r.latency_ms);
    let fb = familyBuckets.get(r.query_family);
    if (!fb) {
      fb = { outcomes: {}, latencies: [] };
      familyBuckets.set(r.query_family, fb);
    }
    fb.outcomes[r.outcome] = (fb.outcomes[r.outcome] ?? 0) + 1;
    fb.latencies.push(r.latency_ms);
  }

  const by_family: Partial<Record<SearchQueryFamily, { total: number; by_outcome: Partial<Record<SearchOutcomeKind, number>>; latency: LatencySummary }>> = {};
  for (const [fam, fb] of familyBuckets) {
    by_family[fam] = {
      total: fb.latencies.length,
      by_outcome: fb.outcomes,
      latency: summarizeLatencies(fb.latencies),
    };
  }

  return {
    total: records.length,
    by_outcome,
    speculative_index_walk_timeouts,
    speculative_scope_scan_timeouts,
    latency_overall: summarizeLatencies(allLatencies),
    by_family,
  };
}
