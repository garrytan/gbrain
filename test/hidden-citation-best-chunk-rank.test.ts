/**
 * A remote keyword answer does not depend on a word that only hidden citation text holds.
 *
 * 1. Protects: a page whose first chunk matches the query only on a word inside a citation of a page the caller cannot
 *    read, and whose second chunk holds a readable match, is answered from its readable chunk with the readable score,
 *    exactly as for a query whose extra word nothing holds. Search and query, at limit 10 and 1, answer alike.
 * 2. Fails when: the page statement's best chunk (chosen by rank over the whole stored text, hidden citation included)
 *    is redacted and re-scored on its own, so `readable OR hidden` shows that chunk with a lower score, or a different
 *    page order, than `readable OR absent`: the answer then tells the caller the hidden word exists.
 * 3. PGLite always, PostgreSQL when DATABASE_URL is set. The Rust engine's arm is in
 *    test/engine-parity/remote-keyword-visible.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { operationsByName } from '../src/core/operations.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/best-chunk-private';
const READABLE = 'quillfeather', SECRET = 'zorblatt', ABSENT = 'vexmoorish';
// Page P: chunk A holds the secret word only inside a citation of a page the caller cannot read; chunk B holds the readable word twice.
const P_A = `# Profile\n\nplain intro text\n\n- **2026-12-01** | ${HIDDEN} — ${Array(15).fill(SECRET).join(' ')}`;
const P_B = `## Notes\n\nThe ${READABLE} plan and the ${READABLE} review.`;
// Page Q: one readable chunk with the readable word once, a competitor ranked below P on readable text.
const Q = `# Other\n\nA ${READABLE} mention among other words here.`;

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
type Row = { slug: string; score: number; chunk_text?: string };
const rowsOf = (value: unknown) => ((Array.isArray(value) ? value : (value as { results?: unknown[] }).results ?? []) as Row[])
  .filter(r => r.slug.startsWith('people/best-chunk-'));

for (const kind of testBackends()) {
  describe(`a remote keyword answer does not depend on a word only hidden citation text holds (${kind})`, () => {
    let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth;
    const quiet = { info() {}, warn() {}, error() {} };
    const remote = async (tool: string, query: string, limit = 10): Promise<Row[]> => {
      const out = await dispatchToolCall(engine, tool, { query, limit },
        { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      expect(out.isError, out.content.map(c => c.text).join('\n')).not.toBe(true);
      return rowsOf(JSON.parse(out.content[0]!.text));
    };
    const localOwner = async (tool: string, query: string): Promise<Row[]> => {
      const ctx = { engine, sourceId: 'default', remote: false, dryRun: false, config: { engine: engine.kind, embedding_disabled: true } as never, logger: quiet as never } as unknown as OperationContext;
      return rowsOf(await operationsByName[tool]!.handler(ctx, { query, limit: 10 }));
    };
    const view = (rows: Row[]) => rows.map(r => ({ slug: r.slug, score: r.score, text: r.chunk_text }));

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const member of [OWNER, UNLISTED]) await addMember(engine, member);
      await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
      const t = await mintLegacyToken(engine, { name: 'best-chunk-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
      unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      await engine.putPage(HIDDEN, { type: 'note', title: 'Best chunk hidden', compiled_truth: 'hidden source', timeline: '', frontmatter: { readable_by: [OWNER] } }, { sourceId: 'default' });
      await engine.putPage('people/best-chunk-p', { type: 'person', title: 'Profile', compiled_truth: `${P_A}\n\n${P_B}`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await installFixtureChunks(engine, 'people/best-chunk-p', [
        { chunk_index: 0, chunk_text: P_A, chunk_source: 'compiled_truth', token_count: 30 },
        { chunk_index: 1, chunk_text: P_B, chunk_source: 'compiled_truth', token_count: 12 },
      ]);
      await engine.putPage('people/best-chunk-q', { type: 'person', title: 'Other', compiled_truth: Q, timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await installFixtureChunks(engine, 'people/best-chunk-q', [{ chunk_index: 0, chunk_text: Q, chunk_source: 'compiled_truth', token_count: 12 }]);
    }, 180_000);
    afterAll(async () => { await close(); });

    test('control: the trusted local owner answers the secret-word query from chunk A, and the remote caller never sees the secret word', async () => {
      const local = await localOwner('search', `${READABLE} OR ${SECRET}`);
      expect(local.find(r => r.slug === 'people/best-chunk-p')?.chunk_text ?? '').toContain(SECRET);
      const shown = await remote('search', `${READABLE} OR ${SECRET}`);
      for (const r of shown) expect(r.chunk_text ?? '').not.toContain(SECRET);
    }, 180_000);

    for (const tool of ['search', 'query']) {
      for (const limit of [10, 1]) {
        test(`${tool} limit ${limit}: "${READABLE} OR <hidden word>" answers like "${READABLE} OR <absent word>"`, async () => {
          const absent = await remote(tool, `${READABLE} OR ${ABSENT}`, limit);
          const hidden = await remote(tool, `${READABLE} OR ${SECRET}`, limit);
          expect(view(hidden)).toEqual(view(absent));
        }, 180_000);
      }
    }
  });
}
