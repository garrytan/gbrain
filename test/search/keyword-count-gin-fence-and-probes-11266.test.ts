/**
 * #11266: three keyword-search regressions on large Postgres brains (and repo-less PGLite parity):
 * 1. `buildKeywordCountStatement` / `buildKeywordPagesStatement` must keep an `OFFSET 0` GIN candidate
 *    fence on `chunkDriven` scans (including `full_matched` and `allPositiveBoosts`), handle `UNION`
 *    text arms, and broad source/type scopes so Postgres never flips to `idx_chunks_page`.
 * 2. `countKeywordMatches` must bound Postgres with a query-scoped `timeoutMs` when no `searchDone`
 *    extends the deadline, and must abort its active `requestSignal()` when the deadline expires so
 *    the Postgres backend cancels the query instead of leaking an orphan scan.
 * 3. Disabling `search.keywordOrFallback` must suppress the broad any-word OR retry without disabling
 *    `identifierProbe` or `slugHandles` on hybrid search, while precision callers keep strict-AND only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { requestSignal } from '../../src/core/request-signal.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { keywordArmRows } from '../../src/core/search/keyword-identifier-probe.ts';
import { countKeywordMatches, KEYWORD_COUNT_GRACE_MS } from '../../src/core/search/keyword-paging.ts';
import { buildKeywordCountStatement, buildKeywordPagesStatement } from '../../src/core/search/keyword-statement.ts';
import { searchTakes } from '../../src/core/rust-engine/store-members/takes.ts';
import { searchTakesVector, searchVector } from '../../src/core/rust-engine/store-members/vectors.ts';
import type { StoreBrain } from '../../src/core/rust-engine/store.ts';
import type { SearchOpts, SearchResult } from '../../src/core/types.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';

function referencedBinds(sql: string): number[] {
  return [...new Set([...sql.matchAll(/\$(\d+)(?!\d)/g)].map(m => Number(m[1])))].sort((a, b) => a - b);
}

describe('#11266: GIN candidate fence SQL shape in keyword-statement.ts', () => {
  test('unfiltered count fences both sample_chunks and full_matched with OFFSET 0', () => {
    const stmt = buildKeywordCountStatement('budget review', { excludePrivate: true })!;
    expect(stmt.chunkDriven).toBe(true);
    const offsetCount = (stmt.sql.match(/OFFSET 0/g) ?? []).length;
    expect(offsetCount).toBeGreaterThanOrEqual(2);
    expect(referencedBinds(stmt.sql)).toEqual(stmt.params.map((_, i) => i + 1));
  });

  test('source-scoped and type-scoped counts guard broad scopes with the OFFSET 0 chunk-driven branch while keeping chunkDriven unset', () => {
    const cases: Array<[string, SearchOpts]> = [
      ['sourceId', { sourceId: 'default', excludePrivate: true }],
      ['sourceIds', { sourceIds: ['default'], excludePrivate: true }],
      ['type', { type: 'note', excludePrivate: true }],
      ['types', { types: ['note'], excludePrivate: true }],
      ['sourceId + types', { sourceId: 'default', types: ['note'], excludePrivate: true }],
    ];
    for (const [label, opts] of cases) {
      const stmt = buildKeywordCountStatement('budget review', opts)!;
      expect(stmt.chunkDriven, label).toBeUndefined();
      expect(stmt.sql, label).toContain('CASE WHEN');
      expect(stmt.sql, label).toContain('OFFSET 0');
      expect(referencedBinds(stmt.sql), label).toEqual(stmt.params.map((_, i) => i + 1));
    }
  });

  test('broad-scope share probe uses bounded 64-point PK sampling with zero pg_stats or reltuples queries', () => {
    for (const opts of [
      { sourceId: 'default', excludePrivate: true },
      { types: ['note'], excludePrivate: true },
    ] as SearchOpts[]) {
      const stmt = buildKeywordCountStatement('budget', opts)!;
      expect(stmt.sql).toContain('generate_series(0, 63)');
      expect(stmt.sql).not.toContain('pg_stats');
      expect(stmt.sql).not.toContain('reltuples');
    }
    const scoped = buildKeywordCountStatement('budget', { sourceId: 'default', excludePrivate: true })!;
    expect(scoped.sql).toContain('NOT EXISTS (SELECT 1 FROM sources ls');
  });

  test('handle UNION count fences the text arm with OFFSET 0', () => {
    const stmt = buildKeywordCountStatement('dan-example', { excludePrivate: true })!;
    expect(stmt.sql).toContain('UNION');
    expect(stmt.sql).toContain('OFFSET 0');
    expect(referencedBinds(stmt.sql)).toEqual(stmt.params.map((_, i) => i + 1));
  });

  test('keyword-mode pages statement fences allPositiveBoosts and guards broad source scopes with OFFSET 0', () => {
    const unscoped = buildKeywordPagesStatement('budget review', { excludePrivate: true }, { limit: 10 })!;
    expect(unscoped.chunkDriven).toBe(true);
    expect((unscoped.sql.match(/OFFSET 0/g) ?? []).length).toBeGreaterThanOrEqual(2);

    const scoped = buildKeywordPagesStatement('budget review', { sourceId: 'default', excludePrivate: true }, { limit: 10 })!;
    expect(scoped.chunkDriven).toBe(false);
    expect(scoped.sql).toContain('OFFSET 0');
    expect(referencedBinds(scoped.sql)).toEqual(scoped.params.map((_, i) => i + 1));
  });
});

describe('#11266: countKeywordMatches query-scoped timeout and requestSignal cancellation', () => {
  test('aborts requestSignal on fixed deadline without searchDone while preserving caller timeoutMs (#6632)', async () => {
    let observedSignal: AbortSignal | undefined;
    let seenTimeout: number | undefined = -1;
    const engine = {
      countKeywordPages: (_q: string, opts?: SearchOpts & { timeoutMs?: number }) => {
        seenTimeout = opts?.timeoutMs;
        observedSignal = requestSignal();
        return new Promise<number>((_resolve, reject) => {
          observedSignal?.addEventListener('abort', () => reject(new DOMException('transaction aborted', 'AbortError')), { once: true });
        });
      },
    } as unknown as BrainEngine;

    expect(await countKeywordMatches(engine, 'budget', {}, 60)).toEqual({ unavailable: 'timeout' });
    expect(seenTimeout).toBeUndefined();
    expect(observedSignal?.aborted).toBe(true);
  });

  test('aborts requestSignal when deadline fires with searchDone and does not log a bug warning on AbortError', async () => {
    let observedSignal: AbortSignal | undefined;
    let aborted = false;
    const engine = {
      countKeywordPages: (_q: string) => {
        observedSignal = requestSignal();
        return new Promise<number>((_resolve, reject) => {
          observedSignal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('transaction aborted', 'AbortError'));
          }, { once: true });
        });
      },
    } as unknown as BrainEngine;

    const result = await countKeywordMatches(engine, 'budget', {}, 80, Promise.resolve());
    expect(result).toEqual({ unavailable: 'timeout' });
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(true);
    expect(aborted).toBe(true);
  });

  test('does not abort requestSignal when count completes before deadline', async () => {
    let observedSignal: AbortSignal | undefined;
    const engine = {
      countKeywordPages: async () => {
        observedSignal = requestSignal();
        return 7;
      },
    } as unknown as BrainEngine;

    const result = await countKeywordMatches(engine, 'budget', {}, 200, Promise.resolve());
    expect(result).toEqual({ total: 7, capped: false });
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);
    // gstack-timing-ok: verifies the deadline timer was cleared on settlement and does not abort the signal after the grace window
    await new Promise(resolve => setTimeout(resolve, KEYWORD_COUNT_GRACE_MS + 60));
    expect(observedSignal?.aborted).toBe(false);
  });
});

describe('#11266: identifierProbe and slugHandles decoupled from search.keywordOrFallback', () => {
  const row = (page_id: number) => ({ page_id, slug: `p${page_id}` }) as unknown as SearchResult;

  test('keywordArmRows runs identifierProbe and slugHandles with recallProbes=true even when orFallback=false', async () => {
    const calls: string[] = [];
    const idRows = await keywordArmRows<SearchResult>({
      query: 'weekly digest #412 summary',
      strict: [],
      orFallback: false,
      recallProbes: true,
      limit: 5,
      offset: 0,
      toResult: r => r,
      runProbe: (m, r) => { calls.push(`probe:${m}|${r}`); return Promise.resolve([row(9)]); },
      runRelaxed: q => { calls.push(`relaxed:${q}`); return Promise.resolve([row(7)]); },
    });
    expect(calls).toEqual(['probe:412|weekly OR digest OR 412 OR summary']);
    expect(idRows.map(r => [r.page_id, r.keyword_relaxed === true])).toEqual([[9, false]]);

    calls.length = 0;
    const handleRows = await keywordArmRows<SearchResult>({
      query: 'dan-example procurement',
      strict: [],
      orFallback: false,
      recallProbes: true,
      limit: 5,
      offset: 0,
      toResult: r => r,
      runProbe: (m, r) => { calls.push(`probe:${m}|${r}`); return Promise.resolve([]); },
      runHandles: h => { calls.push(`handles:${h.join(',')}`); return Promise.resolve([row(3)]); },
      runRelaxed: q => { calls.push(`relaxed:${q}`); return Promise.resolve([row(7)]); },
    });
    expect(calls).toEqual(['handles:dan-example']);
    expect(handleRows.map(r => [r.page_id, r.keyword_relaxed === true])).toEqual([[3, false]]);
  });

  test('precision callers (orFallback=false and recallProbes unset) run neither probe nor handles nor relaxed retry', async () => {
    const calls: string[] = [];
    const rows = await keywordArmRows<SearchResult>({
      query: 'dan-example digest #412',
      strict: [],
      orFallback: false,
      limit: 5,
      offset: 0,
      toResult: r => r,
      runProbe: (m, r) => { calls.push(`probe:${m}|${r}`); return Promise.resolve([row(9)]); },
      runHandles: h => { calls.push(`handles:${h.join(',')}`); return Promise.resolve([row(3)]); },
      runRelaxed: q => { calls.push(`relaxed:${q}`); return Promise.resolve([row(7)]); },
    });
    expect(calls).toEqual([]);
    expect(rows).toEqual([]);
  });

  test('Rust searchVector, searchTakesVector, and searchTakes accept recallProbes without capability refusal', async () => {
    const stubBrain = {
      getConfig: async () => null,
      searchVector: async () => [],
      searchTakesVector: async () => [],
      searchTakes: async () => [],
    } as unknown as StoreBrain;
    const sharedHybridOpts: SearchOpts = { limit: 5, orFallback: false, recallProbes: true };
    const vec = new Float32Array([0.1, 0.2]);
    expect(await searchVector(stubBrain, vec, sharedHybridOpts)).toEqual([]);
    expect(await searchTakesVector(stubBrain, vec, sharedHybridOpts)).toEqual([]);
    expect(await searchTakes(stubBrain, 'budget', sharedHybridOpts)).toEqual([]);
  });
});

describe('#11266: PGLite repo-less brain end-to-end parity', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();

    await engine.putPage('notes/digest-412', {
      type: 'note',
      title: 'Channel Archive',
      compiled_truth: 'Digest 412 confirmed budget signoff for alpha-example.',
    });
    await installFixtureChunks(engine, 'notes/digest-412', [
      { chunk_index: 0, chunk_text: 'Digest 412 confirmed budget signoff for alpha-example.', chunk_source: 'compiled_truth' },
    ]);

    await engine.putPage('people/dan-example', {
      type: 'person',
      title: 'Dan Example',
      compiled_truth: 'Leads infrastructure procurement reviews.',
    });
    await installFixtureChunks(engine, 'people/dan-example', [
      { chunk_index: 0, chunk_text: 'Leads infrastructure procurement reviews.', chunk_source: 'compiled_truth' },
    ]);

    await engine.putPage('notes/lab-journal', {
      type: 'note',
      title: 'Lab Journal',
      compiled_truth: 'quantum lattice harmonics resonance experiments',
    });
    await installFixtureChunks(engine, 'notes/lab-journal', [
      { chunk_index: 0, chunk_text: 'quantum lattice harmonics resonance experiments', chunk_source: 'compiled_truth' },
    ]);

    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('side', 'Side', false) ON CONFLICT (id) DO NOTHING");
    await engine.putPage('notes/side-note', {
      type: 'note',
      title: 'Side Note',
      compiled_truth: 'budget signoff on side source',
    }, { sourceId: 'side' });
    await installFixtureChunks(engine, 'notes/side-note', [
      { chunk_index: 0, chunk_text: 'budget signoff on side source', chunk_source: 'compiled_truth' },
    ], { sourceId: 'side' });
  }, 180_000);

  afterAll(async () => {
    await engine?.disconnect();
  });

  test('countKeywordPages returns exact counts across unscoped, source-scoped, type-scoped, and handle queries', async () => {
    expect(await engine.countKeywordPages('budget')).toBe(2);
    expect(await engine.countKeywordPages('budget', { sourceId: 'default' })).toBe(1);
    expect(await engine.countKeywordPages('budget', { sourceId: 'side' })).toBe(1);
    expect(await engine.countKeywordPages('budget', { sourceIds: ['default', 'side'] })).toBe(2);
    expect(await engine.countKeywordPages('budget', { types: ['note'], sourceId: 'default' })).toBe(1);
    expect(await engine.countKeywordPages('budget', { types: ['person'] })).toBe(0);
    expect(await engine.countKeywordPages('dan-example')).toBe(1);
    expect(await engine.countKeywordPages('dan-example', { excludePrivate: true })).toBe(1);
  });

  test('hybridSearch with search.keywordOrFallback=false still rescues identifierProbe and slugHandles while suppressing OR retry', async () => {
    await engine.setConfig('search.keywordOrFallback', 'false');
    try {
      const orSuppressed = await hybridSearch(engine, 'quantum lattice harmonics zzzmissingtoken', { limit: 10 });
      expect(orSuppressed.map(r => r.slug)).not.toContain('notes/lab-journal');

      const identRescued = await hybridSearch(engine, 'What did weekly digest (#412) say about zzzmissing?', { limit: 10 });
      expect(identRescued.map(r => r.slug)).toContain('notes/digest-412');

      const handleRescued = await hybridSearch(engine, 'what did dan-example say about zzzmissing?', { limit: 10 });
      expect(handleRescued.map(r => r.slug)).toContain('people/dan-example');
    } finally {
      await engine.setConfig('search.keywordOrFallback', 'true');
    }
  });
});
