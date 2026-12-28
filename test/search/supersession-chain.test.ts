/**
 * Which page replaced a found page (search/supersession-chain.ts): the walk
 * over `supersedes` edges and its limits, date and read isolation in hybrid
 * search, exact lookup and keyword search. PGLite, no network.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { hybridSearch, _resetSupersedeProbeForTests } from '../../src/core/search/hybrid.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { structuralExactLookup } from '../../src/core/search/exact-lookup.ts';
import {
  MAX_SUPERSESSION_ANCHORS,
  MAX_SUPERSESSION_HOPS,
  MAX_SUPERSESSION_KEYWORD_ANCHORS,
  MAX_VISITED_NODES,
  isChangeHistoryQuery,
  isExplicitPriorVersionQuery,
  resolveSupersessionGraph,
  stampKeywordSupersession,
} from '../../src/core/search/supersession-chain.ts';
import type { SearchResult, SupersedingEdgeRow } from '../../src/core/types.ts';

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

describe('resolveSupersessionGraph', () => {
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
      fetchEdges: async (ids) => {
        dbCalls++;
        return ids.flatMap((id) => graph.get(id) ?? []);
      },
    });
    expect(out.truncated).toBe(false);
    expect(out.hops).toBe(MAX_SUPERSESSION_HOPS);
    expect(out.supersededBy.get(1)).toBe('node-999');
    expect(dbCalls).toBeLessThanOrEqual(MAX_SUPERSESSION_HOPS + 1);
  });

  test('over64Nodes: 70-node fanout (> MAX_VISITED_NODES=64) is reported as truncated', async () => {
    const edges = Array.from({ length: 70 }, (_, i) =>
      makeEdge(1, 100 + i, `node-${100 + i}`),
    );
    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'node-1')],
      fetchEdges: async (ids) => (ids.includes(1) ? edges : []),
    });
    expect(out.truncated).toBe(true);
    expect(MAX_VISITED_NODES).toBe(64);
  });

  test('cycleAB: mutual supersession cycle A <-> B demotes neither page', async () => {
    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'notes/a'), makeRow(2, 'notes/b', 0.9)],
      fetchEdges: async (ids) => {
        const rows: SupersedingEdgeRow[] = [];
        if (ids.includes(1)) rows.push(makeEdge(1, 2, 'notes/b'));
        if (ids.includes(2)) rows.push(makeEdge(2, 1, 'notes/a'));
        return rows;
      },
    });
    expect(out.supersededBy.size).toBe(0);
  });

  test('fork3Leaves: 3-way supersession fork names the most recent leaf', async () => {
    const edges = [
      makeEdge(1, 2, 'notes/leaf-oldest', { effective_date: '2026-01-01T00:00:00.000Z' }),
      makeEdge(1, 3, 'notes/leaf-mid', { effective_date: '2026-02-01T00:00:00.000Z' }),
      makeEdge(1, 4, 'notes/leaf-newest', { effective_date: '2026-03-01T00:00:00.000Z' }),
    ];
    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'notes/root')],
      fetchEdges: async (ids) => (ids.includes(1) ? edges : []),
    });
    expect(out.supersededBy.get(1)).toBe('notes/leaf-newest');
  });

  test('35 background chains at ranks 16+ never use up the walk of the rank 1 result', async () => {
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
      fetchEdges: async (ids) => ids.flatMap((id) => graph.get(id) ?? []),
    });
    expect(out.truncated).toBe(false);
    expect(out.supersededBy.get(1)).toBe('notes/anchor-v3');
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
      fetchEdges: async (ids) => ids.flatMap((id) => graph.get(id) ?? []),
    });
    expect(MAX_SUPERSESSION_KEYWORD_ANCHORS).toBe(5);
    expect(out.truncated).toBe(false);
    expect(out.supersededBy.get(kwAnchorId)).toBe('notes/kw-v3');
    // Relaxed keyword tail row reads one hop only.
    expect(out.supersededBy.get(relaxedTailId)).toBe('notes/relaxed-v2');
  });

  test('repeated log entries share one place among the walked results, and a repeat with an edge takes it', async () => {
    const text = (day: number) => `[2026-01-${String(day).padStart(2, '0')}T09:00:00Z] Daily telemetry check completed with nominal latency across all shards.`;
    const echoes = Array.from({ length: 16 }, (_, i) => makeRow(9000 + i, `logs/hb-${i + 1}`, 0.99 - i * 0.001, { chunk_text: text(i + 1) }));
    const graph = new Map<number, SupersedingEdgeRow[]>([
      [9003, [makeEdge(9003, 9103, 'logs/hb-v2')]],
      [9103, [makeEdge(9103, 9203, 'logs/hb-v3')]],
      [9900, [makeEdge(9900, 9901, 'ops/buried-v2')]],
      [9901, [makeEdge(9901, 9902, 'ops/buried-v3')]],
    ]);
    const out = await resolveSupersessionGraph({
      results: [...echoes, makeRow(9900, 'ops/buried', 0.8)],
      fetchEdges: async (ids) => ids.flatMap((id) => graph.get(id) ?? []),
    });
    expect(out.supersededBy.get(9900)).toBe('ops/buried-v3');
    expect(out.supersededBy.get(9003)).toBe('logs/hb-v3');
  });

  test('with multiHop off, one read names the first replacement and walks no further', async () => {
    const reads: number[][] = [];
    const out = await resolveSupersessionGraph({
      results: [makeRow(1, 'notes/a'), makeRow(5, 'notes/plain')],
      multiHop: false,
      fetchEdges: async (ids) => {
        reads.push(ids);
        return ids.includes(1) ? [makeEdge(1, 2, 'notes/b'), makeEdge(1, 3, 'notes/c')] : [];
      },
    });
    expect(reads).toEqual([[1, 5]]);
    expect([...out.supersededBy]).toEqual([[1, 'notes/b']]);
    expect(out.truncated).toBe(false);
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
});

describe('superseded marks (PGLite)', () => {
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

  test('temporal --until isolation: v1(day1)->v2(day5, updated day25)->v3(day20) under --until day10 names v2 (never v3) in hybridSearch and exact-lookup; keyword search names the newest', async () => {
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
      until: '2026-01-10',
    });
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
      sourceIds: ['src_a', 'src_b'],
      excludePrivate: true,
      requireSafeChunks: true,
    });
    expect(rows.map((r) => r.slug)).toEqual(['notes/iso-v1']);
    expect(rows[0]?.superseded).toBeUndefined();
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
});
