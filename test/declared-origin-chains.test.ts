/**
 * A page's `derived_from` origins are followed the way the rest of the page rules follow a page: across a rename, by
 * every privacy label, and through the origins of its origins.
 * 1. Protects: a remote caller reads a derived page only while no page it was derived from, at any distance, is private
 *    to that caller: after the origin was renamed (once, twice, onto a slug since reused, or deleted and restored),
 *    when the origin is private by an alias (`access`, `confidentiality`), and through other derived pages, atoms,
 *    Life Chronicle events and synthesized concepts. Loops end, and a lineage past LINEAGE_NAME_LIMIT names is private.
 *    A purge of a renamed origin labels the derived page first, on an explicit purge and on expiry, also while only the lineage of
 *    another origin still keeps that page private. Clearing a label
 *    names every page down the chain that the clear would expose, and a page in Git keeps its place class. `gbrain access
 *    derived` lists the pages the owner alone reads for this reason, and doctor counts them on the brain host only. The SQL function and the inline rule agree.
 * 2. Fails when: one of those reads opens, a page whose origins are all public (or never existed) is hidden, the owner's
 *    local reads change, or the visibility.honor_aliases opt-out is ignored.
 * 3. Real seams: dispatchToolCall with remote: true, the sync rename (renamePageOntoSlug), delete_page and the expiry
 *    purge, privacyClass, windowDependents; PGLite and (with DATABASE_URL) Postgres.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { countDerivedHidden } from '../src/commands/access-derived.ts';
import { runAccess } from '../src/commands/access.ts';
import type { Check } from '../src/commands/doctor.ts';
import { derivedPagesOwnerOnlyEntry } from '../src/commands/doctor/checks/derived-pages-owner-only.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { privacyClass } from '../src/core/persistence/git-declared.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { lowestSchemaVersionSeen, noteSchemaVersion, recordSchemaVersionIfKnown } from '../src/core/migrate-pending.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { windowDependents } from '../src/core/repair/private-labels.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { v360 } from '../src/core/schema-migrations/v360-declared-lineage-private.ts';
import { DECLARED_LINEAGE_PRIVATE_SINCE, LINEAGE_NAME_LIMIT } from '../src/core/search/page-lineage.ts';
import { __resetPrivateVisibilityCacheForTests, HONOR_ALIASES_KEY, privacyPartSql, readHonorAliases, withSchemaVersion } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const canary = (sourceId: string, slug: string) => `canary${(sourceId + slug).replace(/[^a-z0-9]/g, '')}`;
const PRIVATE = ['visibility: private'];
const from = (...slugs: string[]) => [`derived_from: [${slugs.join(', ')}]`];

test('an engine whose schema version could not be read keeps a call outside every engine scope on the inline rule', async () => {
  const unread = { executeRaw: async () => [], getConfig: async () => { throw new Error('unreadable'); } };
  const read = { executeRaw: async () => [], getConfig: async () => String(LATEST_SCHEMA_VERSION) };
  expect(await recordSchemaVersionIfKnown(read)).toBe(LATEST_SCHEMA_VERSION);
  expect(await recordSchemaVersionIfKnown(unread)).toBeUndefined();
  expect(lowestSchemaVersionSeen()).toBeUndefined();
  noteSchemaVersion(unread, LATEST_SCHEMA_VERSION);
  expect(await recordSchemaVersionIfKnown(Object.assign(unread, { getConfig: async () => null }))).toBeUndefined();
  expect(lowestSchemaVersionSeen()).toBe(LATEST_SCHEMA_VERSION);
});

for (const backend of testBackends()) {
  describe(`declared origins (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let sources = 0;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine; close = pg.close;
        return;
      }
      const lite = new PGLiteEngine();
      await lite.connect({ engine: 'pglite' } as never);
      await lite.initSchema();
      engine = lite; close = () => lite.disconnect();
    }, 120_000);
    afterAll(async () => { await close(); });

    /** A new source holding `pages` ([slug, frontmatter lines, type]). */
    async function seed(...pages: Array<[slug: string, fm: string[], type?: string]>): Promise<string> {
      const sourceId = `s${++sources}`;
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
      for (const page of pages) await put(sourceId, ...page);
      return sourceId;
    }
    const put = (sourceId: string, slug: string, fm: string[], type = 'note') => importFromContent(engine, slug,
      ['---', `type: ${type}`, `title: ${slug}`, ...fm, '---', '', `Harbor ledger planning notes ${canary(sourceId, slug)}.`, ''].join('\n'), { sourceId, noEmbed: true });
    const move = async (sourceId: string, oldSlug: string, newSlug: string) => {
      expect(await renamePageOntoSlug(engine, { sourceId, oldSlug, newSlug, to: `${newSlug}.md` })).toBe('renamed');
    };
    const call = async (remote: boolean, op: string, params: Record<string, unknown>, sourceId: string) => {
      __resetPrivateVisibilityCacheForTests();
      const out = await dispatchToolCall(engine, op, params, remote ? { remote: true, transport: 'stdio', sourceId, takesHoldersAllowList: ['world'] } : { remote: false, sourceId });
      return out.content.map(c => c.text).join('\n');
    };
    /** Which reads return the page: a remote caller's, and that the local owner still reads it. */
    async function readable(sourceId: string, slug: string): Promise<string[]> {
      const text = canary(sourceId, slug);
      expect(await call(false, 'get_page', { slug, include_content: true }, sourceId)).toContain(text);
      const got: string[] = [];
      if ((await call(true, 'get_page', { slug, include_content: true }, sourceId)).includes(text)) got.push('get_page');
      if ((await call(true, 'list_pages', { limit: 100 }, sourceId)).includes(`"${slug}"`)) got.push('list_pages');
      if ((await call(true, 'search', { query: text, match: 'keyword' }, sourceId)).includes(slug)) got.push('search');
      return got;
    }
    const hidden = async (sourceId: string, slug: string) => expect({ slug, reads: await readable(sourceId, slug) }).toEqual({ slug, reads: [] });
    const open = async (sourceId: string, slug: string) => expect({ slug, reads: await readable(sourceId, slug) }).toEqual({ slug, reads: ['get_page', 'list_pages', 'search'] });
    const pageOf = async (sourceId: string, slug: string) => (await engine.executeRaw<{ id: number; type: string; frontmatter: Record<string, unknown>; revision: string }>(
      'SELECT id, type, frontmatter, knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]))[0]!;

    test('a rename of the origin, a second one, and a new page at the old slug change nothing', async () => {
      const s = await seed(['notes/plan', PRIVATE], ['notes/digest', ['derived_from: notes/plan.md']], ['notes/open', []], ['notes/open-digest', from('notes/open')]);
      await hidden(s, 'notes/digest');
      await move(s, 'notes/plan', 'archive/plan');
      await hidden(s, 'notes/digest');
      const page = await pageOf(s, 'notes/digest');
      expect(await privacyClass(engine, s, { id: page.id, slug: 'notes/digest', type: page.type, frontmatter: page.frontmatter })).toBe('lineage_private');
      await move(s, 'archive/plan', 'archive/plan-2026');
      await hidden(s, 'notes/digest');
      await put(s, 'notes/plan', []);
      await hidden(s, 'notes/digest');
      await move(s, 'notes/plan', 'notes/plan-open');
      await hidden(s, 'notes/digest');
      await move(s, 'notes/open', 'archive/open');
      await open(s, 'notes/open-digest');
    }, 120_000);

    test('an origin private by an alias counts, and the operator opt-out of aliases covers it', async () => {
      const s = await seed(['notes/a', ['access: private']], ['notes/c', ['confidentiality: secret']], ['notes/from-a', from('notes/a')], ['notes/from-c', from('notes/c')],
        ['notes/world-a', ['access: private', 'visibility: world']], ['notes/from-world-a', from('notes/world-a')]);
      await hidden(s, 'notes/from-a');
      await hidden(s, 'notes/from-c');
      await open(s, 'notes/from-world-a');
      await engine.setConfig(HONOR_ALIASES_KEY, 'false');
      try { await open(s, 'notes/from-a'); } finally { await engine.setConfig(HONOR_ALIASES_KEY, 'true'); }
      await hidden(s, 'notes/from-a');
    }, 120_000);

    test('the origins of an origin count: digests, atoms, chronicle events and concepts, across a rename in the middle', async () => {
      const s = await seed(['notes/plan', PRIVATE], ['notes/day', from('notes/plan')], ['notes/week', from('notes/day')], ['notes/month', from('notes/week')],
        ['atoms/claim', ['visibility: world', 'source_slug: notes/plan'], 'atom'], ['notes/from-atom', from('atoms/claim')],
        ['events/call', ['visibility: world', 'captured_via: life-chronicle:test', 'event: { depth: notes/day }'], 'event'], ['notes/from-event', from('events/call')],
        ['concepts/idea', ['visibility: world', 'synthesized_by: test'], 'concept'], ['notes/from-concept', from('concepts/idea')],
        ['notes/open', []], ['notes/open-day', from('notes/open', 'notes/never-written')], ['notes/open-week', from('notes/open-day')]);
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`,
        [(await pageOf(s, 'concepts/idea')).id, (await pageOf(s, 'atoms/claim')).id]);
      const derived = ['notes/day', 'notes/week', 'notes/month', 'notes/from-atom', 'notes/from-event', 'notes/from-concept'];
      for (const slug of derived) await hidden(s, slug);
      await move(s, 'notes/day', 'archive/day');
      await move(s, 'notes/plan', 'archive/plan');
      for (const slug of ['notes/week', 'notes/month', 'notes/from-atom', 'notes/from-event', 'notes/from-concept']) await hidden(s, slug);
      await open(s, 'notes/open-week');
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id = $1 AND slug = 'notes/open'`, [s]);
      await hidden(s, 'notes/open-week');
    }, 120_000);

    test('an atom follows the page it was extracted from, and a synthesized concept its atoms, any number of steps back', async () => {
      const atom = (slug: string) => ['visibility: world', `source_slug: ${slug}`], concept = ['visibility: world', 'synthesized_by: test'];
      const s = await seed(['notes/plan', PRIVATE], ['notes/day', from('notes/plan')], ['notes/label', ['access: private']], ['notes/open', []], ['notes/open-day', from('notes/open')],
        ['atoms/day', atom('notes/day'), 'atom'], ['atoms/label', atom('notes/label'), 'atom'], ['atoms/open', atom('notes/open'), 'atom'], ['atoms/open-day', atom('notes/open-day'), 'atom'],
        ['atoms/gone', atom('notes/never-written'), 'atom'], ['concepts/day', concept, 'concept'], ['concepts/open', concept, 'concept'], ['atoms/concept', atom('concepts/day'), 'atom']);
      const link = async (page: string, ...inputs: string[]) => {
        for (const input of inputs) await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`, [(await pageOf(s, page)).id, (await pageOf(s, input)).id]);
      };
      await link('concepts/day', 'atoms/open', 'atoms/day');
      await link('concepts/open', 'atoms/open', 'atoms/open-day');
      const kept = ['atoms/day', 'atoms/label', 'concepts/day', 'atoms/concept'], shown = ['atoms/open', 'atoms/open-day', 'atoms/gone', 'concepts/open'];
      for (const slug of kept) await hidden(s, slug);
      for (const slug of shown) await open(s, slug);
      const day = await pageOf(s, 'atoms/day');
      expect(await privacyClass(engine, s, { id: day.id, slug: 'atoms/day', type: day.type, frontmatter: day.frontmatter })).toBe('lineage_private');
      await move(s, 'notes/day', 'archive/day');
      await move(s, 'notes/open-day', 'archive/open-day');
      for (const slug of kept) await hidden(s, slug);
      for (const slug of shown) await open(s, slug);
      await call(false, 'delete_page', { slug: 'archive/day', purge: true, expected_revision: (await pageOf(s, 'archive/day')).revision }, s);
      expect(await pageOf(s, 'archive/day')).toBeUndefined();
      for (const slug of kept) await hidden(s, slug);
      expect((await pageOf(s, 'atoms/day')).frontmatter.visibility).toBe('private');
    }, 120_000);

    test('every recorded move is followed, and a purge or a cleared label at the end of the moves names the pages it would open', async () => {
      const seeded = async (label: string[]) => {
        const s = await seed(['notes/b', label], ['atoms/md', ['visibility: world', 'source_slug: notes/c.md'], 'atom']);
        await move(s, 'notes/b', 'notes/c');
        await put(s, 'notes/a', []);
        await move(s, 'notes/a', 'notes/b');
        await put(s, 'notes/a', []);
        await put(s, 'notes/digest', from('notes/a'));
        await put(s, 'atoms/claim', ['visibility: world', 'source_slug: notes/a'], 'atom');
        await put(s, 'events/call', ['visibility: world', 'captured_via: life-chronicle:test', 'event: { depth: notes/a }'], 'event');
        return s;
      };
      const derived = ['notes/digest', 'atoms/claim', 'events/call', 'atoms/md'];
      const cleared = await seeded(['access: private']);
      for (const slug of derived) await hidden(cleared, slug);
      const c = await pageOf(cleared, 'notes/c');
      const found = await windowDependents(engine, [{ mode: 'clear', page_id: Number(c.id), source_id: cleared, slug: 'notes/c', labels: { access: 'private' } }] as never);
      expect(found.counts).toEqual({ derived_from: 1, atom: 2, concept: 0, life_chronicle: 1 });
      const purged = await seeded(PRIVATE);
      for (const slug of derived) await hidden(purged, slug);
      await call(false, 'delete_page', { slug: 'notes/c', purge: true, expected_revision: (await pageOf(purged, 'notes/c')).revision }, purged);
      expect(await pageOf(purged, 'notes/c')).toBeUndefined();
      for (const slug of derived) {
        await hidden(purged, slug);
        expect((await pageOf(purged, slug)).frontmatter.visibility).toBe('private');
      }
    }, 120_000);

    test('a Life Chronicle event follows its meeting page across a reused slug and through what the meeting page was made from', async () => {
      const event = (depth: string) => ['visibility: world', 'captured_via: life-chronicle:test', `event: { depth: ${depth} }`];
      const s = await seed(['notes/plan', PRIVATE], ['meetings/sync', PRIVATE], ['meetings/open', []],
        ['atoms/plan', ['visibility: world', 'source_slug: notes/plan'], 'atom'], ['concepts/plan', ['visibility: world', 'synthesized_by: test'], 'concept'],
        ['events/moved', event('meetings/sync'), 'event'], ['events/atom', event('atoms/plan'), 'event'], ['events/concept', event('concepts/plan'), 'event'],
        ['events/event', event('events/atom'), 'event'], ['events/open', event('meetings/open'), 'event']);
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`,
        [(await pageOf(s, 'concepts/plan')).id, (await pageOf(s, 'atoms/plan')).id]);
      await move(s, 'meetings/sync', 'archive/sync');
      await put(s, 'meetings/sync', []);
      for (const slug of ['events/moved', 'events/atom', 'events/concept', 'events/event']) await hidden(s, slug);
      await open(s, 'events/open');
      await move(s, 'meetings/open', 'archive/open');
      await put(s, 'meetings/open', []);
      await open(s, 'events/open');
    }, 120_000);

    test('a synthesized concept follows its inputs in another source, and so does everything made from it', async () => {
      const concept = ['visibility: world', 'synthesized_by: test'];
      const far = await seed(['notes/plan', PRIVATE], ['notes/label', ['access: private']], ['notes/day', from('notes/plan')], ['notes/pinned', ['pinned_question: true']], ['notes/open', []],
        ['atoms/day', ['visibility: world', 'source_slug: notes/day'], 'atom']);
      const s = await seed(...['label', 'day', 'pinned', 'open', 'atom'].map(name => [`concepts/${name}`, concept, 'concept'] as [string, string[], string]), ['notes/digest', from('concepts/label')], ['notes/open-digest', from('concepts/open')]);
      const link = async (page: string, input: string) => engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`,
        [(await pageOf(s, page)).id, (await pageOf(far, input)).id]);
      for (const name of ['label', 'day', 'pinned', 'open']) await link(`concepts/${name}`, `notes/${name}`);
      await link('concepts/atom', 'atoms/day');
      const kept = ['concepts/label', 'concepts/day', 'concepts/pinned', 'concepts/atom', 'notes/digest'];
      for (const slug of kept) await hidden(s, slug);
      for (const slug of ['concepts/open', 'notes/open-digest']) await open(s, slug);
      const label = await pageOf(far, 'notes/label');
      const found = await windowDependents(engine, [{ mode: 'clear', page_id: Number(label.id), source_id: far, slug: 'notes/label', labels: { access: 'private' } }] as never);
      expect(found.counts).toEqual({ derived_from: 1, atom: 0, concept: 1, life_chronicle: 0 });
      const lines: string[] = [];
      const spy = spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try { await runAccess(engine, ['derived', '--source', s, '--json']); } finally { spy.mockRestore(); }
      const paths = Object.fromEntries((JSON.parse(lines.join('\n')).pages as Array<{ slug: string; path: string[] }>).map(p => [p.slug, p.path]));
      expect(paths['concepts/atom']).toEqual([`${far}:atoms/day`, `${far}:notes/day`, `${far}:notes/plan`]);
      expect(paths['notes/digest']).toEqual(['concepts/label', `${far}:notes/label`]);
      for (const slug of ['notes/label', 'notes/pinned']) await call(false, 'delete_page', { slug, purge: true, expected_revision: (await pageOf(far, slug)).revision }, far);
      expect(await pageOf(far, 'notes/label')).toBeUndefined();
      for (const slug of kept) await hidden(s, slug);
      expect((await pageOf(s, 'concepts/label')).frontmatter.visibility).toBe('private');
    }, 120_000);

    test('a name that ends in .md stands for the page at that slug and for the one without it, in every field that names a page', async () => {
      const world = ['visibility: world'], synthesized = [...world, 'synthesized_by: test'], event = (depth: string) => [...world, 'captured_via: life-chronicle:test', `event: { depth: ${depth} }`];
      const s = await seed(['notes/board.md', PRIVATE], ['notes/label.md', ['access: private']], ['notes/label', []], ['notes/open.md', []], ['notes/stem', PRIVATE],
        ['notes/from', from('notes/board.md')], ['atoms/from', [...world, 'source_slug: notes/board.md'], 'atom'], ['events/from', event('notes/board.md'), 'event'], ['notes/from-event', from('events/from')],
        ['concepts/from', synthesized, 'concept'], ['atoms/stem', [...world, 'source_slug: notes/stem.md'], 'atom'],
        ['notes/open-from', from('notes/open.md')], ['atoms/open', [...world, 'source_slug: notes/open.md'], 'atom'], ['events/open', event('notes/open.md'), 'event']);
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`,
        [(await pageOf(s, 'concepts/from')).id, (await pageOf(s, 'notes/label.md')).id]);
      const kept = ['notes/from', 'atoms/from', 'events/from', 'notes/from-event', 'concepts/from', 'atoms/stem'];
      for (const slug of kept) await hidden(s, slug);
      for (const slug of ['notes/open-from', 'atoms/open', 'events/open']) await open(s, slug);
      await move(s, 'notes/board.md', 'archive/board');
      await put(s, 'notes/board.md', []);
      for (const slug of kept) await hidden(s, slug);
      await call(false, 'delete_page', { slug: 'archive/board', purge: true, expected_revision: (await pageOf(s, 'archive/board')).revision }, s);
      expect(await pageOf(s, 'archive/board')).toBeUndefined();
      for (const slug of kept) await hidden(s, slug);
      for (const slug of ['notes/from', 'atoms/from', 'events/from']) expect((await pageOf(s, slug)).frontmatter.visibility).toBe('private');
    }, 120_000);

    test('gbrain access derived lists each page only the owner reads for this reason, with the way to the private page', async () => {
      const s = await seed(['notes/plan', PRIVATE], ['notes/direct', from('notes/plan', 'notes/open')], ['notes/open', []], ['notes/open-digest', from('notes/open')],
        ['notes/label', ['access: private']], ['notes/from-label', from('notes/label')], ['notes/moved', PRIVATE], ['notes/from-moved', from('notes/moved')], ['notes/week', from('notes/from-moved')],
        ['notes/own', ['visibility: private', ...from('notes/plan')]],
        ['events/call', ['visibility: world', 'captured_via: life-chronicle:test', 'event: { depth: notes/week }'], 'event']);
      await move(s, 'notes/moved', 'archive/moved');
      const run = async (...args: string[]) => {
        const lines: string[] = [];
        const spy = spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
        try { await runAccess(engine, ['derived', '--source', s, ...args]); } finally { spy.mockRestore(); }
        return lines.join('\n');
      };
      const page = (slug: string, newly_hidden: boolean, reason: string, ...path: string[]) => ({ source_id: s, slug, newly_hidden, reason, path });
      const all = [
        page('events/call', true, 'private', 'notes/week', 'notes/from-moved', 'notes/moved', 'archive/moved'), page('notes/direct', false, 'private', 'notes/plan'),
        page('notes/from-label', true, 'privacy_label', 'notes/label'), page('notes/from-moved', true, 'private', 'notes/moved', 'archive/moved'),
        page('notes/week', true, 'private', 'notes/from-moved', 'notes/moved', 'archive/moved')];
      expect(JSON.parse(await run('--json'))).toEqual({ total: 5, newly_hidden: 4, pages: all, truncated: false });
      expect(JSON.parse(await run('--json', '--limit', '2'))).toEqual({ total: 5, newly_hidden: 4, pages: all.slice(0, 2), truncated: true });
      expect(await run()).toContain(`${s}:notes/from-moved  <- notes/moved <- archive/moved  (visibility: private)  new`);
      const doctor = async (remote: boolean) => (await derivedPagesOwnerOnlyEntry.run({ engine, remote } as unknown as DoctorContext) as Check[])[0]!;
      const { total, newly_hidden } = await countDerivedHidden(engine);
      expect([total >= 5, newly_hidden >= 4]).toEqual([true, true]);
      const local = await doctor(false);
      expect(local).toMatchObject({ name: 'derived_pages_owner_only', status: 'ok', details: { total, newly_hidden } });
      expect(local.message).toContain(`${total} page(s) are read only by the owner`);
      expect(local.message).toContain('gbrain access derived');
      const far = await doctor(true);
      expect(far.message).not.toMatch(/\d/);
      expect(far.details?.total).toBeUndefined();
    }, 120_000);

    test('the SQL function (v360) and the inline form hide the same pages', async () => {
      const labels = [[], PRIVATE, ['visibility: world'], ['access: restricted'], ['confidentiality: " Secret "'], ['access: private', 'visibility: world'], ['pinned_question: true']];
      const types: Array<[string, string[]]> = [['note', []], ['question', []], ['concept', ['synthesized_by: test']], ['atom', ['source_slug: base/1']], ['atom', ['source_slug: base/0']],
        ['event', ['captured_via: life-chronicle:test', 'event: { depth: base/0 }']], ['event', ['captured_via: life-chronicle:test', 'event: { depth: base/none }']]];
      const cases = types.flatMap(([type, fm], t) => labels.map((label, l) => ({ slug: `base/k${t}-${l}`, type, fm: [...fm, ...label] })));
      const s = await seed(['base/0', []], ['base/1', PRIVATE], ...cases.map(c => [c.slug, c.fm, c.type] as [string, string[], string]),
        ...cases.map((c, i) => [`up/${i}`, from(c.slug)] as [string, string[]]), ...cases.map((_, i) => [`top/${i}`, from(`up/${i}`, 'base/0')] as [string, string[]]),
        ...cases.map((_, i) => [`of/${i}`, ['visibility: world', `source_slug: up/${i}${i % 2 ? '.md' : ''}`], 'atom'] as [string, string[], string]), ...cases.map((_, i) => [`ev/${i}`, ['captured_via: life-chronicle:test', `event: { depth: up/${i} }`], 'event'] as [string, string[], string]), ...cases.map((_, i) => [`syn/${i}`, ['visibility: world', 'synthesized_by: test'], 'concept'] as [string, string[], string]));
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) SELECT c.id, a.id, 'synthesized_from', 'concept-provenance' FROM pages c JOIN pages a ON a.source_id = c.source_id AND a.slug = replace(c.slug, 'syn/', 'of/') WHERE c.source_id = $1 AND c.slug LIKE 'syn/%'`, [s]);
      for (let i = 0; i < cases.length; i += 3) await move(s, `up/${i}`, `moved/${i}`);
      expect(DECLARED_LINEAGE_PRIVATE_SINCE).toBe(v360.version);
      for (const honor of ['true', 'false']) {
        await engine.setConfig(HONOR_ALIASES_KEY, honor);
        await readHonorAliases(engine);
        const inline = privacyPartSql('p', true), fn = withSchemaVersion(LATEST_SCHEMA_VERSION, () => privacyPartSql('p'));
        expect([inline.includes('gbrain_declared_lineage_private('), fn.includes('gbrain_declared_lineage_private(')]).toEqual([false, true]);
        const rows = await engine.executeRaw<{ slug: string; inline: boolean; fn: boolean }>(`SELECT p.slug, ${inline} AS inline, ${fn} AS fn FROM pages p WHERE p.source_id = $1`, [s]);
        expect(rows.filter(r => r.inline !== r.fn)).toEqual([]);
        expect(rows.filter(r => r.slug.startsWith('of/') && !r.fn).length).toBeGreaterThan(10);
        expect(rows.filter(r => r.slug.startsWith('top/') && r.fn).length).toBeGreaterThan(5);
        expect(rows.filter(r => r.slug.startsWith('top/') && !r.fn).length).toBeGreaterThan(20);
      }
      await engine.setConfig(HONOR_ALIASES_KEY, 'true');
    }, 120_000);

    test('a loop ends: it is readable while no page in it is private, and hidden when one is', async () => {
      const s = await seed(['notes/a', from('notes/b')], ['notes/b', from('notes/c', 'notes/a')], ['notes/c', from('notes/c', 'notes/a')]);
      for (const slug of ['notes/a', 'notes/b', 'notes/c']) await open(s, slug);
      await put(s, 'notes/plan', PRIVATE);
      await put(s, 'notes/c', from('notes/a', 'notes/plan'));
      for (const slug of ['notes/a', 'notes/b', 'notes/c']) await hidden(s, slug);
    }, 120_000);

    test('a lineage longer than the limit is private', async () => {
      const names = (n: number) => from(...Array.from({ length: n }, (_, i) => `x/${i}`));
      const s = await seed(['notes/at-limit', names(LINEAGE_NAME_LIMIT)], ['notes/past-limit', names(LINEAGE_NAME_LIMIT + 1)]);
      await open(s, 'notes/at-limit');
      await hidden(s, 'notes/past-limit');
      const half = (n: number, prefix: string) => from(...Array.from({ length: n - 1 }, (_, i) => `${prefix}/${i}`));
      const far = await seed(['notes/half', half(LINEAGE_NAME_LIMIT / 2, 'y')], ['notes/more', half(LINEAGE_NAME_LIMIT / 2 + 1, 'z')]);
      await put(s, 'notes/half', half(LINEAGE_NAME_LIMIT / 2, 'w'));
      for (const name of ['at', 'past']) await put(s, `concepts/${name}`, ['visibility: world', 'synthesized_by: test'], 'concept');
      for (const [page, source, input] of [['at', s, 'half'], ['at', far, 'half'], ['past', s, 'half'], ['past', far, 'more']]) await engine.executeRaw(
        `INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`, [(await pageOf(s, `concepts/${page}`)).id, (await pageOf(source!, `notes/${input}`)).id]);
      await open(s, 'concepts/at');
      await hidden(s, 'concepts/past');
    }, 120_000);

    test('a purge labels a page made from the purged page while only the lineage of another origin still keeps it private', async () => {
      const s = await seed(['notes/plan', PRIVATE], ['notes/board', PRIVATE], ['notes/week', from('notes/board')], ['notes/digest', from('notes/plan', 'notes/week')], ['notes/both', from('notes/plan', 'notes/board')],
        ['atoms/plan', ['visibility: world', 'source_slug: notes/plan', ...from('notes/week')], 'atom'], ['notes/late', PRIVATE], ['notes/late-digest', from('notes/late', 'notes/week')]);
      const remove = async (slug: string, purge: boolean) => call(false, 'delete_page', { slug, ...(purge ? { purge } : {}), expected_revision: (await pageOf(s, slug)).revision }, s);
      expect(await remove('notes/plan', true)).toContain('"pages":1');
      for (const slug of ['notes/digest', 'atoms/plan']) expect({ slug, visibility: (await pageOf(s, slug)).frontmatter.visibility }).toEqual({ slug, visibility: 'private' });
      for (const slug of ['notes/week', 'notes/both']) expect((await pageOf(s, slug)).frontmatter.visibility).toBeUndefined();
      await remove('notes/late-digest', false);
      expect(await remove('notes/late', true)).toContain('derived_origin_parked');
      expect(await pageOf(s, 'notes/late')).toBeDefined();
      await call(false, 'restore_page', { slug: 'notes/late-digest', expected_revision: (await pageOf(s, 'notes/late-digest')).revision }, s);
      expect(await remove('notes/late', true)).toContain('"pages":1');
      await put(s, 'notes/week', []);
      await open(s, 'notes/week');
      for (const slug of ['notes/digest', 'atoms/plan', 'notes/late-digest']) await hidden(s, slug);
    }, 120_000);

    test('a deleted or restored origin still counts, and a purge of a renamed origin labels the derived page first', async () => {
      const s = await seed(['notes/plan', PRIVATE], ['notes/digest', from('notes/plan')], ['notes/week', from('notes/digest')], ['notes/old', ['access: private']], ['notes/old-digest', from('notes/old')]);
      await move(s, 'notes/plan', 'archive/plan');
      await call(false, 'delete_page', { slug: 'archive/plan', expected_revision: (await pageOf(s, 'archive/plan')).revision }, s);
      await hidden(s, 'notes/digest');
      await call(false, 'restore_page', { slug: 'archive/plan', expected_revision: (await pageOf(s, 'archive/plan')).revision }, s);
      await hidden(s, 'notes/digest');
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'visibility' WHERE source_id = $1 AND slug = 'notes/digest'`, [s]);
      expect(await call(false, 'delete_page', { slug: 'archive/plan', purge: true, expected_revision: (await pageOf(s, 'archive/plan')).revision }, s)).toContain('"pages":1');
      expect(await pageOf(s, 'archive/plan')).toBeUndefined();
      expect((await pageOf(s, 'notes/digest')).frontmatter.visibility).toBe('private');
      await hidden(s, 'notes/digest');
      await hidden(s, 'notes/week');

      await move(s, 'notes/old', 'archive/old');
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 days' WHERE source_id = $1 AND slug = 'archive/old'`, [s]);
      await purgeDeletedPagesCoordinated(engine, 72);
      expect(await pageOf(s, 'archive/old')).toBeUndefined();
      expect((await pageOf(s, 'notes/old-digest')).frontmatter.visibility).toBe('private');
      await hidden(s, 'notes/old-digest');
    }, 120_000);

    test('clearing a label names every page down the chain it would expose', async () => {
      const s = await seed(['notes/plan', ['access: private']], ['notes/day', from('notes/plan')], ['notes/week', from('notes/day')], ['notes/loop', from('notes/week', 'notes/loop')],
        ['notes/other', PRIVATE], ['notes/both', from('notes/week', 'notes/other')]);
      await move(s, 'notes/plan', 'archive/plan');
      await move(s, 'notes/day', 'archive/day');
      const plan = await pageOf(s, 'archive/plan');
      const found = await windowDependents(engine, [{ mode: 'clear', page_id: Number(plan.id), source_id: s, slug: 'archive/plan', labels: { access: 'private' } }] as never);
      const ids = await Promise.all(['archive/day', 'notes/week', 'notes/loop'].map(async slug => Number((await pageOf(s, slug)).id)));
      expect(found.counts).toEqual({ derived_from: 3, atom: 0, concept: 0, life_chronicle: 0 });
      expect([...found.exposes.get(Number(plan.id))!].sort((a, b) => a - b)).toEqual(ids.sort((a, b) => a - b));
    }, 120_000);
  });
}
