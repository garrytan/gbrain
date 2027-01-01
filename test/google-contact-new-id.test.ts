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

    const names = { c1: 'Bob Example', c2: 'Carol Example', c3: 'Dora Example', c4: 'Erin Example', c5: 'Erin Sample' };
    google.all = Object.entries(names).map(([id, name]) => at(id, name, 'Old Company'));
    await sync();
    expect(Object.keys(await pages())).toEqual(['people/bob-example', 'people/carol-example', 'people/dora-example', 'people/erin-example', 'people/erin-sample']);
    await put('people/bob-example', 'c1', 'visibility: private\n', '');
    await change('delete_page', 'people/carol-example', () => ({ purge: true }));
    await put('people/dora-example', 'c3', '', 'Likes kettles.');

    // Erin's second contact has a page of its own, so only the first one's goes.
    google.changed = [gone('c3'), at('n1', names.c1, 'New Company', ['people/c1']), at('n2', names.c2, 'New Company', ['people/c2']), at('n3', names.c3, 'New Company', ['people/c3']),
      at('c5', names.c5, 'New Company', ['people/c4']), gone('c4')];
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
    google.all = [['n1', names.c1], ['n2', names.c2], ['n3', names.c3], ['c5', names.c5]].map(([id, name]) => at(id!, name!, 'Newer Company'));
    await sync(true);
    await after('Newer Company');
    // Another new ID, and then the contact's end.
    google.changed = [at('m1', names.c1, 'Newest Company', ['people/n1', 'people/c1']), gone('n1')];
    await sync();
    expect((await pages())['people/bob-example']).toMatchObject({ visibility: 'private', says: expect.stringContaining('Newest Company') });
    expect(Object.keys(await pages())).toHaveLength(3);
    google.changed = [gone('m1'), gone('c1')];
    await sync();
    expect(Object.keys(await pages())).toEqual(['people/dora-example', 'people/erin-sample']);
  }
}), 240_000);

test('of several earlier IDs the one with a page counts, and an ID that Google says twice is noted once', async () => {
  const has = async (id: string) => id === 'people/b';
  const list = [{ resourceName: 'people/d', previousResourceNames: ['people/a', 'people/b', 'people/c'], deleted: false }] as never;
  let later: LaterIds | undefined;
  for (const isNew of [true, false]) {
    const now = await withFirstIds(list, later, has);
    expect([now.contacts.map(c => c.resourceName), now.later, now.isNew]).toEqual([['people/b'], { 'people/b': ['people/d'] }, isNew]);
    later = now.later;
  }
});
