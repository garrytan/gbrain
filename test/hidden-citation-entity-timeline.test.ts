/**
 * entity_timeline drops a timeline entry whose free-text source names a page the caller cannot read, as get_timeline
 * does: the entry's summary and detail never reach that caller, and a hidden entry never consumes the view's limit.
 * A path that aliases a private page hides too; a bare-word source and an entry with no source stay. A reader who may
 * read the source page keeps the entry.
 *
 * entity_timeline reads through raw SQL on PGLite and Postgres; the Rust engine answers only the trusted local caller
 * (mcp/engine-access-refusal.ts), so a remote read cannot reach it there.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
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
const HIDDEN = 'notes/entity-timeline-private';
const OLD_PATH = 'notes/entity-timeline-old-path', RENAMED = 'notes/entity-timeline-renamed';
const ENTITY = 'people/entity-timeline-subject';
const SECRET = 'canary-entity-timeline-hidden';
const ALIAS_SECRET = 'canary-entity-timeline-alias-hidden';
type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

for (const kind of testBackends()) {
  describe(`entity_timeline hides entries sourced from unreadable pages (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let unlisted: Auth;
    let reader: Auth;
    const call = async (auth: Auth, name: string, params: Record<string, unknown>) => {
      const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
      return { error: out.isError === true, text: out.content.map(part => part.text).join('\n') };
    };
    const summaries = (text: string) => (JSON.parse(text.split('\n[gbrain')[0]!) as { events: Array<{ summary?: string; text?: string }> })
      .events.map(event => String(event.summary ?? event.text ?? ''));

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
      for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
      await setOwner(engine, OWNER);
      __resetPrivateVisibilityCacheForTests();
      const mint = async (name: string, member: string): Promise<Auth> => {
        const t = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
        await bindCredential(engine, { kind: 'token', id: t.id }, { member });
        return { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: member, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
      };
      unlisted = await mint('entity-timeline-unlisted', UNLISTED);
      reader = await mint('entity-timeline-reader', READER);
      const put = (slug: string, type: string, frontmatter: Record<string, unknown> = {}) =>
        engine.putPage(slug, { type, title: slug, compiled_truth: 'Body.', timeline: '', frontmatter }, { sourceId: 'default' });
      await put(HIDDEN, 'note', { readable_by: [OWNER, READER] });
      await put(OLD_PATH, 'note', { readable_by: [OWNER, READER] });
      expect(await engine.updateSlug(OLD_PATH, RENAMED)).toBe(1);
      await put(ENTITY, 'person');
      // Hidden entries are the newest, so with limit 2 a hidden entry that consumed the limit would push a visible one out.
      for (const [date, summary, source] of [
        ['2026-11-01', 'visible-no-source', ''],
        ['2026-11-02', 'visible-bare-source', 'meeting'],
        ['2026-11-03', SECRET, HIDDEN],
        ['2026-11-04', ALIAS_SECRET, OLD_PATH],
        ['2026-11-05', `${SECRET}-newest`, HIDDEN],
      ] as const) await engine.addTimelineEntry(ENTITY, { date, summary, ...(source ? { source } : {}) }, { sourceId: 'default' });
    }, 180_000);

    afterAll(async () => { await close?.(); });

    test('precondition: get_timeline already hides the entries from the unlisted reader', async () => {
      const out = await call(unlisted, 'get_timeline', { slug: ENTITY });
      expect(out.error).toBe(false);
      expect(out.text.includes(SECRET) || out.text.includes(ALIAS_SECRET)).toBe(false);
    }, 60_000);

    test('entity_timeline gives the unlisted reader no entry sourced from a page it cannot read', async () => {
      const out = await call(unlisted, 'entity_timeline', { slug: ENTITY });
      expect(out.error).toBe(false);
      expect({ secret: out.text.includes(SECRET), alias: out.text.includes(ALIAS_SECRET), hiddenSlug: out.text.includes(HIDDEN) })
        .toEqual({ secret: false, alias: false, hiddenSlug: false });
      expect(summaries(out.text).sort()).toEqual(['visible-bare-source', 'visible-no-source']);
    }, 60_000);

    test('a hidden entry does not consume the entity_timeline limit', async () => {
      const out = await call(unlisted, 'entity_timeline', { slug: ENTITY, limit: 2 });
      expect(summaries(out.text).sort()).toEqual(['visible-bare-source', 'visible-no-source']);
    }, 60_000);

    test('a reader of the source pages keeps every entry', async () => {
      const out = await call(reader, 'entity_timeline', { slug: ENTITY });
      expect(out.text).toContain(SECRET);
      expect(out.text).toContain(ALIAS_SECRET);
    }, 60_000);
  });
}
