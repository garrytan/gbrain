/** A segmented parent must hide a cited private bullet, including continuation lines. */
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
import { createSegmentedPage } from './helpers/segmented-page.ts';

const OWNER = 'owner-example', READER = 'reader-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/segmented-citation-private';
const SECRET = 'canary-segmented-hidden-citation', DETAIL = 'canary-segmented-hidden-continuation';

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
async function call(engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  return { error: out.isError === true, text: out.content.map(x => x.text).join('\n') };
}

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth;
  let n = 0;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); await engine.setConfig('pages.segmented_storage', 'on'); __resetPrivateVisibilityCacheForTests();
    const m = await mintLegacyToken(engine, { name: 'segmented-unlisted', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: m.id }, { member: UNLISTED });
    unlisted = { token: m.token, principal: { kind: 'legacy_token', id: m.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
    await engine.putPage(HIDDEN, { type: 'note', title: 'Segmented private source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
  }, 180_000);
  afterAll(async () => { await close(); });
  for (const [surface, isEdit] of [
    ['segmented read window', false], ['segmented read markdown window', false], ['segmented read section', false],
    ['segmented read grep', false], ['segmented as_of', false], ['segmented edit_page', true],
  ] as const) test(`${surface} filters a cited private continuation (${kind})`, async () => {
    const parent = `${'people/segmented-citation-parent'}-${n++}`;
    // Build the product's real page-segment manifest, split in the middle of
    // the indented continuation so the remote reader cannot classify it alone.
    const body = `# Parent\n\n## Timeline\n\n- **2026-12-01** | ${HIDDEN} — ${SECRET}\n  ${DETAIL} ${'later-continuation '.repeat(80_000)}`;
    const page = await createSegmentedPage(engine, { slug: parent, truth: body, meta: { type: 'person', title: 'Segmented parent', frontmatter: { valid_from: '2026-01-01' } } });
    expect((await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE id=$1', [page.id]))[0]?.body_storage).toBe('segmented');
    if (isEdit) {
      const u = await call(engine, unlisted, 'edit_page', { slug: parent, expected_revision: (await engine.readPageSnapshot(parent, { sourceId: 'default' }))!.revision, edits: [{ old_text: '## Timeline', new_text: '## Updated Timeline' }] });
      expect(u.error).toBe(false); expect(u.text).not.toContain(SECRET); expect(u.text).not.toContain(DETAIL);
    } else {
      const params: Record<string, unknown> = surface.endsWith('window') ? { slug: parent, lines: { from: 1, count: 40 }, ...(surface.includes('markdown') ? { view: 'markdown' } : {}) }
        : surface.endsWith('section') ? { slug: parent, section: 'Timeline' }
        : surface.endsWith('grep') ? { slug: parent, grep: SECRET }
        : { slug: parent, as_of: '2026-12-09' };
      const u = await call(engine, unlisted, 'get_page', params);
      // Citation state cannot be carried across segment cuts for a reader who cannot open the cited
      // page, so every partial read of such a page is refused with the typed code, never leaked.
      const code = (() => { try { return JSON.parse(u.text).code; } catch { return undefined; } })();
      expect({ error: u.error, code, leak: u.text.includes(SECRET) || u.text.includes(DETAIL) })
        .toEqual({ error: true, code: 'body_hidden_citation', leak: false });
    }
  }, 180_000);
}
