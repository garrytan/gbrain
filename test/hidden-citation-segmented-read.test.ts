/**
 * A segmented parent must hide a cited private bullet, including continuation lines: every partial read is refused,
 * and a remote edit_page is refused before it matches, diffs or writes anything, so no old_text probes hidden text.
 */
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
import { importSegmented } from './helpers/segmented-privacy-fixture.ts';

const OWNER = 'owner-example', READER = 'reader-example', UNLISTED = 'unlisted-example';
const HIDDEN = 'notes/segmented-citation-private';
const SECRET = 'canary-segmented-hidden-citation', DETAIL = 'canary-segmented-hidden-continuation';

type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };
async function call(engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
  return { error: out.isError === true, text: out.content.map(x => x.text).join('\n') };
}

const PROSE = ('Segmented filler prose line. '.repeat(40) + '\n\n').repeat(1400);
/** A page the importer stores as many segments, with the cited private bullet and its continuation near the top. */
const parentContent = () => `---\ntitle: Segmented parent\ntype: person\nvalid_from: 2026-01-01\n---\n# Parent\n\n## Timeline\n\npublic before\n\n- **2026-12-01** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}\n\npublic after\n\n## Rest\n\n${PROSE}`;
const codeOf = (text: string) => { try { return JSON.parse(text).code as string | undefined; } catch { return undefined; } };

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth; let owner: Auth;
  let n = 0;
  const bind = async (member: string) => {
    const m = await mintLegacyToken(engine, { name: `segmented-${member}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: m.id }, { member });
    return { token: m.token, principal: { kind: 'legacy_token' as const, id: m.id }, member: { id: member, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
  };
  /** A fresh multi-segment parent: the stored body must really be cut into more than one segment. */
  const newParent = async () => {
    const parent = `people/segmented-citation-parent-${n++}`;
    const id = await importSegmented(engine, parent, parentContent());
    const [{ count }] = await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM page_body_manifest WHERE page_id=$1 AND staging_id IS NULL', [id]);
    expect(Number(count)).toBeGreaterThan(1);
    return parent;
  };
  const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); await engine.setConfig('pages.segmented_storage', 'on'); __resetPrivateVisibilityCacheForTests();
    unlisted = await bind(UNLISTED); owner = await bind(OWNER);
    await engine.putPage(HIDDEN, { type: 'note', title: 'Segmented private source', compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
  }, 180_000);
  afterAll(async () => { await close(); });

  for (const surface of ['segmented read window', 'segmented read markdown window', 'segmented read section', 'segmented read grep', 'segmented as_of'] as const) {
    test(`${surface} filters a cited private continuation (${kind})`, async () => {
      const parent = await newParent();
      const params: Record<string, unknown> = surface.endsWith('window') ? { slug: parent, lines: { from: 1, count: 40 }, ...(surface.includes('markdown') ? { view: 'markdown' } : {}) }
        : surface.endsWith('section') ? { slug: parent, section: 'Timeline' }
        : surface.endsWith('grep') ? { slug: parent, grep: SECRET }
        : { slug: parent, as_of: '2026-12-09' };
      const u = await call(engine, unlisted, 'get_page', params);
      // Citation state cannot be carried across segment cuts for a reader who cannot open the cited
      // page, so every partial read of such a page is refused with the typed code, never leaked.
      expect({ error: u.error, code: codeOf(u.text), leak: u.text.includes(SECRET) || u.text.includes(DETAIL) })
        .toEqual({ error: true, code: 'segmented_page_owner_only', leak: false });
    }, 180_000);
  }

  const edits: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['an old_text near the hidden bullet', { edits: [{ old_text: 'public before', new_text: 'public before edited' }] }],
    ['an old_text heading', { edits: [{ old_text: '## Timeline', new_text: '## Updated Timeline' }] }],
    ['an old_text that is the hidden text', { edits: [{ old_text: SECRET, new_text: 'overwritten' }] }],
    ['an old_text that is the hidden continuation', { edits: [{ old_text: DETAIL, new_text: 'overwritten' }] }],
    ['an old_text the page does not hold', { edits: [{ old_text: 'canary-segmented-absent-text', new_text: 'overwritten' }] }],
    ['a section replace over the hidden bullet', { section: { heading: 'Timeline', mode: 'replace', content: 'wiped section' } }],
  ];
  for (const [label, params] of edits) {
    test(`segmented edit_page refuses ${label} without a diff or a write (${kind})`, async () => {
      const parent = await newParent();
      const before = await revision(parent);
      const u = await call(engine, unlisted, 'edit_page', { slug: parent, expected_revision: before, ...params });
      expect({ error: u.error, code: codeOf(u.text), leak: u.text.includes(SECRET) || u.text.includes(DETAIL), diff: /"diff"|@@/.test(u.text) })
        .toEqual({ error: true, code: 'segmented_page_owner_only', leak: false, diff: false });
      expect(await revision(parent)).toBe(before);
    }, 180_000);
  }

  test(`segmented edit_page answers hidden and absent old_text alike (${kind})`, async () => {
    const parent = await newParent();
    const expected_revision = await revision(parent);
    const hidden = await call(engine, unlisted, 'edit_page', { slug: parent, expected_revision, edits: [{ old_text: SECRET, new_text: 'x' }] });
    const absent = await call(engine, unlisted, 'edit_page', { slug: parent, expected_revision, edits: [{ old_text: 'canary-segmented-absent-text', new_text: 'x' }] });
    expect(hidden.error).toBe(true);
    expect(hidden).toEqual(absent);
  }, 180_000);

  test(`segmented edit_page still edits for a writer who can read the cited page (${kind})`, async () => {
    const parent = await newParent();
    const u = await call(engine, owner, 'edit_page', { slug: parent, expected_revision: await revision(parent), edits: [{ old_text: 'public before', new_text: 'public before edited' }] });
    expect(u.error).toBe(false);
    const after = await call(engine, owner, 'get_page', { slug: parent, lines: { from: 1, count: 40 } });
    expect(after.text).toContain('public before edited');
    expect(after.text).toContain(SECRET);
  }, 180_000);
}
