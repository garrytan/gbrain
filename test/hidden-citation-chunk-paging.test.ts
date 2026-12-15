/**
 * get_chunks and search_exact for a remote reader who cannot open a page's cited source:
 *   - a chunk whose whole text is the hidden citation is dropped before the page of chunks is cut, so the
 *     returned list still fills its limit and the last row still says where to continue;
 *   - the page's raw chunk count (which counts the hidden chunks) is not reported to that reader;
 *   - a segmented page whose body cannot be opened fails closed (no text, no raw error) instead of failing the call.
 * A reader who can open the cited source keeps the exact paging it had.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { chunk as segmentChunk } from './helpers/page-body-fixtures.ts';
import { SEGMENTED_CHUNKER_VERSION } from '../src/core/page-body/segment-chunks.ts';

const OWNER = 'chunk-paging-owner';
const UNLISTED = 'chunk-paging-unlisted';
const HIDDEN = 'notes/chunk-paging-private-source';
const PARENT = 'notes/chunk-paging-parent';
const SEGMENTED = 'notes/chunk-paging-segmented-parent';
const SECRET = 'canary-chunk-paging-hidden';
const DETAIL = 'canary-chunk-paging-detail';
const FAILURE = 'canary-segment-read-failure';

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
type Out = { error: boolean; text: string; rows: unknown; meta: Record<string, unknown> | undefined };

async function call(engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>): Promise<Out> {
  const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  const text = out.content.map(part => part.text).join('\n');
  let rows: unknown;
  try { rows = JSON.parse(out.content[0]!.text); } catch { rows = undefined; }
  return { error: out.isError === true, text, rows, meta: (out as { _meta?: Record<string, unknown> })._meta };
}

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let owner: Auth;
  let unlisted: Auth;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER);
    await engine.setConfig('pages.segmented_storage', 'on');
    __resetPrivateVisibilityCacheForTests();
    const tokenFor = async (name: string, member: string): Promise<Auth> => {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
      return { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    };
    owner = await tokenFor('chunk-paging-owner', OWNER);
    unlisted = await tokenFor('chunk-paging-unlisted', UNLISTED);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Private source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    const citation = `- **2026-12-01** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;
    await engine.putPage(PARENT, {
      type: 'note', title: 'Chunk paging parent', compiled_truth: `# Parent\n\npublic one\n\npublic two\n\npublic three\n\n${citation}`, timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [
      { chunk_index: 0, chunk_text: 'public one', chunk_source: 'compiled_truth' },
      { chunk_index: 1, chunk_text: `${SECRET} ${DETAIL}`, chunk_source: 'compiled_truth' },
      { chunk_index: 2, chunk_text: 'public two', chunk_source: 'compiled_truth' },
      { chunk_index: 3, chunk_text: 'public three', chunk_source: 'compiled_truth' },
    ]);
    const segmented = await createSegmentedPage(engine, { slug: SEGMENTED, truth: `# Segmented parent\n\nsegmented public phrase\n\n${citation}`, meta: { type: 'note', title: 'Segmented parent', frontmatter: {} } });
    const [occurrence] = await engine.executeRaw<{ occurrence_id: number }>('SELECT occurrence_id FROM page_body_manifest WHERE page_id=$1 ORDER BY seq LIMIT 1', [segmented.id]);
    await engine.stageSegmentChunks(segmented.id, 1, [segmentChunk(Number(occurrence!.occurrence_id), 0, 'segmented public phrase')]);
    // Seal the projection the way test/helpers/segmented-chunks-fixture.ts does, so the chunk is served.
    await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision, chunker_version = $2 WHERE id = $1', [segmented.id, SEGMENTED_CHUNKER_VERSION]);
  }, 180_000);
  afterAll(async () => { await close(); });

  const shape = (out: Out) => ({
    error: out.error,
    rows: (out.rows as Array<Record<string, unknown>>).map(r => ({ i: r.chunk_index, truncated: r.truncated, next: r.next_from_index })),
    pagination: out.meta?.pagination,
    leak: out.text.includes(SECRET) || out.text.includes(DETAIL),
  });

  test(`hidden chunks drop before the page is cut, and the raw chunk count is not reported (${kind})`, async () => {
    expect(shape(await call(engine, unlisted, 'get_chunks', { slug: PARENT, limit: 2 }))).toEqual({
      error: false,
      rows: [{ i: 0, truncated: undefined, next: undefined }, { i: 2, truncated: true, next: 3 }],
      pagination: { from_index: 0, limit: 2, returned: 2, next_from_index: 3 },
      leak: false,
    });
    // A window that starts on the hidden chunk continues past it.
    expect(shape(await call(engine, unlisted, 'get_chunks', { slug: PARENT, from_index: 1, limit: 1 }))).toEqual({
      error: false,
      rows: [{ i: 2, truncated: true, next: 3 }],
      pagination: { from_index: 1, limit: 1, returned: 1, next_from_index: 3 },
      leak: false,
    });
    expect(shape(await call(engine, unlisted, 'get_chunks', { slug: PARENT, from_index: 3, limit: 2 }))).toEqual({
      error: false,
      rows: [{ i: 3, truncated: undefined, next: undefined }],
      pagination: { from_index: 3, limit: 2, returned: 1 },
      leak: false,
    });
  }, 180_000);

  test(`a reader who can open the cited source keeps the exact paging (${kind})`, async () => {
    expect(shape(await call(engine, owner, 'get_chunks', { slug: PARENT, limit: 2 }))).toEqual({
      error: false,
      rows: [{ i: 0, truncated: undefined, next: undefined }, { i: 1, truncated: true, next: 2 }],
      pagination: { from_index: 0, limit: 2, returned: 2, total_chunks: 4, next_from_index: 2 },
      leak: true, // the owner may read the cited page
    });
  }, 180_000);

  test(`a segmented body is never opened for a reader who is not the owner: get_chunks refuses and search_exact drops it (${kind})`, async () => {
    const readRange = await import('../src/core/page-body/read-range.ts');
    let calls = 0;
    const spy = spyOn(readRange, 'openSegmentedBody').mockImplementation(async () => { calls++; throw new Error(FAILURE); });
    try {
      const chunks = await call(engine, unlisted, 'get_chunks', { slug: SEGMENTED });
      const chunkCalls = calls;
      const exact = await call(engine, unlisted, 'search_exact', { phrase: 'segmented public phrase' });
      const exactMatches = ((exact.rows as { matches?: Array<{ slug: string }> } | undefined)?.matches ?? []).filter(m => m.slug === SEGMENTED);
      expect({
        chunk: { error: chunks.error, refused: chunks.text.includes('segmented_page_owner_only'), failure: chunks.text.includes(FAILURE), fired: chunkCalls > 0 },
        exact: { error: exact.error, matches: exactMatches.length, failure: exact.text.includes(FAILURE), fired: calls > chunkCalls },
      }).toEqual({
        chunk: { error: true, refused: true, failure: false, fired: false },
        exact: { error: false, matches: 0, failure: false, fired: false },
      });
    } finally {
      spy.mockRestore();
    }
  }, 180_000);

  test(`a segmented body that cannot be opened fails closed for the owner in get_chunks and search_exact (${kind})`, async () => {
    const readRange = await import('../src/core/page-body/read-range.ts');
    let calls = 0;
    const spy = spyOn(readRange, 'openSegmentedBody').mockImplementation(async () => { calls++; throw new Error(FAILURE); });
    try {
      const chunks = await call(engine, owner, 'get_chunks', { slug: SEGMENTED });
      const chunkCalls = calls;
      const exact = await call(engine, owner, 'search_exact', { phrase: 'segmented public phrase' });
      const exactMatches = ((exact.rows as { matches?: Array<{ slug: string }> } | undefined)?.matches ?? []).filter(m => m.slug === SEGMENTED);
      expect({
        chunk: { error: chunks.error, rows: chunks.rows, total: (chunks.meta?.pagination as Record<string, unknown> | undefined)?.total_chunks, failure: chunks.text.includes(FAILURE), fired: chunkCalls > 0 },
        exact: { error: exact.error, matches: exactMatches.length, failure: exact.text.includes(FAILURE), fired: calls > chunkCalls },
      }).toEqual({
        chunk: { error: false, rows: [], total: undefined, failure: false, fired: true },
        exact: { error: false, matches: 0, failure: false, fired: true },
      });
    } finally {
      spy.mockRestore();
    }
  }, 180_000);
}
