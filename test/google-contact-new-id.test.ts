/**
 * Google gives a contact a new ID and names the earlier one in one list of changes. The contact goes on with its page here.
 *
 * 1. Protects: a private contact page stays the contact's only page; a purged one isn't made again; what somebody wrote on one stays.
 * 2. Fails when: a new ID counts as a new person, in that list or in a complete one that comes later, or the old ID's end takes the page away.
 * 3. PGLite here, and PostgreSQL with DATABASE_URL. Made-up contacts, and a made-up Google in this process.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { withFirstIds } from '../src/core/google/contact-ids.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import type { LaterIds } from '../src/core/google/types.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { contact, createConnectorFixture, googleConfig, json, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, source, setup, teardown } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown);

const at = (id: string, name: string, company: string, earlier: string[] = []) =>
  ({ ...contact(id, name), organizations: [{ name: company }], metadata: earlier.length ? { previousResourceNames: earlier } : {} });
const gone = (id: string) => ({ resourceName: `people/${id}`, metadata: { deleted: true } });

test('a contact with a new ID keeps its page, its private mark, its purge and what somebody wrote', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const f = await source(engine, googleConfig), cfg = parseGoogleSourceConfig(googleConfig, f.dir);
    const google = { all: [] as object[], changed: [] as object[] };
    const fetcher = async (url: string) => json({ connections: new URL(url).searchParams.has('syncToken') ? google.changed : google.all, nextSyncToken: 'next' });
    const sync = async (full = false) => {
      expect((await runGoogleSync(engine, f.id, cfg, { ...options, full }, withGoogleAccount(fetcher, googleConfig.g_account))).status).not.toBe('partial');
      await settleConnectorWrites(engine, f.id);
      await disposePersistenceConsumer(engine);
    };
    const pages = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; says: string; visibility: string | null }>(
      `SELECT slug, compiled_truth AS says, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug`, [f.id])).map(p => [p.slug, p]));
    const change = async (operation: string, slug: string, params: (content: string) => object) => {
      const { page, revision } = (await engine.readPageSnapshot(slug, { sourceId: f.id }))!;
      await submitPageMutation({ engine, sourceId: f.id, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never,
        { operation, params: { slug, expected_revision: revision, ...params(page.compiled_truth) } } as never);
      await settleConnectorWrites(engine, f.id);
      await disposePersistenceConsumer(engine);
    };
    const put = (slug: string, id: string, visibility: string, more: string) => change('put_page', slug, text =>
      ({ content: `---\ntype: person\ntitle: ${slug}\ngoogle_contact_id: people/${id}\n${visibility}---\n\n${text}\n\n${more}\n` }));

    const names = { c1: 'Bob Example', c2: 'Carol Example', c3: 'Dora Example', c4: 'Erin Example', c5: 'Erin Sample', c6: 'Fay Example', c7: 'Gus Example' };
    google.all = Object.entries(names).map(([id, name]) => at(id, name, 'Old Company'));
    await sync();
    expect(Object.keys(await pages())).toEqual(['people/bob-example', 'people/carol-example', 'people/dora-example', 'people/erin-example', 'people/erin-sample', 'people/fay-example', 'people/gus-example']);
    await put('people/bob-example', 'c1', 'visibility: private\n', '');
    await change('delete_page', 'people/carol-example', () => ({ purge: true }));
    await put('people/dora-example', 'c3', '', 'Likes kettles.');
    await change('delete_page', 'people/fay-example', () => ({ purge: true }));

    // Erin's second contact has a page of its own, so only the first one's goes.
    google.changed = [gone('c3'), at('n1', names.c1, 'New Company', ['people/c1']), at('n2', names.c2, 'New Company', ['people/c2']), at('n3', names.c3, 'New Company', ['people/c3']),
      at('c5', names.c5, 'New Company', ['people/c4']), gone('c4'),
      // Gus and Fay are one contact now, under the ID of the one whose page was purged.
      at('c6', names.c6, 'New Company', ['people/c7']), gone('c7')];
    const after = async (company: string) => {
      const now = await pages();
      expect(Object.keys(now)).toEqual(['people/bob-example', 'people/dora-example', 'people/erin-sample']);
      expect(now['people/bob-example']!.visibility).toBe('private');
      expect(now['people/dora-example']!.says).toContain('Likes kettles.');
      for (const page of Object.values(now)) expect(page.says).toContain(company);
    };
    await sync();
    await after('New Company');
    // A complete list says no earlier IDs.
    google.all = [['n1', names.c1], ['n2', names.c2], ['n3', names.c3], ['c5', names.c5], ['c6', names.c6]].map(([id, name]) => at(id!, name!, 'Newer Company'));
    await sync(true);
    await after('Newer Company');
    // Another new ID, and then the contact's end.
    google.changed = [at('m1', names.c1, 'Newest Company', ['people/n1', 'people/c1']), gone('n1')];
    await sync();
    expect((await pages())['people/bob-example']).toMatchObject({ visibility: 'private', says: expect.stringContaining('Newest Company') });
    // Google goes back to the first ID, and that one's end is the contact's.
    google.changed = [at('c1', names.c1, 'Last Company', ['people/m1']), gone('m1')];
    await sync();
    expect((await pages())['people/bob-example']).toMatchObject({ visibility: 'private', says: expect.stringContaining('Last Company') });
    expect(Object.keys(await pages())).toHaveLength(3);
    google.changed = [gone('c1')];
    await sync();
    expect(Object.keys(await pages())).toEqual(['people/dora-example', 'people/erin-sample']);
  }
}), 240_000);

test('of several earlier IDs a private page counts first, then any page, and an ID that was here stays its own', async () => {
  const has = async (id: string) => ({ 'people/a': 2, 'people/b': 3, 'people/c': 1, 'people/e': 1 } as const)[id] ?? 0;
  const list = [{ resourceName: 'people/d', previousResourceNames: ['people/a', 'people/b', 'people/c'], deleted: false }] as never;
  let later: LaterIds | undefined;
  for (const isNew of [true, false]) {
    const now = await withFirstIds(list, later, has);
    expect([now.contacts.map(c => c.resourceName), now.later, now.isNew]).toEqual([['people/b'], { 'people/b': ['people/d'] }, isNew]);
    later = now.later;
  }
  const merged = [{ resourceName: 'people/e', previousResourceNames: ['people/a'], deleted: false }] as never;
  expect((await withFirstIds(merged, undefined, has)).contacts.map(c => c.resourceName)).toEqual(['people/e']);
  // Two contacts are one now, and the one that had another ID before isn't the private one.
  const both = [{ resourceName: 'people/f', previousResourceNames: ['people/a1', 'people/b'], deleted: false }, { resourceName: 'people/b', deleted: true }] as never;
  expect(await withFirstIds(both, { 'people/a': ['people/a1'] }, has)).toMatchObject({ contacts: [{ resourceName: 'people/b', deleted: false }], later: { 'people/a': ['people/a1'], 'people/b': ['people/f'] } });
  const same = [{ resourceName: 'people/f', previousResourceNames: ['people/g', 'people/a1'], deleted: false }] as never;
  expect((await withFirstIds(same, { 'people/a': ['people/a1'] }, async id => id === 'people/a' || id === 'people/g' ? 2 : 0)).later).toEqual({ 'people/a': ['people/a1', 'people/f'] });
});
