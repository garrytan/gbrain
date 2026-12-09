/** Keyword and recall must not let a hidden cited word alter a readable parent's answer. */
import { beforeAll, afterAll, expect, test } from 'bun:test';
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

const OWNER = 'owner-example', READER = 'reader-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/keyword-private', PARENT = 'people/keyword-parent';
const HIDDEN_WORD = 'canaryhiddenkeyword', PUBLIC_WORD = 'canarypublickeyword', ABSENT_WORD = 'canaryabsentkeyword';
type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
async function search(engine: BrainEngine, auth: Auth, query: string, match: 'keyword' | 'recall' = 'keyword') {
  const out = await dispatchToolCall(engine, match === 'recall' ? 'recall' : 'search', { query, ...(match === 'keyword' ? { match } : {}), limit: 10 }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  return { error: out.isError === true, text: out.content.map(x => x.text).join('\n') };
}
for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
    const mint = async (name: string, member: string): Promise<Auth> => {
      const t = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: t.id }, { member });
      return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    };
    unlisted = await mint('keyword-unlisted', UNLISTED);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Keyword hidden', compiled_truth: 'hidden source', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    const body = `${PUBLIC_WORD} xy\n\n- **2026-12-01** | ${HIDDEN} — ${HIDDEN_WORD}`;
    await engine.putPage(PARENT, { type: 'person', title: 'Keyword parent', compiled_truth: body, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', token_count: 20 }]);
  }, 180_000);
  afterAll(async () => { await close(); });
  for (const mode of ['keyword', 'recall hidden', 'recall public', 'oracle', 'short oracle']) test(`${mode} ignores hidden citation terms (${kind})`, async () => {
    if (mode === 'oracle' || mode === 'short oracle') {
      const prefix = mode === 'oracle' ? PUBLIC_WORD : 'xy';
      const a = await search(engine, unlisted, `${prefix} ${HIDDEN_WORD}`);
      const b = await search(engine, unlisted, `${prefix} ${ABSENT_WORD}`);
      expect(a.error).toBe(false); expect(b.error).toBe(false);
      expect(a.text).toBe(b.text);
    } else {
      const out = await search(engine, unlisted, mode === 'recall public' ? PUBLIC_WORD : HIDDEN_WORD, mode.startsWith('recall') ? 'recall' : 'keyword');
      expect(out.error).toBe(false);
      expect(out.text.includes(HIDDEN_WORD)).toBe(false);
      if (mode === 'recall public') expect(out.text).toContain('keyword-parent');
    }
  }, 180_000);
}
