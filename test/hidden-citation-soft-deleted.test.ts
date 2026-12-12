/**
 * A private page soft-deleted inside its restore window still hides the timeline entries and citation lines that name
 * it under a path slug, a bare-word source shows as on master whether or not a page carries that name, and a trusted
 * local read keeps every stored source label byte for byte.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: citationSourceHidden (persistence/citation-source.ts) never hides a bare word as written (no '/'), so a
 *    private root-level page and a missing name answer alike. A path is shown only when it names a live page the
 *    caller may read: a soft-deleted path hides from every remote caller, a reader of the page included.
 *  - Regression: getPage ran without includeDeleted, so a soft-deleted private page under a path slug read as missing
 *    by the old rule; and a bare word naming a private page hid where a missing one showed, which told a remote writer
 *    whether that private page exists.
 *  - Why existing coverage misses it: test/hidden-citation-timeline.test.ts seeds live pages only, and
 *    test/engine-parity/page-guards-direct.test.ts calls the page guard directly, not the citation predicate.
 *  - Seam: none. Real engines through MCP dispatch, PGLite and Postgres; the Rust arm runs
 *    test/engine-parity/citation-source-soft-deleted.test.ts.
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

const OWNER = 'owner-example', READER = 'reader-example', UNLISTED = 'unlisted-example';
const BARE = 'handbook', PATH = 'notes/handbook-private', PUBLIC_BARE = 'guide';
const ENTITY = 'people/soft-deleted-parent';
type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

/** Each entry's summary names its case; the labels are stored as written, including free text no page carries. */
const ENTRIES = [
  { date: '2026-12-01', summary: 'canary-bare-private-entry', source: BARE },
  { date: '2026-12-02', summary: 'canary-path-private-entry', source: PATH },
  { date: '2026-12-03', summary: 'public-bare-entry', source: PUBLIC_BARE },
  { date: '2026-12-04', summary: 'meeting-entry', source: 'meeting' },
  { date: '2026-12-05', summary: 'free-text-entry', source: 'Weekly sync — café notes (manual)' },
  { date: '2026-12-06', summary: 'chronicle-entry', source: `life-chronicle:event:${BARE}` },
] as const;
const BODY = [
  '# Soft-deleted parent', '',
  `- **2026-11-01** | ${BARE} — canary-bare-private-cite`,
  `- **2026-11-02** | ${PATH} — canary-path-private-cite`,
  `- **2026-11-03** | ${PUBLIC_BARE} — public-bare-cite`, '',
].join('\n');

async function call(engine: BrainEngine, auth: Auth | null, name: string, params: Record<string, unknown>) {
  const ctx = auth ? { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } : { remote: false, sourceId: 'default' };
  const out = await dispatchToolCall(engine, name, params, ctx as never);
  return { error: out.isError === true, text: out.content.map(part => part.text).join('\n') };
}

const summaries = (text: string) => ENTRIES.map(e => e.summary).filter(s => text.includes(s));

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth; let reader: Auth;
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
    unlisted = await mint('soft-deleted-unlisted', UNLISTED);
    reader = await mint('soft-deleted-reader', READER);
    for (const slug of [BARE, PATH]) await engine.putPage(slug, { type: 'note', title: `Private ${slug}`, compiled_truth: 'Private.', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    await engine.putPage(PUBLIC_BARE, { type: 'note', title: 'Public guide', compiled_truth: 'Public.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage(ENTITY, { type: 'person', title: 'Soft-deleted parent', compiled_truth: BODY, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    for (const entry of ENTRIES) await engine.addTimelineEntry(ENTITY, entry, { sourceId: 'default' });
    // Inside the restore window: the rows stay, marked deleted.
    for (const slug of [BARE, PATH, PUBLIC_BARE]) expect(await engine.softDeletePage(slug, { sourceId: 'default' })).toEqual({ slug });
  }, 180_000);
  afterAll(async () => { await close(); });

  test(`get_timeline hides a path-slug entry naming a soft-deleted private page from a non-reader; bare words show as on master (${kind})`, async () => {
    const out = await call(engine, unlisted, 'get_timeline', { slug: ENTITY });
    expect(out.error).toBe(false);
    expect(summaries(out.text)).toEqual(['canary-bare-private-entry', 'public-bare-entry', 'meeting-entry', 'free-text-entry', 'chronicle-entry']);
  }, 180_000);

  test(`get_page hides a path-slug citation line naming a soft-deleted private page from a non-reader; bare words show as on master (${kind})`, async () => {
    const out = await call(engine, unlisted, 'get_page', { slug: ENTITY });
    expect(out.error).toBe(false);
    expect({ bare: out.text.includes('canary-bare-private-cite'), path: out.text.includes('canary-path-private-cite'), public: out.text.includes('public-bare-cite') })
      .toEqual({ bare: true, path: false, public: true });
  }, 180_000);

  test(`a member who may read the soft-deleted page gets the bare entry as on master; the path entry still hides (${kind})`, async () => {
    const out = await call(engine, reader, 'get_timeline', { slug: ENTITY });
    expect(out.error).toBe(false);
    expect(summaries(out.text)).toEqual(['canary-bare-private-entry', 'public-bare-entry', 'meeting-entry', 'free-text-entry', 'chronicle-entry']);
  }, 180_000);

  test(`a trusted local read keeps every entry with its stored source label byte for byte (${kind})`, async () => {
    const out = await call(engine, null, 'get_timeline', { slug: ENTITY });
    expect(out.error).toBe(false);
    const rows = JSON.parse(out.text.split('\n')[0]!) as Array<{ date: string; summary: string; source: string }>;
    const got = rows.map(r => ({ date: String(r.date).slice(0, 10), summary: r.summary, source: r.source })).sort((a, b) => a.date.localeCompare(b.date));
    expect(got).toEqual(ENTRIES.map(e => ({ ...e })));
    const page = await call(engine, null, 'get_page', { slug: ENTITY });
    expect(['canary-bare-private-cite', 'canary-path-private-cite', 'public-bare-cite'].every(s => page.text.includes(s))).toBe(true);
  }, 180_000);
}
