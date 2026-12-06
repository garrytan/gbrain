/**
 * Unit and offline end-to-end tests for the 50x2 negation & contradiction
 * minimal-pairs benchmark and S9 cosine band calibrator (GST-5397 / GST-5401).
 *
 * Strictly keyless: zero external provider calls. HTTP client tests bind only to
 * a local loopback stub upstream with dummy tokens.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLOCKED_FIXTURE_NAME_DIGESTS,
  COMMITTED_DATASET_SHA256,
  DatasetValidationError,
  EXPECTED_COUNTS,
  EXPLICIT_NEGATION_CUE_RE,
  IMPLICIT_FORBIDDEN_NEGATION_RE,
  NEUTRAL_YES_NO_QUERY_RE,
  computeDatasetSha256,
  extractCorpusDocuments,
  extractPairwiseQueries,
  findBlockedFixtureTokens,
  loadNegationPairsDataset,
  validateNegationPairsDataset,
  type CorpusDocument,
  type NegationMinimalPair,
  type NegationPairsDataset,
  type PairwiseQuery,
} from '../../eval/benchmarks/negation-pairs/loader.ts';
import { BudgetExceededError, BudgetRun, initLedger } from '../../eval/runner/budget-ledger.ts';
import {
  DEFAULT_KEYLESS_OUTPUT_DIR,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_RERANKER_MODEL,
  DOOBIDOO_PROPOSED_BAND,
  EMBEDDING_MODEL_SPECS,
  RERANKER_FAIL_OPEN_ABORT_CODE,
  RERANKER_FAIL_OPEN_EXIT_CODE,
  RerankerFailOpenAbortError,
  SHIPPED_S9_BAND,
  MAX_BOOTSTRAP_DRAWS,
  assertSecureProviderBaseUrl,
  checkpointModelSlug,
  computePairedContrast,
  computeRrfRanking,
  isLoopbackHostname,
  computePreRerankCoverage,
  cosineSimilarity,
  runNegationPairsBenchmark,
  sanitizeErrorCodeToken,
  createKeylessEmbedder,
  createKeylessMockReranker,
  createLiveEmbedder,
  createLiveVoyageReranker,
  evaluateNegationPairsModel,
  evaluateS9Band,
  inCosineBand,
  parseNegationPairsCli,
  renderSummaryMarkdown,
  runCli,
  runStrictRerank,
  summarizeCosineDistribution,
  sweepS9Bands,
  wilsonInterval,
  type Embedder,
  type PairwiseDecisionRecord,
  type RankedDoc,
  type Reranker,
} from '../../eval/runner/negation-pairs.ts';
import { loadReceipt } from '../../eval/runner/receipt.ts';
import { startStubUpstream } from '../../eval/runner/stub-upstream.ts';
import { checkNegationPairs } from '../../eval/runner/validate-data.ts';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'negation-pairs-test-'));
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 1. Dataset counts, cues, SHA-256 digest & public safety ─────────

describe('50x2 negation-pairs dataset & loader', () => {
  const dataset = loadNegationPairsDataset();

  test('enforces exact 50x2 + 15 counts (25 explicit + 25 implicit + 15 distractors)', () => {
    expect(dataset.counts).toEqual(EXPECTED_COUNTS);
    expect(dataset.pairs).toHaveLength(50);
    expect(dataset.pairs.filter(p => p.kind === 'explicit_negation')).toHaveLength(25);
    expect(dataset.pairs.filter(p => p.kind === 'implicit_contradiction')).toHaveLength(25);
    expect(dataset.distractors).toHaveLength(15);

    const corpus = extractCorpusDocuments(dataset);
    const queries = extractPairwiseQueries(dataset);
    expect(corpus).toHaveLength(115);
    expect(new Set(corpus.map(d => d.id)).size).toBe(115);
    expect(queries).toHaveLength(100);
    expect(new Set(queries.map(q => q.id)).size).toBe(100);
    expect(queries.filter(q => q.polarity === 'affirmative')).toHaveLength(50);
    expect(queries.filter(q => q.polarity === 'negated')).toHaveLength(50);

    // Every pair is linked to at least one domain-matched distractor
    const coveredPairs = new Set(dataset.distractors.flatMap(d => d.related_pair_ids));
    expect(coveredPairs.size).toBe(50);
  });

  test('explicit negations carry explicit cues; implicit contradictions carry zero explicit negation tokens', () => {
    for (const pair of dataset.pairs) {
      if (pair.kind === 'explicit_negation') {
        expect(EXPLICIT_NEGATION_CUE_RE.test(pair.negated_doc)).toBe(true);
      } else {
        expect(IMPLICIT_FORBIDDEN_NEGATION_RE.test(pair.negated_doc)).toBe(false);
      }
    }
  });

  test('dataset SHA-256 digest is deterministic and catches tampering', () => {
    expect(dataset.dataset_sha256).toBe(computeDatasetSha256(dataset));
    expect(checkNegationPairs().failures).toEqual([]);

    const tampered: NegationPairsDataset = structuredClone(dataset);
    tampered.pairs[0]!.affirmative_doc = `${tampered.pairs[0]!.affirmative_doc} Extra sentence.`;
    expect(() => validateNegationPairsDataset(tampered)).toThrow(/dataset_sha256 mismatch/);
  });

  test('enforces public safety and rejects blocked fixture name token and PII', () => {
    // Verify committed corpus contains zero blocked fixture name tokens
    for (const doc of extractCorpusDocuments(dataset)) {
      expect(findBlockedFixtureTokens(doc.text)).toEqual([]);
    }
    for (const q of extractPairwiseQueries(dataset)) {
      expect(findBlockedFixtureTokens(q.query)).toEqual([]);
    }

    // Construct the blocked token from char codes so the literal string never lives in source
    const blockedToken = String.fromCharCode(83, 116, 101, 112, 104, 97, 110, 105, 101);
    const hits = findBlockedFixtureTokens(`Meeting notes with ${blockedToken} on Tuesday`);
    expect(hits).toHaveLength(1);
    expect(BLOCKED_FIXTURE_NAME_DIGESTS.has(hits[0]!)).toBe(true);

    const mutatedName: NegationPairsDataset = structuredClone(dataset);
    mutatedName.pairs[12]!.affirmative_doc = `${blockedToken} uses toasted sesame oil in weekday meal prep.`;
    mutatedName.dataset_sha256 = computeDatasetSha256(mutatedName);
    expect(() => validateNegationPairsDataset(mutatedName)).toThrow(DatasetValidationError);
    expect(() => validateNegationPairsDataset(mutatedName)).toThrow(/disallowed fixture name/);

    const mutatedPii: NegationPairsDataset = structuredClone(dataset);
    mutatedPii.distractors[0]!.text = 'Contact ops-lead@example.org for database schema migrations.';
    mutatedPii.dataset_sha256 = computeDatasetSha256(mutatedPii);
    expect(() => validateNegationPairsDataset(mutatedPii)).toThrow(/email-like/);
  });
});

// ─── 2. Pre-rerank candidate-pool coverage (Invariant #1) ────────────

describe('pre-rerank candidate-pool coverage invariant', () => {
  test('computes target, foil, and both-in-pool coverage separately per pair kind', () => {
    const queries: PairwiseQuery[] = [
      {
        id: 'np-01-q-pos', pair_id: 'np-01', pair_kind: 'explicit_negation', polarity: 'affirmative',
        domain: 'infra', entity: 'A', query: 'q1', target_doc_id: 'np-01-pos', foil_doc_id: 'np-01-neg',
      },
      {
        id: 'np-01-q-neg', pair_id: 'np-01', pair_kind: 'explicit_negation', polarity: 'negated',
        domain: 'infra', entity: 'A', query: 'q2', target_doc_id: 'np-01-neg', foil_doc_id: 'np-01-pos',
      },
      {
        id: 'np-26-q-pos', pair_id: 'np-26', pair_kind: 'implicit_contradiction', polarity: 'affirmative',
        domain: 'infra', entity: 'B', query: 'q3', target_doc_id: 'np-26-pos', foil_doc_id: 'np-26-neg',
      },
    ];
    const rank = (ids: string[]): RankedDoc[] =>
      ids.map((doc_id, idx) => ({ doc_id, score: 1 / (idx + 1), rank: idx + 1 }));

    const rrfRankings = new Map<string, RankedDoc[]>([
      ['np-01-q-pos', rank(['np-01-pos', 'np-01-neg', 'dist-01'])], // both in top-2
      ['np-01-q-neg', rank(['np-01-neg', 'dist-01', 'np-01-pos'])], // target only in top-2
      ['np-26-q-pos', rank(['dist-01', 'np-26-neg', 'np-26-pos'])], // foil only in top-2
    ]);
    const cosRankings = new Map<string, RankedDoc[]>([
      ['np-01-q-pos', rank(['np-01-pos', 'np-01-neg', 'dist-01'])],
      ['np-01-q-neg', rank(['np-01-pos', 'np-01-neg', 'dist-01'])],
      ['np-26-q-pos', rank(['np-26-pos', 'np-26-neg', 'dist-01'])],
    ]);

    const cov = computePreRerankCoverage(queries, rrfRankings, cosRankings, 2);
    expect(cov.measured_stage).toBe('pre_rerank');
    expect(cov.pool_k).toBe(2);
    expect(cov.rrf_pool.total).toBe(3);
    expect(cov.rrf_pool.target_in_pool).toBe(2);
    expect(cov.rrf_pool.foil_in_pool).toBe(2);
    expect(cov.rrf_pool.both_in_pool).toBe(1);
    expect(cov.rrf_pool.by_kind.explicit_negation.both_in_pool).toBe(1);
    expect(cov.rrf_pool.by_kind.implicit_contradiction.target_in_pool).toBe(0);
    expect(cov.raw_cosine_pool.both_in_pool).toBe(3);
  });

  test('measures pre-rerank coverage strictly before the first reranker invocation', async () => {
    const dataset = loadNegationPairsDataset();
    const embedder = createKeylessEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024']);
    const events: string[] = [];
    const baseReranker = createKeylessMockReranker();
    const spyReranker: Reranker = {
      model: baseReranker.model,
      mode: 'keyless',
      async rerank(query, documents) {
        if (!events.includes('first_rerank')) events.push('first_rerank');
        return baseReranker.rerank(query, documents);
      },
    };

    const res = await evaluateNegationPairsModel({
      dataset,
      embedder,
      reranker: spyReranker,
      poolK: 10,
      bootstrapDraws: 1000,
      onPreRerankCoverage(cov) {
        events.push(`pre_rerank:${cov.measured_stage}:${cov.pool_k}`);
      },
    });

    expect(events).toEqual(['pre_rerank:pre_rerank:10', 'first_rerank']);
    expect(res.pre_rerank_coverage.measured_stage).toBe('pre_rerank');
    expect(res.reranker_calls_succeeded).toBe(100);
  });
});

// ─── 3. Fail-closed abort on reranker fallback (Invariant #2) ────────

describe('fail-closed abort on fail-open reranker fallback', () => {
  const docs = ['Doc alpha', 'Doc beta', 'Doc gamma'];

  test('aborts on signaled fallback / degraded / passThrough / skipped flags', async () => {
    for (const flag of ['fallback', 'degraded', 'passThrough', 'skipped'] as const) {
      const badReranker: Reranker = {
        model: DEFAULT_RERANKER_MODEL,
        mode: 'keyless',
        async rerank() {
          return {
            model: DEFAULT_RERANKER_MODEL,
            results: docs.map((_, index) => ({ index, relevance_score: 0.5 })),
            [flag]: true,
            fallbackReason: `simulated ${flag}`,
          };
        },
      };
      await expect(runStrictRerank('np-01-q-pos', 'test query', docs, badReranker)).rejects.toMatchObject({
        name: 'RerankerFailOpenAbortError',
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        exitCode: RERANKER_FAIL_OPEN_EXIT_CODE,
        reason: 'fallback_signaled',
        queryId: 'np-01-q-pos',
      });
    }
  });

  test('aborts on empty result set, malformed item, duplicate index, NaN score, incomplete coverage, and thrown error', async () => {
    const cases: Array<{ label: string; expectedReason: string; reranker: Reranker }> = [
      {
        label: 'empty_result_set',
        expectedReason: 'empty_result_set',
        reranker: { model: DEFAULT_RERANKER_MODEL, mode: 'keyless', async rerank() { return { model: DEFAULT_RERANKER_MODEL, results: [] }; } },
      },
      {
        label: 'out_of_bounds_index',
        expectedReason: 'malformed_shape',
        reranker: { model: DEFAULT_RERANKER_MODEL, mode: 'keyless', async rerank() { return { model: DEFAULT_RERANKER_MODEL, results: [{ index: 99, relevance_score: 0.9 }] }; } },
      },
      {
        label: 'duplicate_index',
        expectedReason: 'malformed_shape',
        reranker: {
          model: DEFAULT_RERANKER_MODEL,
          mode: 'keyless',
          async rerank() {
            return {
              model: DEFAULT_RERANKER_MODEL,
              results: [{ index: 0, relevance_score: 0.9 }, { index: 0, relevance_score: 0.8 }, { index: 1, relevance_score: 0.7 }],
            };
          },
        },
      },
      {
        label: 'nan_score',
        expectedReason: 'malformed_shape',
        reranker: {
          model: DEFAULT_RERANKER_MODEL,
          mode: 'keyless',
          async rerank() {
            return {
              model: DEFAULT_RERANKER_MODEL,
              results: [{ index: 0, relevance_score: Number.NaN }, { index: 1, relevance_score: 0.5 }, { index: 2, relevance_score: 0.4 }],
            };
          },
        },
      },
      {
        label: 'incomplete_coverage',
        expectedReason: 'incomplete_coverage',
        reranker: {
          model: DEFAULT_RERANKER_MODEL,
          mode: 'keyless',
          async rerank() {
            return {
              model: DEFAULT_RERANKER_MODEL,
              results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.4 }],
            };
          },
        },
      },
      {
        label: 'thrown_exception',
        expectedReason: 'provider_exception',
        reranker: {
          model: DEFAULT_RERANKER_MODEL,
          mode: 'keyless',
          async rerank() { throw new Error('upstream socket hang up'); },
        },
      },
    ];

    for (const c of cases) {
      await expect(runStrictRerank('np-07-q-neg', 'test query', docs, c.reranker)).rejects.toMatchObject({
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        exitCode: RERANKER_FAIL_OPEN_EXIT_CODE,
        reason: c.expectedReason,
        queryId: 'np-07-q-neg',
      });
    }
  });

  test('live HTTP adapters work against loopback stub upstream and abort fail-closed on HTTP 500 or empty data', async () => {
    const stub = await startStubUpstream();
    try {
      const dummyEnv = {
        VOYAGE_API_KEY: 'stub-voyage-token',
        OPENAI_API_KEY: 'stub-openai-token',
        VOYAGE_BASE_URL: `${stub.upstreams.voyage}/v1`,
        OPENAI_BASE_URL: `${stub.upstreams.openai}/v1`,
      };

      const voyageEmbedder = createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], { env: dummyEnv });
      const openaiEmbedder = createLiveEmbedder(EMBEDDING_MODEL_SPECS['text-embedding-3-large@1536'], { env: dummyEnv });
      const vVecs = await voyageEmbedder.embed(['hello world', 'goodbye world'], 'document');
      const oVecs = await openaiEmbedder.embed(['hello world'], 'query');
      expect(vVecs).toHaveLength(2);
      expect(vVecs[0]).toHaveLength(1024);
      expect(oVecs).toHaveLength(1);
      expect(oVecs[0]).toHaveLength(1536);

      const liveReranker = createLiveVoyageReranker({ env: dummyEnv });
      const okScores = await runStrictRerank('np-01-q-pos', 'hello', docs, liveReranker);
      expect(okScores.size).toBe(3);

      // Force HTTP 500 from loopback stub -> must abort fail-closed with RERANKER_FAIL_OPEN_ABORT
      stub.respond('voyage.rerank', () => ({ status: 500, body: { error: 'backend overloaded' } }));
      await expect(runStrictRerank('np-02-q-pos', 'hello', docs, liveReranker)).rejects.toMatchObject({
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        reason: 'http_error',
        queryId: 'np-02-q-pos',
      });

      // Force empty data[] -> must abort fail-closed (never pass through baseline!)
      stub.respond('voyage.rerank', () => ({ status: 200, body: { object: 'list', data: [], model: 'rerank-3-lite' } }));
      await expect(runStrictRerank('np-03-q-neg', 'hello', docs, liveReranker)).rejects.toMatchObject({
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        reason: 'empty_result_set',
        queryId: 'np-03-q-neg',
      });

      // Missing API key -> must abort fail-closed before issuing any request
      const noKeyReranker = createLiveVoyageReranker({ env: { VOYAGE_BASE_URL: `${stub.upstreams.voyage}/v1` } });
      await expect(runStrictRerank('np-04-q-pos', 'hello', docs, noKeyReranker)).rejects.toMatchObject({
        code: RERANKER_FAIL_OPEN_ABORT_CODE,
        reason: 'missing_api_key',
        queryId: 'np-04-q-pos',
      });
    } finally {
      stub.close();
    }
  });
});

// ─── 4. Cosine percentiles & S9 { min, max } band sweep math ─────────

describe('cosine distribution & S9 band calibration math', () => {
  test('computes exact cosine similarity and percentiles', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 10);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 10);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 10);
    expect(cosineSimilarity([3, 4], [6, 8])).toBeCloseTo(1, 10);

    const vals = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
    const dist = summarizeCosineDistribution(vals);
    expect(dist.n).toBe(10);
    expect(dist.min).toBe(0.1);
    expect(dist.p50).toBe(0.55);
    expect(dist.p90).toBe(0.91);
    expect(dist.max).toBe(1.0);
    expect(dist.mean).toBe(0.55);
  });

  test('inCosineBand applies half-open [min, max) semantics and unbounded [min, null)', () => {
    expect(inCosineBand(0.80, SHIPPED_S9_BAND)).toBe(true);
    expect(inCosineBand(0.799, SHIPPED_S9_BAND)).toBe(false);
    expect(inCosineBand(0.999, SHIPPED_S9_BAND)).toBe(true);

    expect(inCosineBand(0.40, DOOBIDOO_PROPOSED_BAND)).toBe(true);
    expect(inCosineBand(0.749, DOOBIDOO_PROPOSED_BAND)).toBe(true);
    expect(inCosineBand(0.75, DOOBIDOO_PROPOSED_BAND)).toBe(false); // upper bound exclusive
  });

  test('sweepS9Bands separates high-cosine explicit negations, mid-cosine implicit contradictions, and low-cosine distractors', () => {
    // Build synthetic 2D unit vectors with exact controlled angles:
    //   explicit pair (p1): cos = 0.88 (dropped by [0.40, 0.75), kept by [0.55, null))
    //   implicit pair (p2): cos = 0.62 (dropped by [0.80, null), kept by [0.55, null))
    //   distractor (d1):    cos ~ 0.20 against p1/p2 docs (below 0.55)
    const unit = (angleRad: number): number[] => [Math.cos(angleRad), Math.sin(angleRad)];
    const pair1: NegationMinimalPair = {
      id: 'np-01', kind: 'explicit_negation', domain: 'd', entity: 'E1',
      affirmative_doc_id: 'np-01-pos', affirmative_doc: 'a', negated_doc_id: 'np-01-neg', negated_doc: 'b',
      affirmative_query_id: 'np-01-q-pos', affirmative_query: 'qa', negated_query_id: 'np-01-q-neg', negated_query: 'qb',
      contrast_cue: 'c',
    };
    const pair2: NegationMinimalPair = {
      id: 'np-02', kind: 'implicit_contradiction', domain: 'd', entity: 'E2',
      affirmative_doc_id: 'np-02-pos', affirmative_doc: 'c', negated_doc_id: 'np-02-neg', negated_doc: 'd',
      affirmative_query_id: 'np-02-q-pos', affirmative_query: 'qc', negated_query_id: 'np-02-q-neg', negated_query: 'qd',
      contrast_cue: 'c',
    };
    const docs: CorpusDocument[] = [
      { id: 'np-01-pos', text: 'a', role: 'affirmative', pair_id: 'np-01', pair_kind: 'explicit_negation', domain: 'd', entity: 'E1' },
      { id: 'np-01-neg', text: 'b', role: 'negated', pair_id: 'np-01', pair_kind: 'explicit_negation', domain: 'd', entity: 'E1' },
      { id: 'np-02-pos', text: 'c', role: 'affirmative', pair_id: 'np-02', pair_kind: 'implicit_contradiction', domain: 'd', entity: 'E2' },
      { id: 'np-02-neg', text: 'd', role: 'negated', pair_id: 'np-02', pair_kind: 'implicit_contradiction', domain: 'd', entity: 'E2' },
      { id: 'dist-01', text: 'x', role: 'distractor', pair_id: null, pair_kind: null, domain: 'd', entity: 'E1' },
    ];
    // Place pairs in orthogonal 5D subspaces so cross-pair similarity is 0 and distractor cos <= 0.20
    const docVectors = new Map<string, readonly number[]>([
      ['np-01-pos', [1, 0, 0, 0, 0]],
      ['np-01-neg', [0.88, Math.sqrt(1 - 0.88 ** 2), 0, 0, 0]],
      ['np-02-pos', [0, 0, 1, 0, 0]],
      ['np-02-neg', [0, 0, 0.62, Math.sqrt(1 - 0.62 ** 2), 0]],
      ['dist-01', [0.20, 0, 0.20, 0, Math.sqrt(1 - 0.08)]],
    ]);

    const explicitSims = [cosineSimilarity(docVectors.get('np-01-pos')!, docVectors.get('np-01-neg')!)];
    const implicitSims = [cosineSimilarity(docVectors.get('np-02-pos')!, docVectors.get('np-02-neg')!)];
    const hardDistractorSims = [
      cosineSimilarity(docVectors.get('np-01-pos')!, docVectors.get('dist-01')!),
      cosineSimilarity(docVectors.get('np-01-neg')!, docVectors.get('dist-01')!),
      cosineSimilarity(docVectors.get('np-02-pos')!, docVectors.get('dist-01')!),
      cosineSimilarity(docVectors.get('np-02-neg')!, docVectors.get('dist-01')!),
    ];
    expect(unit(0)).toEqual([1, 0]);

    const sweep = sweepS9Bands({
      explicitSims,
      implicitSims,
      hardDistractorSims,
      allDistractorSims: hardDistractorSims,
      corpusDocs: docs,
      docVectors,
      pairs: [pair1, pair2],
    });

    // Shipped [0.80, null) catches explicit (0.88) and misses implicit (0.62) -> 50% recall
    expect(sweep.shipped_default.explicit_recall).toBe(1);
    expect(sweep.shipped_default.implicit_recall).toBe(0);
    expect(sweep.shipped_default.contradiction_recall).toBe(0.5);

    // Doobidoo [0.40, 0.75) catches implicit (0.62) and DROPS explicit (0.88) -> 50% recall
    expect(sweep.doobidoo_proposed.explicit_recall).toBe(0);
    expect(sweep.doobidoo_proposed.implicit_recall).toBe(1);
    expect(sweep.doobidoo_proposed.contradiction_recall).toBe(0.5);

    // Optimal band achieves 100% recall, 0% hard-distractor FPR, F1=1, F2=1, max=null (unbounded above!)
    expect(sweep.recommended_f1.contradiction_recall).toBe(1);
    expect(sweep.recommended_f1.hard_distractor_fpr).toBe(0);
    expect(sweep.recommended_f1.f1).toBe(1);
    expect(sweep.recommended_f1.band.max).toBeNull();
    expect(sweep.recommended_f1.band.min).toBe(0.6);
    expect(sweep.recommended_f1.s9_limit5_partner_recall).toBe(1);

    // Verify evaluateS9Band directly matches
    const direct = evaluateS9Band({
      band: { min: 0.60, max: null },
      explicitSims,
      implicitSims,
      hardDistractorSims,
      allDistractorSims: hardDistractorSims,
      corpusDocs: docs,
      docVectors,
      pairs: [pair1, pair2],
    });
    expect(direct.f2).toBe(1);
  });
});

// ─── 5. Pairwise accuracy, Wilson CI, paired CI & McNemar p-value ────

describe('pairwise accuracy & paired statistical contrasts', () => {
  test('Wilson interval and exact McNemar + cluster-bootstrap paired CI match analytical values', () => {
    const [lo, hi] = wilsonInterval(80, 100);
    expect(lo).toBeGreaterThan(0.71);
    expect(lo).toBeLessThan(0.72);
    expect(hi).toBeGreaterThan(0.86);
    expect(hi).toBeLessThan(0.87);

    // 50 minimal pairs x 2 polarities = 100 decisions:
    // Baseline gets 80/100; treatment flips 10 pairs' negated query from 0 -> 1 (10 wins, 0 losses)
    const decisions: PairwiseDecisionRecord[] = [];
    for (let i = 1; i <= 50; i++) {
      const pid = `np-${String(i).padStart(2, '0')}`;
      const kind = i <= 25 ? 'explicit_negation' : 'implicit_contradiction';
      const baseNeg: 0 | 1 = i <= 20 ? 0 : 1;
      const rerankNeg: 0 | 1 = i <= 10 ? 1 : baseNeg; // 10 strict wins, 0 losses
      decisions.push({
        query_id: `${pid}-q-pos`, pair_id: pid, pair_kind: kind, polarity: 'affirmative',
        target_doc_id: `${pid}-pos`, foil_doc_id: `${pid}-neg`,
        pre_rerank_rrf_target_in_pool: true, pre_rerank_rrf_foil_in_pool: true, pre_rerank_rrf_both_in_pool: true,
        raw_cosine_target: 0.9, raw_cosine_foil: 0.8, raw_cosine_target_rank: 1, raw_cosine_foil_rank: 2, raw_cosine_tied: false, raw_cosine_correct: 1,
        rrf_target_rank: 1, rrf_foil_rank: 2, rrf_tied: false, rrf_correct: 1,
        rerank_target_rank: 1, rerank_foil_rank: 2, rerank_target_score: 0.95, rerank_foil_score: 0.4, rerank_tied: false, rerank_correct: 1,
      });
      decisions.push({
        query_id: `${pid}-q-neg`, pair_id: pid, pair_kind: kind, polarity: 'negated',
        target_doc_id: `${pid}-neg`, foil_doc_id: `${pid}-pos`,
        pre_rerank_rrf_target_in_pool: true, pre_rerank_rrf_foil_in_pool: true, pre_rerank_rrf_both_in_pool: true,
        raw_cosine_target: baseNeg ? 0.9 : 0.7, raw_cosine_foil: 0.8, raw_cosine_target_rank: baseNeg ? 1 : 2, raw_cosine_foil_rank: baseNeg ? 2 : 1, raw_cosine_tied: false, raw_cosine_correct: baseNeg,
        rrf_target_rank: baseNeg ? 1 : 2, rrf_foil_rank: baseNeg ? 2 : 1, rrf_tied: false, rrf_correct: baseNeg,
        rerank_target_rank: rerankNeg ? 1 : 2, rerank_foil_rank: rerankNeg ? 2 : 1,
        rerank_target_score: rerankNeg ? 0.95 : 0.3, rerank_foil_score: 0.5, rerank_tied: false, rerank_correct: rerankNeg,
      });
    }

    const contrast = computePairedContrast(
      decisions,
      d => d.raw_cosine_correct,
      d => d.rerank_correct,
      { seed: 20261206, draws: 2000 },
    );
    expect(contrast.n_decisions).toBe(100);
    expect(contrast.n_clusters).toBe(50);
    expect(contrast.mean_a).toBe(0.8);
    expect(contrast.mean_b).toBe(0.9);
    expect(contrast.delta).toBe(0.1);
    expect(contrast.mcnemar.wins).toBe(10);
    expect(contrast.mcnemar.losses).toBe(0);
    // Exact two-sided binomial p for 10 wins / 0 losses = 2 * 0.5^10 = 0.001953125
    expect(contrast.mcnemar.p_two_sided).toBeCloseTo(2 / 1024, 5);
    expect(contrast.ci95).not.toBeNull();
    expect(contrast.ci95![0]).toBeGreaterThan(0);
    expect(contrast.ci95![1]).toBeLessThanOrEqual(0.2);
  });
});

// ─── 6. CLI guards, paid-window enforcement & keyless E2E run ────────

describe('CLI guards, paid-window enforcement & keyless E2E', () => {
  test('rejects unknown flags, suspended/unsupported models, and live --simulate-reranker-fallback', () => {
    expect(() => parseNegationPairsCli(['--keyles'])).toThrow(/unknown flag/);
    expect(() => parseNegationPairsCli(['--keyless', '--models', 'gpt-4o'])).toThrow(/unsupported embedding model/);
    expect(() => parseNegationPairsCli(['--keyless', '--models', 'gpt-6.2-sol'])).toThrow(/unsupported embedding model/);
    expect(() => parseNegationPairsCli(['--keyless', '--reranker', 'openai:gpt-4o-mini'])).toThrow(/unsupported --reranker/);
    expect(() => parseNegationPairsCli(['--simulate-reranker-fallback', 'empty_result_set'])).toThrow(/only allowed with --keyless/);
  });

  test('refuses live mode without --paid-window, --window-cap-usd, and open --budget-run-id within cap', async () => {
    const outDir = join(tmpRoot, 'paid-refused');
    // Missing paid-window & budget-run-id -> exit 2
    expect(await runCli(['--output', outDir])).toBe(2);

    // Open a ledger run whose cap exceeds --window-cap-usd -> exit 2
    const ledgerPath = join(tmpRoot, 'test-ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'unit test cap' });
    const run = BudgetRun.open({ runner: 'negation-pairs-test', budgetUsd: 10, estimateUsd: 1, ledgerPath });
    try {
      const code = await runCli([
        '--output', outDir,
        '--paid-window', 'np-test-unit',
        '--window-cap-usd', '5',
        '--budget-ledger', ledgerPath,
        '--budget-run-id', run.runId,
      ]);
      expect(code).toBe(2);
    } finally {
      run.close();
    }
  });

  test('keyless E2E run makes zero network calls, writes valid v2 receipt, report.json, and clean summary.md', async () => {
    const outDir = join(tmpRoot, 'keyless-e2e');
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('keyless run must never invoke fetch');
    }) as unknown as typeof fetch;

    try {
      const code = await runCli(['--keyless', '--output', outDir, '--bootstrap-draws', '1000']);
      expect(code).toBe(0);
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const receiptFile = join(outDir, 'receipt.json');
    const reportFile = join(outDir, 'report.json');
    const summaryFile = join(outDir, 'summary.md');
    expect(existsSync(receiptFile)).toBe(true);
    expect(existsSync(reportFile)).toBe(true);
    expect(existsSync(summaryFile)).toBe(true);

    const receipt = loadReceipt(receiptFile);
    expect(receipt.run_status).toBe('completed');
    expect(receipt.verdict).toBe('pass');
    expect(receipt.n_total).toBe(200);
    expect(receipt.n_scored).toBe(200);
    expect(receipt.cost?.usd).toBe(0);

    const report = JSON.parse(readFileSync(reportFile, 'utf8'));
    expect(report.invariants.pre_rerank_coverage_measured).toBe(true);
    expect(report.invariants.reranker_fail_open_aborted).toBe(false);
    expect(report.invariants.reranker_fallbacks_observed).toBe(0);
    expect(report.invariants.reranker_calls_succeeded).toBe(200);
    expect(Object.keys(report.models)).toEqual(['voyage-4@1024', 'text-embedding-3-large@1536']);

    const summaryMd = readFileSync(summaryFile, 'utf8');
    expect(summaryMd).toBe(renderSummaryMarkdown(report));
    expect(summaryMd).toContain('voyage-4@1024');
    expect(summaryMd).toContain('text-embedding-3-large@1536');
    expect(summaryMd).toContain('voyage:rerank-3-lite');
    // Public repo hygiene (R79): zero dollar figures in summary markdown
    expect(summaryMd).not.toMatch(/\$\s?\d/);
  }, 30_000);

  test('keyless E2E run aborts fail-closed with exit code 3, cleans stale artifacts, and emits error receipt on simulated reranker fallback', async () => {
    const outDir = join(tmpRoot, 'keyless-abort');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'report.json'), '{"stale":true}', 'utf8');
    writeFileSync(join(outDir, 'summary.md'), '# stale', 'utf8');

    const code = await runCli([
      '--keyless',
      '--output', outDir,
      '--bootstrap-draws', '1000',
      '--simulate-reranker-fallback', 'fallback_signaled',
    ]);
    expect(code).toBe(RERANKER_FAIL_OPEN_EXIT_CODE);

    const receipt = loadReceipt(join(outDir, 'receipt.json'));
    expect(receipt.run_status).toBe('error');
    expect(receipt.verdict).toBeUndefined();
    expect(receipt.n_scored).toBe(0);
    expect(receipt.errors[0]?.message).toContain(RERANKER_FAIL_OPEN_ABORT_CODE);
    const data = receipt.data as Record<string, unknown>;
    expect(data?.abort_code).toBe(RERANKER_FAIL_OPEN_ABORT_CODE);
    const inv = data?.invariants as Record<string, unknown>;
    expect(inv?.pre_rerank_coverage_measured).toBe(true);
    expect(inv?.reranker_fallbacks_observed).toBe(1);
    expect(existsSync(join(outDir, 'report.json'))).toBe(false);
    expect(existsSync(join(outDir, 'summary.md'))).toBe(false);
  }, 30_000);
});

// ─── 7. Round 2 hardening regressions (review findings) ──────────────

describe('Round 2 hardening regressions', () => {
  test('committed dataset pins SHA-256, has zero neutral yes/no queries, enforces ordering & exact same-entity distractors', () => {
    const ds = loadNegationPairsDataset();
    expect(ds.dataset_sha256).toBe(COMMITTED_DATASET_SHA256);

    for (const p of ds.pairs) {
      expect(NEUTRAL_YES_NO_QUERY_RE.test(p.affirmative_query)).toBe(false);
      expect(NEUTRAL_YES_NO_QUERY_RE.test(p.negated_query)).toBe(false);
    }

    const pairEntity = new Map(ds.pairs.map(p => [p.id, p.entity]));
    for (const d of ds.distractors) {
      for (const pid of d.related_pair_ids) {
        expect(d.entity).toBe(pairEntity.get(pid)!);
      }
    }

    // Reject neutral yes/no query phrasing
    const withYesNo = structuredClone(ds);
    withYesNo.pairs[0]!.affirmative_query = 'Confirm whether Meridian Cloud uses PostgreSQL 16?';
    withYesNo.dataset_sha256 = computeDatasetSha256(withYesNo);
    expect(() => validateNegationPairsDataset(withYesNo)).toThrow(DatasetValidationError);

    // Reject out-of-order kind placement (implicit at np-01 / explicit at np-26)
    const swappedOrder = structuredClone(ds);
    const tmp = swappedOrder.pairs[0]!;
    swappedOrder.pairs[0] = {
      ...swappedOrder.pairs[25]!,
      id: 'np-01',
      affirmative_doc_id: 'np-01-pos',
      negated_doc_id: 'np-01-neg',
      affirmative_query_id: 'np-01-q-pos',
      negated_query_id: 'np-01-q-neg',
    };
    swappedOrder.pairs[25] = {
      ...tmp,
      id: 'np-26',
      affirmative_doc_id: 'np-26-pos',
      negated_doc_id: 'np-26-neg',
      affirmative_query_id: 'np-26-q-pos',
      negated_query_id: 'np-26-q-neg',
    };
    swappedOrder.dataset_sha256 = computeDatasetSha256(swappedOrder);
    expect(() => validateNegationPairsDataset(swappedOrder)).toThrow(DatasetValidationError);

    // Reject cross-entity distractor linkage
    const crossEntity = structuredClone(ds);
    crossEntity.distractors[0]!.entity = 'Different Synthetic Corp';
    crossEntity.dataset_sha256 = computeDatasetSha256(crossEntity);
    expect(() => validateNegationPairsDataset(crossEntity)).toThrow(DatasetValidationError);
  });

  test('live HTTP reranker preserves fallback/degraded/passThrough/skipped flags and verifies response model', async () => {
    const stubFetch = (payload: unknown): typeof fetch =>
      (async () => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

    for (const badPayload of [
      { model: 'rerank-3-lite', fallback: true, data: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }] },
      { model: 'rerank-3-lite', degraded: true, data: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }] },
      { model: 'rerank-3-lite', pass_through: true, data: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }] },
      { model: 'rerank-3-lite', skipped: true, data: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }] },
      { model: 'wrong-reranker-v0', data: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }] },
    ]) {
      const reranker = createLiveVoyageReranker({
        model: DEFAULT_RERANKER_MODEL,
        env: { VOYAGE_API_KEY: 'dummy-key' },
        baseUrl: 'http://127.0.0.1:19999/v1',
        fetchImpl: stubFetch(badPayload),
      });
      await expect(runStrictRerank('q-test', 'query', ['doc a', 'doc b'], reranker)).rejects.toBeInstanceOf(
        RerankerFailOpenAbortError,
      );
    }
  });

  test('provider clients require HTTPS for non-loopback hosts before sending Bearer credentials', () => {
    expect(() => assertSecureProviderBaseUrl('http://api.voyageai.com/v1', 'VOYAGE_BASE_URL')).toThrow('https://');
    expect(() => assertSecureProviderBaseUrl('http://api.openai.com/v1', 'OPENAI_BASE_URL')).toThrow('https://');
    expect(assertSecureProviderBaseUrl('https://api.voyageai.com/v1', 'VOYAGE_BASE_URL').isLoopback).toBe(false);
    expect(assertSecureProviderBaseUrl('http://127.0.0.1:8080/v1', 'VOYAGE_BASE_URL').isLoopback).toBe(true);
    expect(assertSecureProviderBaseUrl('http://localhost:8080/v1', 'VOYAGE_BASE_URL').isLoopback).toBe(true);

    expect(() =>
      createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
        env: { VOYAGE_API_KEY: 'dummy-key' },
        baseUrl: 'http://api.voyageai.com/v1',
      }),
    ).toThrow('https://');
    expect(() =>
      createLiveVoyageReranker({
        env: { VOYAGE_API_KEY: 'dummy-key' },
        baseUrl: 'http://api.voyageai.com/v1',
      }),
    ).toThrow('https://');
  });

  test('createLiveEmbedder rejects string or missing indices instead of falling back to array position', async () => {
    const dim = EMBEDDING_MODEL_SPECS['voyage-4@1024'].dimensions;
    const vec = new Array<number>(dim).fill(0.01);
    const badFetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            { index: '1', embedding: vec },
            { index: '0', embedding: vec },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    const emb = createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
      env: { VOYAGE_API_KEY: 'dummy-key' },
      baseUrl: 'http://127.0.0.1:19999/v1',
      fetchImpl: badFetch,
    });
    await expect(emb.embed(['doc0', 'doc1'], 'document')).rejects.toThrow(/non-integer or missing index/);
  });

  test('BudgetExceededError propagates untouched through live reranker and runStrictRerank (never misclassified as fail-open)', async () => {
    const budgetFetch = (async () => {
      throw new BudgetExceededError('cap exhausted');
    }) as unknown as typeof fetch;

    const liveReranker = createLiveVoyageReranker({
      env: { VOYAGE_API_KEY: 'dummy-key' },
      baseUrl: 'http://127.0.0.1:19999/v1',
      fetchImpl: budgetFetch,
    });
    await expect(runStrictRerank('q-cap', 'query', ['doc a'], liveReranker)).rejects.toBeInstanceOf(
      BudgetExceededError,
    );

    const directReranker: Reranker = {
      model: DEFAULT_RERANKER_MODEL,
      mode: 'live',
      rerank: async () => {
        throw new BudgetExceededError('cap exhausted');
      },
    };
    await expect(runStrictRerank('q-cap', 'query', ['doc a'], directReranker)).rejects.toBeInstanceOf(
      BudgetExceededError,
    );
  });

  test('S9 LIMIT 5 applies proposals-store same-entity filter so cross-entity docs cannot evict partner', () => {
    const pair: NegationMinimalPair = {
      id: 'np-01',
      kind: 'explicit_negation',
      domain: 'infra',
      entity: 'EntityAlpha',
      affirmative_doc_id: 'np-01-pos',
      affirmative_doc: 'EntityAlpha uses Postgres.',
      negated_doc_id: 'np-01-neg',
      negated_doc: 'EntityAlpha does not use Postgres.',
      affirmative_query_id: 'np-01-q-pos',
      affirmative_query: 'Note stating EntityAlpha uses Postgres.',
      negated_query_id: 'np-01-q-neg',
      negated_query: 'Note stating EntityAlpha does not use Postgres.',
      contrast_cue: 'uses vs does not use',
    };
    const docs: CorpusDocument[] = [
      { id: 'np-01-pos', text: pair.affirmative_doc, role: 'affirmative', pair_id: 'np-01', pair_kind: 'explicit_negation', domain: 'infra', entity: 'EntityAlpha' },
      { id: 'np-01-neg', text: pair.negated_doc, role: 'negated', pair_id: 'np-01', pair_kind: 'explicit_negation', domain: 'infra', entity: 'EntityAlpha' },
      // 6 foreign-entity docs with even higher cosine (~0.99) than the partner (~0.85)
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `foreign-${i}`,
        text: `Foreign doc ${i}`,
        role: 'distractor' as const,
        pair_id: null,
        pair_kind: null,
        domain: 'infra',
        entity: 'EntityBeta',
      })),
    ];
    const vectors = new Map<string, readonly number[]>([
      ['np-01-pos', [1, 0]],
      ['np-01-neg', [0.85, Math.sqrt(1 - 0.85 ** 2)]],
      ...Array.from({ length: 6 }, (_, i): [string, readonly number[]] => [
        `foreign-${i}`,
        [0.99, Math.sqrt(1 - 0.99 ** 2)],
      ]),
    ]);

    const res = evaluateS9Band({
      band: SHIPPED_S9_BAND,
      explicitSims: [0.85],
      implicitSims: [],
      hardDistractorSims: [],
      allDistractorSims: [],
      corpusDocs: docs,
      docVectors: vectors,
      pairs: [pair],
    });
    // Same-entity LIMIT 5 finds partner in both directions (2/2 = 1.0), whereas corpus-wide LIMIT 5 is evicted by 6 foreign docs (0/2 = 0.0)!
    expect(res.s9_limit5_partner_recall).toBe(1);
    expect(res.s9_limit5_corpus_partner_recall).toBe(0);
  });

  test('rerank score ties are scored consistently with served order and tie counts are disclosed', async () => {
    const ds = loadNegationPairsDataset();
    const tiedReranker: Reranker = {
      model: 'voyage:rerank-2.5',
      mode: 'keyless',
      rerank: async (_q, docs) => ({
        model: 'voyage:rerank-2.5',
        results: docs.map((_, index) => ({ index, relevance_score: 0.5 })),
      }),
    };
    const modelRep = await evaluateNegationPairsModel({
      dataset: ds,
      embedder: createKeylessEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024']),
      reranker: tiedReranker,
      bootstrapDraws: 1000,
    });
    for (const d of modelRep.decisions) {
      expect(d.raw_cosine_correct).toBe(d.raw_cosine_target_rank < d.raw_cosine_foil_rank ? 1 : 0);
      expect(d.rrf_correct).toBe(d.rrf_target_rank < d.rrf_foil_rank ? 1 : 0);
      expect(d.rerank_correct).toBe(d.rerank_target_rank < d.rerank_foil_rank ? 1 : 0);
    }
    expect(modelRep.pairwise_ranking.rerank.ties).toBeGreaterThan(0);

    // Dynamic reranker header & clustered sign-flip primary p-value in summary markdown
    const md = renderSummaryMarkdown({
      schema_version: 'negation-pairs-report/v1',
      mode: 'keyless',
      publishable: false,
      publishable_blockers: ['keyless_mode'],
      reranker_model: 'voyage:rerank-2.5',
      dataset_sha256: ds.dataset_sha256,
      dataset_counts: ds.counts,
      pool_k: 20,
      bootstrap_seed: 20261206,
      bootstrap_draws: 1000,
      invariants: {
        pre_rerank_coverage_measured: true,
        reranker_fail_open_aborted: false,
        reranker_calls_succeeded: 100,
        reranker_fallbacks_observed: 0,
      },
      models: { 'voyage-4@1024': modelRep },
      decision_summary: [
        {
          embedding_model: 'voyage-4@1024',
          recommended_s9_band_f2: modelRep.s9_band_calibration.recommended_f2.band,
          recommended_s9_band_f1: modelRep.s9_band_calibration.recommended_f1.band,
          shipped_default_recall: modelRep.s9_band_calibration.shipped_default.contradiction_recall,
          doobidoo_proposed_recall: modelRep.s9_band_calibration.doobidoo_proposed.contradiction_recall,
          recommended_f2_recall: modelRep.s9_band_calibration.recommended_f2.contradiction_recall,
          recommended_f2_hard_distractor_fpr: modelRep.s9_band_calibration.recommended_f2.hard_distractor_fpr,
          raw_cosine_accuracy: modelRep.pairwise_ranking.raw_cosine.overall.accuracy,
          rrf_accuracy: modelRep.pairwise_ranking.rrf.overall.accuracy,
          rerank_accuracy: modelRep.pairwise_ranking.rerank.overall.accuracy,
          raw_cosine_ties: modelRep.pairwise_ranking.raw_cosine.ties,
          rrf_ties: modelRep.pairwise_ranking.rrf.ties,
          rerank_ties: modelRep.pairwise_ranking.rerank.ties,
          rerank_vs_raw_cosine_delta: modelRep.pairwise_ranking.contrasts.rerank_vs_raw_cosine.overall.delta,
          rerank_vs_raw_cosine_p_sign_flip: modelRep.pairwise_ranking.contrasts.rerank_vs_raw_cosine.overall.p_sign_flip,
          rerank_vs_raw_cosine_mcnemar_p_unadjusted: modelRep.pairwise_ranking.contrasts.rerank_vs_raw_cosine.overall.mcnemar.p_two_sided,
          rerank_vs_rrf_delta: modelRep.pairwise_ranking.contrasts.rerank_vs_rrf.overall.delta,
          rerank_vs_rrf_p_sign_flip: modelRep.pairwise_ranking.contrasts.rerank_vs_rrf.overall.p_sign_flip,
          rerank_vs_rrf_mcnemar_p_unadjusted: modelRep.pairwise_ranking.contrasts.rerank_vs_rrf.overall.mcnemar.p_two_sided,
          pre_rerank_both_in_pool_rate: modelRep.pre_rerank_coverage.rrf_pool.both_rate,
        },
      ],
    });
    expect(md).toContain('`voyage:rerank-2.5`');
    expect(md).not.toContain('`voyage:rerank-3-lite`');
    expect(md).toContain('Pair-Clustered Sign-Flip');
    expect(md).toContain('unadj');
  }, 30_000);

  test('CLI rejects duplicate --models, missing value before another --flag, separates keyless/paid default dirs, and handles bad dataset path cleanly', async () => {
    expect(() => parseNegationPairsCli(['--keyless', '--models', 'voyage-4@1024,voyage-4@1024'])).toThrow(/duplicate/);
    expect(() => parseNegationPairsCli(['--output', '--keyless'])).toThrow(/requires a value/);
    expect(parseNegationPairsCli(['--keyless']).outputDir).toBe(DEFAULT_KEYLESS_OUTPUT_DIR);
    expect(parseNegationPairsCli([]).outputDir).toBe(DEFAULT_OUTPUT_DIR);

    // Bad dataset path returns non-zero cleanly without uncaught rejection
    const badCode = await runCli(['--keyless', '--dataset', join(tmpRoot, 'does-not-exist.json')]);
    expect(badCode).not.toBe(0);
  });

  test('preflight missing-key abort records pre_rerank_coverage_measured: false and fallbacks: 0, and paid mode refuses overwriting existing artifacts', async () => {
    const ledgerPath = join(tmpRoot, 'preflight-ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'preflight test cap' });
    const run = BudgetRun.open({ runner: 'negation-pairs-preflight', budgetUsd: 5, estimateUsd: 1, ledgerPath });
    const savedVoyage = process.env.VOYAGE_API_KEY;
    const savedOpenAi = process.env.OPENAI_API_KEY;
    try {
      delete process.env.VOYAGE_API_KEY;
      delete process.env.OPENAI_API_KEY;
      const outDir = join(tmpRoot, 'preflight-abort');
      const code = await runCli([
        '--output', outDir,
        '--paid-window', 'np-preflight-unit',
        '--window-cap-usd', '10',
        '--budget-ledger', ledgerPath,
        '--budget-run-id', run.runId,
      ]);
      expect(code).toBe(RERANKER_FAIL_OPEN_EXIT_CODE);
      const receipt = loadReceipt(join(outDir, 'receipt.json'));
      const inv = (receipt.data as Record<string, unknown>).invariants as Record<string, unknown>;
      expect(inv.pre_rerank_coverage_measured).toBe(false);
      expect(inv.reranker_fallbacks_observed).toBe(0);

      // Existing receipt in outDir causes subsequent paid invocation to refuse (exit 2) before spending
      const overwriteCode = await runCli([
        '--output', outDir,
        '--paid-window', 'np-preflight-unit',
        '--window-cap-usd', '10',
        '--budget-ledger', ledgerPath,
        '--budget-run-id', run.runId,
      ]);
      expect(overwriteCode).toBe(2);
    } finally {
      if (savedVoyage !== undefined) process.env.VOYAGE_API_KEY = savedVoyage;
      else delete process.env.VOYAGE_API_KEY;
      if (savedOpenAi !== undefined) process.env.OPENAI_API_KEY = savedOpenAi;
      else delete process.env.OPENAI_API_KEY;
      run.close();
    }
  });

  test('paid run against loopback stub and/or modified dataset marks publishable: false with explicit provenance blockers', async () => {
    const stub = await startStubUpstream();
    const ledgerPath = join(tmpRoot, 'loopback-ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'loopback provenance test' });
    const run = BudgetRun.open({ runner: 'negation-pairs-loopback', budgetUsd: 5, estimateUsd: 1, ledgerPath });
    const savedVoyageKey = process.env.VOYAGE_API_KEY;
    const savedVoyageUrl = process.env.VOYAGE_BASE_URL;
    try {
      process.env.VOYAGE_API_KEY = 'dummy-loopback-key';
      process.env.VOYAGE_BASE_URL = `${stub.upstreams.voyage}/v1`;

      // Write a self-consistent edited dataset whose SHA differs from COMMITTED_DATASET_SHA256
      const editedDs = structuredClone(loadNegationPairsDataset());
      editedDs.pairs[0]!.contrast_cue = 'uses vs does not use (edited)';
      editedDs.dataset_sha256 = computeDatasetSha256(editedDs);
      const editedPath = join(tmpRoot, 'edited-dataset.json');
      writeFileSync(editedPath, JSON.stringify(editedDs, null, 2), 'utf8');

      const outDir = join(tmpRoot, 'paid-loopback');
      const code = await runCli([
        '--models', 'voyage-4@1024',
        '--dataset', editedPath,
        '--output', outDir,
        '--bootstrap-draws', '1000',
        '--paid-window', 'np-loopback-unit',
        '--window-cap-usd', '10',
        '--budget-ledger', ledgerPath,
        '--budget-run-id', run.runId,
      ]);
      expect(code).toBe(0);
      const receipt = loadReceipt(join(outDir, 'receipt.json'));
      expect(receipt.run_status).toBe('completed');
      expect(receipt.publishable).toBe(false);
      const cfg = receipt.resolved_config as Record<string, unknown>;
      expect(cfg.dataset_matches_committed).toBe(false);
      expect(cfg.publishable_blockers).toContain('non_canonical_dataset_sha256');
      expect(cfg.publishable_blockers).toContain('loopback_voyage_base_url');
      expect(cfg.publishable_blockers).toContain('zero_paid_ledger_requests');

      // Summary markdown and report.json carry the same finalized provenance (never claim "live provider calibration" on a stub)
      const repJson = JSON.parse(readFileSync(join(outDir, 'report.json'), 'utf8'));
      expect(repJson.publishable).toBe(false);
      expect(repJson.publishable_blockers).toContain('loopback_voyage_base_url');
      const summaryMd = readFileSync(join(outDir, 'summary.md'), 'utf8');
      expect(summaryMd).toContain('non-publishable calibration');
      expect(summaryMd).not.toContain('live provider calibration (publishable=true)');

      // Keyless run pointed at an existing paid directory must refuse (exit 2) and preserve paid report.json
      const keylessClobber = await runCli(['--keyless', '--output', outDir, '--simulate-reranker-fallback', 'fallback_signaled']);
      expect(keylessClobber).toBe(2);
      expect(existsSync(join(outDir, 'report.json'))).toBe(true);
    } finally {
      if (savedVoyageKey !== undefined) process.env.VOYAGE_API_KEY = savedVoyageKey;
      else delete process.env.VOYAGE_API_KEY;
      if (savedVoyageUrl !== undefined) process.env.VOYAGE_BASE_URL = savedVoyageUrl;
      else delete process.env.VOYAGE_BASE_URL;
      run.close();
      await stub.close();
    }
  }, 30_000);

  test('Pass 2 hardening: fallback_reason without boolean aborts, HTTP errors scrub bodies, embedder checks model, 127/8 loopback parity, S9 nearest-5-before-band, bootstrap cap, and lockfile exclusivity', async () => {
    // 1. Non-empty fallback_reason without boolean flag must abort fail-closed
    const reasonOnlyFetch = (async () =>
      new Response(
        JSON.stringify({
          model: 'rerank-3-lite',
          fallback_reason: 'upstream_unavailable',
          data: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const r1 = createLiveVoyageReranker({
      env: { VOYAGE_API_KEY: 'dummy-key' },
      baseUrl: 'http://127.0.0.1:19999/v1',
      fetchImpl: reasonOnlyFetch,
    });
    await expect(runStrictRerank('q-reason', 'query', ['doc a', 'doc b'], r1)).rejects.toBeInstanceOf(
      RerankerFailOpenAbortError,
    );

    // 2. Upstream 401 echoing sensitive body text must NOT leak raw upstream text into error messages
    const canaryMarker = ['canary', 'upstream', 'echo', 'marker'].join('-');
    const echo401Fetch = (async () =>
      new Response(
        JSON.stringify({ error: { type: 'authentication_error', code: 'invalid_api_key', message: `Rejected header: ${canaryMarker}` } }),
        { status: 401, headers: { 'content-type': 'application/json', 'x-request-id': 'req_abc123' } },
      )) as unknown as typeof fetch;
    const r401 = createLiveVoyageReranker({
      env: { VOYAGE_API_KEY: canaryMarker },
      baseUrl: 'http://127.0.0.1:19999/v1',
      fetchImpl: echo401Fetch,
    });
    let rerankErrMsg = '';
    try {
      await runStrictRerank('q-401', 'query', ['doc a'], r401);
    } catch (err) {
      rerankErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(rerankErrMsg).toContain('HTTP 401');
    expect(rerankErrMsg).toContain('request_id=req_abc123');
    expect(rerankErrMsg).toContain('code=invalid_api_key');
    expect(rerankErrMsg).not.toContain(canaryMarker);

    const e401 = createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
      env: { VOYAGE_API_KEY: canaryMarker },
      baseUrl: 'http://127.0.0.1:19999/v1',
      fetchImpl: echo401Fetch,
    });
    let embErrMsg = '';
    try {
      await e401.embed(['hello'], 'document');
    } catch (err) {
      embErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(embErrMsg).toContain('HTTP 401');
    expect(embErrMsg).not.toContain(canaryMarker);

    // 3. Embedder rejects mismatched response model before consuming vectors
    const dim = EMBEDDING_MODEL_SPECS['voyage-4@1024'].dimensions;
    const wrongModelFetch = (async () =>
      new Response(
        JSON.stringify({
          model: 'voyage-3',
          data: [{ index: 0, embedding: new Array<number>(dim).fill(0.01) }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const eWrong = createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
      env: { VOYAGE_API_KEY: 'dummy-key' },
      baseUrl: 'http://127.0.0.1:19999/v1',
      fetchImpl: wrongModelFetch,
    });
    await expect(eWrong.embed(['hello'], 'document')).rejects.toThrow(/model mismatch/);

    // 4. Loopback classification matches budget-ledger across all 127/8, 0.0.0.0, ::1, and IPv4-mapped loopback
    expect(isLoopbackHostname('127.0.0.2')).toBe(true);
    expect(isLoopbackHostname('127.255.255.254')).toBe(true);
    expect(isLoopbackHostname('0.0.0.0')).toBe(true);
    expect(isLoopbackHostname('[::ffff:7f00:1]')).toBe(true);
    expect(assertSecureProviderBaseUrl('https://127.0.0.2/v1', 'VOYAGE_BASE_URL').isLoopback).toBe(true);
    expect(isLoopbackHostname('api.voyageai.com')).toBe(false);

    // 5. S9 LIMIT 5 takes nearest 5 same-entity neighbors BEFORE band screen (matching proposals-store.ts:103-105),
    //    while s9_limit5_sql_band_partner_recall reports the proposed SQL-pushed backfilling variant separately
    const pair: NegationMinimalPair = {
      id: 'np-01',
      kind: 'implicit_contradiction',
      domain: 'infra',
      entity: 'EntityBand',
      affirmative_doc_id: 'np-01-pos',
      affirmative_doc: 'EntityBand uses Go.',
      negated_doc_id: 'np-01-neg',
      negated_doc: 'EntityBand uses Rust.',
      affirmative_query_id: 'np-01-q-pos',
      affirmative_query: 'Note stating EntityBand uses Go.',
      negated_query_id: 'np-01-q-neg',
      negated_query: 'Note stating EntityBand uses Rust.',
      contrast_cue: 'Go vs Rust',
    };
    const docs: CorpusDocument[] = [
      { id: 'np-01-pos', text: pair.affirmative_doc, role: 'affirmative', pair_id: 'np-01', pair_kind: 'implicit_contradiction', domain: 'infra', entity: 'EntityBand' },
      { id: 'np-01-neg', text: pair.negated_doc, role: 'negated', pair_id: 'np-01', pair_kind: 'implicit_contradiction', domain: 'infra', entity: 'EntityBand' },
      // 5 same-entity near-duplicates with cosine ~0.95 (above 0.75 upper bound) plus partner at 0.65 (6th nearest!)
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `near-dup-${i}`,
        text: `Near dup ${i}`,
        role: 'distractor' as const,
        pair_id: null,
        pair_kind: null,
        domain: 'infra',
        entity: 'EntityBand',
      })),
    ];
    const vecs = new Map<string, readonly number[]>([
      ['np-01-pos', [1, 0]],
      ['np-01-neg', [0.65, Math.sqrt(1 - 0.65 ** 2)]],
      ...Array.from({ length: 5 }, (_, i): [string, readonly number[]] => [
        `near-dup-${i}`,
        [0.95, Math.sqrt(1 - 0.95 ** 2)],
      ]),
    ]);
    const bandRes = evaluateS9Band({
      band: DOOBIDOO_PROPOSED_BAND, // [0.40, 0.75)
      explicitSims: [],
      implicitSims: [0.65],
      hardDistractorSims: [],
      allDistractorSims: [],
      corpusDocs: docs,
      docVectors: vecs,
      pairs: [pair],
    });
    // For both np-01-pos (cos 0.95) and np-01-neg (cos ~0.85), all 5 near-dups sit above 0.75 and fill LIMIT 5,
    // so pinned proposals-store cannot return the 0.65 partner (0/2 = 0), whereas SQL-pushed band backfilling returns it in both directions (2/2 = 1.0)!
    expect(bandRes.s9_limit5_partner_recall).toBe(0);
    expect(bandRes.s9_limit5_sql_band_partner_recall).toBe(1);

    // 6. --bootstrap-draws enforces practical upper bound (MAX_BOOTSTRAP_DRAWS) at CLI preflight
    expect(() => parseNegationPairsCli(['--keyless', '--bootstrap-draws', '4294967296'])).toThrow(
      new RegExp(`between 1000 and ${MAX_BOOTSTRAP_DRAWS}`),
    );
    expect(parseNegationPairsCli(['--keyless', '--bootstrap-draws', String(MAX_BOOTSTRAP_DRAWS)]).bootstrapDraws).toBe(
      MAX_BOOTSTRAP_DRAWS,
    );

    // 7. Paid launch refuses an output directory already locked by another active run (exit 2)
    const lockedDir = join(tmpRoot, 'paid-locked');
    mkdirSync(lockedDir, { recursive: true });
    writeFileSync(join(lockedDir, '.negation-pairs.lock'), '{"pid":999999}\n', 'utf8');
    const lockLedger = join(tmpRoot, 'lock-ledger.sqlite');
    initLedger({ ledgerPath: lockLedger, programCapUsd: 10, reason: 'lock test' });
    const lockRun = BudgetRun.open({ runner: 'negation-pairs-lock', budgetUsd: 5, estimateUsd: 1, ledgerPath: lockLedger });
    try {
      const code = await runCli([
        '--output', lockedDir,
        '--paid-window', 'np-lock-unit',
        '--window-cap-usd', '10',
        '--budget-ledger', lockLedger,
        '--budget-run-id', lockRun.runId,
      ]);
      expect(code).toBe(2);
    } finally {
      lockRun.close();
    }
  });
});

describe('Pass 3 hardening regressions (Ex 14)', () => {
  test('outside-voice#1: live embedder and reranker resolve globalThis.fetch at call time when fetchImpl is omitted', async () => {
    const dim = EMBEDDING_MODEL_SPECS['voyage-4@1024'].dimensions;
    const embedder = createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
      env: { VOYAGE_API_KEY: 'dummy-voyage-token' },
      baseUrl: 'http://127.0.0.1:19998/v1',
    });
    const reranker = createLiveVoyageReranker({
      env: { VOYAGE_API_KEY: 'dummy-voyage-token' },
      baseUrl: 'http://127.0.0.1:19998/v1',
    });

    const interceptedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      interceptedUrls.push(url);
      if (url.endsWith('/embeddings')) {
        return new Response(
          JSON.stringify({
            model: 'voyage-4',
            data: [{ index: 0, embedding: Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0)) }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          model: 'rerank-3-lite',
          data: [{ index: 0, relevance_score: 0.9 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const vecs = await embedder.embed(['hello'], 'document');
      expect(vecs).toHaveLength(1);
      const rr = await reranker.rerank('hello', ['doc a']);
      expect(rr.results).toHaveLength(1);
      expect(interceptedUrls).toEqual([
        'http://127.0.0.1:19998/v1/embeddings',
        'http://127.0.0.1:19998/v1/rerank',
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('outside-voice#2 & red-team#1: keyless mode acquires .negation-pairs.lock and refuses locked or partial paid directories', async () => {
    // 1. Active lockfile blocks concurrent keyless run without deleting the existing lock
    const lockedDir = join(tmpRoot, 'keyless-blocked-by-lock');
    mkdirSync(lockedDir, { recursive: true });
    const lockPath = join(lockedDir, '.negation-pairs.lock');
    const lockContent = '{"pid":888888,"mode":"paid"}\n';
    writeFileSync(lockPath, lockContent, 'utf8');
    const lockCode = await runCli(['--keyless', '--output', lockedDir]);
    expect(lockCode).toBe(2);
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(lockContent);
    expect(existsSync(join(lockedDir, 'receipt.json'))).toBe(false);

    // 2. Partial paid report.json (before receipt.json lands) blocks keyless overwrite
    const partialPaidDir = join(tmpRoot, 'keyless-blocked-by-report');
    mkdirSync(partialPaidDir, { recursive: true });
    writeFileSync(join(partialPaidDir, 'report.json'), JSON.stringify({ mode: 'paid', publishable: false }), 'utf8');
    const partialCode = await runCli(['--keyless', '--output', partialPaidDir]);
    expect(partialCode).toBe(2);
    expect(existsSync(join(partialPaidDir, 'receipt.json'))).toBe(false);

    // 3. Existing checkpoints/ directory blocks keyless overwrite
    const ckptPaidDir = join(tmpRoot, 'keyless-blocked-by-checkpoints');
    mkdirSync(join(ckptPaidDir, 'checkpoints'), { recursive: true });
    writeFileSync(join(ckptPaidDir, 'checkpoints', 'voyage-4_1024.embeddings.json'), '{}', 'utf8');
    const ckptCode = await runCli(['--keyless', '--output', ckptPaidDir]);
    expect(ckptCode).toBe(2);
    expect(existsSync(join(ckptPaidDir, 'checkpoints', 'voyage-4_1024.embeddings.json'))).toBe(true);
  });

  test('outside-voice#3: HTTP 200 fallbackReason strings pass through shared secret scrubber', async () => {
    const canary = ['canary', 'fallback', 'echo', 'marker'].join('-');
    const credLike = ['sk', 'synthetic', 'canary'].join('_');
    expect(sanitizeErrorCodeToken('upstream_unavailable')).toBe('upstream_unavailable');
    expect(sanitizeErrorCodeToken('invalid_api_key')).toBe('invalid_api_key');
    expect(sanitizeErrorCodeToken(`Rejected header: ${canary}`)).toBeNull();
    expect(sanitizeErrorCodeToken(canary)).toBeNull();
    expect(sanitizeErrorCodeToken(credLike)).toBeNull();
    expect(sanitizeErrorCodeToken('err_1234567890')).toBeNull();

    // HTTP 200 response carrying sensitive text in fallback_reason still aborts fail-closed and scrubs the secret
    for (const rawReason of [`Rejected header: ${canary}`, canary, credLike]) {
      const fetchWithCanary = (async () =>
        new Response(
          JSON.stringify({
            model: 'rerank-3-lite',
            fallback_reason: rawReason,
            data: [{ index: 0, relevance_score: 0.9 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch;
      const rr = createLiveVoyageReranker({
        env: { VOYAGE_API_KEY: canary },
        baseUrl: 'http://127.0.0.1:19997/v1',
        fetchImpl: fetchWithCanary,
      });
      let errMsg = '';
      try {
        await runStrictRerank('q-scrub', 'query', ['doc a'], rr);
      } catch (err) {
        expect(err).toBeInstanceOf(RerankerFailOpenAbortError);
        errMsg = (err as Error).message;
      }
      expect(errMsg).toContain('[redacted]');
      expect(errMsg).not.toContain(canary);
      expect(errMsg).not.toContain(credLike);
    }

    // Direct runStrictRerank call (bypassing createLiveVoyageReranker) also scrubs freeform fallbackReason
    const customReranker: Reranker = {
      model: DEFAULT_RERANKER_MODEL,
      mode: 'keyless',
      async rerank() {
        return {
          model: DEFAULT_RERANKER_MODEL,
          results: [{ index: 0, relevance_score: 0.5 }],
          fallback: true,
          fallbackReason: `Authorization rejected: ${canary}`,
        };
      },
    };
    let directErr = '';
    try {
      await runStrictRerank('q-direct', 'query', ['doc a'], customReranker);
    } catch (err) {
      expect(err).toBeInstanceOf(RerankerFailOpenAbortError);
      directErr = (err as Error).message;
    }
    expect(directErr).toContain('[redacted]');
    expect(directErr).not.toContain(canary);

    // Safe snake_case code token is preserved for diagnostics
    const safeReranker: Reranker = {
      model: DEFAULT_RERANKER_MODEL,
      mode: 'keyless',
      async rerank() {
        return {
          model: DEFAULT_RERANKER_MODEL,
          results: [{ index: 0, relevance_score: 0.5 }],
          fallbackReason: 'upstream_unavailable',
        };
      },
    };
    await expect(runStrictRerank('q-safe', 'query', ['doc a'], safeReranker)).rejects.toThrow(/upstream_unavailable/);
  });

  test('outside-voice#4: S9 band F2 objective optimizes LIMIT-5 + SQL-band candidate selection including same-entity non-partner FPs', () => {
    const pair1: NegationMinimalPair = {
      id: 'np-01', kind: 'explicit_negation', domain: 'infra', entity: 'SharedEnt',
      affirmative_doc_id: 'np-01-pos', affirmative_doc: 'SharedEnt enables cache.',
      negated_doc_id: 'np-01-neg', negated_doc: 'SharedEnt does not enable cache.',
      affirmative_query_id: 'np-01-q-pos', affirmative_query: 'Note stating SharedEnt enables cache.',
      negated_query_id: 'np-01-q-neg', negated_query: 'Note stating SharedEnt does not enable cache.',
      contrast_cue: 'enables vs does not enable',
    };
    const pair2: NegationMinimalPair = {
      id: 'np-02', kind: 'explicit_negation', domain: 'infra', entity: 'SharedEnt',
      affirmative_doc_id: 'np-02-pos', affirmative_doc: 'SharedEnt uses TLS.',
      negated_doc_id: 'np-02-neg', negated_doc: 'SharedEnt does not use TLS.',
      affirmative_query_id: 'np-02-q-pos', affirmative_query: 'Note stating SharedEnt uses TLS.',
      negated_query_id: 'np-02-q-neg', negated_query: 'Note stating SharedEnt does not use TLS.',
      contrast_cue: 'uses vs does not use',
    };
    const docs: CorpusDocument[] = [
      { id: 'np-01-pos', text: pair1.affirmative_doc, role: 'affirmative', pair_id: 'np-01', pair_kind: 'explicit_negation', domain: 'infra', entity: 'SharedEnt' },
      { id: 'np-01-neg', text: pair1.negated_doc, role: 'negated', pair_id: 'np-01', pair_kind: 'explicit_negation', domain: 'infra', entity: 'SharedEnt' },
      { id: 'np-02-pos', text: pair2.affirmative_doc, role: 'affirmative', pair_id: 'np-02', pair_kind: 'explicit_negation', domain: 'infra', entity: 'SharedEnt' },
      { id: 'np-02-neg', text: pair2.negated_doc, role: 'negated', pair_id: 'np-02', pair_kind: 'explicit_negation', domain: 'infra', entity: 'SharedEnt' },
    ];
    // Partners have cos ~0.85, while cross-pair same-entity docs have cos ~0.65.
    // Even with zero hardDistractorSims, [0.60, null) admits 2 non-partner FPs per swept doc (8 total),
    // whereas [0.80, null) admits 0 non-partner FPs and keeps 4/4 partner hits!
    const vectors = new Map<string, readonly number[]>([
      ['np-01-pos', [1, 0, 0]],
      ['np-01-neg', [0.85, Math.sqrt(1 - 0.85 ** 2), 0]],
      ['np-02-pos', [0.65, 0, Math.sqrt(1 - 0.65 ** 2)]],
      ['np-02-neg', [0.65, 0.35, Math.sqrt(1 - 0.65 ** 2 - 0.35 ** 2)]],
    ]);
    const sim1 = cosineSimilarity(vectors.get('np-01-pos')!, vectors.get('np-01-neg')!);
    const sim2 = cosineSimilarity(vectors.get('np-02-pos')!, vectors.get('np-02-neg')!);

    const broad = evaluateS9Band({
      band: { min: 0.60, max: null },
      explicitSims: [sim1, sim2],
      implicitSims: [],
      hardDistractorSims: [],
      allDistractorSims: [],
      corpusDocs: docs,
      docVectors: vectors,
      pairs: [pair1, pair2],
    });
    expect(broad.pairwise_f2).toBe(1);
    expect(broad.s9_limit5_non_partner_fp).toBeGreaterThan(0);
    expect(broad.s9_limit5_sql_band_non_partner_fp).toBe(broad.s9_limit5_non_partner_fp);
    expect(broad.s9_limit5_precision).toBeLessThan(1);
    expect(broad.f2).toBe(broad.s9_limit5_f2);
    expect(broad.f2).toBeLessThan(1);

    const sweep = sweepS9Bands({
      explicitSims: [sim1, sim2],
      implicitSims: [],
      hardDistractorSims: [],
      allDistractorSims: [],
      corpusDocs: docs,
      docVectors: vectors,
      pairs: [pair1, pair2],
    });
    expect(sweep.recommended_f2.band).toEqual({ min: 0.85, max: null });
    expect(sweep.recommended_f2.s9_limit5_partner_recall).toBe(1);
    expect(sweep.recommended_f2.s9_limit5_non_partner_fp).toBe(0);
    expect(sweep.recommended_f2.s9_limit5_f2).toBe(1);
    expect(sweep.recommended_sql_band_f2.band).toEqual({ min: 0.85, max: null });
    // Even when the partner ranks #1 in SQL-band, non-partner FPs at ranks #2..#limitK must still be counted
    expect(broad.s9_limit5_sql_band_partner_hits).toBe(4);
    expect(broad.s9_limit5_sql_band_non_partner_fp).toBeGreaterThanOrEqual(4);
  });

  test('outside-voice#5: computeRrfRanking uses 0-based list ranks matching pinned gbrain rrf-page-fusion.ts:80', () => {
    const vecRanked: RankedDoc[] = [
      { doc_id: 'doc-a', score: 0.9, rank: 1 },
      { doc_id: 'doc-b', score: 0.8, rank: 2 },
      { doc_id: 'doc-c', score: 0.7, rank: 3 },
    ];
    const bm25Ranked: RankedDoc[] = [
      { doc_id: 'doc-b', score: 4.0, rank: 1 },
      { doc_id: 'doc-a', score: 2.0, rank: 2 },
      { doc_id: 'doc-c', score: 0, rank: 3 },
    ];
    const fused = computeRrfRanking(vecRanked, bm25Ranked, 60);
    const byId = new Map(fused.map(r => [r.doc_id, r]));
    // 0-based formula 1/(60+rank0): rank 1 -> 1/60, rank 2 -> 1/61, rank 3 -> 1/62
    expect(byId.get('doc-a')!.score).toBeCloseTo(1 / 60 + 1 / 61, 12);
    expect(byId.get('doc-b')!.score).toBeCloseTo(1 / 61 + 1 / 60, 12);
    expect(byId.get('doc-c')!.score).toBeCloseTo(1 / 62, 12);
    // Exact tie on RRF score breaks by higher vector score -> doc-a rank 1, doc-b rank 2
    expect(fused.map(r => r.doc_id)).toEqual(['doc-a', 'doc-b', 'doc-c']);

    expect(() =>
      computeRrfRanking([{ doc_id: 'bad', score: 1, rank: 0 }], [], 60),
    ).toThrow(/1-based integer ranks/);
  });

  test('outside-voice#6: rejects all-zero embedding vectors in cosineSimilarity and createLiveEmbedder', async () => {
    expect(() => cosineSimilarity([0, 0, 0], [1, 0, 0])).toThrow(/all-zero/i);
    expect(() => cosineSimilarity([1, 0, 0], [0, 0, 0])).toThrow(/all-zero/i);

    const dim = EMBEDDING_MODEL_SPECS['voyage-4@1024'].dimensions;
    const zeroVecFetch = (async () =>
      new Response(
        JSON.stringify({
          model: 'voyage-4',
          data: [{ index: 0, embedding: new Array<number>(dim).fill(0) }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const embedder = createLiveEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024'], {
      env: { VOYAGE_API_KEY: 'dummy-key' },
      baseUrl: 'http://127.0.0.1:19996/v1',
      fetchImpl: zeroVecFetch,
    });
    await expect(embedder.embed(['hello'], 'document')).rejects.toThrow(/all-zero/i);
  });

  test('outside-voice#7: per-model checkpoints persist completed embeddings/reports across failure and resume cleanly', async () => {
    const dataset = loadNegationPairsDataset();
    const ckptDir = join(tmpRoot, 'multi-model-checkpoints');
    const baseVoyage = createKeylessEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024']);
    const baseOpenAi = createKeylessEmbedder(EMBEDDING_MODEL_SPECS['text-embedding-3-large@1536']);
    const baseReranker = createKeylessMockReranker();

    // Run 1: model 1 succeeds; model 2 fails during embedding -> model 1 checkpoints MUST remain on disk
    const failingOpenAi = {
      spec: baseOpenAi.spec,
      mode: 'keyless' as const,
      async embed(): Promise<number[][]> {
        throw new Error('simulated model-2 failure');
      },
    };
    await expect(
      runNegationPairsBenchmark({
        dataset,
        embedders: [baseVoyage, failingOpenAi],
        reranker: baseReranker,
        mode: 'keyless',
        bootstrapDraws: 1000,
        checkpointDir: ckptDir,
      }),
    ).rejects.toThrow(/simulated model-2 failure/);

    const m1Slug = checkpointModelSlug('voyage-4@1024');
    const m2Slug = checkpointModelSlug('text-embedding-3-large@1536');
    expect(existsSync(join(ckptDir, `${m1Slug}.embeddings.json`))).toBe(true);
    expect(existsSync(join(ckptDir, `${m1Slug}.model-report.json`))).toBe(true);
    expect(existsSync(join(ckptDir, `${m2Slug}.model-report.json`))).toBe(false);

    // Run 2: resume from ckptDir -> model 1 makes 0 embed & 0 rerank calls; model 2 completes normally
    let m1EmbedCalls = 0;
    let m2EmbedCalls = 0;
    let rerankCalls = 0;
    const resumedModels: string[] = [];
    const resumedReport = await runNegationPairsBenchmark({
      dataset,
      embedders: [
        {
          spec: baseVoyage.spec,
          mode: 'keyless',
          async embed(texts, inputType) {
            m1EmbedCalls++;
            return baseVoyage.embed(texts, inputType);
          },
        },
        {
          spec: baseOpenAi.spec,
          mode: 'keyless',
          async embed(texts, inputType) {
            m2EmbedCalls++;
            return baseOpenAi.embed(texts, inputType);
          },
        },
      ],
      reranker: {
        model: baseReranker.model,
        mode: 'keyless',
        async rerank(q, docs) {
          rerankCalls++;
          return baseReranker.rerank(q, docs);
        },
      },
      mode: 'keyless',
      bootstrapDraws: 1000,
      resumeCheckpointsDir: ckptDir,
      onModelResumed: id => resumedModels.push(id),
    });
    expect(resumedModels).toEqual(['voyage-4@1024']);
    expect(m1EmbedCalls).toBe(0);
    expect(m2EmbedCalls).toBe(2); // docs + queries for model 2 only
    expect(rerankCalls).toBe(100); // reranks for model 2 only
    expect(Object.keys(resumedReport.models)).toEqual(['voyage-4@1024', 'text-embedding-3-large@1536']);
    expect(resumedReport.invariants.pre_rerank_coverage_measured).toBe(true);

    // Embeddings-only checkpoint: fail during rerank on query #1, then resume -> 0 embed calls, 100 rerank calls
    const embOnlyDir = join(tmpRoot, 'embeddings-only-checkpoints');
    await expect(
      runNegationPairsBenchmark({
        dataset,
        embedders: [baseVoyage],
        reranker: createKeylessMockReranker({ simulateFallback: 'http_error' }),
        mode: 'keyless',
        bootstrapDraws: 1000,
        checkpointDir: embOnlyDir,
      }),
    ).rejects.toBeInstanceOf(RerankerFailOpenAbortError);
    expect(existsSync(join(embOnlyDir, `${m1Slug}.embeddings.json`))).toBe(true);
    expect(existsSync(join(embOnlyDir, `${m1Slug}.model-report.json`))).toBe(false);

    let embOnlyCalls = 0;
    let embOnlyReranks = 0;
    await runNegationPairsBenchmark({
      dataset,
      embedders: [
        {
          spec: baseVoyage.spec,
          mode: 'keyless',
          async embed(texts, inputType) {
            embOnlyCalls++;
            return baseVoyage.embed(texts, inputType);
          },
        },
      ],
      reranker: {
        model: baseReranker.model,
        mode: 'keyless',
        async rerank(q, docs) {
          embOnlyReranks++;
          return baseReranker.rerank(q, docs);
        },
      },
      mode: 'keyless',
      bootstrapDraws: 1000,
      resumeCheckpointsDir: embOnlyDir,
    });
    expect(embOnlyCalls).toBe(0);
    expect(embOnlyReranks).toBe(100);

    // Tampered checkpoint dataset_sha256 fails closed
    const badCkptDir = join(tmpRoot, 'tampered-checkpoints');
    mkdirSync(badCkptDir, { recursive: true });
    const rawCkpt = JSON.parse(readFileSync(join(ckptDir, `${m1Slug}.model-report.json`), 'utf8')) as Record<string, unknown>;
    rawCkpt.dataset_sha256 = '0'.repeat(64);
    writeFileSync(join(badCkptDir, `${m1Slug}.model-report.json`), JSON.stringify(rawCkpt), 'utf8');
    await expect(
      runNegationPairsBenchmark({
        dataset,
        embedders: [baseVoyage],
        reranker: baseReranker,
        mode: 'keyless',
        bootstrapDraws: 1000,
        resumeCheckpointsDir: badCkptDir,
      }),
    ).rejects.toThrow(/dataset_sha256 mismatch/);

    // Missing --resume-checkpoints directory fails closed with exit code 2
    const missingResumeCode = await runCli([
      '--keyless',
      '--output', join(tmpRoot, 'missing-resume-out'),
      '--resume-checkpoints', join(tmpRoot, 'no-such-ckpt-dir'),
    ]);
    expect(missingResumeCode).toBe(2);
  }, 30_000);

  test('multi-hop checkpoint resume preserves loopback, missing, and voyage reranker provenance blockers across 2+ hops', async () => {
    const dataset = loadNegationPairsDataset();
    const baseOpenAi = createKeylessEmbedder(EMBEDDING_MODEL_SPECS['text-embedding-3-large@1536']);
    const baseVoyage = createKeylessEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024']);
    const baseReranker = createKeylessMockReranker();
    const liveOpenAi: Embedder = { spec: baseOpenAi.spec, mode: 'live', embed: (t, k) => baseOpenAi.embed(t, k) };
    const liveVoyage: Embedder = { spec: baseVoyage.spec, mode: 'live', embed: (t, k) => baseVoyage.embed(t, k) };
    const liveReranker: Reranker = { model: baseReranker.model, mode: 'live', rerank: (q, d) => baseReranker.rerank(q, d) };
    const cleanOrigins = { openai: 'https://api.openai.com', voyage: 'https://api.voyageai.com' };
    const pin = 'github:garrytan/gbrain#testpin';

    // Hop A: paid run writes OpenAI embeddings checkpoint with loopback origin, then fails during reranking
    const dirA = join(tmpRoot, 'hop-a-loopback');
    await expect(
      runNegationPairsBenchmark({
        dataset,
        embedders: [liveOpenAi],
        reranker: { model: baseReranker.model, mode: 'live', async rerank() { throw new Error('boom-rerank'); } },
        mode: 'paid',
        bootstrapDraws: 1000,
        gbrainPin: pin,
        sourceRunId: 'run-a-loopback',
        checkpointDir: dirA,
        providerOrigins: { openai: 'http://127.0.0.1:18888', voyage: 'https://api.voyageai.com' },
      }),
    ).rejects.toThrow(/boom-rerank/);

    // Hop B: resumes Hop A with CLEAN origins -> raises loopback_checkpoint_openai_embed_origin AND must persist it into B's model-report checkpoint
    const dirB = join(tmpRoot, 'hop-b-clean');
    const blockersB: string[] = [];
    await runNegationPairsBenchmark({
      dataset,
      embedders: [liveOpenAi],
      reranker: liveReranker,
      mode: 'paid',
      bootstrapDraws: 1000,
      gbrainPin: pin,
      sourceRunId: 'run-b-clean',
      checkpointDir: dirB,
      resumeCheckpointsDir: dirA,
      providerOrigins: cleanOrigins,
      onCheckpointBlocker: b => blockersB.push(b),
    });
    expect(blockersB).toContain('loopback_checkpoint_openai_embed_origin');

    // Hop C: resumes Hop B with CLEAN origins -> MUST STILL raise loopback blockers (zero provenance laundering)
    const blockersC: string[] = [];
    const resumedRunIdsC: Record<string, string | undefined> = {};
    await runNegationPairsBenchmark({
      dataset,
      embedders: [liveOpenAi],
      reranker: liveReranker,
      mode: 'paid',
      bootstrapDraws: 1000,
      gbrainPin: pin,
      sourceRunId: 'run-c-clean',
      resumeCheckpointsDir: dirB,
      providerOrigins: cleanOrigins,
      onCheckpointBlocker: b => blockersC.push(b),
      onModelResumed: (id, src) => { resumedRunIdsC[id] = src; },
    });
    expect(blockersC).toContain('loopback_checkpoint_openai_embed_origin');
    expect(blockersC).toContain('loopback_checkpoint_openai_model_origin');
    expect(resumedRunIdsC['text-embedding-3-large@1536']).toBe('run-a-loopback');

    // Missing embeddings origin must also survive 2 hops (never replaced by Hop B's current clean origin)
    const dirMissingA = join(tmpRoot, 'hop-missing-a');
    mkdirSync(dirMissingA, { recursive: true });
    const oaiSlug = checkpointModelSlug('text-embedding-3-large@1536');
    const rawEmb = JSON.parse(readFileSync(join(dirA, `${oaiSlug}.embeddings.json`), 'utf8')) as Record<string, unknown>;
    delete rawEmb.provider_origin;
    delete rawEmb.provenance_blockers;
    writeFileSync(join(dirMissingA, `${oaiSlug}.embeddings.json`), JSON.stringify(rawEmb), 'utf8');

    const dirMissingB = join(tmpRoot, 'hop-missing-b');
    const missingBlockersB: string[] = [];
    await runNegationPairsBenchmark({
      dataset,
      embedders: [liveOpenAi],
      reranker: liveReranker,
      mode: 'paid',
      bootstrapDraws: 1000,
      gbrainPin: pin,
      checkpointDir: dirMissingB,
      resumeCheckpointsDir: dirMissingA,
      providerOrigins: cleanOrigins,
      onCheckpointBlocker: b => missingBlockersB.push(b),
    });
    expect(missingBlockersB).toContain('missing_checkpoint_openai_embed_origin');

    const missingBlockersC: string[] = [];
    await runNegationPairsBenchmark({
      dataset,
      embedders: [liveOpenAi],
      reranker: liveReranker,
      mode: 'paid',
      bootstrapDraws: 1000,
      gbrainPin: pin,
      resumeCheckpointsDir: dirMissingB,
      providerOrigins: cleanOrigins,
      onCheckpointBlocker: b => missingBlockersC.push(b),
    });
    expect(missingBlockersC).toContain('missing_checkpoint_openai_embed_origin');
    expect(missingBlockersC).toContain('missing_checkpoint_openai_model_origin');

    // Voyage clean embeddings + loopback reranker on Hop B must NOT be masked by clean embed origin on Hop C
    const dirVoyA = join(tmpRoot, 'hop-voy-a');
    await expect(
      runNegationPairsBenchmark({
        dataset,
        embedders: [liveVoyage],
        reranker: { model: baseReranker.model, mode: 'live', async rerank() { throw new Error('voy-rerank-fail'); } },
        mode: 'paid',
        bootstrapDraws: 1000,
        gbrainPin: pin,
        checkpointDir: dirVoyA,
        providerOrigins: cleanOrigins,
      }),
    ).rejects.toThrow(/voy-rerank-fail/);

    const dirVoyB = join(tmpRoot, 'hop-voy-b');
    await runNegationPairsBenchmark({
      dataset,
      embedders: [liveVoyage],
      reranker: liveReranker,
      mode: 'paid',
      bootstrapDraws: 1000,
      gbrainPin: pin,
      checkpointDir: dirVoyB,
      resumeCheckpointsDir: dirVoyA,
      providerOrigins: { voyage: 'http://127.0.0.1:18889' },
    });

    const voyBlockersC: string[] = [];
    await runNegationPairsBenchmark({
      dataset,
      embedders: [liveVoyage],
      reranker: liveReranker,
      mode: 'paid',
      bootstrapDraws: 1000,
      gbrainPin: pin,
      resumeCheckpointsDir: dirVoyB,
      providerOrigins: cleanOrigins,
      onCheckpointBlocker: b => voyBlockersC.push(b),
    });
    expect(voyBlockersC).toContain('loopback_checkpoint_voyage_rerank_origin');
  }, 30_000);

  test('checkpoint resume rejects benchmark_version/gbrain_pin mismatches and flags resumed paid receipts with cost_from_resumed_runs_not_included', async () => {
    const dataset = loadNegationPairsDataset();
    const baseVoyage = createKeylessEmbedder(EMBEDDING_MODEL_SPECS['voyage-4@1024']);
    const baseReranker = createKeylessMockReranker();
    const mSlug = checkpointModelSlug('voyage-4@1024');

    const srcDir = join(tmpRoot, 'ver-pin-src');
    await runNegationPairsBenchmark({
      dataset,
      embedders: [baseVoyage],
      reranker: baseReranker,
      mode: 'keyless',
      bootstrapDraws: 1000,
      benchmarkVersion: '0.5.0',
      gbrainPin: 'github:garrytan/gbrain#pinA',
      checkpointDir: srcDir,
    });

    // Wrong benchmark_version fails closed on both model-report and embeddings checkpoints
    await expect(
      runNegationPairsBenchmark({
        dataset,
        embedders: [baseVoyage],
        reranker: baseReranker,
        mode: 'keyless',
        bootstrapDraws: 1000,
        benchmarkVersion: '0.6.0',
        gbrainPin: 'github:garrytan/gbrain#pinA',
        resumeCheckpointsDir: srcDir,
      }),
    ).rejects.toThrow(/benchmark_version mismatch/);

    // Wrong gbrain_pin fails closed
    await expect(
      runNegationPairsBenchmark({
        dataset,
        embedders: [baseVoyage],
        reranker: baseReranker,
        mode: 'keyless',
        bootstrapDraws: 1000,
        benchmarkVersion: '0.5.0',
        gbrainPin: 'github:garrytan/gbrain#pinB',
        resumeCheckpointsDir: srcDir,
      }),
    ).rejects.toThrow(/gbrain_pin mismatch/);

    // Embeddings-only wrong gbrain_pin fails closed too
    const embOnlyBadDir = join(tmpRoot, 'ver-pin-emb-only');
    mkdirSync(embOnlyBadDir, { recursive: true });
    writeFileSync(
      join(embOnlyBadDir, `${mSlug}.embeddings.json`),
      readFileSync(join(srcDir, `${mSlug}.embeddings.json`), 'utf8'),
      'utf8',
    );
    await expect(
      runNegationPairsBenchmark({
        dataset,
        embedders: [baseVoyage],
        reranker: baseReranker,
        mode: 'keyless',
        bootstrapDraws: 1000,
        benchmarkVersion: '0.5.0',
        gbrainPin: 'github:garrytan/gbrain#pinB',
        resumeCheckpointsDir: embOnlyBadDir,
      }),
    ).rejects.toThrow(/embeddings checkpoint gbrain_pin mismatch/);

    // End-to-end paid CLI resume flags cost_from_resumed_runs_not_included and records resumed_source_run_ids
    const stub = await startStubUpstream();
    const ledgerPath = join(tmpRoot, 'resumed-cost-ledger.sqlite');
    initLedger({ ledgerPath, programCapUsd: 10, reason: 'resumed cost blocker test' });
    const run1 = BudgetRun.open({ runner: 'negation-pairs-r1', budgetUsd: 5, estimateUsd: 1, ledgerPath });
    const run2 = BudgetRun.open({ runner: 'negation-pairs-r2', budgetUsd: 5, estimateUsd: 1, ledgerPath });
    const savedVoyageKey = process.env.VOYAGE_API_KEY;
    const savedVoyageUrl = process.env.VOYAGE_BASE_URL;
    try {
      process.env.VOYAGE_API_KEY = 'dummy-loopback-key';
      process.env.VOYAGE_BASE_URL = `${stub.upstreams.voyage}/v1`;
      const out1 = join(tmpRoot, 'paid-resume-1');
      const out2 = join(tmpRoot, 'paid-resume-2');
      expect(
        await runCli([
          '--models', 'voyage-4@1024',
          '--output', out1,
          '--bootstrap-draws', '1000',
          '--paid-window', 'np-resumed-cost-unit',
          '--window-cap-usd', '10',
          '--budget-ledger', ledgerPath,
          '--budget-run-id', run1.runId,
        ]),
      ).toBe(0);
      expect(
        await runCli([
          '--models', 'voyage-4@1024',
          '--output', out2,
          '--bootstrap-draws', '1000',
          '--resume-checkpoints', join(out1, 'checkpoints'),
          '--paid-window', 'np-resumed-cost-unit',
          '--window-cap-usd', '10',
          '--budget-ledger', ledgerPath,
          '--budget-run-id', run2.runId,
        ]),
      ).toBe(0);
      const receipt2 = loadReceipt(join(out2, 'receipt.json'));
      expect(receipt2.publishable).toBe(false);
      const cfg2 = receipt2.resolved_config as Record<string, unknown>;
      expect(cfg2.publishable_blockers).toContain('cost_from_resumed_runs_not_included');
      expect(cfg2.resumed_source_run_ids).toEqual({ 'voyage-4@1024': run1.runId });
    } finally {
      if (savedVoyageKey !== undefined) process.env.VOYAGE_API_KEY = savedVoyageKey;
      else delete process.env.VOYAGE_API_KEY;
      if (savedVoyageUrl !== undefined) process.env.VOYAGE_BASE_URL = savedVoyageUrl;
      else delete process.env.VOYAGE_BASE_URL;
      run1.close();
      run2.close();
      await stub.close();
    }
  }, 30_000);

  test('published 2026-12-06 S9 calibration artifacts recount cleanly from committed report.json and satisfy R79 hygiene', () => {
    const pubDir = join(import.meta.dir, '../../docs/benchmarks/2026-12-06-negation-pairs-s9');
    const reportRaw = readFileSync(join(pubDir, 'report.json'), 'utf8');
    const receiptRaw = readFileSync(join(pubDir, 'receipt-public.json'), 'utf8');
    const calRaw = readFileSync(join(pubDir, 'calibration-results.json'), 'utf8');
    const mdRaw = readFileSync(join(pubDir, 'summary.md'), 'utf8');

    // R79 spend-free & machine-path-free hygiene across all 4 committed artifacts
    for (const content of [reportRaw, receiptRaw, calRaw, mdRaw]) {
      expect(/\$\s?\d/.test(content)).toBe(false);
      expect(/\b(?:usd|budget)\b/i.test(content)).toBe(false);
      expect(/\/(?:home|workspace|Users)\//.test(content)).toBe(false);
      expect(/\.capy\//.test(content)).toBe(false);
    }

    const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
    const reportSha = sha256(reportRaw);
    const receiptSha = sha256(receiptRaw);

    const report = JSON.parse(reportRaw) as {
      mode: string;
      publishable: boolean;
      publishable_blockers: string[];
      dataset_sha256: string;
      invariants: { pre_rerank_coverage_measured: boolean; reranker_fallbacks_observed: number; reranker_calls_succeeded: number; reranker_fail_open_aborted: boolean };
      models: Record<string, {
        cosine_distributions: Record<string, Record<string, number>>;
        decisions: Array<{
          pair_kind: string;
          raw_cosine_correct: 0 | 1;
          rrf_correct: 0 | 1;
          rerank_correct: 0 | 1;
          raw_cosine_tied: boolean;
          rrf_tied: boolean;
          rerank_tied: boolean;
        }>;
        pre_rerank_coverage: { rrf_pool: { both_rate: number; target_rate: number; foil_rate: number } };
        s9_band_calibration: {
          recommended_f2: { band: { min: number; max: number | null }; s9_limit5_partner_recall: number; s9_limit5_sql_band_partner_recall: number; s9_limit5_non_partner_fp: number; s9_limit5_precision: number; s9_limit5_f2: number; hard_distractor_fpr: number };
          recommended_sql_band_f2: { band: { min: number; max: number | null } };
          recommended_f1: { band: { min: number; max: number | null } };
          shipped_default: { band: { min: number; max: number | null }; s9_limit5_partner_recall: number; s9_limit5_non_partner_fp: number; s9_limit5_precision: number; s9_limit5_f2: number; hard_distractor_fpr: number };
          doobidoo_proposed: { band: { min: number; max: number | null }; s9_limit5_partner_recall: number; s9_limit5_non_partner_fp: number; s9_limit5_precision: number; s9_limit5_f2: number; hard_distractor_fpr: number };
          top_bands: Array<{ band: { min: number; max: number | null }; s9_limit5_partner_recall: number; s9_limit5_non_partner_fp: number; s9_limit5_precision: number; s9_limit5_f2: number; hard_distractor_fpr: number }>;
        };
      }>;
    };
    const pubReceipt = JSON.parse(receiptRaw) as {
      publishable: boolean;
      verdict: string;
      n_total: number;
      n_scored: number;
      hashes: { dataset_sha256: string; report_sha256: string; raw_receipt_sha256: string };
      usage_tokens: { run_id: string; paid_requests: number; input_tokens: number; output_tokens: number };
    };
    const cal = JSON.parse(calRaw) as {
      run_id: string;
      report_sha256: string;
      public_receipt_sha256: string;
      raw_receipt_sha256: string;
      dataset_sha256: string;
      publishable: boolean;
      invariants: { pre_rerank_coverage_measured: boolean; reranker_fallbacks_observed: number; reranker_calls_succeeded: number };
      embedders: Record<string, {
        recommended_band: { min: number; max: number | null };
        recommended_sql_band: { min: number; max: number | null };
        recommended_f1_band: { min: number; max: number | null };
        limit5_partner_recall: number;
        limit5_sql_band_partner_recall: number;
        limit5_non_partner_fp: number;
        limit5_precision: number;
        limit5_f2: number;
        hard_distractor_fpr: number;
        baseline_comparisons: Record<string, { band: { min: number; max: number | null }; explicit_recall: number; implicit_recall: number; contradiction_recall: number; limit5_partner_recall: number; limit5_non_partner_fp: number; limit5_precision: number; limit5_f2: number; hard_distractor_fpr: number }>;
        cosine_quantiles: Record<string, Record<string, number>>;
        pairwise_ranking: {
          raw_cosine: { correct: number; total: number; accuracy: number; ties: number };
          rrf: { correct: number; total: number; accuracy: number; ties: number };
          'voyage:rerank-3-lite': { correct: number; total: number; accuracy: number; ties: number };
        };
      }>;
    };

    // Hash & metadata integrity across report.json, receipt-public.json, calibration-results.json, and summary.md
    expect(report.mode).toBe('paid');
    expect(report.publishable).toBe(true);
    expect(report.publishable_blockers).toEqual([]);
    expect(report.dataset_sha256).toBe(COMMITTED_DATASET_SHA256);
    expect(pubReceipt.publishable).toBe(true);
    expect(pubReceipt.verdict).toBe('pass');
    expect(pubReceipt.n_total).toBe(200);
    expect(pubReceipt.n_scored).toBe(200);
    expect(pubReceipt.hashes.dataset_sha256).toBe(COMMITTED_DATASET_SHA256);
    expect(pubReceipt.hashes.report_sha256).toBe(reportSha);
    expect(cal.report_sha256).toBe(reportSha);
    expect(cal.public_receipt_sha256).toBe(receiptSha);
    expect(cal.raw_receipt_sha256).toBe(pubReceipt.hashes.raw_receipt_sha256);
    expect(cal.run_id).toBe(pubReceipt.usage_tokens.run_id);

    // Independent recount of every headline number directly from report.json's 200 per-decision rows and S9 sweep
    for (const modelId of ['voyage-4@1024', 'text-embedding-3-large@1536'] as const) {
      const repM = report.models[modelId]!;
      const calM = cal.embedders[modelId]!;
      expect(repM.decisions).toHaveLength(100);

      const recount = (key: 'raw_cosine' | 'rrf' | 'rerank') => ({
        correct: repM.decisions.reduce((acc, d) => acc + d[`${key}_correct`], 0),
        ties: repM.decisions.filter(d => d[`${key}_tied`]).length,
        total: repM.decisions.length,
      });
      for (const [repArm, calArm] of [
        ['raw_cosine', 'raw_cosine'],
        ['rrf', 'rrf'],
        ['rerank', 'voyage:rerank-3-lite'],
      ] as const) {
        const rc = recount(repArm);
        expect(calM.pairwise_ranking[calArm].correct).toBe(rc.correct);
        expect(calM.pairwise_ranking[calArm].total).toBe(rc.total);
        expect(calM.pairwise_ranking[calArm].accuracy).toBeCloseTo(rc.correct / rc.total, 6);
        expect(calM.pairwise_ranking[calArm].ties).toBe(rc.ties);
      }

      const rec = repM.s9_band_calibration.recommended_f2;
      expect(calM.recommended_band).toEqual(rec.band);
      expect(calM.recommended_sql_band).toEqual(repM.s9_band_calibration.recommended_sql_band_f2.band);
      expect(calM.recommended_f1_band).toEqual(repM.s9_band_calibration.recommended_f1.band);
      expect(calM.limit5_partner_recall).toBe(rec.s9_limit5_partner_recall);
      expect(calM.limit5_sql_band_partner_recall).toBe(rec.s9_limit5_sql_band_partner_recall);
      expect(calM.limit5_non_partner_fp).toBe(rec.s9_limit5_non_partner_fp);
      expect(calM.limit5_precision).toBe(rec.s9_limit5_precision);
      expect(calM.limit5_f2).toBe(rec.s9_limit5_f2);
      expect(calM.hard_distractor_fpr).toBe(rec.hard_distractor_fpr);

      // EVERY baseline band and EVERY cosine distribution slice in calibration-results.json must recount verbatim from report.json
      const reportBands = [
        repM.s9_band_calibration.shipped_default,
        repM.s9_band_calibration.doobidoo_proposed,
        ...repM.s9_band_calibration.top_bands,
      ];
      for (const entry of Object.values(calM.baseline_comparisons)) {
        const match = reportBands.find(s => s.band.min === entry.band.min && s.band.max === entry.band.max);
        expect(match).toBeDefined();
        expect(entry.limit5_partner_recall).toBe(match!.s9_limit5_partner_recall);
        expect(entry.limit5_non_partner_fp).toBe(match!.s9_limit5_non_partner_fp);
        expect(entry.limit5_precision).toBe(match!.s9_limit5_precision);
        expect(entry.limit5_f2).toBe(match!.s9_limit5_f2);
        expect(entry.hard_distractor_fpr).toBe(match!.hard_distractor_fpr);
      }
      expect(calM.cosine_quantiles).toEqual(repM.cosine_distributions);
    }

    expect(cal.embedders['voyage-4@1024']!.recommended_band).toEqual({ min: 0.70, max: null });
    expect(cal.embedders['text-embedding-3-large@1536']!.recommended_band).toEqual({ min: 0.65, max: null });

    // Summary markdown cites the exact dataset/report/receipt SHAs, recommended bands, and exact disclosures
    expect(mdRaw).toContain(COMMITTED_DATASET_SHA256);
    expect(mdRaw).toContain(reportSha);
    expect(mdRaw).toContain(receiptSha);
    expect(mdRaw).toContain('[0.70, ∞)');
    expect(mdRaw).toContain('[0.65, ∞)');
    expect(mdRaw).toContain('## Disclosures');
    expect(mdRaw).toContain("gbrain is Garry Tan's own project.");
    expect(mdRaw).toContain(
      'Disclosure: OpenAI began through YC Research, which was started by Sam Altman, a former president of Y Combinator. Garry Tan runs Y Combinator.',
    );
  });
});
