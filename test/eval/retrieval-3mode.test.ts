import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { generateBlmWorld } from '../../eval/generators/bitter-lesson-memory-gen.ts';
import {
  assertNoHistoricalDateFilterLeak,
  assertTemporalCorpusIsolation,
  blmWorldToDiagnosticItems,
  compareRetrieval3Mode,
  EXA_PUBLISHED_DATE_LEAK_RATE,
  parseIsoTimestamp,
  RETRIEVAL_3MODE_SCHEMA,
  runRetrieval3Mode,
  TemporalLeakGuardError,
  type CorpusProvenance,
  type DiagnosticItem,
  type ModeOutcome,
} from '../../eval/runner/retrieval-3mode.ts';
import { PairingError } from '../../eval/runner/stats/paired.ts';

const VALID_SHA256 = createHash('sha256').update('frozen-blm-corpus-v5').digest('hex');

const VALID_FROZEN_CORPUS: CorpusProvenance = {
  kind: 'frozen-corpus',
  corpus_id: 'blm-v5-dev',
  corpus_sha256: VALID_SHA256,
  search_config: { mode: 'hybrid', limit: 20 },
};

const VALID_TIME_PORTAL: CorpusProvenance = {
  kind: 'epochal-time-portal',
  snapshot_id: 'etp-2026-06-01',
  snapshot_cutoff_iso: '2026-06-01T00:00:00Z',
  snapshot_sha256: VALID_SHA256,
};

function makeOutcomes(
  rows: Array<{ id: string; cluster: string; slice?: string; nr: number | null; cut: number | null; ora: number | null; eligible?: boolean }>,
): { noRetrieval: ModeOutcome[]; cutoff: ModeOutcome[]; oracle: ModeOutcome[] } {
  const noRetrieval: ModeOutcome[] = [];
  const cutoff: ModeOutcome[] = [];
  const oracle: ModeOutcome[] = [];
  for (const r of rows) {
    const eligible = r.eligible ?? true;
    const base = { item_id: r.id, cluster: r.cluster, ...(r.slice ? { slice: r.slice } : {}), eligible };
    noRetrieval.push({ ...base, mode: 'no-retrieval', score: eligible ? r.nr : null, retrieved_tokens: 0, cost_usd: 0.01, latency_ms: 120 });
    cutoff.push({
      ...base,
      mode: 'cutoff',
      cutoff_ts: '2026-06-01T00:00:00Z',
      score: eligible ? r.cut : null,
      retrieved_tokens: 1200,
      retrieved_evidence: [{ id: `${r.id}-ev`, text: 'prior context', timestamp: '2026-05-15T00:00:00Z' }],
      cost_usd: 0.04,
      latency_ms: 480,
    });
    oracle.push({ ...base, mode: 'oracle', cutoff_ts: '2026-06-01T00:00:00Z', score: eligible ? r.ora : null, retrieved_tokens: 350, cost_usd: 0.02, latency_ms: 210 });
  }
  return { noRetrieval, cutoff, oracle };
}

describe('3-mode retrieval diagnostic (retrieval-3mode.ts)', () => {
  test('computes exact retrieval_gain, retrieval_headroom, reader_ceiling, and paired CIs deterministically', () => {
    const { noRetrieval, cutoff, oracle } = makeOutcomes([
      // Cluster w1 (S3 retrieval-bound, S4 retrieval-bound)
      { id: 'w1-q1', cluster: 'w1', slice: 'S3', nr: 0, cut: 0, ora: 1 },
      { id: 'w1-q2', cluster: 'w1', slice: 'S3', nr: 0, cut: 1, ora: 1 },
      { id: 'w1-q3', cluster: 'w1', slice: 'S4', nr: 0, cut: 0, ora: 1 },
      { id: 'w1-q4', cluster: 'w1', slice: 'S8', nr: 0, cut: 1, ora: 1 },
      // Cluster w2
      { id: 'w2-q1', cluster: 'w2', slice: 'S3', nr: 0, cut: 0, ora: 1 },
      { id: 'w2-q2', cluster: 'w2', slice: 'S3', nr: 0, cut: 1, ora: 1 },
      { id: 'w2-q3', cluster: 'w2', slice: 'S4', nr: 0, cut: 1, ora: 1 },
      { id: 'w2-q4', cluster: 'w2', slice: 'S8', nr: 1, cut: 1, ora: 1 },
      // Cluster w3
      { id: 'w3-q1', cluster: 'w3', slice: 'S3', nr: 0, cut: 1, ora: 1 },
      { id: 'w3-q2', cluster: 'w3', slice: 'S3', nr: 0, cut: 0, ora: 1 },
      { id: 'w3-q3', cluster: 'w3', slice: 'S4', nr: 0, cut: 0, ora: 1 },
      { id: 'w3-q4', cluster: 'w3', slice: 'S8', nr: 0, cut: 1, ora: 1 },
      // Cluster w4
      { id: 'w4-q1', cluster: 'w4', slice: 'S3', nr: 0, cut: 0, ora: 1 },
      { id: 'w4-q2', cluster: 'w4', slice: 'S3', nr: 0, cut: 0, ora: 0 },
      { id: 'w4-q3', cluster: 'w4', slice: 'S4', nr: 0, cut: 1, ora: 1 },
      { id: 'w4-q4', cluster: 'w4', slice: 'S8', nr: 0, cut: 1, ora: 1 },
    ]);

    const r1 = compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff, oracle, seed: 42, bootstrapDraws: 2000 });
    const r2 = compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff, oracle, seed: 42, bootstrapDraws: 2000 });

    expect(r1.schema).toBe(RETRIEVAL_3MODE_SCHEMA);
    expect(r1).toEqual(r2); // Byte-identical deterministic bootstrap CIs

    // Means: nr = 1/16 = 0.0625, cutoff = 9/16 = 0.5625, oracle = 15/16 = 0.9375
    expect(r1.overall.modes['no-retrieval'].mean).toBeCloseTo(1 / 16, 12);
    expect(r1.overall.modes.cutoff.mean).toBeCloseTo(9 / 16, 12);
    expect(r1.overall.modes.oracle.mean).toBeCloseTo(15 / 16, 12);

    // Exact additive decomposition: retrieval_gain + retrieval_headroom === oracle - no_retrieval
    expect(r1.overall.retrieval_gain.estimate).toBeCloseTo(8 / 16, 12);
    expect(r1.overall.retrieval_headroom.estimate).toBeCloseTo(6 / 16, 12);
    expect(r1.overall.reader_ceiling.estimate).toBeCloseTo(15 / 16, 12);
    expect(r1.overall.retrieval_gain.estimate + r1.overall.retrieval_headroom.estimate)
      .toBeCloseTo(r1.overall.oracle_vs_no_retrieval.estimate, 12);

    // Paired 95% CIs present and well-ordered
    for (const metric of [r1.overall.retrieval_gain, r1.overall.retrieval_headroom, r1.overall.oracle_vs_no_retrieval]) {
      expect(metric.ci95).not.toBeNull();
      expect(metric.ci95![0]).toBeLessThanOrEqual(metric.ci95![1]);
      expect(metric.n_clusters).toBe(4);
      expect(metric.n_pairs).toBe(16);
    }
    expect(r1.overall.reader_ceiling.ci95).not.toBeNull();
    expect(r1.overall.bottleneck_diagnosis).toBe('retrieval-bound');
    // Headroom = 6/16, remaining error = 7/16 -> share = 6/7
    expect(r1.overall.headroom_share_of_error).toBeCloseTo(6 / 7, 12);

    // Per-slice decomposition
    expect(Object.keys(r1.by_slice).sort()).toEqual(['S3', 'S4', 'S8']);
    expect(r1.by_slice.S3!.retrieval_headroom.estimate).toBeCloseTo(4 / 8, 12);
    expect(r1.by_slice.S8!.bottleneck_diagnosis).toBe('saturated');
  });

  test('supports bg1 and memory-qa benchmarks and preserves matched exclusions across all 3 modes', () => {
    const { noRetrieval, cutoff, oracle } = makeOutcomes([
      { id: 'c1-1', cluster: 'c1', nr: 0, cut: 1, ora: 1 },
      { id: 'c2-1', cluster: 'c2', nr: 0, cut: 0, ora: 1 },
      { id: 'c2-2', cluster: 'c2', nr: null, cut: null, ora: null, eligible: false },
    ]);
    noRetrieval[2]!.ineligible_reason = 'transient_504';
    cutoff[2]!.ineligible_reason = 'transient_504';
    oracle[2]!.ineligible_reason = 'transient_504';

    const bg1 = compareRetrieval3Mode({ benchmark: 'bg1', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff, oracle });
    const memQa = compareRetrieval3Mode({ benchmark: 'memory-qa', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff, oracle });
    expect(bg1.overall.n_items).toBe(3);
    expect(bg1.overall.n_eligible).toBe(2);
    expect(bg1.overall.excluded).toEqual([{ id: 'c2-2', reason: 'transient_504' }]);
    expect(memQa.overall.retrieval_gain.estimate).toBeCloseTo(0.5, 12);
    expect(memQa.overall.retrieval_headroom.estimate).toBeCloseTo(0.5, 12);
  });

  test('fails closed on mismatched eligibility, cluster, slice, or unsupported benchmark', () => {
    const { noRetrieval, cutoff, oracle } = makeOutcomes([
      { id: 'q1', cluster: 'c1', slice: 'S3', nr: 0, cut: 1, ora: 1 },
      { id: 'q2', cluster: 'c2', slice: 'S4', nr: 0, cut: 0, ora: 1 },
    ]);

    // Eligibility mismatch between cutoff and oracle
    const badOracle = oracle.map(r => (r.item_id === 'q2' ? { ...r, eligible: false, score: null } : r));
    expect(() => compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff, oracle: badOracle })).toThrow(PairingError);

    // Slice mismatch across modes
    const badSlice = cutoff.map(r => (r.item_id === 'q1' ? { ...r, slice: 'S4' } : r));
    expect(() => compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff: badSlice, oracle })).toThrow(TemporalLeakGuardError);

    // Unsupported benchmark
    expect(() => compareRetrieval3Mode({ benchmark: 'unknown-bench' as any, corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff, oracle })).toThrow(TemporalLeakGuardError);

    // Pure comparator enforces corpus provenance and per-row leak guards fail-closed
    expect(() => compareRetrieval3Mode({ benchmark: 'blm', corpus: undefined as any, noRetrieval, cutoff, oracle })).toThrow(TemporalLeakGuardError);
    const leakedNr = noRetrieval.map(r => (r.item_id === 'q1' ? { ...r, retrieved_tokens: 42 } : r));
    expect(() => compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval: leakedNr, cutoff, oracle })).toThrow(/non-empty retrieved context/i);
    const leakedCut = cutoff.map(r => (r.item_id === 'q1' ? { ...r, cutoff_ts: '2026-06-01T00:00:00Z', retrieved_evidence: [{ id: 'f1', text: 'future', timestamp: '2026-06-02T00:00:00Z' }] } : r));
    expect(() => compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff: leakedCut, oracle })).toThrow(/leaked post-cutoff/i);
    const exaCut = cutoff.map(r => (r.item_id === 'q1' ? { ...r, search_params: { published_date: '2026-05-01' } } : r));
    expect(() => compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff: exaCut, oracle })).toThrow(/date filter/i);
    // Default strictCutoffTimestamps=true refuses undated spans; explicit false counts them
    const undatedCut = cutoff.map(r => (r.item_id === 'q1' ? { ...r, retrieved_evidence: [{ id: 'u1', text: 'no date' }] } : r));
    expect(() => compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff: undatedCut, oracle })).toThrow(/undated span/i);
    const optedOut = compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff: undatedCut, oracle, strictCutoffTimestamps: false });
    expect(optedOut.undated_cutoff_spans).toBe(1);
  });

  test('rejects Exa published_date and other historical web search date filters fail-closed', () => {
    expect(EXA_PUBLISHED_DATE_LEAK_RATE).toBe(0.54);

    // Forbidden provenance kinds
    expect(() => assertTemporalCorpusIsolation({ kind: 'web-search-date-filter', provider: 'exa' })).toThrow(TemporalLeakGuardError);
    expect(() => assertTemporalCorpusIsolation({ kind: 'live-web-search' })).toThrow(TemporalLeakGuardError);

    // Exa published_date / endPublishedDate / startPublishedDate nested inside frozen-corpus search_config
    const forbiddenConfigs: Array<Record<string, unknown>> = [
      { ...VALID_FROZEN_CORPUS, search_config: { published_date: '2025-12-31' } },
      { ...VALID_FROZEN_CORPUS, search_config: { endPublishedDate: '2025-12-31' } },
      { ...VALID_FROZEN_CORPUS, search_config: { startPublishedDate: '2024-01-01' } },
      { ...VALID_FROZEN_CORPUS, search_config: { filters: { end_published_date: '2025-06-01' } } },
      { ...VALID_FROZEN_CORPUS, search_config: { provider: 'exa', query: 'foo' } },
      { ...VALID_FROZEN_CORPUS, search_config: { endpoint: 'https://api.exa.ai/search' } },
      { ...VALID_FROZEN_CORPUS, search_config: { url: 'https://search.example/q?published_date=2025-01-01' } },
      { ...VALID_FROZEN_CORPUS, search_config: { provider: 'google-web-search', tbs: 'cdr:1,cd_max:12/31/2025' } },
      { ...VALID_FROZEN_CORPUS, search_config: { provider: 'brave_web_search', freshness: '2024-01-01to2025-01-01' } },
    ];

    for (const cfg of forbiddenConfigs) {
      let caught: unknown;
      try {
        assertTemporalCorpusIsolation(cfg);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TemporalLeakGuardError);
      expect((caught as TemporalLeakGuardError).code).toBe('HISTORICAL_WEB_DATE_FILTER');
    }

    // Direct payload audit catches Exa published_date
    expect(() => assertNoHistoricalDateFilterLeak({ tool: 'exa_search', params: { endPublishedDate: '2025-01-01' } })).toThrow(TemporalLeakGuardError);

    // Missing or malformed corpus SHA-256 pin refused
    expect(() => assertTemporalCorpusIsolation({ kind: 'frozen-corpus', corpus_id: 'blm', corpus_sha256: 'not-a-sha256' })).toThrow(TemporalLeakGuardError);

    // Valid frozen corpus & Epochal Time Portal pass
    expect(assertTemporalCorpusIsolation(VALID_FROZEN_CORPUS).kind).toBe('frozen-corpus');
    expect(assertTemporalCorpusIsolation(VALID_TIME_PORTAL).kind).toBe('epochal-time-portal');
  });

  test('runRetrieval3Mode enforces no-retrieval zero-context, cutoff timestamp isolation, and Time Portal causality', async () => {
    const items: DiagnosticItem[] = [
      {
        id: 'q1',
        cluster: 'w1',
        benchmark: 'bg1',
        slice: 'changed',
        prompt: 'What is the active warehouse code?',
        cutoff_ts: '2026-06-01T12:00:00Z',
        gold_evidence: [{ id: 'ev1', text: 'Warehouse moved to K9 on 2026-05-20', timestamp: '2026-05-20T09:00:00Z' }],
      },
      {
        id: 'q2',
        cluster: 'w2',
        benchmark: 'bg1',
        slice: 'changed',
        prompt: 'What is the active fleet tier?',
        cutoff_ts: '2026-06-01T12:00:00Z',
        gold_evidence: [{ id: 'ev2', text: 'Fleet tier set to Silver on 2026-05-28', timestamp: '2026-05-28T15:00:00Z' }],
      },
    ];

    // Valid run over Epochal Time Portal snapshot (2026-06-01T00:00:00Z <= 2026-06-01T12:00:00Z)
    const report = await runRetrieval3Mode({
      benchmark: 'bg1',
      corpus: VALID_TIME_PORTAL,
      items,
      strictCutoffTimestamps: true,
      runners: {
        noRetrieval: () => ({ score: 0 }),
        cutoff: (item) => ({
          score: item.id === 'q1' ? 1 : 0,
          retrieved_tokens: 400,
          retrieved_evidence: [{ id: 'r1', text: 'pre-cutoff note', timestamp: '2026-05-25T00:00:00Z' }],
        }),
        oracle: (_item, ctx) => ({
          score: ctx.gold_evidence.length > 0 ? 1 : 0,
          retrieved_tokens: 120,
          retrieved_evidence: ctx.gold_evidence,
        }),
      },
    });
    expect(report.overall.retrieval_gain.estimate).toBeCloseTo(0.5, 12);
    expect(report.overall.retrieval_headroom.estimate).toBeCloseTo(0.5, 12);
    expect(report.overall.reader_ceiling.estimate).toBeCloseTo(1.0, 12);

    // 1. Refuse post-cutoff retrieved evidence in cutoff mode
    await expect(runRetrieval3Mode({
      benchmark: 'bg1',
      corpus: VALID_FROZEN_CORPUS,
      items,
      runners: {
        noRetrieval: () => ({ score: 0 }),
        cutoff: () => ({
          score: 1,
          retrieved_evidence: [{ id: 'future-leak', text: 'leaked', timestamp: '2026-06-02T00:00:00Z' }],
        }),
        oracle: () => ({ score: 1 }),
      },
    })).rejects.toThrow(/POST_CUTOFF|leaked post-cutoff/i);

    // 2. Refuse non-empty retrieved context in no-retrieval mode
    await expect(runRetrieval3Mode({
      benchmark: 'bg1',
      corpus: VALID_FROZEN_CORPUS,
      items,
      runners: {
        noRetrieval: () => ({ score: 1, retrieved_tokens: 50 }),
        cutoff: () => ({ score: 1 }),
        oracle: () => ({ score: 1 }),
      },
    })).rejects.toThrow(/no-retrieval mode.*non-empty retrieved context/i);

    // 3. Refuse Epochal Time Portal snapshot taken AFTER question cutoff_ts
    await expect(runRetrieval3Mode({
      benchmark: 'bg1',
      corpus: { kind: 'epochal-time-portal', snapshot_id: 'etp-future', snapshot_cutoff_iso: '2026-06-05T00:00:00Z' },
      items,
      runners: {
        noRetrieval: () => ({ score: 0 }),
        cutoff: () => ({ score: 1 }),
        oracle: () => ({ score: 1 }),
      },
    })).rejects.toThrow(/after question.*cutoff/i);

    // 4. Refuse Exa published_date hidden inside cutoff runner search_params
    await expect(runRetrieval3Mode({
      benchmark: 'bg1',
      corpus: VALID_FROZEN_CORPUS,
      items,
      runners: {
        noRetrieval: () => ({ score: 0 }),
        cutoff: () => ({ score: 1, search_params: { endPublishedDate: '2026-06-01' } }),
        oracle: () => ({ score: 1 }),
      },
    })).rejects.toThrow(/date filter/i);

    // 5. Refuse undated evidence under strictCutoffTimestamps
    await expect(runRetrieval3Mode({
      benchmark: 'bg1',
      corpus: VALID_FROZEN_CORPUS,
      items,
      strictCutoffTimestamps: true,
      runners: {
        noRetrieval: () => ({ score: 0 }),
        cutoff: () => ({ score: 1, retrieved_evidence: [{ id: 'u1', text: 'undated' }] }),
        oracle: () => ({ score: 1 }),
      },
    })).rejects.toThrow(/undated span/i);
  });

  test('blmWorldToDiagnosticItems bridges generated BLM worlds cleanly into runRetrieval3Mode', async () => {
    const w1 = generateBlmWorld({ worldId: 'blm-3m-01', split: 'dev', seed: 101, sessionCount: 16, targetTokensPerSession: 180 });
    const w2 = generateBlmWorld({ worldId: 'blm-3m-02', split: 'dev', seed: 202, sessionCount: 16, targetTokensPerSession: 180 });
    const items = [...blmWorldToDiagnosticItems(w1), ...blmWorldToDiagnosticItems(w2)];
    expect(items.length).toBe(w1.questions.length + w2.questions.length);

    const report = await runRetrieval3Mode({
      benchmark: 'blm',
      corpus: { kind: 'frozen-corpus', corpus_id: 'blm-dev-pair', corpus_sha256: w1.world_sha256 },
      items,
      runners: {
        noRetrieval: () => ({ score: 0 }),
        cutoff: (item) => ({
          score: item.slice === 'S3' || item.slice === 'S4' ? 0 : 1,
          retrieved_tokens: 900,
          retrieved_evidence: [{ id: `${item.id}-cut`, text: 'pre-cutoff hit', timestamp: item.cutoff_ts }],
        }),
        oracle: () => ({ score: 1, retrieved_tokens: 200 }),
      },
    });
    expect(report.overall.reader_ceiling.estimate).toBe(1);
    expect(report.by_slice.S3!.retrieval_headroom.estimate).toBe(1);
    expect(report.by_slice.S4!.retrieval_headroom.estimate).toBe(1);
    expect(report.by_slice.S1!.retrieval_headroom.estimate).toBe(0);
  });

  test('parseIsoTimestamp rejects impossible calendar dates', () => {
    expect(parseIsoTimestamp('2026-06-01T00:00:00Z')).toBe(Date.parse('2026-06-01T00:00:00Z'));
    expect(() => parseIsoTimestamp('2026-02-30')).toThrow(TemporalLeakGuardError);
    expect(() => parseIsoTimestamp('not-a-date')).toThrow(TemporalLeakGuardError);
  });

  test('strips gold_evidence at runtime, enforces authoritative cutoffs, rejects live web providers, and preserves BLM S6 channel', async () => {
    // 1. Live web search providers rejected unconditionally even with no date parameter
    expect(() => assertTemporalCorpusIsolation({ ...VALID_FROZEN_CORPUS, search_config: { provider: 'bing' } })).toThrow(TemporalLeakGuardError);
    expect(() => assertTemporalCorpusIsolation({ ...VALID_FROZEN_CORPUS, search_config: { provider: 'tavily' } })).toThrow(TemporalLeakGuardError);

    // 2. Comparator refuses missing cutoff_ts, unauditable retrieved_tokens without evidence, and row cutoff contradicting authoritative map
    const { noRetrieval, cutoff, oracle } = makeOutcomes([
      { id: 'q1', cluster: 'c1', slice: 'S3', nr: 0, cut: 1, ora: 1 },
      { id: 'q2', cluster: 'c2', slice: 'S4', nr: 0, cut: 0, ora: 1 },
    ]);
    const missingCutoff = cutoff.map(r => (r.item_id === 'q1' ? { ...r, cutoff_ts: undefined, retrieved_evidence: [{ id: 'f', text: 'future', timestamp: '2099-01-01T00:00:00Z' }] } : r));
    expect(() => compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff: missingCutoff, oracle })).toThrow(TemporalLeakGuardError);

    const tokensNoTrace = cutoff.map(r => (r.item_id === 'q1' ? { ...r, retrieved_tokens: 500, retrieved_evidence: [] } : r));
    expect(() => compareRetrieval3Mode({ benchmark: 'blm', corpus: VALID_FROZEN_CORPUS, noRetrieval, cutoff: tokensNoTrace, oracle })).toThrow(TemporalLeakGuardError);

    const spoofedCutoff = cutoff.map(r => (r.item_id === 'q1' ? { ...r, cutoff_ts: '2099-01-01T00:00:00Z', retrieved_evidence: [{ id: 'f', text: 'future', timestamp: '2027-01-01T00:00:00Z' }] } : r));
    expect(() => compareRetrieval3Mode({
      benchmark: 'blm',
      corpus: VALID_FROZEN_CORPUS,
      noRetrieval,
      cutoff: spoofedCutoff,
      oracle,
      cutoffByItemId: { q1: '2026-06-01T00:00:00Z', q2: '2026-06-01T00:00:00Z' },
    })).toThrow(/disagrees with authoritative cutoffByItemId/);

    // 3. runRetrieval3Mode strips gold_evidence at runtime from noRetrieval & cutoff callbacks
    const w = generateBlmWorld({ worldId: 'blm-strip-01', split: 'dev', seed: 303, sessionCount: 16, targetTokensPerSession: 180 });
    const items = blmWorldToDiagnosticItems(w);
    // S6 gold evidence preserves session channel metadata for channel-attribution oracle readers
    const s6Items = items.filter(it => it.slice === 'S6');
    expect(s6Items.length).toBeGreaterThan(0);
    const s6Spans = s6Items.flatMap(s6 => s6.gold_evidence);
    expect(s6Spans.length).toBeGreaterThan(0);
    for (const span of s6Spans) {
      expect(span.channel).toBeTruthy();
      expect(span.text).toContain(`[channel=${span.channel}]`);
    }

    await runRetrieval3Mode({
      benchmark: 'blm',
      corpus: { kind: 'frozen-corpus', corpus_id: 'blm-strip', corpus_sha256: w.world_sha256 },
      items: items.slice(0, 4),
      runners: {
        noRetrieval: (item) => {
          expect('gold_evidence' in (item as unknown as Record<string, unknown>)).toBe(false);
          return { score: 0 };
        },
        cutoff: (item) => {
          expect('gold_evidence' in (item as unknown as Record<string, unknown>)).toBe(false);
          return { score: 1, retrieved_tokens: 100, retrieved_evidence: [{ id: 'ev', text: 'ok', timestamp: item.cutoff_ts }] };
        },
        oracle: (_item, ctx) => {
          expect(ctx.gold_evidence.length).toBeGreaterThan(0);
          return { score: 1 };
        },
      },
    });
  });
});
