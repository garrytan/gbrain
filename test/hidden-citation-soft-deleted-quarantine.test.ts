/**
 * A quarantined page, live or soft-deleted inside its restore window, keeps hiding the citation lines and timeline
 * entries that name it by a path slug; a root-level name (no '/') shows as on master, as a missing name does.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: citationSourceHidden (persistence/citation-source.ts) never hides a bare word as written, and shows a
 *    path only when it names a live page the caller may read that is not quarantined. The soft-deleted private cases
 *    stay in test/hidden-citation-soft-deleted.test.ts.
 *  - Regression: the soft-deleted branch returned the slug-shape answer ahead of the quarantine check; and a
 *    quarantined root-level page hid where a missing name showed, which told a remote writer whether it exists.
 *  - Why existing coverage misses it: test/hidden-citation-soft-deleted.test.ts soft-deletes private and public pages
 *    only, never a quarantined one.
 *  - Seam: none. Real engines through MCP dispatch, PGLite and Postgres; the Rust arm runs
 *    test/engine-parity/citation-source-soft-deleted.test.ts.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example';
const ROOT = 'quarantinedroot', PATH = 'notes/quarantined-path', ENTITY = 'people/quarantine-entity';
const CITE_ROOT = 'canary-root-quarantine-cite', CITE_PATH = 'canary-path-quarantine-cite';
const ENTRY_ROOT = 'canary-root-quarantine-entry', ENTRY_PATH = 'canary-path-quarantine-entry';
const QUARANTINE = { quarantine: { reason: 'junk', detail: 'fixture', assessed_at: '2026-12-01T00:00:00.000Z' } };
const BODY = ['# Entity', '', `- **2026-11-01** | ${ROOT} — ${CITE_ROOT}`, `- **2026-11-02** | ${PATH} — ${CITE_PATH}`, ''].join('\n');
/** The path source hides; the root-level name shows, as on master. */
const PATH_HIDDEN = { pageRoot: true, pagePath: false, timelineRoot: true, timelinePath: false };
type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

async function call(engine: BrainEngine, auth: Auth | null, name: string, params: Record<string, unknown>) {
  const ctx = auth ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } : { remote: false, sourceId: 'default' };
  const out = await dispatchToolCall(engine, name, params, ctx as never);
  return { error: out.isError === true, text: out.content.map(part => part.text).join('\n') };
}

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth;
  const seen = async () => {
    const page = (await call(engine, unlisted, 'get_page', { slug: ENTITY })).text;
    const tl = (await call(engine, unlisted, 'get_timeline', { slug: ENTITY })).text;
    return { pageRoot: page.includes(CITE_ROOT), pagePath: page.includes(CITE_PATH), timelineRoot: tl.includes(ENTRY_ROOT), timelinePath: tl.includes(ENTRY_PATH) };
  };

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const m of [OWNER, UNLISTED]) await addMember(engine, m);
    await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
    const t = await mintLegacyToken(engine, { name: 'quarantine-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
    unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    for (const slug of [ROOT, PATH]) await engine.putPage(slug, { type: 'note', title: `Q ${slug}`, compiled_truth: 'Quarantined body.', timeline: '', frontmatter: QUARANTINE }, { sourceId: 'default' });
    await engine.putPage(ENTITY, { type: 'person', title: 'Entity', compiled_truth: BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.addTimelineEntry(ENTITY, { date: '2026-12-01', summary: ENTRY_ROOT, source: ROOT }, { sourceId: 'default' });
    await engine.addTimelineEntry(ENTITY, { date: '2026-12-02', summary: ENTRY_PATH, source: PATH }, { sourceId: 'default' });
  }, 180_000);
  afterAll(async () => { await close(); });

  // The two tests share the fixture and run in order: live first, then the same pages soft-deleted.
  test(`while the quarantined pages are live, a remote reader gets neither the path citation nor its entry (${kind})`, async () => {
    expect(await seen()).toEqual(PATH_HIDDEN);
    // Sanity: a trusted local read has all four.
    const page = (await call(engine, null, 'get_page', { slug: ENTITY })).text;
    const tl = (await call(engine, null, 'get_timeline', { slug: ENTITY })).text;
    expect([CITE_ROOT, CITE_PATH].every(s => page.includes(s)) && [ENTRY_ROOT, ENTRY_PATH].every(s => tl.includes(s))).toBe(true);
  }, 180_000);

  test(`after soft-deleting the quarantined pages (restore window), the path source stays hidden and the root-level name shows (${kind})`, async () => {
    for (const slug of [ROOT, PATH]) expect(await engine.softDeletePage(slug, { sourceId: 'default' })).toEqual({ slug });
    expect(await seen()).toEqual(PATH_HIDDEN);
  }, 180_000);
}
