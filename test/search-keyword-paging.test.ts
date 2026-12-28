/**
 * Cat 40 Hard F2: honest keyword counts and exhaustive keyword paging on
 * `search` (PGLite; the engine-level walks run on Postgres too in
 * test/e2e/search-keyword-paging-parity.test.ts).
 *
 * Pins: `keyword_total` on the default hybrid path counts the strict keyword
 * match set (never the OR retry); `match: "keyword"` walks every page that
 * `total` reports, past 3 x limit, with a dominant page of hundreds of
 * matching chunks, mixed types and a write mid-walk; `total` / `truncated` /
 * `next` at page boundaries; every enumerated page keeps a row under a small
 * evidence budget; the refusals (remote `mode`, cursor outside keyword mode,
 * offset over 10,000) and the unavailable count; the model-visible line read
 * from MCP content blocks only (never `_meta`); private fence text and
 * private pages are not counted for remote callers. The 10,000 cap is in
 * test/search-keyword-cap.slow.test.ts.
 *
 * Authoring gate: (1) protects the count and paging contract agents read in
 * MCP text; (2) fails if the count reads the OR retry or a capped pool, if a
 * page with many chunks crowds others out, if evidence delivery drops an
 * enumerated page, or if a refusal loses its fix; (3) no existing test covers
 * keyword counts or keyword-mode paging (new surface); (4) no new seam: the
 * unavailable-count tests wrap the real engine.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { __resetCliRoutingForTests, installCliRouting, pinRouting } from '../src/core/fix-routing.ts';
import { parseOpArgs } from '../src/cli/main.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import type { McpSurface } from '../src/mcp/surface.ts';
import { errorCodeRow } from '../src/core/error-docs.ts';
import { countKeywordMatches, readKeywordPage, searchCountLine } from '../src/core/search/keyword-paging.ts';
import { safeChunksFilter } from '../src/core/search/safe-chunks.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  DOMINANT_CHUNKS, DOMINANT_SLUG, FILTERED_SEEDS, FILTER_TERM, MANY_PAGES, MIXED_TYPES, TERM, callSearch,
  cleanupFilteredKeywordCorpus, federatedMcpOpts, seedFilteredKeywordCorpus, seedKeywordCorpus, seedPage,
  visibleNextFromMcp, walkKeyword, walkKeywordMcp,
} from './helpers/keyword-paging-fixture.ts';

const REMOTE = { remote: true, transport: 'http' as const, sourceId: 'default' };

let engine: PGLiteEngine;
let matching: string[];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  matching = await seedKeywordCorpus(engine);
}, 180_000);

afterAll(async () => { await engine?.disconnect(); });

/** Every text block an agent sees, never `_meta`. */
const visible = (res: ToolResult) => res.content.map(c => c.text);
const countLine = (res: ToolResult) => visible(res).find(t => t.startsWith('[gbrain search] ')) ?? '';
const mcp = (args: Record<string, unknown>) => withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(engine, 'search', args, REMOTE));
/** The `next` object exactly as the model reads it from the count line. */
const nextFromLine = (line: string) => {
  const at = line.indexOf('next = ');
  return at < 0 ? undefined : JSON.parse(line.slice(at + 'next = '.length)) as Record<string, unknown>;
};

describe('engine: strict keyword pages', () => {
  test('the dominant page has hundreds of matching chunks', async () => {
    const [{ n }] = await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.slug = $1`, [DOMINANT_SLUG]);
    expect(Number(n)).toBeGreaterThanOrEqual(DOMINANT_CHUNKS);
  });

  test('count is distinct pages, equal to what searchKeyword finds with room to spare', async () => {
    const total = await engine.countKeywordPages(TERM, { requireSafeChunks: true });
    expect(total).toBe(matching.length);
    expect(total).toBe(1 + MANY_PAGES + MIXED_TYPES);
  });

  test('a query only the OR retry matches counts 0 and pages nothing', async () => {
    const relaxed = await engine.searchKeyword('zephyrine obsidianite', { orFallback: true });
    expect(relaxed.length).toBe(2);
    expect(await engine.countKeywordPages('zephyrine obsidianite')).toBe(0);
    expect(await engine.searchKeywordPages('zephyrine obsidianite', undefined, { limit: 10 })).toEqual([]);
  });

  test('a CJK count binds only the parameters its WHERE reads and equals the rows, under filters', async () => {
    await seedPage(engine, 'notes/cjk-glucose-a', '오늘 혈당 기록을 정리했다.');
    await seedPage(engine, 'meetings/cjk-glucose-b', '회의에서 혈당 관리 방안을 논의했다.', { type: 'meeting' });
    await seedPage(engine, 'notes/cjk-other', '오늘 날씨가 맑았다.');
    try {
      expect(await engine.countKeywordPages('혈당')).toBe(2);
      expect(await engine.countKeywordPages('혈당', { types: ['meeting'], sourceId: 'default' })).toBe(1);
      expect(await countKeywordMatches(engine, '혈당', {})).toEqual({ total: 2, capped: false });
      const rows = await engine.searchKeywordPages('혈당', undefined, { limit: 10 });
      expect(rows.map(r => r.slug).sort()).toEqual(['meetings/cjk-glucose-b', 'notes/cjk-glucose-a']);
      const hybrid = await callSearch(engine, { query: '혈당' });
      expect(hybrid.retrieval.keyword_total).toBe(2);
      expect(hybrid.retrieval.degraded ?? []).not.toContainEqual(expect.objectContaining({ stage: 'keyword_count_unavailable' }));
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE '%/cjk-%'`);
    }
  });
});

describe('match: "keyword" walk', () => {
  test('pages past 3 x limit and recovers every page total reports, the dominant page once', async () => {
    const limit = 5;
    const { pages, slugs } = await walkKeyword(engine, { query: TERM, limit });
    expect(pages.length).toBeGreaterThan(3);
    expect(pages[0].retrieval.total).toBe(matching.length);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect([...slugs].sort()).toEqual([...matching].sort());
    expect(slugs.filter(s => s === DOMINANT_SLUG).length).toBe(1);
    for (const [i, page] of pages.entries()) {
      expect(page.retrieval.truncated).toBe(i < pages.length - 1);
      expect('next' in page.retrieval).toBe(i < pages.length - 1);
      expect(page.retrieval.shown_from).toBe(i * limit + 1);
    }
  });

  test('order is keyword score, then page id', async () => {
    const { pages } = await walkKeyword(engine, { query: TERM, limit: 7 }, false);
    const rows = pages.flatMap(p => p.rows) as Array<{ score: number; page_id: number }>;
    for (let i = 1; i < rows.length; i++) {
      const [a, b] = [rows[i - 1], rows[i]];
      expect(a.score > b.score || (a.score === b.score && a.page_id < b.page_id)).toBe(true);
    }
  });

  test('page boundaries: total a multiple of limit ends with truncated false and no next', async () => {
    const limit = matching.length / 4;
    expect(Number.isInteger(limit)).toBe(true);
    const { pages } = await walkKeyword(engine, { query: TERM, limit });
    expect(pages.length).toBe(4);
    expect(pages[3].rows.length).toBe(limit);
    expect(pages[3].retrieval.truncated).toBe(false);
    expect(pages[3].retrieval.next).toBeUndefined();
    const one = await walkKeyword(engine, { query: TERM, limit: matching.length - 1 });
    expect(one.pages.map(p => p.rows.length)).toEqual([matching.length - 1, 1]);
    const all = await callSearch(engine, { query: TERM, match: 'keyword', limit: matching.length });
    expect(all.retrieval).toMatchObject({ total: matching.length, truncated: false });
    expect(all.retrieval.next).toBeUndefined();
  });

  test('offset paging matches cursor paging and an offset past the end is an empty page', async () => {
    const byCursor = (await walkKeyword(engine, { query: TERM, limit: 6 })).slugs;
    const byOffset: string[] = [];
    for (let offset = 0; offset < matching.length; offset += 6) {
      byOffset.push(...(await callSearch(engine, { query: TERM, match: 'keyword', limit: 6, offset })).rows.map(r => String(r.slug)));
    }
    expect(byOffset).toEqual(byCursor);
    const past = await callSearch(engine, { query: TERM, match: 'keyword', offset: 500 });
    expect(past.rows).toEqual([]);
    expect(past.retrieval).toMatchObject({ total: matching.length, truncated: false });
  });

  test('mixed types: a type filter counts and walks only that type', async () => {
    const { pages, slugs } = await walkKeyword(engine, { query: TERM, limit: 3, types: ['meeting'] });
    expect(pages[0].retrieval.total).toBe(MIXED_TYPES);
    expect(slugs.every(s => s.startsWith('meetings/'))).toBe(true);
    expect(slugs.length).toBe(MIXED_TYPES);
    const unfiltered = await walkKeyword(engine, { query: TERM, limit: 50 });
    expect(new Set(unfiltered.pages.flatMap(p => p.rows.map(r => r.type)))).toEqual(new Set(['note', 'meeting']));
  });

  test('a write landing mid-walk never repeats a page or loses an unchanged one', async () => {
    const before = new Set(matching);
    const { slugs } = await walkKeyword(engine, { query: TERM, limit: 4 }, true, 50, async page => {
      if (page === 2) await seedPage(engine, 'notes/zz-late-arrival', `A late ${TERM} note.`);
    });
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const slug of before) expect(slugs).toContain(slug);
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/zz-late-arrival'`);
  });

  test('a cursor is bound to its query', async () => {
    const first = await callSearch(engine, { query: TERM, match: 'keyword', limit: 3 });
    const next = first.retrieval.next as Record<string, unknown>;
    await expect(callSearch(engine, { ...next, query: 'rollout' })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(callSearch(engine, { ...next, cursor: 'not-a-cursor' })).rejects.toMatchObject({ code: 'invalid_params' });
  });
});

describe('MCP: model-visible counts and paging (content blocks only, no _meta)', () => {
  test('hybrid search carries one count line after the rows', async () => {
    const res = await mcp({ query: TERM, limit: 3 });
    expect(JSON.parse(res.content[0].text).length).toBeGreaterThan(0);
    const line = countLine(res);
    expect(line).toBe(`[gbrain search] Rows are a ranked top-K, not proof of coverage. Keyword matches: ${matching.length} pages (pages matching the query's keywords, not a count of these rows). List every keyword match with match: "keyword".`);
    expect(visible(res).filter(t => t.startsWith('[gbrain search] ')).length).toBe(1);
    expect(visible(res).indexOf(line)).toBe(1);
  });

  test('empty results: hybrid and keyword mode still say what was counted', async () => {
    const hybrid = await mcp({ query: 'nonexistentterm' });
    expect(JSON.parse(hybrid.content[0].text)).toEqual([]);
    expect(countLine(hybrid)).toContain('Keyword matches: 0 pages');
    const keyword = await mcp({ query: 'nonexistentterm', match: 'keyword' });
    expect(JSON.parse(keyword.content[0].text)).toEqual([]);
    expect(countLine(keyword)).toBe('[gbrain search] Keyword matches: 0 pages; none on this page. No more keyword matches.');
  });

  test('a keyword walk driven only by the visible next recovers every page', async () => {
    const seen: string[] = [];
    let args: Record<string, unknown> | undefined = { query: TERM, match: 'keyword', limit: 4 };
    let first = '';
    while (args) {
      const res = await mcp(args);
      expect(res.isError).toBeUndefined();
      seen.push(...(JSON.parse(res.content[0].text) as Array<{ slug: string }>).map(r => r.slug));
      first ||= countLine(res);
      args = nextFromLine(countLine(res));
    }
    expect(first).toStartWith(`[gbrain search] Keyword matches: ${matching.length} pages; showing 1-4, keyword-score order. More: call search with next = {`);
    expect([...seen].sort()).toEqual([...matching].sort());
  });

  test('small token budgets and oversized pages: every enumerated page keeps a row, next continues after it', async () => {
    await seedPage(engine, 'meetings/zz-oversized', `${`The ${TERM} review ran long. `.repeat(400)}`, { type: 'meeting' });
    try {
      const args = { query: TERM, match: 'keyword', types: ['meeting'], return_unit: 'page', token_budget: 40, limit: 3 };
      const seen: Array<{ slug: string; evidence_omitted?: boolean; chunk_text: string }> = [];
      let next: Record<string, unknown> | undefined = args;
      let omittedLine = '';
      while (next) {
        const res = await mcp(next);
        const rows = JSON.parse(res.content[0].text) as typeof seen;
        expect(rows.length).toBeGreaterThan(0);
        seen.push(...rows);
        if (rows.some(r => r.evidence_omitted)) omittedLine = countLine(res);
        next = nextFromLine(countLine(res));
      }
      expect(seen.map(r => r.slug).sort()).toEqual([...matching.filter(s => s.startsWith('meetings/')), 'meetings/zz-oversized'].sort());
      expect(seen.some(r => r.evidence_omitted === true && r.chunk_text === '')).toBe(true);
      expect(omittedLine).toContain('evidence_omitted: true');
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'meetings/zz-oversized'`);
    }
  });

  test('short, oversized, short: the oversized middle page keeps its row in order', async () => {
    await seedPage(engine, 'meetings/sos-1', `${TERM} ${TERM} ${TERM} sos short one.`, { type: 'meeting' });
    await seedPage(engine, 'meetings/sos-2', `${TERM} sos oversized middle. ${'Filler sentence about logistics planning. '.repeat(400)}`, { type: 'meeting' });
    await seedPage(engine, 'meetings/sos-3', `${TERM} sos short three.`, { type: 'meeting' });
    // Delivery's own omission contract, without W5's whole-page cut (default on), which stops at the oversized page.
    await engine.setConfig('search.page_rank_cut', 'off');
    try {
      const keyword = await callSearch(engine, { query: `${TERM} sos`, match: 'keyword', types: ['meeting'] });
      const order = keyword.rows.map(r => String(r.slug));
      const res = await mcp({ query: `${TERM} sos`, match: 'keyword', types: ['meeting'], return_unit: 'page', token_budget: 60 });
      const rows = JSON.parse(res.content[0].text) as Array<{ slug: string; evidence_omitted?: boolean }>;
      expect(rows.map(r => r.slug)).toEqual(order);
      expect(rows.length).toBe(3);
      expect(order).toEqual(['meetings/sos-1', 'meetings/sos-2', 'meetings/sos-3']);
      expect(rows.filter(r => r.evidence_omitted).map(r => r.slug)).toEqual(['meetings/sos-2']);
    } finally {
      await engine.unsetConfig('search.page_rank_cut');
      await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'meetings/sos-%'`);
    }
  });

  test('repeated chunks: one row per page', async () => {
    const res = await mcp({ query: TERM, match: 'keyword', limit: 50 });
    const slugs = (JSON.parse(res.content[0].text) as Array<{ slug: string }>).map(r => r.slug);
    expect(slugs.filter(s => s === DOMINANT_SLUG).length).toBe(1);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  test('remote callers may pass match; mode stays local-only and its refusal points to match: "keyword"', async () => {
    const ok = await mcp({ query: TERM, match: 'keyword', limit: 2 });
    expect(ok.isError).toBeUndefined();
    expect(visible(ok).some(t => t.includes('unknown_param'))).toBe(false);
    const refused = await mcp({ query: TERM, mode: 'keyword' });
    expect(refused.isError).toBe(true);
    const body = JSON.parse(refused.content[0].text);
    expect(body.code).toBe('search_mode_local_only');
    expect(body.message).toBe("search: mode is set by the brain's operator and cannot be chosen per call.");
    expect(body.suggestion).toBe('Omit mode. For keyword-only matching with a total and a next page, pass match: "keyword".');
    const local = await callSearch(engine, { query: TERM, mode: 'balanced', limit: 2 }, false);
    expect(local.rows.length).toBeGreaterThan(0);
  });

  test('a cursor outside keyword mode and an offset over 10,000 are refused with the fix named', async () => {
    const first = await callSearch(engine, { query: TERM, match: 'keyword', limit: 2 });
    const { match: _m, ...hybrid } = first.retrieval.next as Record<string, unknown>;
    const res = await mcp(hybrid);
    const body = JSON.parse(res.content[0].text);
    expect(body.code).toBe('search_cursor_requires_keyword');
    expect(body.message).toBe('search: cursor continues a match: "keyword" listing; this call is hybrid.');
    expect(body.suggestion).toBe('Send the next object from the previous response unchanged (it carries match: "keyword"). Hybrid rows are a ranked top-K with no next page.');
    const deep = JSON.parse((await mcp({ query: TERM, offset: 10_001 })).content[0].text);
    expect(deep.code).toBe('search_offset_over_cap');
    expect(deep.message).toBe('search: offset 10001 is over the 10,000 limit.');
    expect(deep.suggestion).toBe('Page with match: "keyword" and send the next object each response returns; a cursor has no depth limit.');
    const hybridOffset = await mcp({ query: TERM, offset: 2, limit: 2 });
    expect(hybridOffset.isError).toBeUndefined();
  });

  test('every new code is in the gbrain errors catalogue', () => {
    for (const code of ['search_cursor_requires_keyword', 'search_mode_local_only', 'search_offset_over_cap']) {
      expect(errorCodeRow(code)?.class).toBe('caller');
    }
  });
});

describe('count unavailable: a degraded stage, never a number', () => {
  const stalled = (base: BrainEngine, how: 'hang' | 'timeout'): BrainEngine => new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'countKeywordPages') {
        return how === 'hang' ? () => new Promise(() => {}) : async () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });

  test('a count past its deadline is unavailable', async () => {
    expect(await countKeywordMatches(stalled(engine, 'hang'), TERM, {}, 50)).toEqual({ unavailable: 'timeout' });
    expect(await countKeywordMatches(stalled(engine, 'timeout'), TERM, {}, 1000)).toEqual({ unavailable: 'timeout' });
  });

  const delayed = (base: BrainEngine, ms: number, seen: Array<Record<string, unknown> | undefined>): BrainEngine => new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'countKeywordPages') {
        return async (q: string, o?: Record<string, unknown>) => { seen.push(o); await new Promise(r => setTimeout(r, ms)); return target.countKeywordPages(q, o as never); };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const after = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

  test('#6632: a count past the floor still lands while the search is running', async () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    const count = await countKeywordMatches(delayed(engine, 150, seen), TERM, {}, 50, after(400));
    expect('total' in count ? count.total : -1).toBeGreaterThan(0);
  });

  test('#8500: match: "keyword" keeps a count that lands past the floor while its rows are still loading', async () => {
    const slow = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'countKeywordPages') return async (...a: Parameters<BrainEngine['countKeywordPages']>) => { await after(2_200); return target.countKeywordPages(...a); };
        if (prop === 'searchKeywordPages') return async (...a: Parameters<BrainEngine['searchKeywordPages']>) => { await after(2_500); return target.searchKeywordPages(...a); };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const page = await readKeywordPage(slow, { query: TERM, match: 'keyword' }, {}, { match: 'keyword', offset: 0, cursor: null }, 5);
    expect(page.degraded).toBeUndefined();
    expect(page.meta.total).toBe(await engine.countKeywordPages(TERM, {}));
    expect(page.rows).toHaveLength(5);
  }, 15_000);

  test('#6632: a count still running after the search and its grace is given up, not waited on', async () => {
    const started = Date.now();
    expect(await countKeywordMatches(stalled(engine, 'hang'), TERM, {}, 50, after(150))).toEqual({ unavailable: 'timeout' });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(1500);
  });

  test('#6632: the count statement runs under the operator bound, not a narrower fixed deadline', async () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    await countKeywordMatches(delayed(engine, 0, seen), TERM, {}, 50);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.timeoutMs).toBeUndefined();
  });

  test('#6632: the safe-chunk predicate compares the bare NOT NULL column, so the planner keeps its statistics', async () => {
    expect(await engine.executeRaw(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'pages' AND column_name = 'chunker_version'`))
      .toEqual([{ data_type: 'smallint', is_nullable: 'NO' }]);
    expect(safeChunksFilter('p')).toBe('p.chunker_version >= 4');
  });

  test('over MCP: the line says unavailable, the stage is recorded, keyword paging still works', async () => {
    const e = stalled(engine, 'timeout');
    const hybrid = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(e, 'search', { query: TERM }, REMOTE));
    expect(countLine(hybrid)).toContain('Keyword match count unavailable (timed out; not a count of zero)');
    expect((hybrid._meta as { retrieval: { degraded: unknown[] } }).retrieval.degraded).toContainEqual({ stage: 'keyword_count_unavailable', reason: 'timeout' });
    const keyword = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(e, 'search', { query: TERM, match: 'keyword', limit: 3 }, REMOTE));
    expect(countLine(keyword)).toStartWith('[gbrain search] Keyword match count unavailable (timed out; not a count of zero); showing 1-3');
    expect(nextFromLine(countLine(keyword))).toBeDefined();
  });

  test('a failed (non-timeout) count is unavailable with its SQLSTATE logged once per process', async () => {
    const failing = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'countKeywordPages') return async () => { throw Object.assign(new Error('bind message supplies 2 parameters'), { code: '08P01' }); };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as BrainEngine;
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await countKeywordMatches(failing, TERM, {}, 1000)).toEqual({ unavailable: 'error' });
      expect(await countKeywordMatches(failing, TERM, {}, 1000)).toEqual({ unavailable: 'error' });
      const logged = warn.mock.calls.map(c => String(c[0])).filter(l => l.includes('Keyword match count failed'));
      expect(logged).toEqual([expect.stringContaining('SQLSTATE 08P01')]);
      expect(logged[0]).not.toContain(TERM);
    } finally {
      warn.mockRestore();
    }
  });

  test('the line renderer never invents a number', () => {
    expect(searchCountLine([], { keyword_total: null, degraded: [{ stage: 'keyword_count_unavailable' }] }))
      .toContain('Keyword match count unavailable (failed; not a count of zero)');
    expect(searchCountLine([], { returned_count: 0 })).toBeNull();
    expect(searchCountLine([], { keyword_total: 2, keyword_unlisted_filters: ['lang'] }, 'query'))
      .toContain('match: "keyword". That listing ignores lang, so it also holds pages this count left out.');
  });
});

describe('visibility: untrusted callers never count private text', () => {
  test('private takes/facts fence text and private pages are not counted', async () => {
    const fenced = 'Public body.\n<!--- gbrain:takes:begin -->\nThe marmoset deal is risky.\n<!--- gbrain:takes:end -->';
    await seedPage(engine, 'notes/fenced', fenced);
    await seedPage(engine, 'notes/private-marmoset', 'The marmoset memo.', { frontmatter: { visibility: 'private' } });
    try {
      const remote = await callSearch(engine, { query: 'marmoset' }, true);
      expect(remote.retrieval.keyword_total).toBe(0);
      const remoteKeyword = await callSearch(engine, { query: 'marmoset', match: 'keyword' }, true);
      expect(remoteKeyword.retrieval.total).toBe(0);
      expect(remoteKeyword.rows).toEqual([]);
      const local = await callSearch(engine, { query: 'marmoset' }, false);
      expect(local.retrieval.keyword_total).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug IN ('notes/fenced', 'notes/private-marmoset')`);
    }
  });
});

describe('filtered keyword paging, cursor binding, and restart advice (GST-6558)', () => {
  const legacyFingerprint = (query: string, types: unknown = null, sourceId: unknown = null) =>
    createHash('sha256').update(JSON.stringify([query, types, sourceId])).digest('base64url').slice(0, 12);
  const decodeRawCursor = (raw: string) => JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
  const encodeRawCursor = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const searchOp = operations.find(o => o.name === 'search')!;
  const mcpWith = (args: Record<string, unknown>, opts = federatedMcpOpts()) =>
    withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(engine, 'search', args, opts));

  beforeAll(async () => {
    await seedFilteredKeywordCorpus(engine);
  }, 120_000);

  afterAll(async () => {
    await cleanupFilteredKeywordCorpus(engine);
  });

  test('pagination conformance: limit 1 walk equals one-shot across where, source_ids, min_trust, and combined filters', async () => {
    const cases: Array<{ label: string; surface: McpSurface; params: Record<string, unknown>; expectedCount: number }> = [
      { label: 'where single scalar', surface: 'full', params: { query: FILTER_TERM, where: { status: 'active' } }, expectedCount: 5 },
      { label: 'where multi-key', surface: 'full', params: { query: FILTER_TERM, where: { status: 'active', cycle: 2024 } }, expectedCount: 3 },
      { label: 'where string numeric', surface: 'full', params: { query: FILTER_TERM, where: { cycle: '2024' } }, expectedCount: 6 },
      { label: 'where array values + types', surface: 'full', params: { query: FILTER_TERM, types: ['meeting'], where: { status: ['active', 'retired'] } }, expectedCount: 2 },
      { label: 'source_ids on core', surface: 'core', params: { query: FILTER_TERM, source_ids: ['other'] }, expectedCount: 4 },
      { label: 'source_ids on starter', surface: 'starter', params: { query: FILTER_TERM, source_ids: ['other'] }, expectedCount: 4 },
      { label: 'source_ids on full', surface: 'full', params: { query: FILTER_TERM, source_ids: ['other'] }, expectedCount: 4 },
      { label: 'source_ids multi + __all__ on starter', surface: 'starter', params: { query: FILTER_TERM, source_id: '__all__', source_ids: ['other', 'default'] }, expectedCount: 8 },
      { label: 'min_trust operator_curated on full', surface: 'full', params: { query: FILTER_TERM, min_trust: 'operator_curated' }, expectedCount: 4 },
      { label: 'min_trust agent_written on full', surface: 'full', params: { query: FILTER_TERM, min_trust: 'agent_written' }, expectedCount: 6 },
      { label: 'combined types + where + source_ids + min_trust', surface: 'full', params: { query: FILTER_TERM, types: ['note'], where: { status: 'active' }, source_ids: ['other'], min_trust: 'operator_curated' }, expectedCount: 2 },
    ];
    for (const c of cases) {
      const opts = federatedMcpOpts({ surface: c.surface });
      const oneShot = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => walkKeywordMcp(engine, { ...c.params, limit: 50 }, () => opts));
      expect(oneShot.results.every(r => !r.isError), `${c.label}: one-shot errored`).toBe(true);
      expect(oneShot.keys.length, `${c.label}: one-shot count`).toBe(c.expectedCount);
      const walked = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => walkKeywordMcp(engine, { ...c.params, limit: 1 }, () => opts));
      expect(walked.results.every(r => !r.isError), `${c.label}: walk errored`).toBe(true);
      expect(walked.keys, `${c.label}: limit=1 walk must match one-shot`).toEqual(oneShot.keys);
      expect(walked.totals.every(t => t === c.expectedCount), `${c.label}: total drifted across pages: ${JSON.stringify(walked.totals)}`).toBe(true);
      expect(walked.shownRanges, `${c.label}: shown ranges`).toEqual(Array.from({ length: c.expectedCount }, (_, i) => [i + 1, i + 1]));
    }
  });

  test('surface denial controls: where and min_trust stay denied on core and starter', async () => {
    for (const surface of ['core', 'starter'] as const) {
      const opts = federatedMcpOpts({ surface });
      for (const extra of [{ where: { status: 'active' } }, { min_trust: 'operator_curated' }]) {
        const res = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 1, ...extra }, opts);
        expect(res.isError).toBe(true);
        expect(JSON.parse(res.content[0]!.text).code).toBe('param_not_on_surface');
      }
    }
  });

  test('canonicalization accepts equivalent filter forms and rejects semantically distinct types or tampering', async () => {
    const opts = federatedMcpOpts({ surface: 'full' });
    const p1 = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 1, types: ['note', 'meeting'], where: { cycle: 2024, status: 'active' }, source_ids: ['other', 'default'], min_trust: 'agent_written' }, opts);
    expect(p1.isError).toBeUndefined();
    const next = visibleNextFromMcp(p1)!;
    expect(next).toBeDefined();
    expect(decodeRawCursor(String(next.cursor)).v).toBe(2);

    // Semantically equivalent reorderings & duplicates match the canonical checksum.
    const reordered = await mcpWith({
      ...next,
      types: ['meeting', 'note', 'note'],
      where: { status: ['active', 'active'], cycle: [2024] },
      source_ids: [' default ', 'other', 'default'],
    }, opts);
    expect(reordered.isError).toBeUndefined();

    // Semantically distinct types in where (string '2024' vs number 2024; string 'true' vs boolean true) must mismatch.
    const strCycle = await mcpWith({ ...next, where: { status: 'active', cycle: '2024' } }, opts);
    expect(strCycle.isError).toBe(true);
    expect(JSON.parse(strCycle.content[0]!.text).code).toBe('invalid_params');

    const boolP1 = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 1, where: { flag: true } }, opts);
    const boolNext = visibleNextFromMcp(boolP1)!;
    const strBool = await mcpWith({ ...boolNext, where: { flag: 'true' } }, opts);
    expect(strBool.isError).toBe(true);
    expect(JSON.parse(strBool.content[0]!.text).code).toBe('invalid_params');

    // Dropping or mutating each bound filter rejects with invalid_params.
    const { where: _w, ...dropWhere } = next;
    const { source_ids: _s, ...dropSourceIds } = next;
    const { min_trust: _t, ...dropMinTrust } = next;
    for (const tampered of [
      dropWhere,
      dropSourceIds,
      dropMinTrust,
      { ...next, where: { status: 'retired', cycle: 2024 } },
      { ...next, source_ids: ['other'] },
      { ...next, min_trust: 'operator_curated' },
      { ...next, types: ['note'] },
    ]) {
      const res = await mcpWith(tampered, opts);
      expect(res.isError).toBe(true);
      const body = JSON.parse(res.content[0]!.text) as { code: string; message: string; suggestion: string };
      expect(body.code).toBe('invalid_params');
      expect(body.message).toContain('different query or filter set');
      expect(body.suggestion).not.toContain('the next object from the previous response');
    }
  });

  test('zero-filter rolling compatibility: legacy v1 cursors keep working without extra filters, and new zero-filter cursors stay v1-compatible yet reject added filters', async () => {
    const opts = federatedMcpOpts({ surface: 'full' });
    const p1 = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 1, types: ['note'], source_id: 'other' }, opts);
    expect(p1.isError).toBeUndefined();
    const next = visibleNextFromMcp(p1)!;
    const decoded = decodeRawCursor(String(next.cursor));
    // New zero-filter cursor keeps v=1 and the exact pre-fix 3-tuple fingerprint so pre-fix servers accept it.
    expect(decoded.v).toBe(1);
    expect(decoded.f).toBe(legacyFingerprint(FILTER_TERM, ['note'], 'other'));

    // A hand-built pre-fix v1 cursor (without `b`) still works on zero-filter page 2.
    const legacyCursor = encodeRawCursor({ v: 1, s: decoded.s, p: decoded.p, n: decoded.n, f: decoded.f });
    const legacyOk = await mcpWith({ ...next, cursor: legacyCursor }, opts);
    expect(legacyOk.isError).toBeUndefined();
    expect(JSON.parse(legacyOk.content[0]!.text)).toHaveLength(1);

    // Adding a filter to a new zero-filter cursor is a filter mismatch (not stale).
    for (const added of [{ where: { status: 'active' } }, { source_ids: ['other'] }, { min_trust: 'operator_curated' }]) {
      const res = await mcpWith({ ...next, ...added }, opts);
      expect(res.isError).toBe(true);
      const body = JSON.parse(res.content[0]!.text) as { code: string; message: string };
      expect(body.code).toBe('invalid_params');
      expect(body.message).toContain('different query or filter set');
    }

    // Empty no-op filter values stay v=1 zero-filter compatible and are omitted from next.
    const emptyOps = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 1, where: {}, source_ids: [], min_trust: '' }, opts);
    expect(emptyOps.isError).toBeUndefined();
    const emptyNext = visibleNextFromMcp(emptyOps)!;
    expect(emptyNext.where).toBeUndefined();
    expect(emptyNext.source_ids).toBeUndefined();
    expect(emptyNext.min_trust).toBeUndefined();
    expect(decodeRawCursor(String(emptyNext.cursor)).v).toBe(1);

    // Pre-fix v1 cursor (without `b`) issued with empty `types: []` (MCP) or `""` (direct op) still pages on upgraded servers.
    const emptyTypesP1 = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 1, types: [] }, opts);
    const emptyTypesDecoded = decodeRawCursor(String(visibleNextFromMcp(emptyTypesP1)!.cursor));
    const legacyEmptyArr = encodeRawCursor({ v: 1, s: emptyTypesDecoded.s, p: emptyTypesDecoded.p, n: emptyTypesDecoded.n, f: legacyFingerprint(FILTER_TERM, [], null) });
    const legacyEmptyArrRes = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 1, types: [], cursor: legacyEmptyArr }, opts);
    expect(legacyEmptyArrRes.isError).toBeUndefined();
    expect(JSON.parse(legacyEmptyArrRes.content[0]!.text)).toHaveLength(1);
    const legacyEmptyStr = encodeRawCursor({ v: 1, s: emptyTypesDecoded.s, p: emptyTypesDecoded.p, n: emptyTypesDecoded.n, f: legacyFingerprint(FILTER_TERM, '', null) });
    const legacyEmptyStrRes = await callSearch(engine, { query: FILTER_TERM, match: 'keyword', limit: 1, types: '', cursor: legacyEmptyStr }, false);
    expect(legacyEmptyStrRes.rows).toHaveLength(1);
  });

  test('distinguishes stale cursor format from filter mismatch and invalid cursor, with runnable restart advice and CLI exit 2', async () => {
    const opts = federatedMcpOpts({ surface: 'full' });
    const p1 = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 1, where: { status: 'active' }, source_ids: ['other'], min_trust: 'operator_curated' }, opts);
    const next = visibleNextFromMcp(p1)!;
    const decoded = decodeRawCursor(String(next.cursor));

    // 1. Pre-fix legacy v1 cursor (no `b`) sent with active extended filters -> stale format refusal.
    const preFixLegacy = encodeRawCursor({ v: 1, s: decoded.s, p: decoded.p, n: decoded.n, f: legacyFingerprint(FILTER_TERM) });
    // 2. Unsupported version cursor -> stale format refusal.
    const futureVer = encodeRawCursor({ v: 99, s: decoded.s, p: decoded.p, n: decoded.n, f: decoded.f });
    // 3. Missing checksum cursor -> stale format refusal.
    const missingFp = encodeRawCursor({ v: 1, s: decoded.s, p: decoded.p, n: decoded.n });

    for (const staleCursor of [preFixLegacy, futureVer, missingFp]) {
      const res = await mcpWith({ ...next, cursor: staleCursor }, opts);
      expect(res.isError).toBe(true);
      const body = JSON.parse(res.content[0]!.text) as { code: string; message: string; suggestion: string; fix?: { mcp?: { tool: string; arguments: Record<string, unknown> } } };
      expect(body.code).toBe('invalid_params');
      expect(body.message).toContain('older or unsupported format');
      expect(body.suggestion).toContain('page-1');
      expect(body.suggestion).not.toContain('the next object from the previous response');
      expect(body.fix?.mcp?.tool).toBe('search');
      expect(body.fix?.mcp?.arguments).toEqual({
        query: FILTER_TERM, match: 'keyword', limit: 1, where: { status: 'active' }, source_ids: ['other'], min_trust: 'operator_curated',
      });
      // Executing the suggested restart fix works and returns page 1.
      const restarted = await mcpWith(body.fix!.mcp!.arguments, opts);
      expect(restarted.isError).toBeUndefined();
      expect(JSON.parse(restarted.content[0]!.text)).toHaveLength(1);
    }

    // 4. Filter mismatch refusal carries the same runnable restart fix and distinct message.
    const mismatchRes = await mcpWith({ ...next, where: { status: 'retired' } }, opts);
    expect(mismatchRes.isError).toBe(true);
    const mismatchBody = JSON.parse(mismatchRes.content[0]!.text) as { code: string; message: string; suggestion: string; fix?: { mcp?: { tool: string; arguments: Record<string, unknown> } } };
    expect(mismatchBody.code).toBe('invalid_params');
    expect(mismatchBody.message).toContain('different query or filter set');
    expect(mismatchBody.suggestion).not.toContain('the next object from the previous response');
    expect(mismatchBody.fix?.mcp?.arguments).toEqual({
      query: FILTER_TERM, match: 'keyword', limit: 1, where: { status: 'retired' }, source_ids: ['other'], min_trust: 'operator_curated',
    });

    // 5. Invalid/malformed cursor refusal also carries runnable restart advice and no literal placeholder.
    const badRes = await mcpWith({ ...next, cursor: 'not-a-cursor' }, opts);
    expect(badRes.isError).toBe(true);
    const badBody = JSON.parse(badRes.content[0]!.text) as { code: string; message: string; suggestion: string; fix?: { mcp?: { tool: string; arguments: Record<string, unknown> } } };
    expect(badBody.code).toBe('invalid_params');
    expect(badBody.message).toBe('search: cursor is not one this tool returned.');
    expect(badBody.suggestion).not.toContain('the next object from the previous response');
    expect(badBody.fix?.mcp?.arguments?.cursor).toBeUndefined();
    expect(badBody.fix?.mcp?.arguments?.match).toBe('keyword');

    // 6. CLI rendering exits 2 with a real runnable argv that round-trips through parseOpArgs.
    let caught: unknown;
    try {
      await callSearch(engine, { ...next, cursor: preFixLegacy }, false);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    const cliRendered = renderCliError(caught, { json: true, command: 'search', tty: false });
    expect(cliRendered.exitCode).toBe(2);
    const cliEnv = JSON.parse(cliRendered.stdout!) as { code: string; fix?: { argv?: string[]; command?: string } };
    expect(cliEnv.code).toBe('invalid_params');
    expect(cliEnv.fix?.argv?.slice(0, 2)).toEqual(['gbrain', 'search']);
    const pinnedRemote = pinRouting(cliEnv.fix!.argv!, { source: 'default' }, { remote: true });
    expect(pinnedRemote).not.toContain('--source');
    expect(pinnedRemote).toContain('--source-id');
    const parsedRestart = parseOpArgs(searchOp as never, pinnedRemote.slice(2));
    expect(parsedRestart).toMatchObject({
      query: FILTER_TERM, match: 'keyword', limit: 1, source_id: '__all__', where: { status: 'active' }, source_ids: ['other'], min_trust: 'operator_curated',
    });
    expect(parsedRestart.cursor).toBeUndefined();
    const rerunPinned = await mcpWith(parsedRestart, opts);
    expect(rerunPinned.isError).toBeUndefined();
    expect(JSON.parse(rerunPinned.content[0]!.text)).toHaveLength(1);

    // 7. Invalid filter alongside a cursor suppresses runnable restart fix instead of silently dropping the filter.
    for (const invalidCall of [
      { query: FILTER_TERM, match: 'keyword', cursor: 'not-a-cursor', where: { 'bad key!': 'x' } },
      { query: FILTER_TERM, match: 'keyword', cursor: String(next.cursor), source_ids: ['INVALID!'] },
    ]) {
      const res = await mcpWith(invalidCall, opts);
      expect(res.isError).toBe(true);
      const body = JSON.parse(res.content[0]!.text) as { code: string; fix?: unknown };
      expect(body.code).toBe('invalid_params');
      expect(body.fix).toBeUndefined();
    }
    let badTierErr: unknown;
    try {
      await callSearch(engine, { query: FILTER_TERM, match: 'keyword', cursor: preFixLegacy, min_trust: 'bogus_tier' }, false);
    } catch (e) {
      badTierErr = e;
    }
    expect(badTierErr).toMatchObject({ code: 'invalid_params' });
    expect(JSON.parse(renderCliError(badTierErr, { json: true, command: 'search', tty: false }).stdout!).fix).toBeUndefined();

    // 8. HTTP transport: where keys/values that HTTP redaction would strip withhold fix instead of emitting a gutted filter;
    //    unqualified multi-source HTTP restarts preserve the full grant without pinning --source default.
    const httpOpts = federatedMcpOpts({ surface: 'full', transport: 'http', allowedSources: ['default', 'other'] });
    for (const redactedCall of [
      { query: FILTER_TERM, match: 'keyword', cursor: preFixLegacy, where: { asset: 'alpha' } },
      { query: FILTER_TERM, match: 'keyword', cursor: preFixLegacy, where: { path: 'docs/a' } },
      { query: FILTER_TERM, match: 'keyword', cursor: preFixLegacy, where: { folder: '/home/alice/notes' } },
    ]) {
      const res = await mcpWith(redactedCall, httpOpts);
      expect(res.isError).toBe(true);
      const body = JSON.parse(res.content[0]!.text) as { code: string; fix?: unknown };
      expect(body.code).toBe('invalid_params');
      expect(body.fix).toBeUndefined();
    }

    const httpMultiRes = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 50, cursor: preFixLegacy, where: { status: 'active' } }, httpOpts);
    expect(httpMultiRes.isError).toBe(true);
    const httpMultiBody = JSON.parse(httpMultiRes.content[0]!.text) as { code: string; fix?: { argv?: string[]; mcp?: { arguments: Record<string, unknown> } } };
    expect(httpMultiBody.code).toBe('invalid_params');
    expect(httpMultiBody.fix?.argv).toBeDefined();
    expect(httpMultiBody.fix!.argv).not.toContain('--source');
    expect(httpMultiBody.fix!.argv).toContain('--source-id');
    expect(httpMultiBody.fix?.mcp?.arguments).toEqual({ query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' } });
    const parsedHttpMulti = parseOpArgs(searchOp as never, httpMultiBody.fix!.argv!.slice(2));
    expect(parsedHttpMulti.source_id).toBe('__all__');
    const rerunHttpMulti = await mcpWith(parsedHttpMulti, httpOpts);
    expect(rerunHttpMulti.isError).toBeUndefined();
    const rerunRows = JSON.parse(rerunHttpMulti.content[0]!.text) as Array<{ source_id?: string }>;
    expect(rerunRows).toHaveLength(5);
    expect(new Set(rerunRows.map(r => r.source_id))).toEqual(new Set(['default', 'other']));

    // Local CLI restart without explicit source_id/source_ids does NOT widen with --source-id __all__.
    let localUnscopedErr: unknown;
    try {
      await callSearch(engine, { query: FILTER_TERM, match: 'keyword', limit: 1, cursor: preFixLegacy, where: { status: 'active' } }, false);
    } catch (e) {
      localUnscopedErr = e;
    }
    const localUnscopedEnv = JSON.parse(renderCliError(localUnscopedErr, { json: true, command: 'search', tty: false }).stdout!) as { fix?: { argv?: string[] } };
    expect(localUnscopedEnv.fix?.argv).toBeDefined();
    expect(localUnscopedEnv.fix!.argv).not.toContain('__all__');
  });

  test('normal grant re-evaluation mid-walk: narrowed source grant and raised token minTrust enforce immediately', async () => {
    // 1. Source grant narrowed mid-walk with explicit source_ids -> page 2 refused permission_denied.
    const narrowedExplicit = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => walkKeywordMcp(
      engine,
      { query: FILTER_TERM, source_ids: ['other', 'default'], limit: 1 },
      page => federatedMcpOpts({ surface: 'starter', allowedSources: page === 0 ? ['default', 'other'] : ['default'] }),
    ));
    expect(narrowedExplicit.results[0]?.isError).toBeUndefined();
    expect(narrowedExplicit.results[1]?.isError).toBe(true);
    expect(JSON.parse(narrowedExplicit.results[1]!.content[0]!.text).code).toBe('permission_denied');

    // 2. Source grant narrowed mid-walk on unscoped federated walk -> page 2+ returns only granted source.
    const narrowedUnscoped = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => walkKeywordMcp(
      engine,
      { query: FILTER_TERM, limit: 1 },
      page => federatedMcpOpts({ surface: 'starter', allowedSources: page === 0 ? ['default', 'other'] : ['default'] }),
    ));
    expect(narrowedUnscoped.results.every(r => !r.isError)).toBe(true);
    expect(narrowedUnscoped.keys.slice(1).every(k => k.startsWith('default:'))).toBe(true);

    // 3. Token minTrust floor raised mid-walk -> page 2+ enforces stricter floor even though next carries agent_written.
    const raisedFloor = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => walkKeywordMcp(
      engine,
      { query: FILTER_TERM, min_trust: 'agent_written', limit: 1 },
      page => federatedMcpOpts({ surface: 'full', allowedSources: ['default', 'other'], ...(page > 0 ? { minTrust: 'operator_curated' } : {}) }),
    ));
    expect(raisedFloor.results.every(r => !r.isError)).toBe(true);
    const page2PlusRows = raisedFloor.results.slice(1).flatMap(r => JSON.parse(r.content[0]!.text) as Array<{ slug: string }>);
    const allowedSlugs = new Set(FILTERED_SEEDS.filter(s => s.trustTier === 'user_confirmed' || s.trustTier === 'operator_curated').map(s => s.slug));
    expect(page2PlusRows.length).toBeGreaterThan(0);
    expect(page2PlusRows.every(r => allowedSlugs.has(r.slug))).toBe(true);
  });

  test('local federated CLI restart with routing installed preserves exact federated source set, excludes unrelated third source, keeps single-source controls, and normalizes next.source_ids', async () => {
    const searchHandler = searchOp.handler;
    const runLocalSearch = async (params: Record<string, unknown>, ctxExtra: { sourceId?: string; localFederatedSourceIds?: string[] }) => {
      let retrieval: Record<string, unknown> = {};
      const rows = await searchHandler({
        engine,
        remote: false,
        sourceId: ctxExtra.sourceId ?? 'default',
        ...(ctxExtra.localFederatedSourceIds ? { localFederatedSourceIds: ctxExtra.localFederatedSourceIds } : {}),
        emitMeta: (k: string, v: unknown) => { if (k === 'retrieval' && v && typeof v === 'object') retrieval = v as Record<string, unknown>; },
      } as never, params) as Array<{ slug: string; source_id?: string }>;
      return { rows, retrieval };
    };
    const replayCliArgv = (argv: string[], defaultCtx: { sourceId: string; localFederatedSourceIds?: string[] }) => {
      const parsed = parseOpArgs(searchOp as never, argv.slice(2));
      const explicitFlagSource = typeof parsed.source === 'string' && parsed.source !== '' ? parsed.source : undefined;
      delete parsed.source;
      // Mirrors src/cli/main.ts + source-resolver.ts: explicit --source disables local federation.
      const ctxExtra = explicitFlagSource
        ? { sourceId: explicitFlagSource }
        : defaultCtx;
      return runLocalSearch(parsed, ctxExtra);
    };

    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('third', 'Third', '{"federated": false}'::jsonb) ON CONFLICT (id) DO NOTHING`);
    await seedPage(engine, 'notes/parsec-third', `The ${FILTER_TERM} milestone review for acme-example.`, {
      type: 'note', sourceId: 'third', trustTier: 'operator_curated', frontmatter: { status: 'active', cycle: 2024, flag: true },
    });
    installCliRouting(() => ({ source: 'default' }));
    try {
      const staleV1 = encodeRawCursor({ v: 1, s: 0.5, p: 1, n: 1, f: legacyFingerprint(FILTER_TERM) });

      // 1. Unqualified local federated search (default + other federated; third excluded).
      const fedCtx = { sourceId: 'default', localFederatedSourceIds: ['default', 'other'] };
      const origFed = await runLocalSearch({ query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' } }, fedCtx);
      const origFedKeys = origFed.rows.map(r => `${r.source_id ?? 'default'}:${r.slug}`);
      expect(new Set(origFed.rows.map(r => r.source_id))).toEqual(new Set(['default', 'other']));
      expect(origFed.rows.some(r => r.source_id === 'third')).toBe(false);

      let fedErr: unknown;
      try {
        await runLocalSearch({ query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' }, cursor: staleV1 }, fedCtx);
      } catch (e) {
        fedErr = e;
      }
      const fedCli = JSON.parse(renderCliError(fedErr, { json: true, command: 'search', tty: false }).stdout!) as { fix?: { argv?: string[] } };
      expect(fedCli.fix?.argv).toBeDefined();
      expect(fedCli.fix!.argv).not.toContain('--source');
      expect(fedCli.fix!.argv).toContain('--source-id');
      expect(fedCli.fix!.argv).toContain('--source-ids');
      const retryFed = await replayCliArgv(fedCli.fix!.argv!, fedCtx);
      expect(retryFed.rows.map(r => `${r.source_id ?? 'default'}:${r.slug}`)).toEqual(origFedKeys);
      expect(new Set(retryFed.rows.map(r => r.source_id))).toEqual(new Set(['default', 'other']));
      expect(retryFed.rows.some(r => r.source_id === 'third')).toBe(false);

      // 2. Explicit single-source control on the same federated context stays scoped to default only.
      const origSingle = await runLocalSearch({ query: FILTER_TERM, match: 'keyword', limit: 50, source_id: 'default', where: { status: 'active' } }, fedCtx);
      let singleErr: unknown;
      try {
        await runLocalSearch({ query: FILTER_TERM, match: 'keyword', limit: 50, source_id: 'default', where: { status: 'active' }, cursor: staleV1 }, fedCtx);
      } catch (e) {
        singleErr = e;
      }
      const singleCli = JSON.parse(renderCliError(singleErr, { json: true, command: 'search', tty: false }).stdout!) as { fix?: { argv?: string[] } };
      expect(singleCli.fix?.argv).toBeDefined();
      expect(singleCli.fix!.argv).not.toContain('__all__');
      const retrySingle = await replayCliArgv(singleCli.fix!.argv!, fedCtx);
      expect(retrySingle.rows.map(r => `${r.source_id ?? 'default'}:${r.slug}`)).toEqual(origSingle.rows.map(r => `${r.source_id ?? 'default'}:${r.slug}`));
      expect(new Set(retrySingle.rows.map(r => r.source_id))).toEqual(new Set(['default']));

      // 3. Unqualified non-federated local control stays scoped to default only (never pulls in other or third).
      const nonFedCtx = { sourceId: 'default' };
      let nonFedErr: unknown;
      try {
        await runLocalSearch({ query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' }, cursor: staleV1 }, nonFedCtx);
      } catch (e) {
        nonFedErr = e;
      }
      const nonFedCli = JSON.parse(renderCliError(nonFedErr, { json: true, command: 'search', tty: false }).stdout!) as { fix?: { argv?: string[] } };
      expect(nonFedCli.fix?.argv).toBeDefined();
      expect(nonFedCli.fix!.argv).not.toContain('__all__');
      const retryNonFed = await replayCliArgv(nonFedCli.fix!.argv!, nonFedCtx);
      expect(new Set(retryNonFed.rows.map(r => r.source_id))).toEqual(new Set(['default']));

      // 4. Remote multi-source HTTP grant still preserves [default, other] and excludes ungranted third.
      const httpOpts = federatedMcpOpts({ surface: 'full', transport: 'http', allowedSources: ['default', 'other'] });
      const httpErrRes = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' }, cursor: staleV1 }, httpOpts);
      expect(httpErrRes.isError).toBe(true);
      const httpBody = JSON.parse(httpErrRes.content[0]!.text) as { fix?: { argv?: string[] } };
      const parsedRemote = parseOpArgs(searchOp as never, httpBody.fix!.argv!.slice(2));
      const rerunRemote = await mcpWith(parsedRemote, httpOpts);
      expect(rerunRemote.isError).toBeUndefined();
      const remoteRows = JSON.parse(rerunRemote.content[0]!.text) as Array<{ source_id?: string }>;
      expect(new Set(remoteRows.map(r => r.source_id))).toEqual(new Set(['default', 'other']));
      expect(remoteRows.some(r => r.source_id === 'third')).toBe(false);

      // 5. Normalized source_ids carry in next prevents duplicate-entry overflow past the retrieval redaction string cap.
      const dupes = Array.from({ length: 8200 }, () => ' other ');
      const dupeP1 = await mcpWith({ query: FILTER_TERM, match: 'keyword', limit: 1, source_ids: dupes }, httpOpts);
      expect(dupeP1.isError).toBeUndefined();
      const dupeNext = visibleNextFromMcp(dupeP1)!;
      expect(dupeNext).toBeDefined();
      expect(dupeNext.source_ids).toEqual(['other']);
      expect(String(dupeNext.cursor)).not.toContain('REDACTED');
      const dupeP2 = await mcpWith(dupeNext, httpOpts);
      expect(dupeP2.isError).toBeUndefined();
      expect(JSON.parse(dupeP2.content[0]!.text)).toHaveLength(1);
      // 6. Local --as <member> preview with a matching private page in the second source:
      //    omits runnable retry (cannot preserve --as) while keeping clear --as member restart prose;
      //    ordinary local federated, single-source, and remote retries stay runnable (checked above).
      await seedPage(engine, 'notes/parsec-private-other', `The ${FILTER_TERM} milestone review for acme-example.`, {
        type: 'note', sourceId: 'other', trustTier: 'operator_curated', frontmatter: { status: 'active', cycle: 2024, visibility: 'private' },
      });
      const memberCtx = {
        engine,
        remote: false,
        sourceId: 'default',
        localFederatedSourceIds: ['default', 'other'],
        accessIdentity: ['member:alice-example'],
        applyRemoteReadPolicy: true,
        emitMeta: () => {},
      } as never;
      const previewRows = await withCallerAccess(
        { identity: ['member:alice-example'], hidePrivate: true, applyRemoteReadPolicy: true, privateReadableSources: [] },
        () => searchHandler(memberCtx, { query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' } }) as Promise<Array<{ slug: string }>>,
      );
      expect(previewRows.some(r => r.slug === 'notes/parsec-private-other')).toBe(false);
      const opRows = await runLocalSearch({ query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' } }, fedCtx);
      expect(opRows.rows.some(r => r.slug === 'notes/parsec-private-other')).toBe(true);

      for (const badCursor of [staleV1, 'not-a-cursor']) {
        let previewErr: unknown;
        try {
          await withCallerAccess(
            { identity: ['member:alice-example'], hidePrivate: true, applyRemoteReadPolicy: true, privateReadableSources: [] },
            () => searchHandler(memberCtx, { query: FILTER_TERM, match: 'keyword', limit: 50, where: { status: 'active' }, cursor: badCursor }),
          );
        } catch (e) {
          previewErr = e;
        }
        const previewCli = renderCliError(previewErr, { json: true, command: 'search', tty: false });
        expect(previewCli.exitCode).toBe(2);
        const previewEnv = JSON.parse(previewCli.stdout!) as { code: string; suggestion: string; fix?: unknown };
        expect(previewEnv.code).toBe('invalid_params');
        expect(previewEnv.fix).toBeUndefined();
        expect(previewEnv.suggestion).toContain('--as member');
        expect(previewEnv.suggestion).toContain('page-1');
      }
    } finally {
      __resetCliRoutingForTests();
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/parsec-private-other'`);
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'third'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = 'third'`);
    }
  });
});
