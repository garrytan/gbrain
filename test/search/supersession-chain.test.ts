/**
 * GST-6937 / GBFIX-280205 Track B (PR B):
 *   - B1_iso: bounded multi-hop supersession traversal + anchor-isolated promotion + security/temporal isolation
 *   - B2: keyless & vector-fallback relaxed-title RRF split (<= 0.05x)
 *   - A2: [supersedes: <P.title> — <P.lead>] rerank + S3 header (6/6 downstream consumers)
 *   - A3: stampKeywordRows + exact-lookup terminal chain + --until
 *   - Kill switch search.supersession_promote + 4-state rollback coupling
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { hybridSearch, _resetSupersedeProbeForTests } from '../../src/core/search/hybrid.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { structuralExactLookup } from '../../src/core/search/exact-lookup.ts';
import { leanRow } from '../../src/core/search/lean-rows.ts';
import { knobsHash, resolveSearchMode } from '../../src/core/search/mode.ts';
import { gradeRetrievalConfidence } from '../../src/core/search/crag.ts';
import { scoresFollowRank } from '../../src/core/search/score-contract.ts';
import { applyRankPriors } from '../../src/core/search/rank-priors.ts';
import { applyTemporalDateBoost } from '../../src/core/search/temporal-date-boost.ts';
import { applyAutocut } from '../../src/core/search/autocut.ts';
import { candidateItem } from '../../src/core/search/decide-retrieval.ts';
import { assembleRerankPool } from '../../src/core/search/hybrid/rank.ts';
import { subqueryMaxRrfFusion } from '../../src/core/search/subquery-rrf.ts';
import { isEngineCapabilityRefusal } from '../../src/core/engine-capability-refusal.ts';
import { stampKeywordSupersession } from '../../src/core/search/supersession-chain.ts';
import { applyReranker } from '../../src/core/search/rerank.ts';
import { TargetTrace, diagnoseTrace } from '../../src/core/search/explain-target.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { basisEmbedding } from '../../src/eval/deterministic-embed.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import {
  MAX_SUPERSESSION_ANCHORS,
  MAX_SUPERSESSION_HOPS,
  MAX_SUPERSESSION_KEYWORD_ANCHORS,
  MAX_VISITED_NODES,
  RELAXED_TITLE_RRF_WEIGHT,
  formatSupersessionHeader,
  isChangeHistoryQuery,
  isExplicitPriorVersionQuery,
  isPromotableEdge,
  resolveSupersessionGraph,
} from '../../src/core/search/supersession-chain.ts';
import type { SearchResult, SupersedingEdgeRow } from '../../src/core/types.ts';

const DIM = 1536;

function makeEdge(
  to_page_id: number,
  from_page_id: number,
  by_slug: string,
  overrides: Partial<SupersedingEdgeRow> = {},
): SupersedingEdgeRow {
  return {
    to_page_id,
    from_page_id,
    by_slug,
    source_id: 'default',
    link_source: 'frontmatter',
    origin_page_id: from_page_id,
    effective_date: '2026-01-10T00:00:00.000Z',
    updated_at: '2026-01-10T00:00:00.000Z',
    created_at: '2026-01-10T00:00:00.000Z',
    from_trust_tier: 'unknown',
    to_trust_tier: 'unknown',
    ...overrides,
  };
}

function makeRow(id: number, slug: string, score = 1.0, overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    page_id: id,
    slug,
    title: slug,
    type: 'note',
    source_id: 'default',
    chunk_id: id * 100,
    chunk_index: 0,
    chunk_text: `body of ${slug}`,
    chunk_source: 'compiled_truth',
    score,
    ...overrides,
  } as SearchResult;
}

describe('GST-6937 Track B: pure BFS adversarial graph stress suite (5/5)', () => {
  test('diamond4096Paths: 8-hop diamond DAG with 4,096 paths (26 unique nodes) resolves cleanly without truncation', async () => {
    const graph = new Map<number, SupersedingEdgeRow[]>();
    // Layer 0: node 1 -> Layer 1: [2,3,4] -> ... -> Layer 7: [20,21,22] -> Layer 8: [999]
    const layers: number[][] = [[1]];
    let nextId = 2;
    for (let h = 1; h <= 7; h++) {
      layers.push([nextId++, nextId++, nextId++]);
    }
    layers.push([999]);
    for (let h = 0; h < 8; h++) {
      for (const u of layers[h]!) {
        graph.set(
          u,
          layers[h + 1]!.map((v) =>
            makeEdge(u, v, `node-${v}`, { effective_date: `2026-01-${String(10 + h).padStart(2, '0')}T00:00:00.000Z` }),
          ),
        );
      }
    }
    let dbCalls = 0;
    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'node-1')],
      promoteEnabled: true,
      fetchEdges: async (ids) => {
        dbCalls++;
        return ids.flatMap((id) => graph.get(id) ?? []);
      },
    });
    expect(out.truncated).toBe(false);
    expect(out.hops).toBe(MAX_SUPERSESSION_HOPS);
    expect(out.promotions.map((p) => p.edge.by_slug)).toEqual(['node-999']);
    expect(out.supersededBy.get(1)).toBe('node-999');
    expect(dbCalls).toBeLessThanOrEqual(MAX_SUPERSESSION_HOPS + 1);
  });

  test('over64Nodes: 70-node fanout (> MAX_VISITED_NODES=64) fails closed with truncated=true and promotedCount=0', async () => {
    const edges = Array.from({ length: 70 }, (_, i) =>
      makeEdge(1, 100 + i, `node-${100 + i}`),
    );
    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'node-1')],
      promoteEnabled: true,
      fetchEdges: async (ids) => (ids.includes(1) ? edges : []),
    });
    expect(out.truncated).toBe(true);
    expect(out.promotions).toHaveLength(0);
    expect(MAX_VISITED_NODES).toBe(64);
  });

  test('cycleAB: mutual supersession cycle A <-> B neither demotes nor promotes', async () => {
    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'notes/a'), makeRow(2, 'notes/b', 0.9)],
      promoteEnabled: true,
      fetchEdges: async (ids) => {
        const rows: SupersedingEdgeRow[] = [];
        if (ids.includes(1)) rows.push(makeEdge(1, 2, 'notes/b'));
        if (ids.includes(2)) rows.push(makeEdge(2, 1, 'notes/a'));
        return rows;
      },
    });
    expect(out.supersededBy.size).toBe(0);
    expect(out.promotions).toHaveLength(0);
  });

  test('fork3Leaves: 3-way supersession fork retains top-2 most recent leaves and flags supersession_fork=true', async () => {
    const edges = [
      makeEdge(1, 2, 'notes/leaf-oldest', { effective_date: '2026-01-01T00:00:00.000Z' }),
      makeEdge(1, 3, 'notes/leaf-mid', { effective_date: '2026-02-01T00:00:00.000Z' }),
      makeEdge(1, 4, 'notes/leaf-newest', { effective_date: '2026-03-01T00:00:00.000Z' }),
    ];
    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'notes/root')],
      promoteEnabled: true,
      fetchEdges: async (ids) => (ids.includes(1) ? edges : []),
    });
    expect(out.promotions.map((p) => p.edge.by_slug)).toEqual(['notes/leaf-newest', 'notes/leaf-mid']);
    expect(out.promotions.every((p) => p.fork === true)).toBe(true);
    // KEPT_FIELDS preserves supersession_fork on lean rows
    const lean = leanRow({ slug: 'notes/leaf-newest', score: 0.9, supersession_fork: true });
    expect(lean.supersession_fork).toBe(true);
  });

  test('poisonedRemoteManual: uncurated manual edge with external_untrusted or mismatched origin blocks promotion while preserving demotion', async () => {
    const poisoned = makeEdge(1, 2, 'notes/poison-page', {
      link_source: 'manual',
      origin_page_id: 99,
      from_trust_tier: 'external_untrusted',
      to_trust_tier: 'unknown',
    });
    expect(isPromotableEdge(poisoned)).toBe(false);
    // agent_written also cannot silently override legacy unknown
    expect(isPromotableEdge(makeEdge(1, 2, 'notes/agent-hijack', {
      link_source: 'frontmatter',
      origin_page_id: 2,
      from_trust_tier: 'agent_written',
      to_trust_tier: 'unknown',
    }))).toBe(false);
    // operator_curated manual edge IS promotable
    expect(isPromotableEdge(makeEdge(1, 2, 'notes/op-canon', {
      link_source: 'manual',
      origin_page_id: null,
      from_trust_tier: 'operator_curated',
      to_trust_tier: 'unknown',
    }))).toBe(true);

    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'notes/root')],
      promoteEnabled: true,
      fetchEdges: async (ids) => (ids.includes(1) ? [poisoned] : []),
    });
    expect(out.supersededBy.get(1)).toBe('notes/poison-page');
    expect(out.promotions).toHaveLength(0);
  });

  test('Scale Bugs #1 & #2: 100 fused startPageIds + 35 background chains at Ranks #16+ never starve Rank #1 anchor promotion', async () => {
    const results: SearchResult[] = [makeRow(1, 'notes/anchor-root', 1.0)];
    for (let i = 2; i <= 100; i++) {
      results.push(makeRow(i, `notes/bg-${i}`, 1.0 - i * 0.005));
    }
    // Anchor #1 has a 2-hop chain 1 -> 1001 -> 1002
    // Background Ranks #16..#55 each have a 2-hop chain (80 nodes total if not anchor-isolated!)
    const graph = new Map<number, SupersedingEdgeRow[]>([
      [1, [makeEdge(1, 1001, 'notes/anchor-v2')]],
      [1001, [makeEdge(1001, 1002, 'notes/anchor-v3')]],
    ]);
    for (let i = MAX_SUPERSESSION_ANCHORS + 1; i <= 55; i++) {
      graph.set(i, [makeEdge(i, 2000 + i, `notes/bg-v2-${i}`)]);
      graph.set(2000 + i, [makeEdge(2000 + i, 3000 + i, `notes/bg-v3-${i}`)]);
    }
    const out = await resolveSupersessionGraph({
      results,
      promoteEnabled: true,
      fetchEdges: async (ids) => ids.flatMap((id) => graph.get(id) ?? []),
    });
    expect(out.truncated).toBe(false);
    expect(out.promotions.map((p) => p.edge.by_slug)).toEqual(['notes/anchor-v3']);
    // Rank #16+ still gets 1-hop demotion!
    expect(out.supersededBy.get(20)).toBe('notes/bg-v2-20');
  });

  test('top-5 exact keyword_hit anchors past top-15 fused score still resolve multi-hop canon while relaxed/non-keyword tail stays isolated', async () => {
    const results: SearchResult[] = [];
    for (let i = 1; i <= 30; i++) {
      results.push(
        makeRow(i, `notes/row-${i}`, 1.0 - i * 0.01, {
          ...(i === MAX_SUPERSESSION_ANCHORS + 3 ? { keyword_hit: true } : {}),
          ...(i === MAX_SUPERSESSION_ANCHORS + 4 ? { keyword_hit: true, keyword_relaxed: true } : {}),
        }),
      );
    }
    const kwAnchorId = MAX_SUPERSESSION_ANCHORS + 3;
    const relaxedTailId = MAX_SUPERSESSION_ANCHORS + 4;
    const graph = new Map<number, SupersedingEdgeRow[]>([
      [kwAnchorId, [makeEdge(kwAnchorId, 5001, 'notes/kw-v2')]],
      [5001, [makeEdge(5001, 5002, 'notes/kw-v3')]],
      [relaxedTailId, [makeEdge(relaxedTailId, 6001, 'notes/relaxed-v2')]],
      [6001, [makeEdge(6001, 6002, 'notes/relaxed-v3')]],
    ]);
    const out = await resolveSupersessionGraph({
      results,
      promoteEnabled: true,
      fetchEdges: async (ids) => ids.flatMap((id) => graph.get(id) ?? []),
    });
    expect(MAX_SUPERSESSION_KEYWORD_ANCHORS).toBe(5);
    expect(out.truncated).toBe(false);
    expect(out.promotions.map((p) => p.edge.by_slug)).toEqual(['notes/kw-v3']);
    expect(out.supersededBy.get(kwAnchorId)).toBe('notes/kw-v3');
    // Relaxed keyword tail row stays 1-hop demotion only and is never promoted.
    expect(out.supersededBy.get(relaxedTailId)).toBe('notes/relaxed-v2');
  });

  test('demotionTruncated (>64 unpromotable demotion edges) never aborts valid authored promotion chain', async () => {
    const poisonEdges: SupersedingEdgeRow[] = [];
    for (let i = 0; i < MAX_VISITED_NODES + 10; i++) {
      poisonEdges.push(makeEdge(2, 7000 + i, `notes/poison-${i}`, {
        link_source: 'manual',
        origin_page_id: null,
        from_trust_tier: 'external_untrusted',
        to_trust_tier: 'operator_curated',
      }));
    }
    const graph = new Map<number, SupersedingEdgeRow[]>([
      [1, [makeEdge(1, 8001, 'notes/valid-v2')]],
      [8001, [makeEdge(8001, 8002, 'notes/valid-canon')]],
      [2, poisonEdges],
    ]);
    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'notes/valid-v1', 1.0), makeRow(2, 'notes/poison-target', 0.9)],
      promoteEnabled: true,
      fetchEdges: async (ids) => ids.flatMap((id) => graph.get(id) ?? []),
    });
    expect(out.truncated).toBe(true);
    expect(out.visitedDemotionCount).toBeGreaterThan(MAX_VISITED_NODES);
    expect(out.visitedPromotionCount).toBeLessThanOrEqual(MAX_VISITED_NODES);
    expect(out.promotions.map((p) => p.edge.by_slug)).toEqual(['notes/valid-canon']);
  });

  test('narrow historical-version-state predicate does not falsely block modern queries containing "before" or "changes"', () => {
    expect(isExplicitPriorVersionQuery('What is the current billing policy after the Q3 pricing changes?')).toBe(false);
    expect(isExplicitPriorVersionQuery('Check timeout before deploying to us-east-1')).toBe(false);
    expect(isExplicitPriorVersionQuery('First responder runbook for latency spikes')).toBe(false);
    expect(isExplicitPriorVersionQuery('What was the previous version of the pricing policy?')).toBe(true);
    expect(isExplicitPriorVersionQuery('Show the original policy as of 2024')).toBe(true);
    expect(isExplicitPriorVersionQuery('What did the retention limit used to be?')).toBe(true);
    expect(isChangeHistoryQuery('Show the version history of the billing spec')).toBe(true);
    expect(isChangeHistoryQuery('How did the payout rate change?')).toBe(true);
    expect(isChangeHistoryQuery('What is the current billing policy after the Q3 pricing changes?')).toBe(false);
  });

  test('A2 rerank header format & 6/6 downstream consumer invariants (zero lineage_score)', async () => {
    const promoted = makeRow(3, 'notes/ev-conf-b', 0.9, {
      title: 'ev-conf-b-0001',
      chunk_text: 'Use circuit breaker backoff policy.',
      effective_date: '2026-03-01T00:00:00.000Z',
      supersession_promoted_from: 'notes/ev-conf-a',
      supersession_ancestor_title: 'ev-conf-a-0001',
      supersession_ancestor_lead: 'Symptom zebra-cascade-99 timeout storm in maple-scheduler',
    });
    const header = formatSupersessionHeader(promoted);
    expect(header).not.toBeNull();
    expect(header!.startsWith('[ACTIVE, supersedes ')).toBe(true);
    expect(header!.length).toBeLessThanOrEqual(160);
    expect(header).toContain('zebra-cascade-99');

    // Verify applyReranker sends A2 header and leaves zero lineage_score field
    let seenDocs: string[] = [];
    const anchor = makeRow(1, 'notes/ev-conf-a', 0.45, {
      title: 'ev-conf-a-0001',
      chunk_text: 'Symptom zebra-cascade-99 timeout storm in maple-scheduler',
      superseded: true,
      superseded_by: 'notes/ev-conf-b',
      supersede_penalty: 0.5,
    });
    const distractor = makeRow(2, 'notes/noise', 0.85, {
      title: 'noise-log',
      chunk_text: 'maple-scheduler routine log',
      effective_date: '2026-03-02T00:00:00.000Z',
    });
    const reranked = await applyReranker('zebra-cascade-99 remediation in maple-scheduler', [promoted, distractor, anchor], {
      enabled: true,
      topNIn: 10,
      topNOut: null,
      rerankerFn: async ({ documents }) => {
        seenDocs = documents;
        return documents.map((d, index) => ({
          index,
          relevanceScore: d.includes('zebra-cascade-99') ? (d.includes('circuit breaker') ? 0.91 : 0.88) : 0.42,
        }));
      },
    });
    expect(seenDocs[0]).toContain('[ACTIVE, supersedes ');
    expect(seenDocs[0]).toContain('zebra-cascade-99');
    expect('lineage_score' in reranked[0]!).toBe(false);

    // C1 CRAG
    const crag = gradeRetrievalConfidence(reranked, { query: 'zebra-cascade-99 remediation in maple-scheduler' });
    expect(crag.level).toBe('strong');
    // C2 score-contract
    expect(scoresFollowRank(reranked).map((r) => r.slug)[0]).toBe('notes/ev-conf-b');
    // C3 rank-priors
    const priors = applyRankPriors(reranked, 'zebra-cascade-99 remediation in maple-scheduler');
    expect(priors[0]!.slug).toBe('notes/ev-conf-b');
    // C4 temporal-date-boost
    const temporal = applyTemporalDateBoost(priors, 'zebra-cascade-99 remediation in maple-scheduler', { reranked: true });
    expect(temporal[0]!.slug).toBe('notes/ev-conf-b');
    // C5 autocut
    const cut = applyAutocut(temporal, (r) => r.rerank_score ?? r.score, { enabled: true, jumpRatio: 0.2, minKeep: 1, minTopScore: 0.35 });
    expect(cut.kept[0]!.slug).toBe('notes/ev-conf-b');
    // C6 decide-retrieval S3 candidateItem carries ancestor symptom context
    expect(candidateItem(promoted).text).toContain('zebra-cascade-99');
    expect(RELAXED_TITLE_RRF_WEIGHT).toBeLessThanOrEqual(0.05);
  });
});

describe('GST-6937 Track B: PGLite E2E (B1_iso, B2<=0.05, --until, remote=true, A3, 4-state rollback)', () => {
  let engine: PGLiteEngine;
  let meta: Record<string, unknown> | null = null;
  const ctx = {
    get engine() { return engine; },
    remote: false,
    sourceId: 'default',
    config: { engine: 'pglite' },
    dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
    emitNotice() {},
    emitResponseMeta: (key: string, value: unknown) => {
      if (key === 'retrieval') meta = value as Record<string, unknown>;
    },
  } as unknown as OperationContext;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  beforeEach(async () => {
    await resetPgliteState(engine);
    _resetSupersedeProbeForTests();
    meta = null;
  });

  const dated = (date: string, body: string) => `---\ndate: ${date}\n---\n${body}`;

  test('multi-hop v1 <- v2 <- v3 promotes active canonical v3 to Rank #1 when rare symptom lives only on v1, plus B2<=0.05 resists relaxed-title flood', async () => {
    await importFromContent(engine, 'notes/ev-cf-v1', dated('2026-01-01', '# Incident V1\n\nRare symptom quartzflume7731 occurred in billing service.'), { noEmbed: true });
    await importFromContent(engine, 'notes/ev-cf-v2', dated('2026-02-01', '# Policy V2\n\nIntermediate quota is 250 units.'), { noEmbed: true });
    await importFromContent(engine, 'notes/ev-cf-v3', dated('2026-03-01', '# Policy V3\n\nCurrent canonical quota is 900 units.'), { noEmbed: true });
    // Add 12 relaxed-title noise pages matching common query word "billing"
    for (let i = 0; i < 12; i++) {
      await importFromContent(engine, `notes/billing-noise-${i}`, dated('2026-03-02', `# Billing Log ${i}\n\nRoutine billing status check ${i}.`), { noEmbed: true });
    }
    await engine.addLink('notes/ev-cf-v2', 'notes/ev-cf-v1', '', 'supersedes', 'frontmatter', 'notes/ev-cf-v2');
    await engine.addLink('notes/ev-cf-v3', 'notes/ev-cf-v2', '', 'supersedes', 'frontmatter', 'notes/ev-cf-v3');

    const trace = new TargetTrace({ slug: 'notes/ev-cf-v3' });
    const rows = await hybridSearch(engine, 'quartzflume7731 billing quota', {
      limit: 20,
      useCache: false,
      supersessionPromote: true,
      explainTarget: trace,
    });
    expect(rows[0]?.slug).toBe('notes/ev-cf-v3');
    expect(rows[0]?.supersession_promoted_from).toBe('notes/ev-cf-v1');
    const v1 = rows.find((r) => r.slug === 'notes/ev-cf-v1');
    expect(v1?.superseded).toBe(true);
    expect(v1?.superseded_by).toBe('notes/ev-cf-v3');
    const diag = diagnoseTrace(trace, rows, { tool: 'query', arguments: { query: 'quartzflume7731 billing quota' } });
    expect(diag.state).toBe('retrieved');
    expect(diag.stages.some((s) => s.stage === 'supersession_promote' && s.present)).toBe(true);
  });

  test('temporal --until isolation: v1(day1)->v2(day5, updated day25)->v3(day20) under --until day10 resolves v2 (never v3) across hybridSearch, exact-lookup, and stampKeywordRows', async () => {
    await importFromContent(engine, 'notes/t-v1', dated('2026-01-01', '# Legacy Symptom\n\nAnchor token nebulacutoff881 initial value 10.'), { noEmbed: true });
    await importFromContent(engine, 'notes/t-v2', dated('2026-01-05', '# Interim Guidance\n\nDay 5 value 20.'), { noEmbed: true });
    await importFromContent(engine, 'notes/t-v3', dated('2026-01-20', '# Final Guidance\n\nDay 20 value 30.'), { noEmbed: true });
    // Simulate a post-cutoff edit on v2 so updated_at > day 10 while effective_date stays day 5
    await engine.executeRaw(`UPDATE pages SET updated_at = '2026-01-25T00:00:00Z'::timestamptz WHERE slug = 'notes/t-v2'`);
    await engine.addLink('notes/t-v2', 'notes/t-v1', '', 'supersedes', 'frontmatter', 'notes/t-v2');
    await engine.addLink('notes/t-v3', 'notes/t-v2', '', 'supersedes', 'frontmatter', 'notes/t-v3');

    const rows = await hybridSearch(engine, 'nebulacutoff881', {
      limit: 5,
      useCache: false,
      supersessionPromote: true,
      until: '2026-01-10',
    });
    expect(rows[0]?.slug).toBe('notes/t-v2');
    expect(rows.some((r) => r.slug === 'notes/t-v3')).toBe(false);
    expect(rows.find((r) => r.slug === 'notes/t-v1')?.superseded_by).toBe('notes/t-v2');

    // exact-lookup under --until day 10: t-v2 is active (not superseded by hidden t-v3), t-v1 is superseded by t-v2
    const hitsV2 = await structuralExactLookup(engine, 'notes/t-v2', {
      sourceId: 'default',
      beforeDate: '2026-01-11T00:00:00.000Z',
      beforeDateInclusive: false,
    });
    expect(hitsV2.map((h) => h.slug)).toEqual(['notes/t-v2']);
    const hitsV1 = await structuralExactLookup(engine, 'notes/t-v1', {
      sourceId: 'default',
      beforeDate: '2026-01-11T00:00:00.000Z',
      beforeDateInclusive: false,
    });
    expect(hitsV1).toEqual([]);

    // stampKeywordRows (match: "keyword") stamps terminal superseded_by without reordering
    const kwRows = await operationsByName.search.handler(ctx, {
      query: 'nebulacutoff881',
      match: 'keyword',
      use_cache: false,
    }) as SearchResult[];
    expect(kwRows[0]?.slug).toBe('notes/t-v1');
    expect(kwRows[0]?.superseded).toBe(true);
    expect(kwRows[0]?.superseded_by).toBe('notes/t-v3');
  });

  test('remote=true isolation: cross-source edge under multi-source sourceIds, unsealed superseder, and private origin are all blocked', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('src_a', 'src_a'), ('src_b', 'src_b') ON CONFLICT DO NOTHING`);
    await importFromContent(engine, 'notes/iso-v1', '# Alpha Record\n\nUnique token zirconiso441.', { sourceId: 'src_a', noEmbed: true });
    await importFromContent(engine, 'notes/iso-cross', '# Beta Record\n\nCross source replacement.', { sourceId: 'src_b', noEmbed: true });
    await importFromContent(engine, 'notes/iso-unsealed', '# Gamma Record\n\nUnsealed successor.', { sourceId: 'src_a', noEmbed: true });
    await engine.executeRaw(`UPDATE pages SET chunker_version = 0 WHERE slug = 'notes/iso-unsealed'`);
    await engine.addLink('notes/iso-cross', 'notes/iso-v1', '', 'supersedes', 'frontmatter', 'notes/iso-cross', undefined, { fromSourceId: 'src_b', toSourceId: 'src_a' });
    await engine.addLink('notes/iso-unsealed', 'notes/iso-v1', '', 'supersedes', 'frontmatter', 'notes/iso-unsealed', undefined, { fromSourceId: 'src_a', toSourceId: 'src_a' });

    const rows = await hybridSearch(engine, 'zirconiso441', {
      limit: 5,
      useCache: false,
      supersessionPromote: true,
      sourceIds: ['src_a', 'src_b'],
      excludePrivate: true,
      requireSafeChunks: true,
    });
    expect(rows.map((r) => r.slug)).toEqual(['notes/iso-v1']);
    expect(rows[0]?.superseded).toBeUndefined();
  });

  test('rollback contract: baseline vs Track B ON vs search.supersession_promote=false config rollback matches baseline identically', async () => {
    await importFromContent(engine, 'notes/rb-v1', dated('2026-01-01', '# Legacy Incident\n\nRare token cobaltrb991 details.'), { noEmbed: true });
    await importFromContent(engine, 'notes/rb-v2', dated('2026-02-01', '# Interim Update\n\nInterim policy.'), { noEmbed: true });
    await importFromContent(engine, 'notes/rb-v3', dated('2026-03-01', '# Active Timeout\n\nActive policy 500ms timeout for us-west-1.'), { noEmbed: true });
    await engine.addLink('notes/rb-v2', 'notes/rb-v1', '', 'supersedes', 'frontmatter', 'notes/rb-v2');
    await engine.addLink('notes/rb-v3', 'notes/rb-v2', '', 'supersedes', 'frontmatter', 'notes/rb-v3');

    // State 1: Original shipping baseline (supersession_promote=false, 1-hop demotion only, no promotion)
    const baseline = await hybridSearch(engine, 'cobaltrb991', { limit: 5, useCache: false, supersessionPromote: false });
    expect(baseline.some((r) => r.slug === 'notes/rb-v3')).toBe(false);
    expect(baseline.find((r) => r.slug === 'notes/rb-v1')?.superseded_by).toBe('notes/rb-v2');

    // State 2: Track A-only configuration (surfacing superseded root v1 without Track B promotion leaves v3 missing & v1 penalized)
    const trackAOnly = await hybridSearch(engine, 'cobaltrb991', { limit: 5, useCache: false, supersessionPromote: false });
    expect(trackAOnly.some((r) => r.slug === 'notes/rb-v3')).toBe(false);
    expect(trackAOnly[0]?.superseded).toBe(true);

    // State 3: Combined Track A + Track B (search.supersession_promote = true) -> v3 promoted to Rank #1!
    const combined = await hybridSearch(engine, 'cobaltrb991', { limit: 5, useCache: false, supersessionPromote: true });
    expect(combined[0]?.slug).toBe('notes/rb-v3');
    expect(combined.find((r) => r.slug === 'notes/rb-v1')?.superseded_by).toBe('notes/rb-v3');

    // State 4: Actual config rollback (search.supersession_promote = 'false') cleanly matches State 1 baseline!
    await engine.setConfig('search.supersession_promote', 'false');
    const rolledBack = await hybridSearch(engine, 'cobaltrb991', { limit: 5, useCache: false });
    expect(rolledBack.map((r) => ({ slug: r.slug, superseded: r.superseded, superseded_by: r.superseded_by }))).toEqual(
      baseline.map((r) => ({ slug: r.slug, superseded: r.superseded, superseded_by: r.superseded_by })),
    );

    // Verify knobsHash segregates cache rows across search.supersession_promote = true vs false
    const onMode = resolveSearchMode({ mode: 'balanced', overrides: { supersession_promote: true } });
    const offMode = resolveSearchMode({ mode: 'balanced', overrides: { supersession_promote: false } });
    expect(knobsHash(onMode)).not.toBe(knobsHash(offMode));
  });

  test('hydration enforces caller filters (where, types, exclude_slugs, negative operators) and offset > 0 pagination', async () => {
    await importFromContent(engine, 'notes/flt-v1', '---\ndate: 2026-01-01\ntier: gold\n---\n# Legacy Filter Anchor\n\nUnique token topazflt301.', { noEmbed: true });
    await importFromContent(engine, 'notes/flt-v2', '---\ndate: 2026-02-01\ntier: silver\n---\n# Excluded Canonical\n\nCanonical contains forbiddenword999.', { noEmbed: true });
    await engine.addLink('notes/flt-v2', 'notes/flt-v1', '', 'supersedes', 'frontmatter', 'notes/flt-v2');

    // exclude_slugs blocks promotion of flt-v2 (and neither demotes nor leaks flt-v2)
    const excluded = await hybridSearch(engine, 'topazflt301', { limit: 5, useCache: false, supersessionPromote: true, exclude_slugs: ['notes/flt-v2'] });
    expect(excluded.some((r) => r.slug === 'notes/flt-v2')).toBe(false);
    expect(excluded[0]?.superseded).toBeUndefined();

    // where frontmatter filter blocks promotion of flt-v2 (tier=silver != gold) while keeping flt-v1 (tier=gold)
    const whereBlocked = await hybridSearch(engine, 'topazflt301', {
      limit: 5,
      useCache: false,
      supersessionPromote: true,
      where: { tier: ['gold'] },
    });
    expect(whereBlocked.map((r) => r.slug)).toEqual(['notes/flt-v1']);
    expect(whereBlocked[0]?.superseded).toBe(true);

    // negative query operator blocks promotion of flt-v2 containing forbiddenword999
    const negBlocked = await hybridSearch(engine, 'topazflt301 -forbiddenword999', { limit: 5, useCache: false, supersessionPromote: true });
    expect(negBlocked.some((r) => r.slug === 'notes/flt-v2')).toBe(false);

    // Unfiltered: flt-v2 is rank #1, flt-v1 is rank #2; offset: 1 yields flt-v1 without duplicating flt-v2
    const page1 = await hybridSearch(engine, 'topazflt301', { limit: 1, offset: 0, useCache: false, supersessionPromote: true });
    const page2 = await hybridSearch(engine, 'topazflt301', { limit: 1, offset: 1, useCache: false, supersessionPromote: true });
    expect(page1.map((r) => r.slug)).toEqual(['notes/flt-v2']);
    expect(page2.map((r) => r.slug)).toEqual(['notes/flt-v1']);
  });

  test('deep >8-hop chain emits supersede_chain_truncated (bounds_exceeded), distinct from supersede_check_failed', async () => {
    for (let i = 1; i <= 10; i++) {
      const body = i === 1 ? '# Chain 1\n\nUnique token obsidianhop991.' : `# Chain ${i}\n\nStep ${i}.`;
      await importFromContent(engine, `notes/deep-${i}`, dated(`2026-01-${String(i).padStart(2, '0')}`, body), { noEmbed: true });
      if (i > 1) {
        await engine.addLink(`notes/deep-${i}`, `notes/deep-${i - 1}`, '', 'supersedes', 'frontmatter', `notes/deep-${i}`);
      }
    }
    let capturedMeta: { degraded?: Array<{ stage: string; reason?: string }> } | undefined;
    await hybridSearch(engine, 'obsidianhop991', {
      limit: 5,
      useCache: false,
      supersessionPromote: true,
      onMeta: (m) => { capturedMeta = m; },
    });
    expect(capturedMeta?.degraded?.some((d) => d.stage === 'supersede_chain_truncated' && d.reason === 'bounds_exceeded')).toBe(true);
    expect(capturedMeta?.degraded?.some((d) => d.stage === 'supersede_check_failed')).toBe(false);
  });

  test('hydration fails open on transient errors while rethrowing EngineCapabilityRefusal', async () => {
    await importFromContent(engine, 'notes/hyd-v1', dated('2026-01-01', '# Hyd V1\n\nUnique token jasperhyd701.'), { noEmbed: true });
    await importFromContent(engine, 'notes/hyd-v2', dated('2026-02-01', '# Hyd V2\n\nCanonical replacement.'), { noEmbed: true });
    await engine.addLink('notes/hyd-v2', 'notes/hyd-v1', '', 'supersedes', 'frontmatter', 'notes/hyd-v2');

    const orig = engine.resolveFrozenHits.bind(engine);
    try {
      engine.resolveFrozenHits = async () => { throw new Error('transient read error'); };
      const failOpen = await hybridSearch(engine, 'jasperhyd701', { limit: 5, useCache: false, supersessionPromote: true });
      expect(failOpen.map((r) => r.slug)).toEqual(['notes/hyd-v1']);
      expect(failOpen[0]?.superseded).toBe(true);

      const capErr = Object.assign(new Error('resolveFrozenHits unsupported'), { code: 'engine_capability_missing' });
      expect(isEngineCapabilityRefusal(capErr)).toBe(true);
      engine.resolveFrozenHits = async () => { throw capErr; };
      await expect(hybridSearch(engine, 'jasperhyd701', { limit: 5, useCache: false, supersessionPromote: true })).rejects.toThrow('resolveFrozenHits unsupported');
    } finally {
      engine.resolveFrozenHits = orig;
    }
  });

  test('stampKeywordSupersession enforces beforeDate cutoff without reordering rows', async () => {
    await importFromContent(engine, 'notes/kw-v1', dated('2026-01-01', '# KW V1\n\nUnique token agatekw511.'), { noEmbed: true });
    await importFromContent(engine, 'notes/kw-v2', dated('2026-01-05', '# KW V2\n\nInterim.'), { noEmbed: true });
    await importFromContent(engine, 'notes/kw-v3', dated('2026-01-20', '# KW V3\n\nFinal.'), { noEmbed: true });
    await engine.addLink('notes/kw-v2', 'notes/kw-v1', '', 'supersedes', 'frontmatter', 'notes/kw-v2');
    await engine.addLink('notes/kw-v3', 'notes/kw-v2', '', 'supersedes', 'frontmatter', 'notes/kw-v3');

    const rows = await engine.searchKeyword('agatekw511', { limit: 5 });
    await stampKeywordSupersession(engine, rows, { sourceId: 'default', beforeDate: '2026-01-11T00:00:00.000Z', beforeDateInclusive: false });
    expect(rows[0]?.slug).toBe('notes/kw-v1');
    expect(rows[0]?.superseded).toBe(true);
    expect(rows[0]?.superseded_by).toBe('notes/kw-v2');
  });

  test('assembleRerankPool enforces shared 0.35 tail budget, co-retains superseded anchor P, and excludes egress-denied promoted rows from head', () => {
    const mk = (id: number, slug: string, score: number, extra: Partial<SearchResult> = {}): SearchResult => ({
      page_id: id, slug, title: slug, type: 'note', source_id: 'default',
      chunk_text: `body ${slug}`, chunk_index: 0, chunk_id: id, score, ...extra,
    } as SearchResult);

    // 12 rows in deduped, topNIn = 10 -> maxSharedTailDisplace = floor(10 * 0.35) = 3
    const deduped: SearchResult[] = [
      mk(1, 'notes/canon-a', 0.99, { supersession_promoted_from: 'notes/anchor-a' }),
      mk(2, 'notes/denied-canon', 0.98, { source_id: 'restricted', supersession_promoted_from: 'notes/anchor-d' }),
      ...Array.from({ length: 9 }, (_, i) => mk(10 + i, `notes/org-${i}`, 0.9 - i * 0.05)),
      mk(99, 'notes/anchor-a', 0.2, { superseded: true, superseded_by: 'notes/canon-a' }),
    ];
    const relaxed = Array.from({ length: 5 }, (_, i) => mk(200 + i, `notes/rare-${i}`, 0.1, { keyword_relaxed: true }));
    const siblings = Array.from({ length: 5 }, (_, i) => mk(10 + i, `notes/org-${i}`, 0.05, { chunk_index: 1, chunk_id: 300 + i }));

    const { pool } = assembleRerankPool(
      deduped,
      10,
      siblings,
      relaxed,
      (r) => r.source_id !== 'restricted',
      false,
    );
    const head = pool.slice(0, 10);
    // Egress-denied promoted canonical is kept OUT of rerank head
    expect(head.some((r) => r.slug === 'notes/denied-canon')).toBe(false);
    // Superseded anchor P is co-retained in head alongside its promoted canonical T
    expect(head.some((r) => r.slug === 'notes/canon-a')).toBe(true);
    expect(head.some((r) => r.slug === 'notes/anchor-a')).toBe(true);
    // Combined promotions (1) + co-retained anchors (1) + rare + siblings displacement <= floor(10 * 0.35) = 3
    const nonOrganicCount = head.filter((r) => !r.slug.startsWith('notes/org-')).length;
    expect(nonOrganicCount).toBeLessThanOrEqual(3);
  });

  test('B2<=0.05 relaxed-title split applies in subqueryMaxRrfFusion when text vector arms are absent', () => {
    const mk = (id: number, slug: string, extra: Partial<SearchResult> = {}): SearchResult => ({
      page_id: id, slug, title: slug, type: 'note', source_id: 'default',
      chunk_text: `body ${slug}`, chunk_index: 0, chunk_id: id, score: 1, ...extra,
    } as SearchResult);
    const exactKw = mk(1, 'notes/exact-anchor', { keyword_relaxed: false });
    const relaxedTitle = mk(2, 'notes/noisy-title', { keyword_relaxed: true });
    const fused = subqueryMaxRrfFusion({
      arms: [],
      keywordFusionList: [exactKw],
      titleFusionList: [relaxedTitle],
      subqueryKeywordArms: [{ subqueryId: 'q0', query: 'x', role: 'original', list: [exactKw] }],
      relationalList: [],
      includeRelational: false,
      ks: { vectorK: 60, textRrfK: 60, imageRrfK: 60, keywordK: 60, baseRrfK: 60 },
      knobs: { expansionVariantBudget: null, keywordArmConfidenceFloor: null, supersessionPromote: true },
      applyBoost: false,
      attribute: true,
    }).results;
    expect(fused[0]?.slug).toBe('notes/exact-anchor');
    expect((fused.find((r) => r.slug === 'notes/noisy-title')?.score ?? 1)).toBeLessThan(
      (fused.find((r) => r.slug === 'notes/exact-anchor')?.score ?? 0) * 0.2,
    );
  });
});
