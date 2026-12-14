/**
 * A remote keyword search that names a page by its slug handle keeps that page's direct-match score when the page's
 * matching chunk carries a citation the caller cannot read.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a page a slug handle in the query names scores `(1 + rank) * factor` ahead of every text match. When its
 *    chunk is redacted for a remote caller (a hidden citation line) the score is read again over the text the caller can
 *    read, and keeps that form: the page still scores at least 1 and still leads the plain text matches.
 *  - Regression: the readable-score statement scored only the text match, so a handle page whose text did not hold the
 *    handle fell from a score of at least 1 to 0 and lost its first place.
 *  - Why existing coverage misses it: test/hidden-citation-keyword-recall.test.ts has no page named by a handle, and
 *    test/engine-parity/remote-keyword-visible.test.ts scores readable text for a query with no slug handle.
 *  - Seam: none. Real engines and real dispatch, as a remote HTTP caller bound to a member who reads no private page.
 *    The Rust engine refuses every remote caller before any work (mcp/engine-access-refusal.ts), so it has no arm here;
 *    test/engine-parity/remote-keyword-visible.test.ts covers its readable score.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/handle-private', NAMED = 'people/zorblat-example', MENTION = 'notes/zorblat-mention';
const HANDLE = 'zorblat-example';

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

for (const kind of testBackends()) {
  describe(`a remote keyword search keeps the slug-handle score of a page with a hidden citation (${kind})`, () => {
    let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
      await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
      const t = await mintLegacyToken(engine, { name: 'handle-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
      unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      await engine.putPage(HIDDEN, { type: 'note', title: 'Handle hidden', compiled_truth: 'hidden source', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
      // The named page: its readable text never holds the handle, and its one chunk cites the private page.
      const named = `Public profile text\n\n- **2026-12-01** | ${HIDDEN} — private detail`;
      await engine.putPage(NAMED, { type: 'person', title: 'Zorblat Example', compiled_truth: named, timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await installFixtureChunks(engine, NAMED, [{ chunk_index: 0, chunk_text: named, chunk_source: 'compiled_truth', token_count: 20 }]);
      // A plain text match for the same query: it holds the handle many times, so it wins any score a text match can earn.
      const mention = `${HANDLE} ${HANDLE} ${HANDLE} ${HANDLE} ${HANDLE} ${HANDLE} ${HANDLE} ${HANDLE}`;
      await engine.putPage(MENTION, { type: 'note', title: 'Mention', compiled_truth: mention, timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await installFixtureChunks(engine, MENTION, [{ chunk_index: 0, chunk_text: mention, chunk_source: 'compiled_truth', token_count: 10 }]);
    }, 180_000);
    afterAll(async () => { await close(); });

    test('the named page scores at least 1 and leads the plain text match', async () => {
      const out = await dispatchToolCall(engine, 'search', { query: HANDLE, match: 'keyword', limit: 10 },
        { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      expect(out.isError).not.toBe(true);
      const results = JSON.parse(out.content[0]!.text) as Array<{ slug: string; score: number; chunk_text: string }>;
      expect(results.map(r => r.slug)).toEqual([NAMED, MENTION]);
      expect(results[0]!.score).toBeGreaterThanOrEqual(1);
      expect(results[0]!.chunk_text).not.toContain('private detail');
      expect(results[0]!.score).toBeGreaterThan(results[1]!.score);
    }, 180_000);
  });
}
