import { afterAll, beforeAll, expect, test } from 'bun:test';
import { visibleKeywordCount } from '../src/core/search/keyword-paging.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

for (const backend of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>;
  let reader: Record<string, unknown>; let owner: Record<string, unknown>;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' }); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    await addMember(engine, 'owner-example'); await addMember(engine, 'reader-example'); await setOwner(engine, 'owner-example');
    __resetPrivateVisibilityCacheForTests();
    const auth = async (member: string) => {
      const minted = await mintLegacyToken(engine, { name: member, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    };
    owner = await auth('owner-example'); reader = await auth('reader-example');
    await engine.putPage('notes/private', { type: 'note', title: 'Private', compiled_truth: 'private', timeline: '', frontmatter: { readable_by: ['owner-example'] } }, { sourceId: 'default' });
    for (let i = 0; i < 8; i++) {
      const body = i % 2 ? `visiblepagingword public row ${i}` : `- **2026-12-01** | notes/private — visiblepagingword hidden row ${i}`;
      const slug = `notes/paging-${i}`;
      await engine.putPage(slug, { type: 'note', title: `Paging ${i}`, compiled_truth: body, timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', token_count: 20 }]);
    }
    const negativeBody = `visible phrase witness\n\n- **2026-12-01** | notes/private — hidden exclusion phrase\n\nvisible phrase witness second eligible chunk\n\n- **2026-12-01** | notes/private — hidden exclusion phrase`;
    await engine.putPage('notes/paging-negative-witness', { type: 'note', title: 'Negative witness', compiled_truth: negativeBody, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, 'notes/paging-negative-witness', [
      { chunk_index: 0, chunk_text: negativeBody, chunk_source: 'compiled_truth', token_count: 20 },
      { chunk_index: 1, chunk_text: 'visible phrase witness second eligible chunk\n\n- **2026-12-01** | notes/private — hidden exclusion phrase', chunk_source: 'compiled_truth', token_count: 20 },
    ]);
  }, 180000);
  afterAll(async () => { await close(); });
  async function search(auth: Record<string, unknown>, params: Record<string, unknown>) {
    const response = await dispatchToolCall(engine, 'search', { query: 'visiblepagingword', match: 'keyword', include_meta: true, limit: 2, ...params }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    expect(response.isError).not.toBe(true);
    const text = response.content.map(c => c.text).join('\n');
    return { text, meta: (response as unknown as { _meta: { retrieval: Record<string, unknown> } })._meta.retrieval };
  }
  async function exact(auth: Record<string, unknown>, phrase: string, extra: Record<string, unknown> = {}) {
    const response = await dispatchToolCall(engine, 'search_exact', { phrase, limit: 1, ...extra }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    expect(response.isError).not.toBe(true);
    const text = response.content.map(c => c.text).join('\n').split('\n[gbrain')[0]!;
    return JSON.parse(text) as { matches: Array<{ slug: string }>; complete: boolean; incomplete_reasons: string[]; resume_after: number | null; pages_scanned: number; unreadable: unknown };
  }
  test(`exact limit and cursor use visible matches only (${backend})`, async () => {
    const slugs: string[] = []; let after: number | undefined;
    for (let i = 0; i < 4; i++) {
      const result = await exact(reader, 'visiblepagingword', after === undefined ? {} : { after });
      expect(result.matches.map(m => m.slug)).toEqual([`notes/paging-${i * 2 + 1}`]);
      slugs.push(...result.matches.map(m => m.slug));
      expect(result.incomplete_reasons).toEqual(i === 3 ? [] : ['limit']);
      expect(result.complete).toBe(i === 3);
      after = result.resume_after ?? undefined;
    }
    expect(new Set(slugs).size).toBe(4);
  }, 180000);
  test(`exact hidden-only and absent phrases have identical continuation metadata (${backend})`, async () => {
    const hidden = await exact(reader, 'hidden row');
    const absent = await exact(reader, 'absent row');
    for (const key of ['matches', 'complete', 'incomplete_reasons', 'resume_after', 'pages_scanned', 'unreadable'] as const) expect(hidden[key]).toEqual(absent[key]);
    // Positive control: the owner sees the same original scan boundary as master.
    const { runExactScan } = await import('../src/core/search/exact-scan.ts');
    const { resolveHardExcludes } = await import('../src/core/search/source-boost.ts');
    const raw = await runExactScan(engine, { phrase: 'visiblepagingword', limit: 1, excludePrivate: false, remote: true, sourceId: 'default', excludeSlugPrefixes: resolveHardExcludes(), deadlineMs: Date.now() + 30000 });
    const allowed = await exact(owner, 'visiblepagingword');
    for (const key of ['complete', 'incomplete_reasons', 'resume_after', 'pages_scanned', 'unreadable'] as const) expect(allowed[key]).toEqual(raw[key]);
    expect(allowed.matches.map(m => m.slug)).toEqual(raw.matches.map(m => m.slug));
  }, 180000);
  test(`hidden keyword candidates never affect total offset or continuation (${backend})`, async () => {
    let params: Record<string, unknown> = {}; const pages: string[] = [];
    for (let page = 0; page < 2; page++) {
      const out = await search(reader, params);
      expect(out.meta.total).toBe(4);
      expect(out.meta.shown_from).toBe(page * 2 + 1);
      expect(out.meta.shown_to).toBe(page * 2 + 2);
      for (const slug of out.text.match(/notes\/paging-[1357]/g) ?? []) pages.push(slug);
      expect(out.meta.truncated).toBe(page === 0);
      if (page === 0) { expect(out.meta.next).toBeDefined(); params = out.meta.next as Record<string, unknown>; }
      else expect(out.meta.next).toBeUndefined();
    }
    expect(new Set(pages).size).toBe(4);
    const offset = await search(reader, { offset: 3 });
    expect(offset.meta.total).toBe(4); expect(offset.meta.shown_from).toBe(4); expect(offset.meta.shown_to).toBe(4); expect(offset.meta.truncated).toBe(false);
  }, 180000);
  test(`all-readable keyword metadata and cursor retain the engine bytes (${backend})`, async () => {
    const { readKeywordPage, parseSearchPaging } = await import('../src/core/search/keyword-paging.ts');
    const p = { query: 'visiblepagingword', match: 'keyword', limit: 2, include_meta: true };
    const raw = await readKeywordPage(engine, p, { excludePrivate: false, requireSafeChunks: true, sourceId: 'default' }, parseSearchPaging({ remote: true } as never, p), 2);
    const out = await search(owner, {});
    for (const key of ['total', 'shown_from', 'shown_to', 'truncated', 'next']) expect(out.meta[key]).toEqual(raw.meta[key]);
  }, 180000);

  test(`all-readable exclusion pages retain original rows, scores and cursor bytes (${backend})`, async () => {
    const { readKeywordPage, parseSearchPaging } = await import('../src/core/search/keyword-paging.ts');
    const p = { query: 'visible phrase witness -absent-exclusion', match: 'keyword', limit: 2, include_meta: true };
    const opts = { excludePrivate: false, requireSafeChunks: true, sourceId: 'default' };
    const raw = await readKeywordPage(engine, p, opts, parseSearchPaging({ remote: true } as never, p), 2);
    const filtered = await readKeywordPage(engine, p, opts, parseSearchPaging({ remote: true } as never, p), 2, null, async rows => rows);
    expect(filtered).toEqual(raw);
  }, 180000);

  test(`hidden negative terms do not suppress exact visible keyword enumeration (${backend})`, async () => {
    const params = {
      query: '"visible phrase witness" OR "alternate public phrase" -"hidden exclusion phrase"', match: 'keyword', include_meta: true, limit: 2,
    };
    const response = await dispatchToolCall(engine, 'search', params, { remote: true, transport: 'http', auth: reader, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    expect(response.isError).not.toBe(true);
    const text = response.content.map(c => c.text).join('\n');
    const meta = (response as unknown as { _meta: { retrieval: Record<string, unknown> } })._meta.retrieval;
    expect({ total: meta.total, truncated: meta.truncated, visible: text.includes('visible phrase witness'), hidden: text.includes('hidden exclusion phrase') })
      .toEqual({ total: 1, truncated: false, visible: true, hidden: false });
    expect(text).not.toContain('__keywordCandidateSuperset');
    const ownerResponse = await dispatchToolCall(engine, 'search', params, { remote: true, transport: 'http', auth: owner, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    expect(ownerResponse.isError).not.toBe(true);
    const ownerMeta = (ownerResponse as unknown as { _meta: { retrieval: Record<string, unknown> } })._meta.retrieval;
    expect({ total: ownerMeta.total, visible: ownerResponse.content.map(c => c.text).join('\n').includes('notes/paging-negative-witness') })
      .toEqual({ total: 0, visible: false });
  }, 180000);

  test(`exhaustive visible paging filters fixed-size batches before retaining rows (${backend})`, async () => {
    const { readKeywordPage, parseSearchPaging } = await import('../src/core/search/keyword-paging.ts');
    const source = Array.from({ length: 513 }, (_, i) => ({ page_id: i + 1, score: 10_000 - i, slug: `notes/batch-${i + 1}`, chunk_text: `batchword ${i + 1}` }));
    const calls: number[] = [];
    const original = engine.searchKeywordPages.bind(engine);
    (engine as unknown as { searchKeywordPages: BrainEngine['searchKeywordPages'] }).searchKeywordPages = async (_query, _opts, page) => {
      const after = page.after;
      const remaining = after ? source.filter(row => row.score < after.score || (row.score === after.score && row.page_id > after.page_id)) : source;
      return remaining.slice(0, page.limit) as never;
    };
    try {
      const p = { query: 'batchword', match: 'keyword', offset: 300, limit: 2 };
      const out = await readKeywordPage(engine, p, {}, parseSearchPaging({ remote: true } as never, p), 2, null, async rows => {
        calls.push(rows.length);
        return rows.filter(row => row.page_id % 3 !== 0);
      });
      expect({ maxBatch: Math.max(...calls), calls, total: out.meta.total, shown: [out.meta.shown_from, out.meta.shown_to], rows: out.rows.map(row => row.page_id), truncated: out.meta.truncated })
        .toEqual({ maxBatch: 256, calls: [256, 256, 1], total: 342, shown: [301, 302], rows: [451, 452], truncated: true });
    } finally {
      (engine as unknown as { searchKeywordPages: BrainEngine['searchKeywordPages'] }).searchKeywordPages = original;
    }
  }, 180000);
}

for (const kind of testBackends()) {
  test(`optional visible count failure never aborts retrieval (${kind})`, async () => {
    for (const [error, reason] of [[Object.assign(new Error('statement timeout'), { code: '57014' }), 'timeout'], [new Error('store read failed'), 'error']] as const) {
      const engine = { searchKeywordPages: async () => { throw error; } } as unknown as BrainEngine;
      expect(await visibleKeywordCount({ engine, remote: true } as never, 'birch', undefined, {})).toEqual({ unavailable: reason });
    }
  });
}
