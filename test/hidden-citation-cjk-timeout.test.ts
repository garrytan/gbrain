/**
 * A CJK `match: "keyword"` search whose candidate statement hits a statement timeout is a degraded reply
 * (`keyword_candidates_incomplete`, #9936), never an error. A remote caller's search enumerates through the
 * visibility-filtered reader, which must keep that translation: the timeout comes back degraded, with no rows, no
 * count taken from pages this caller cannot read, and no text from a page whose citation they cannot read.
 * Master (35848bf079) gave this degraded reply on the remote path too; the local arm below pins that shape.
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

const OWNER = 'cjk-timeout-owner', READER = 'cjk-timeout-reader';
const HIDDEN = 'notes/cjk-timeout-hidden-source';
const QUERY = '좌석 업그레이드';
const CITING_TEXT = '좌석 업그레이드 요청은 비공개 출처에서 인용했다.';
type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reader: Auth;

  async function search(auth: Auth | null) {
    const ctx = auth ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } : { remote: false, sourceId: 'default' };
    const out = await dispatchToolCall(engine, 'search', { query: QUERY, match: 'keyword', limit: 5 }, ctx as never);
    return { error: out.isError === true, text: out.content.map(part => part.text).join('\n') };
  }

  /** Every searchKeywordPages call throws Postgres' statement-timeout error (SQLSTATE 57014). */
  async function withTimedOutCandidates<T>(fn: () => Promise<T>): Promise<{ out: T; calls: number }> {
    let calls = 0;
    const spy = spyOn(engine, 'searchKeywordPages').mockImplementation((async () => {
      calls++;
      throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    }) as never);
    try { return { out: await fn(), calls }; } finally { spy.mockRestore(); }
  }

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const m of [OWNER, READER]) await addMember(engine, m);
    await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
    const t = await mintLegacyToken(engine, { name: 'cjk-timeout-reader', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: t.id }, { member: READER });
    reader = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: READER, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    await engine.putPage(HIDDEN, { type: 'note', title: 'Hidden source', compiled_truth: '비공개.', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
    await engine.putPage('notes/seat-upgrade', { type: 'note', title: '좌석', compiled_truth: '좌석 업그레이드 요청을 보냈다.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, 'notes/seat-upgrade', [{ chunk_index: 0, chunk_text: '좌석 업그레이드 요청을 보냈다.', chunk_source: 'compiled_truth', token_count: 5 }]);
    // Matches the query only through text that cites a source this reader cannot read.
    await engine.putPage('notes/seat-upgrade-cited', { type: 'note', title: '인용', compiled_truth: `${CITING_TEXT} [Source: ${HIDDEN}, 2026-01-02]`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, 'notes/seat-upgrade-cited', [{ chunk_index: 0, chunk_text: `${CITING_TEXT} [Source: ${HIDDEN}, 2026-01-02]`, chunk_source: 'compiled_truth', token_count: 12 }]);
  }, 180_000);
  afterAll(async () => { await close?.(); });

  test(`sanity: without injection both paths find the page (${kind})`, async () => {
    expect((await search(null)).text).toContain('notes/seat-upgrade');
    expect((await search(reader)).text).toContain('notes/seat-upgrade');
  });

  test(`local: a timed-out CJK candidate read is degraded, not an error (#9936 behavior) (${kind})`, async () => {
    const { out, calls } = await withTimedOutCandidates(() => search(null));
    expect(calls).toBeGreaterThan(0);
    expect(out.error).toBe(false);
    expect(out.text).toContain('keyword_candidates_incomplete');
  });

  test(`remote: the same timed-out CJK candidate read is degraded, not an error (${kind})`, async () => {
    const { out, calls } = await withTimedOutCandidates(() => search(reader));
    expect(calls).toBeGreaterThan(0);
    expect({ error: out.error, degraded: out.text.includes('keyword_candidates_incomplete'), text: out.error ? out.text : '' })
      .toEqual({ error: false, degraded: true, text: '' });
  });

  test(`remote: the degraded reply holds no page text and no count of pages this reader cannot read (${kind})`, async () => {
    const { out } = await withTimedOutCandidates(() => search(reader));
    expect(out.error).toBe(false);
    expect(out.text).not.toContain(CITING_TEXT);
    expect(out.text).not.toContain(HIDDEN);
    expect(out.text).not.toContain('notes/seat-upgrade');
    // A strict count would include the page that matches only through a hidden citation; none is reported.
    expect(out.text).toContain('Keyword match count unavailable');
  });

  test(`remote: a timeout that is not a CJK candidate read still fails the call (${kind})`, async () => {
    const spy = spyOn(engine, 'searchKeywordPages').mockImplementation((async () => { throw new Error('connection reset by peer'); }) as never);
    try {
      const out = await search(reader);
      expect(out.error).toBe(true);
      expect(out.text).not.toContain('keyword_candidates_incomplete');
    } finally { spy.mockRestore(); }
  });
}
