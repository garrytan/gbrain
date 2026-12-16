/**
 * Unit tests for scripts/bench/search-outcome-baseline-lib.ts (OREGON-281393 PR A).
 */
import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_QUERY_MIX,
  buildQueryWorkload,
  buildSourceShares,
  computeDualDenominatorRates,
  computeRecallAtK,
  embedSyntheticQueryText,
  parsePgTimeoutLog,
  summarizeLatencies,
  syntheticEmbedding,
} from '../../scripts/bench/search-outcome-baseline-lib.ts';

describe('search-outcome-baseline-lib', () => {
  test('synthetic embeddings are deterministic, unit-length, and topic-clustered', () => {
    const a1 = syntheticEmbedding(1536, 3, 2, 11);
    const a2 = syntheticEmbedding(1536, 3, 2, 11);
    const sameTopic = syntheticEmbedding(1536, 3, 2, 99);
    const diffTopic = syntheticEmbedding(1536, 19, 8, 99);

    expect(a1.length).toBe(1536);
    expect(Array.from(a1)).toEqual(Array.from(a2));

    const dot = (x: Float32Array, y: Float32Array) => {
      let s = 0;
      for (let i = 0; i < x.length; i++) s += x[i]! * y[i]!;
      return s;
    };
    expect(dot(a1, a1)).toBeCloseTo(1.0, 4);
    expect(dot(a1, sameTopic)).toBeGreaterThan(dot(a1, diffTopic) + 0.3);

    const q1 = embedSyntheticQueryText('aurora scheduler update', 1536, 42);
    const q2 = embedSyntheticQueryText('aurora scheduler update', 1536, 42);
    expect(Array.from(q1)).toEqual(Array.from(q2));
  });

  test('buildSourceShares sums to 1 and buildQueryWorkload honors parameterized family mix deterministically', () => {
    const shares = buildSourceShares(5);
    expect(shares).toHaveLength(5);
    expect(shares.reduce((a, b) => a + b, 0)).toBeCloseTo(1.0, 6);
    expect(shares[0]!).toBeGreaterThan(shares[4]!);

    const w1 = buildQueryWorkload(100, ['s0', 's1', 's2'], DEFAULT_QUERY_MIX, 281393);
    const w2 = buildQueryWorkload(100, ['s0', 's1', 's2'], DEFAULT_QUERY_MIX, 281393);
    expect(w1).toEqual(w2);
    expect(new Set(w1.map(q => q.family)).size).toBe(5);
  });

  test('parsePgTimeoutLog classifies all 4 SQL fingerprints and computeDualDenominatorRates computes both denominators', () => {
    const sampleLog = [
      '2026-12-16 05:00:01.000 UTC [42] ERROR:  canceling statement due to statement timeout',
      '2026-12-16 05:00:01.000 UTC [42] STATEMENT:  WITH ann AS MATERIALIZED (SELECT id FROM content_chunks ORDER BY embedding <=> $1 LIMIT 500) SELECT * FROM ann',
      '2026-12-16 05:00:01.500 UTC [46] ERROR:  canceling statement due to statement timeout',
      '2026-12-16 05:00:01.500 UTC [46] STATEMENT:  WITH scope_scan AS MATERIALIZED (SELECT cc.id FROM content_chunks cc) SELECT * FROM scope_scan',
      '2026-12-16 05:00:02.000 UTC [43] ERROR:  canceling statement due to statement timeout',
      '2026-12-16 05:00:02.000 UTC [43] STATEMENT:  WITH hnsw_candidates AS (SELECT id FROM content_chunks) SELECT * FROM hnsw_candidates',
      '2026-12-16 05:00:03.000 UTC [44] ERROR:  canceling statement due to statement timeout',
      '2026-12-16 05:00:03.000 UTC [44] STATEMENT:  WITH ranked_chunks AS (SELECT page_id, chunk_id, score, bounded_rows FROM bounded) SELECT * FROM ranked_chunks',
      '2026-12-16 05:00:04.000 UTC [45] ERROR:  canceling statement due to statement timeout',
      '2026-12-16 05:00:04.000 UTC [45] STATEMENT:  SELECT count(*) FROM pages WHERE search_vector @@ websearch_to_tsquery($1)',
    ].join('\n');

    const parsed = parsePgTimeoutLog(sampleLog);
    expect(parsed).toEqual({
      total_57014: 5,
      ann_materialized: 1,
      scope_scan: 1,
      hnsw_candidates: 1,
      ranked_chunks: 1,
      other_search: 1,
    });

    const rates = computeDualDenominatorRates(parsed, 500);
    expect(rates).toEqual({
      comparable_searches: 500,
      targeted_vector_keyword_57014: 4,
      all_search_57014: 5,
      targeted_per_1k: 8,
      all_per_1k: 10,
    });
  });

  test('computeRecallAtK and summarizeLatencies compute accurate metrics', () => {
    expect(computeRecallAtK([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [1, 3, 5, 7, 9, 11, 12, 13, 14, 15], 10)).toBeCloseTo(0.5, 6);
    expect(computeRecallAtK([1, 2, 3], [3, 2, 1], 10)).toBe(1);
    const lat = summarizeLatencies([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    expect(lat.p50_ms).toBe(50);
    expect(lat.p95_ms).toBe(100);
    expect(lat.mean_ms).toBe(55);
  });
});
