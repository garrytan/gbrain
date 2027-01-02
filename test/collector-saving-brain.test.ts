/**
 * The `CollectorStore` of a brain (`src/core/connectors/saving-brain.ts`), on brains with and without the write journal.
 * PGLite here; Postgres through test/e2e/collector-saving-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPages } from '../src/commands/pages.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { ConnectorAuthError, ConnectorRateLimitedError } from '../src/core/connectors/client.ts';
import { runCollectorSync } from '../src/core/connectors/collector-sync.ts';
import { connectorStatusLines, readConnectorSourceStatuses } from '../src/core/persistence/connector-status.ts';
import { BrainCollectorStore, collectorLockId, COLLECTOR_STATE_OP } from '../src/core/connectors/saving-brain.ts';
import type { Collector, CollectorAddition, CollectorPage, CollectorRun, CollectorSource } from '../src/core/connectors/saving.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { connectorWaitBudget } from '../src/core/persistence/connector-sync.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { upsertFactRow } from '../src/core/facts-fence.ts';
import { splitOwnText } from '../src/core/google/own-text-section.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { listSourceStates } from '../src/core/source-state.ts';
import { removeSource } from '../src/core/sources-ops.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { collectorStoreContract, pageOf, type StoreUnderTest } from './helpers/collector-store-contract.ts';
import { options } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const owner = (engine: BrainEngine, sourceId: string) => ({ engine, sourceId, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } });

for (const backend of testBackends()) for (const managed of [false, true]) {
  let engine: BrainEngine;
  let home: string;
  let close = async () => {};
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-collector-'));
    if (backend === 'pglite') engine = await connectTemplateBrain(join(home, 'database'));
    else ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    if (managed) { await registerLocalWriter(engine, 'cli'); await activatePersistence(engine, { confirmQuiesced: true }); }
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
    await close();
    rmSync(home, { recursive: true, force: true });
  });

  const make = (): StoreUnderTest => ({
    store: async () => new BrainCollectorStore(engine, options),
    pages: async source => Object.fromEntries((await engine.executeRaw<{ slug: string; compiled_truth: string }>('SELECT slug, compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [source.id])).map(page => [page.slug, page.compiled_truth])),
    removeForGood: async (source, _item, slug) => {
      const { revision } = (await engine.readPageSnapshot(slug, { sourceId: source.id }))!;
      await submitPageMutation(owner(engine, source.id) as never, { operation: 'delete_page', params: { slug, purge: true, expected_revision: revision } });
    },
    edit: async (source, slug, change) => {
      const { page, revision } = (await engine.readPageSnapshot(slug, { sourceId: source.id }))!;
      await submitPageMutation(owner(engine, source.id) as never, { operation: 'put_page', params: { slug, expected_revision: revision, content: serializePageToMarkdown({ ...page, compiled_truth: change(page.compiled_truth) }, []) } } as never);
    },
    removeSource: async source => { await removeSource(engine, { id: source.id, confirmDestructive: true, remote: false }); },
    loseLock: async source => { await engine.executeRaw('DELETE FROM gbrain_cycle_locks WHERE id=$1', [collectorLockId(source.account)]); },
  });
  collectorStoreContract(`${backend}, ${managed ? 'with' : 'without'} the write journal`, make);

  describe(`a collector's pages and runs: ${backend}, ${managed ? 'with' : 'without'} the write journal`, () => {
    let accounts = 0;
    let additions = 0;
    const open = async () => {
      const store = new BrainCollectorStore(engine, options);
      return { store, source: await store.openSource({ account: { service: 'front', id: `team-${++accounts}` }, ownerOnly: true }) };
    };
    const config = async (source: CollectorSource) => (await engine.executeRaw<{ config: Record<string, unknown> }>('SELECT config FROM sources WHERE id=$1', [source.id]))[0]!.config;
    const sync = async (source: CollectorSource, collect: Collector['collect'], more: Record<string, unknown> = {}) =>
      runCollectorSync(engine, source.id, await config(source), { ...options, sourceId: source.id, ...more }, { [source.account.service]: { everyMinutes: 15, load: async () => ({ service: source.account.service, collect }) } });
    const save = (...pages: CollectorPage[]): Collector['collect'] => async run => { for (const page of pages) await run.savePage(page); await run.keep(pages.length); };
    const write = (source: CollectorSource, operation: 'put_page' | 'delete_page' | 'restore_page', params: Record<string, unknown>) => submitPageMutation(owner(engine, source.id) as never, { operation, params } as never);
    const pages = (source: CollectorSource) => make().pages(source);
    const header = async (source: CollectorSource, slug: string) => (await engine.executeRaw<{ frontmatter: Record<string, unknown> }>('SELECT frontmatter FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [source.id, slug]))[0]?.frontmatter;

    test('a sync says what it did, and --full reads from the start', async () => {
      const { source } = await open();
      const preview = sync(source, save(pageOf('1', 'One.')), { dryRun: true });
      if (managed) await expect(preview).rejects.toMatchObject({ code: 'invalid_params' });
      else expect(await preview).toMatchObject({ status: 'dry_run' });
      expect(await pages(source)).toEqual({});
      expect(await sync(source, save(pageOf('1', 'One.'), pageOf('2', 'Two.')))).toMatchObject({ status: 'synced', added: 2, modified: 0 });
      expect(await sync(source, save(pageOf('1', 'One.'), pageOf('2', 'Two, edited.')))).toMatchObject({ status: 'synced', added: 0, modified: 1 });
      const positions: unknown[] = [];
      expect(await sync(source, async run => { positions.push(run.position()); })).toMatchObject({ status: 'up_to_date' });
      await sync(source, async run => { positions.push(run.position()); }, { full: true });
      expect(positions).toEqual([2, null]);
      await sync(source, async run => { await run.keep(3); });
      await runCollectorSync(engine, source.id, await config(source), { ...options, sourceId: source.id, full: true },
        { front: { everyMinutes: 15, load: async () => ({ service: 'front', rereads: false, collect: async run => { positions.push(run.position()); } }) } });
      expect(positions.at(-1)).toBe(3);
      expect(await header(source, 'posts/1')).toMatchObject({ collector_item: '1', source_kind: 'front', ingested_via: 'connector:collector', visibility: 'private' });
      await expect(runCollectorSync(engine, source.id, await config(source), options, {})).rejects.toThrow('has no collector for front');
      await expect(performSync(engine, { ...options, sourceId: source.id })).rejects.toThrow('has no collector for front');
      expect(Object.keys(await pages(source)).sort()).toEqual(['posts/1', 'posts/2']);
    });

    test('the owner\'s list of sources follows the runs of a collector', async () => {
      const store = new BrainCollectorStore(engine, options);
      const source = await store.openSource({ account: { service: 'x', id: `listed-${++accounts}`, label: '@alice_example' }, ownerOnly: true });
      const listed = async () => (await listSourceStates(engine)).find(({ id }) => id === source.id)!;
      const limited = { reason: 'rate_limited' as const, message: 'too many requests' };
      expect(await listed()).toMatchObject({ kind: 'x', account: '@alice_example', services: [], state: 'never_synced', last_error: null, older_items: null });
      await sync(source, async () => ({ stopped: limited, more: true }));
      expect(await listed()).toMatchObject({ state: 'never_synced', last_error: null, older_items: 'loading' });
      await sync(source, async () => ({ stopped: limited, more: true, upToDate: true }));
      expect(await listed()).toMatchObject({ state: 'working', last_good_sync_at: expect.any(String), last_error: null, older_items: 'loading' });
      await expect(sync(source, async () => { throw new ConnectorAuthError('the key xoxb-secret was refused'); })).rejects.toThrow();
      const failing = await listed();
      expect(failing).toMatchObject({ state: 'failing', last_error: { code: 'connector_auth_required', message: 'The sign-in no longer works.' }, older_items: 'loading' });
      expect(JSON.stringify(failing)).not.toContain('xoxb');
      await sync(source, async () => {});
      expect(await listed()).toMatchObject({ state: 'working', last_error: null, older_items: 'done' });
    });

    test('sources status shows when a collector last ran', async () => {
      const { source } = await open();
      const lines = async () => connectorStatusLines(source.id, (await readConnectorSourceStatuses(engine, [source.id])).get(source.id)!).join('\n');
      expect(await lines()).toContain('has not run');
      await sync(source, async () => {});
      expect(await lines()).toMatch(/connector last run \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/m);
      await expect(sync(source, async () => { throw new ConnectorAuthError('the key was refused'); })).rejects.toMatchObject({ code: 'connector_auth_required' });
      expect(await lines()).toContain(', ended early (signed_out)');
    });

    test('a sync that stops says why', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async () => { await expect(sync(source, async () => {})).rejects.toMatchObject({ name: 'SyncLockBusyError' }); });
      await expect(sync(source, async () => { throw new ConnectorAuthError('the key was refused'); })).rejects.toMatchObject({ code: 'connector_auth_required', message: 'the key was refused' });
      expect((await store.status(source)).lastRun?.stopped).toEqual({ reason: 'signed_out', message: 'the key was refused' });
      expect(await sync(source, async () => { throw new ConnectorRateLimitedError('slow down', Date.now() + 60_000); })).toMatchObject({ status: 'partial', stopped_on: 'usage_limit' });
      const untilItEnds: Collector['collect'] = async run => { await run.keep('so far'); await new Promise(done => run.signal.addEventListener('abort', done, { once: true })); run.signal.throwIfAborted(); };
      expect(await sync(source, untilItEnds, { deadlineAtMs: Date.now() + 500 })).toMatchObject({ status: 'partial', reason: 'timeout' });
      await store.withAccount(source, async run => { expect(run.position<string>()).toBe('so far'); });
      expect(await sync(source, async () => ({ stopped: { reason: 'run_limit', message: 'The time is over.' } }))).toMatchObject({ status: 'partial', reason: 'timeout' });
      expect(await sync(source, save(pageOf('1', 'One.', { path: '/outside.md' })))).toMatchObject({ status: 'partial', failedFiles: 1 });
      await expect(sync(source, async run => { await make().loseLock(source); await run.savePage(pageOf('1', 'One.')); })).rejects.toMatchObject({ name: 'LockStolenError' });
      expect(await pages(source)).toEqual({});
    });

    test('a page somebody wrote is never written on or deleted', async () => {
      const { store, source } = await open();
      await write(source, 'put_page', { slug: 'posts/1', content: '---\ntype: note\ntitle: Mine\n---\n\nMy own page.\n' });
      await write(source, 'put_page', { slug: 'notes/about-2', content: '---\ntype: note\ntitle: About two\ncollector_item: "2"\n---\n\nMy notes on two.\n' });
      await store.withAccount(source, async run => {
        expect(await run.savePage(pageOf('1', 'One.'))).toMatchObject({ status: 'refused', code: 'path_taken' });
        expect(await run.savePage(pageOf('2', 'Two.'))).toEqual({ status: 'saved', slug: 'posts/2' });
        expect(await run.deletePage('1', 'service_deleted')).toEqual({ status: 'absent' });
        expect((await run.deletePage('2', 'service_deleted')).status).toBe('deleted');
      });
      const left = await pages(source);
      expect(Object.keys(left).sort()).toEqual(['notes/about-2', 'posts/1']);
      expect(left['posts/1']).toContain('My own page.');
      expect(left['notes/about-2']).toContain('My notes on two.');
    });

    test('a page that was saved without its header is still the item\'s', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => {
        for (const item of ['1', '2', '3']) await run.savePage(pageOf(item, `Text ${item}.`, { part: 'all' }));
        await run.addText({ item: 'day', path: 'posts/day.md', head: pageOf('day', '').markdown, text: 'At noon.', requestId: '5f0c7a52-6a0e-4b57-9a55-0c0f2b1a7e01', private: true });
      });
      for (const [slug, text] of [['posts/1', 'Text 1.'], ['posts/2', 'Text 2.'], ['posts/day', 'At noon.']] as const)
        await write(source, 'put_page', { slug, content: slug === 'posts/2' ? `---\ntitle: Post 2\n---\n\n${text}\n` : `${text}\n\nA note of mine.\n`, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: source.id }))!.revision, allow_shrink: true });
      expect((await header(source, 'posts/1'))?.collector_item).toBeUndefined();
      await store.withAccount(source, async run => {
        expect(await run.page('1')).toContain('Text 1.');
        expect(await run.page('1')).not.toContain('A note of mine.');
        expect(await run.savePage(pageOf('1', 'Text 1, and more.', { part: 'all' }))).toMatchObject({ status: 'saved', slug: 'posts/1' });
        expect(await run.deletePage('2', 'service_deleted')).toMatchObject({ slug: 'posts/2' });
        expect(await run.deletePage('2', 'service_deleted')).toEqual({ status: 'absent' });
        expect(await run.addText({ item: 'day', path: 'posts/day.md', head: pageOf('day', '').markdown, text: 'At one.', requestId: '5f0c7a52-6a0e-4b57-9a55-0c0f2b1a7e02', private: true })).toMatchObject({ status: 'saved', slug: 'posts/day' });
      });
      const left = await pages(source);
      expect(Object.keys(left).sort()).toEqual(['posts/1', 'posts/3', 'posts/day']);
      expect(left['posts/1']).toContain('Text 1, and more.');
      expect(left['posts/1']!.split('A note of mine.')).toHaveLength(2);
      expect(left['posts/day']).toMatch(/At noon\.[^]*A note of mine\.[^]*At one\./);
      expect(await header(source, 'posts/1')).toMatchObject({ collector_item: '1', collector_part: 'all', visibility: 'private' });
    });

    test('a page that was saved without its header and then deleted comes back with its item, and its note stays', async () => {
      const { store, source } = await open();
      const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: source.id }))!.revision;
      await store.withAccount(source, async run => { for (const item of ['1', '2', '3']) await run.savePage(pageOf(item, `Text ${item}.`)); });
      for (const [item, note] of [['1', ''], ['2', '\n\nMy note.'], ['3', '\n\nMy other note.']] as const)
        await write(source, 'put_page', { slug: `posts/${item}`, content: `---\ntitle: Post ${item}\n---\n\nText ${item}.${note}\n`, expected_revision: await revision(`posts/${item}`), allow_shrink: true });
      await write(source, 'delete_page', { slug: 'posts/3', expected_revision: await revision('posts/3') });
      await store.withAccount(source, async run => { for (const [item, status] of [['1', 'deleted'], ['2', 'kept']] as const) expect(['pending', status]).toContain((await run.deletePage(item, 'read_empty')).status); });
      expect((await pages(source))['posts/2']).toContain('My note.');
      await store.withAccount(source, async run => {
        expect(await run.addText({ item: '3', path: 'posts/3.md', head: pageOf('3', '').markdown, text: 'More.', requestId: '5f0c7a52-6a0e-4b57-9a55-0c0f2b1a7e03', private: true })).toEqual({ status: 'deleted', slug: 'posts/3' });
        for (const item of ['1', '2', '3']) expect(await run.savePage(pageOf(item, 'News.'))).toMatchObject({ slug: `posts/${item}` });
        // Deleted and saved again in one run.
        await run.deletePage('1', 'read_empty');
        expect(await run.savePage(pageOf('1', 'More news.'))).toMatchObject({ slug: 'posts/1' });
      });
      const left = await pages(source);
      expect(Object.keys(left).sort()).toEqual(['posts/1', 'posts/2', 'posts/3']);
      for (const slug of ['posts/1', 'posts/3']) expect(left[slug]).toMatch(/[nN]ews\./);
      expect(['News.', 'My note.', 'Text 2.'].map(part => left['posts/2']!.split(part).length - 1)).toEqual([1, 1, 0]);
      expect(['News.', 'My other note.', 'Text 3.'].map(part => left['posts/3']!.split(part).length - 1)).toEqual([1, 1, 0]);
    });

    test('a page of his own that the owner put where he had deleted the item\'s stays his', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => { for (const item of ['1', '2', '3']) await run.savePage(pageOf(item, `Text ${item}.`)); });
      for (const slug of ['posts/1', 'posts/2']) {
        await write(source, 'delete_page', { slug, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: source.id }))!.revision });
        await write(source, 'put_page', { slug, content: '---\ntype: note\ntitle: Mine\n---\n\nMy own page.\n', expected_revision: (await engine.readPageSnapshot(slug, { sourceId: source.id, includeDeleted: true }))!.revision });
      }
      // Saved without its header, and the brain no longer has everything it said before: it can't be told whose it is.
      await write(source, 'put_page', { slug: 'posts/3', content: 'My own page.\n', expected_revision: (await engine.readPageSnapshot('posts/3', { sourceId: source.id }))!.revision, allow_shrink: true });
      await engine.executeRaw("UPDATE pages SET version_history_gap_at=now() WHERE source_id=$1 AND slug='posts/3'", [source.id]);
      await store.withAccount(source, async run => {
        expect(await run.savePage(pageOf('3', 'News.'))).toMatchObject({ status: 'refused', code: 'path_taken' });
        expect(await run.savePage(pageOf('1', 'News.'))).toMatchObject({ status: 'refused', code: 'path_taken' });
        expect(await run.page('1')).toBeNull();
        expect(await run.deletePage('2', 'service_deleted')).toEqual({ status: 'absent' });
      });
      const left = await pages(source);
      expect(Object.keys(left).sort()).toEqual(['posts/1', 'posts/2', 'posts/3']);
      for (const text of Object.values(left)) { expect(text).toContain('My own page.'); expect(text).not.toContain('News.'); }
    });

    test('a page of his own that the owner puts where he deletes the item\'s stays his while a run goes on', async () => {
      const { store, source } = await open();
      const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: source.id, includeDeleted: true }))!.revision;
      await store.withAccount(source, async run => { for (const item of ['1', '2']) await run.savePage(pageOf(item, `Text ${item}.`)); });
      for (const item of ['1', '2']) await write(source, 'put_page', { slug: `posts/${item}`, content: `Text ${item}.\n`, expected_revision: await revision(`posts/${item}`), allow_shrink: true });
      await store.withAccount(source, async run => {
        await run.savePage(pageOf('3', 'Text 3.'));
        for (const slug of ['posts/1', 'posts/2']) {
          await write(source, 'delete_page', { slug, expected_revision: await revision(slug) });
          await write(source, 'put_page', { slug, content: '---\ntype: note\ntitle: Mine\n---\n\nMy own page.\n', expected_revision: await revision(slug) });
        }
        expect(await run.savePage(pageOf('1', 'News.'))).toMatchObject({ status: 'refused', code: 'path_taken' });
        expect(await run.deletePage('2', 'service_deleted')).toEqual({ status: 'absent' });
      });
      const left = await pages(source);
      for (const slug of ['posts/1', 'posts/2']) expect(left[slug]?.trim()).toBe('My own page.');
    });

    test('a page that was saved without its header and then purged stays away', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => { for (const item of ['1', '2', '3']) await run.savePage(pageOf(item, `Text ${item}.`)); });
      const revision = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: source.id }))!.revision;
      for (const item of ['1', '2', '3']) await write(source, 'put_page', { slug: `posts/${item}`, content: `Text ${item}.\n`, expected_revision: await revision(`posts/${item}`), allow_shrink: true });
      expect((await header(source, 'posts/1'))?.collector_item).toBeUndefined();
      await write(source, 'delete_page', { slug: 'posts/3', expected_revision: await revision('posts/3') });
      await write(source, 'restore_page', { slug: 'posts/3', expected_revision: (await engine.readPageSnapshot('posts/3', { sourceId: source.id, includeDeleted: true }))!.revision });
      for (const slug of ['posts/1', 'posts/3']) await write(source, 'delete_page', { slug, purge: true, expected_revision: await revision(slug) });
      await store.withAccount(source, async run => {
        expect(await run.savePage(pageOf('1', 'News.'))).toEqual({ status: 'removed_by_owner' });
        expect(await run.savePage(pageOf('1', 'News.', { path: 'elsewhere/1.md' }))).toEqual({ status: 'removed_by_owner' });
        expect(await run.savePage(pageOf('3', 'News.'))).toEqual({ status: 'removed_by_owner' });
        expect(await run.savePage(pageOf('2', 'News.'))).toMatchObject({ slug: 'posts/2' });
      });
      expect(Object.keys(await pages(source))).toEqual(['posts/2']);
    });

    test('a page with notes whose first versions were pruned stays away after a purge', async () => {
      const { store, source } = await open();
      const now = async (slug: string) => (await engine.readPageSnapshot(slug, { sourceId: source.id }))!;
      const prune = async (slug: string, ...args: string[]) => {
        const out: string[] = [];
        const written = spyOn(process.stdout, 'write').mockImplementation(((text: string | Uint8Array) => { out.push(String(text)); return true; }) as never);
        try { await runPages(engine, ['prune-history', slug, '--source', source.id, '--keep', '1', ...args, '--json']); } finally { written.mockRestore(); }
        return JSON.parse(out.join('')) as { plan_hash: string; pruned?: { versions: number } };
      };
      await store.withAccount(source, async run => { for (const item of ['1', '2']) await run.savePage(pageOf(item, `Text ${item}.`)); });
      for (const slug of ['posts/1', 'posts/2']) {
        for (const note of ['First note.', 'Second note.', 'Third note.']) {
          const page = await now(slug);
          await write(source, 'put_page', { slug, content: `${serializePageToMarkdown(page.page, page.tags)}\n${note}\n`, expected_revision: page.revision });
        }
        expect((await header(source, slug))?.collector_item).toBe(slug.slice(-1));
        const { plan_hash } = await prune(slug);
        expect((await prune(slug, '--yes', '--expect', plan_hash)).pruned!.versions).toBeGreaterThan(0);
      }
      await write(source, 'delete_page', { slug: 'posts/1', purge: true, expected_revision: (await now('posts/1')).revision });
      await store.withAccount(source, async run => {
        expect(await run.savePage(pageOf('1', 'News.'))).toEqual({ status: 'removed_by_owner' });
        expect(await run.savePage(pageOf('1', 'News.', { path: 'elsewhere/1.md' }))).toEqual({ status: 'removed_by_owner' });
      });
      expect(Object.keys(await pages(source))).toEqual(['posts/2']);
    });

    test('a page whose path has capitals is deleted too', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.', { path: 'posts/CGENERAL01/One.md' })); });
      expect(Object.keys(await pages(source))).toEqual(['posts/cgeneral01/one']);
      await store.withAccount(source, async run => { expect((await run.deletePage('1', 'service_deleted')).status).toMatch(/deleted|pending/); });
      expect(await pages(source)).toEqual({});
    });

    test('a page the owner made private stays private when its item changes', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.', { private: false })); });
      expect((await header(source, 'posts/1'))!.visibility).toBeUndefined();
      const { page, revision } = (await engine.readPageSnapshot('posts/1', { sourceId: source.id }))!;
      await write(source, 'put_page', { slug: 'posts/1', expected_revision: revision, content: `---\n${Object.entries({ type: 'note', title: page.title, ...page.frontmatter, visibility: 'private' }).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join('')}---\n\n${page.compiled_truth}\n` });
      await store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', 'One, edited.', { private: false }))).status).toBe('saved'); });
      expect((await header(source, 'posts/1'))!.visibility).toBe('private');
      expect((await pages(source))['posts/1']).toContain('One, edited.');
    });

    /** A page to add to: what it has now, and each later run's update at its end, as a collector without the older text does it. */
    const noted = async (made: string, edit: (text: string) => string) => {
      const { store, source } = await open();
      const times = (text: string, part: string) => text.split(part).length - 1;
      const change = async (to: (text: string) => string, title?: string) => {
        const { page, revision } = (await engine.readPageSnapshot('posts/1', { sourceId: source.id }))!;
        await write(source, 'put_page', { slug: 'posts/1', expected_revision: revision, content: `---\n${Object.entries({ type: 'note', ...page.frontmatter, title: title ?? page.title }).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')}\n---\n\n${to(page.compiled_truth!)}\n` });
      };
      const save = (to: (page: string) => string) => store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', '', { markdown: to((await run.page('1'))!) }))).status).toMatch(/saved|unchanged|pending/); });
      await store.withAccount(source, async run => { await run.savePage(pageOf('1', made)); });
      await change(edit);
      return { store, source, times, change, save, update: (n: number) => save(page => `${page.trimEnd()}\n\nUpdate ${n}.\n`), text: async () => (await pages(source))['posts/1']! };
    };

    test('a note the owner wrote is there once, however often its page is read, added to and saved', async () => {
      const { store, source, times, change, update, text } = await noted('First line.\n\nSecond line.', text => text.replace('First line.', 'First line.\n\nMy own remark.\n\nIt has two parts.'));
      await store.withAccount(source, async run => {
        const given = (await run.page('1'))!;
        expect(given).toContain('First line.\n\nSecond line.');
        expect(given).not.toContain('remark');
      });
      for (const n of [1, 2, 3]) {
        await update(n);
        await store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', '', { markdown: (await run.page('1'))! }))).status).toBe('unchanged'); });
      }
      await change(text => text.replace('Second line.', 'Second line.\n\nAnother remark.'), 'My own title');
      for (const n of [4, 5]) await update(n);
      for (const part of ['First line.', 'Second line.', 'My own remark.', 'It has two parts.', 'Another remark.', 'My own title', 'Update 1.', 'Update 5.', '## Notes added to this page']) expect([part, times(await text(), part)]).toEqual([part, 1]);
      await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'All new.')); });
      for (const [part, n] of [['All new.', 1], ['First line.', 0], ['My own remark.', 1], ['Another remark.', 1], ['My own title', 1]] as const) expect([part, times(await text(), part)]).toEqual([part, n]);
    });

    test('a table of facts on the page is there once, with its rows', async () => {
      const { times, change, update, text } = await noted('## Facts\n\nIt rained.', text => upsertFactRow(text, { claim: 'Alice likes tea.', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'a note' }).body);
      for (const n of [1, 2]) await update(n);
      await change(text => upsertFactRow(text, { claim: 'Charlie likes milk.', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', source: 'a note' }).body);
      for (const n of [3, 4]) await update(n);
      for (const part of ['It rained.', 'Alice likes tea.', 'Charlie likes milk.', 'gbrain:facts:begin', 'Update 1.', 'Update 4.']) expect([part, times(await text(), part)]).toEqual([part, 1]);
      expect((await text()).startsWith('## Facts\n\nIt rained.')).toBe(true);
    });

    test("the service's text stays word for word when the owner wrote the same words", async () => {
      const made = '## Status\n\nOpen\n\n```\nlog\n```\n\nFirst comment.';
      for (const edit of [(text: string) => `${text}\n\nOpen\n\n\`\`\`\nmine\n\`\`\``, (text: string) => `My check: still\nOpen\n\n\`\`\`\nmine\n\`\`\`\n\n${text}`]) {
        const { store, source, times, update, text } = await noted(made, edit);
        for (const n of [1, 2]) await update(n);
        const service = async () => (await text()).split('## Notes added to this page')[0]!.trim();
        expect(await service()).toBe(`${made}\n\nUpdate 1.\n\nUpdate 2.`);
        expect([times(await text(), 'mine'), times(await text(), 'log')]).toEqual([1, 1]);
        for (const _ of [1, 2]) await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'Alice:\n\nOpen\n\nCharlie:\n\nDone.')); });
        expect(await service()).toBe('Alice:\n\nOpen\n\nCharlie:\n\nDone.');
        expect(times(await text(), 'mine')).toBe(1);
      }
    });

    test("gbrain's marks in the service's text are words of it", async () => {
      const { times, update, text } = await noted('It starts with `<!--- gbrain:facts:begin -->`.\n\n```\n<!--- gbrain:own-text:begin -->\nquoted\n<!--- gbrain:own-text:end -->\n```\n\nLast words.', text => `${text}\n\nMy remark.`);
      for (const n of [1, 2]) await update(n);
      const now = await text();
      expect(['It starts with', 'facts', 'quoted', 'Last words.', 'Update 1.', 'Update 2.', 'My remark.'].map(part => times(now, part))).toEqual([1, 1, 1, 1, 1, 1, 1]);
      for (const [n, header] of ['---\n---\n', '---\ntype: note\ntitle: T\r\n---\r\n', '---\ntype: note\ntitle: T\n---  \n'].entries()) {
        const { store, source } = await open();
        const markdown = `${header}\nFirst.\n\n<!--- gbrain:facts:begin -->\n\nLast words.\n`;
        await store.withAccount(source, async run => {
          await run.savePage(pageOf(`h${n}`, '', { markdown }));
          expect(await run.page(`h${n}`)).toContain('Last words.');
        });
      }
    });

    test('other line ends, and a note deleted or a dated entry added meanwhile, double nothing and bring nothing back', async () => {
      const { source, times, change, save, update, text } = await noted('First line.', text => `${text}\n\nMy note, first half.  \nAnd its second half.`);
      for (const _ of [1, 2, 3]) await save(page => page.replace(/^(---[^]*?\n---\n)([^]*)$/, (_all, header, body) => header + body.trimEnd().replaceAll('\n', '\r\n')));
      for (const _ of [1, 2, 3]) await save(page => page.replace(/[ \t]+$/gm, ''));
      for (const part of ['First line.', 'My note, first half.', 'And its second half.']) expect([part, times(await text(), part)]).toEqual([part, 1]);
      await change(text => splitOwnText(text).rest.trimEnd());
      await change(text => `${text}\n\n<!-- timeline -->\n\n- **2026-06-14** | Called Alice.`);
      for (const n of [1, 2]) await update(n);
      expect(times(await text(), 'My note')).toBe(0);
      const { page } = (await engine.readPageSnapshot('posts/1', { sourceId: source.id }))!;
      expect(times(`${page.compiled_truth}\n${page.timeline}`, 'Called Alice.')).toBe(1);
      for (const part of ['First line.', 'Update 1.', 'Update 2.']) expect([part, times(await text(), part)]).toEqual([part, 1]);
    });

    test('only the owner reads a source that is his alone, from its first page on', async () => {
      const store = new BrainCollectorStore(engine, options);
      const read = async (source: CollectorSource, remote: boolean) =>
        (await dispatchToolCall(engine, 'get_page', { slug: 'posts/1', source_id: source.id }, { remote, sourceId: source.id })).content.map(part => part.text).join('');
      for (const ownerOnly of [true, false]) {
        const source = await store.openSource({ account: { service: 'front', id: `team-${++accounts}` }, ownerOnly });
        await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'The harbour ledger.', { private: false })); });
        expect(await read(source, false)).toContain('harbour ledger');
        expect((await read(source, true)).includes('harbour ledger')).toBe(!ownerOnly);
      }
    });

    test('a header that cannot name its item is refused', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => {
        for (const markdown of ['No header.', '---\ntype: note\n\nNo end.', '---\ntype: note\ncollector_item: "9"\n---\n\nAnother item.', '---\ntype: note\ningested_via: capture-cli\n---\n\nFrom somewhere else.'])
          expect(await run.savePage({ item: '1', path: 'posts/1.md', markdown, private: true })).toMatchObject({ status: 'refused', code: 'invalid_page' });
        expect((await run.savePage(pageOf('odd: "1" #\u2028', 'Odd.', { path: 'posts/odd.md' }))).status).toBe('saved');
        expect((await run.savePage(pageOf('odd: "1" #\u2028', 'Odd.', { path: 'posts/odd.md' }))).status).toBe('unchanged');
      });
      expect(Object.keys(await pages(source))).toEqual(['posts/odd']);
    });

    test('calls sent at once are saved one after the other', async () => {
      const { store, source } = await open();
      const result = await store.withAccount(source, async run => {
        const saved = await Promise.all([...Array(5).keys()].map(n => run.savePage(pageOf(String(n), `Number ${n}.`))));
        expect(saved.map(({ status }) => status)).toEqual(Array(5).fill('saved'));
        void run.savePage(pageOf('last', 'Not waited for.'));
      });
      expect(result.saved).toBe(6);
      expect(Object.keys(await pages(source))).toHaveLength(6);
    });

    test('a page of more than a megabyte is read whole and added to', async () => {
      const { store, source } = await open();
      const long = Array.from({ length: 45_000 }, (_, n) => `Line ${n} of a very long day.`).join('\n');
      const result = await store.withAccount(source, async run => {
        expect((await run.savePage(pageOf('1', long))).status).toMatch(/saved|pending/);
        const before = (await run.page('1'))!;
        expect(before).toContain(long);
        expect((await run.savePage(pageOf('1', '', { markdown: `${before.trimEnd()}\n\nThe evening.\n` }))).status).toMatch(/saved|pending/);
        expect(await run.page('1')).toContain('The evening.');
      });
      expect(result).toMatchObject({ saved: 2, refused: 0, stopped: null });
    }, 60_000);

    const day = (n: number, text: string, more: Partial<CollectorAddition> = {}): CollectorAddition =>
      ({ item: 'chat/day', path: 'chat/day.md', part: 'chat', private: true, head: '---\ntype: note\ntitle: A chat\n---\n\nA chat.\n\n', text, requestId: `00000000-0000-4000-9000-${String(++additions * 100 + n).padStart(12, '0')}`, ...more });
    const times = (text: string, part: string) => text.split(part).length - 1;

    test('a day page keeps what is added, what the owner wrote, and whose text it is', async () => {
      const { store, source } = await open();
      const first = await store.withAccount(source, async run => {
        expect(await run.addText(day(1, 'Good morning.\n'))).toEqual({ status: 'saved', slug: 'chat/day' });
      });
      expect(first).toMatchObject({ saved: 1, unchanged: 0, stopped: null });
      const origin = async () => (await engine.executeRaw<{ trust: unknown }>('SELECT write_origin->>\'trust\' AS trust FROM pages WHERE source_id=$1 AND slug=$2', [source.id, 'chat/day']))[0]!.trust;
      const trust = await origin();
      const { page, revision } = (await engine.readPageSnapshot('chat/day', { sourceId: source.id }))!;
      await write(source, 'put_page', { slug: 'chat/day', expected_revision: revision, content: `---\n${Object.entries({ type: 'note', title: page.title, ...page.frontmatter }).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')}\n---\n\n${page.compiled_truth}\n\nMy own note.\n` });
      const again = day(2, 'Good evening.\n');
      const second = await store.withAccount(source, async run => {
        expect((await run.addText(again)).status).toBe('saved');
        expect((await run.addText(again)).status).toBe('unchanged');
      });
      expect(second).toMatchObject({ saved: 1, unchanged: 1 });
      const text = (await pages(source))['chat/day']!;
      for (const part of ['A chat.', 'Good morning.', 'My own note.', 'Good evening.']) expect(times(text, part)).toBe(1);
      expect(text.indexOf('My own note.')).toBeLessThan(text.indexOf('Good evening.'));
      expect(await header(source, 'chat/day')).toMatchObject({ collector_item: 'chat/day', collector_part: 'chat', visibility: 'private' });
      expect(await origin()).toEqual(trust);
    });

    test('a chat that became private closes its page before more is added', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => { await run.addText(day(1, 'Open.\n', { private: false })); });
      expect((await header(source, 'chat/day'))!.visibility).toBeUndefined();
      await store.withAccount(source, async run => { expect((await run.addText(day(2, 'Closed.\n'))).status).toBe('saved'); });
      expect((await header(source, 'chat/day'))!.visibility).toBe('private');
      const text = (await pages(source))['chat/day']!;
      for (const part of ['Open.', 'Closed.']) expect(times(text, part)).toBe(1);
    });

    test('closing a page keeps everything that was added and what the owner wrote', async () => {
      const { store, source } = await open();
      const open_ = { private: false };
      await store.withAccount(source, async run => { for (const n of [1, 2]) await run.addText(day(n, `Message ${n}.\n`, open_)); });
      const { page, revision } = (await engine.readPageSnapshot('chat/day', { sourceId: source.id }))!;
      await write(source, 'put_page', { slug: 'chat/day', expected_revision: revision, content: `---\n${Object.entries({ type: 'note', title: page.title, ...page.frontmatter }).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')}\n---\n\n${page.compiled_truth!.replace('Message 1.', 'Message 1.\n\nMy own note.')}\n` });
      await store.withAccount(source, async run => { expect((await run.addText(day(3, 'Message 3.\n'))).status).toBe('saved'); });
      await store.withAccount(source, async run => { expect((await run.addText(day(4, 'See `<!--- gbrain:own-text:begin -->` there.\n'))).status).toBe('saved'); });
      await store.withAccount(source, async run => { await run.savePage({ ...pageOf('chat/day', '', { markdown: (await run.page('chat/day'))!, private: true, part: 'chat' }) }); });
      expect((await header(source, 'chat/day'))!.visibility).toBe('private');
      const text = (await pages(source))['chat/day']!;
      for (const part of ['A chat.', 'Message 1.', 'Message 2.', 'Message 3.', 'own-text', ' there.', 'My own note.']) expect([part, times(text.replace(/<!--- gbrain:own-text:(begin|end) -->/g, ''), part)]).toEqual([part, 1]);
    });

    test('a deleted day page is left as it is, so that restoring it brings everything back, and one removed for good stays away', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => { await run.addText(day(1, 'Good morning.\n')); });
      const before = (await pages(source))['chat/day']!;
      const { revision } = (await engine.readPageSnapshot('chat/day', { sourceId: source.id }))!;
      await write(source, 'delete_page', { slug: 'chat/day', expected_revision: revision });
      const evening = day(2, 'Good evening.\n');
      const result = await store.withAccount(source, async run => {
        expect(await run.addText(evening)).toEqual({ status: 'deleted', slug: 'chat/day' });
        expect(await run.outcome(evening.requestId)).toBe('none');
      });
      expect(result).toMatchObject({ saved: 0, refused: 0, aside: 0, stopped: null });
      expect(await pages(source)).toEqual({});
      await write(source, 'restore_page', { slug: 'chat/day', expected_revision: (await engine.readPageSnapshot('chat/day', { sourceId: source.id, includeDeleted: true }))!.revision });
      expect((await pages(source))['chat/day']).toBe(before);
      await store.withAccount(source, async run => { expect((await run.addText(evening)).status).toBe('saved'); });
      await make().removeForGood(source, 'chat/day', 'chat/day');
      await store.withAccount(source, async run => { expect(await run.addText(day(3, 'Good night.\n'))).toEqual({ status: 'removed_by_owner' }); });
      expect(await pages(source)).toEqual({});
    });

    test('text the brain turns down is refused under its ID, isn\'t set aside, and the run goes on', async () => {
      const { store, source } = await open();
      const bad = day(1, '<!-- timeline -->\n');
      const result = await store.withAccount(source, async run => {
        expect((await run.addText(bad)).status).toBe('refused');
        expect(await run.outcome(bad.requestId)).toMatch(/none|ended/);
        expect(run.aside()).toEqual([]);
        expect((await run.addText(day(2, 'Fine.\n'))).status).toBe('saved');
        await expect(run.addText(day(3, 'x', { requestId: 'not-one' }))).rejects.toThrow('UUID');
      });
      expect(result).toMatchObject({ refused: 1, aside: 0, stopped: null });
      expect((await pages(source))['chat/day']).toContain('Fine.');
    });

    test('a removed source leaves nothing of what was set aside', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => { await run.setAside({ item: 'x' }, new Error('unreadable')); });
      const kept = () => engine.executeRaw('SELECT op FROM op_checkpoints WHERE op=$1 AND completed_keys->0->>\'source_id\'=$2', [COLLECTOR_STATE_OP, source.id]);
      expect(await kept()).toHaveLength(1);
      await removeSource(engine, { id: source.id, confirmDestructive: true, remote: false });
      expect(await kept()).toEqual([]);
    });

    if (!managed) test('a run that loses its account right before a write leaves the page as the next run made it', async () => {
      const { store, source } = await open();
      await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); });
      const before = await pages(source);
      for (const late of [(run: CollectorRun) => run.savePage(pageOf('1', 'Older.')), (run: CollectorRun) => run.savePage(pageOf('2', 'Two.')), (run: CollectorRun) => run.deletePage('1', 'service_deleted')]) {
        const transaction = engine.transaction;
        try {
          const result = await store.withAccount(source, async run => {
            engine.transaction = (async (...args: Parameters<typeof transaction>) => { engine.transaction = transaction; await make().loseLock(source); return transaction.apply(engine, args); }) as typeof transaction;
            await late(run);
          });
          expect(result.stopped?.reason).toBe('lock_lost');
        } finally { engine.transaction = transaction; }
        expect(await pages(source)).toEqual(before);
      }
    });

    if (managed) {
      test('a page the journal turns down is set aside, and the position goes on', async () => {
        const { store, source } = await open();
        installFaultHook(async point => { if (point === 'consumer:preparing') throw new OperationError('page_too_large', 'This page is too large.'); });
        try {
          const result = await store.withAccount(source, async run => {
            expect(await run.savePage(pageOf('1', 'One.'))).toMatchObject({ status: 'refused', code: 'page_too_large' });
            installFaultHook(undefined);
            expect((await run.savePage(pageOf('2', 'Two.'))).status).toBe('saved');
            await run.keep(2);
          });
          expect(result).toMatchObject({ saved: 1, pending: 0, refused: 1, aside: 1, stopped: null });
        } finally { installFaultHook(undefined); }
        await store.withAccount(source, async run => {
          expect(run.position<number>()).toBe(2);
          expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('saved');
        });
        expect((await store.status(source)).lastRun).toMatchObject({ saved: 1, aside: 0 });
        expect(Object.keys(await pages(source)).sort()).toEqual(['posts/1', 'posts/2']);
      });

      test('a page that failed after it was accepted is set aside, and the next run reads that stretch again', async () => {
        const { store, source } = await open();
        const gate = Promise.withResolvers<void>();
        const before = connectorWaitBudget.ms;
        connectorWaitBudget.ms = 1_500;
        installFaultHook(async point => { if (point === 'consumer:preparing') await gate.promise; });
        try {
          const result = await store.withAccount(source, async run => {
            expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('pending');
            await engine.executeRaw("UPDATE persistence_requests SET state='failed', error_code='internal_error', error_message='synthetic' WHERE source_id=$1 AND NOT (state = ANY(ARRAY['committed','failed']))", [source.id]);
            installFaultHook(undefined);
            gate.resolve();
            await run.keep(1);
          });
          expect(result).toMatchObject({ saved: 0, pending: 0, refused: 1, aside: 1, stopped: null });
        } finally { installFaultHook(undefined); gate.resolve(); connectorWaitBudget.ms = before; }
        await store.withAccount(source, async run => {
          expect(run.position()).toBeNull();
          expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('saved');
          await run.keep(1);
        });
        await store.withAccount(source, async run => { expect(run.position<number>()).toBe(1); });
        expect((await store.status(source)).lastRun).toMatchObject({ aside: 0 });
        expect(Object.keys(await pages(source))).toEqual(['posts/1']);
      });

      const held = async (work: (release: () => void) => Promise<void>, ms = 1_500) => {
        const gate = Promise.withResolvers<void>();
        const before = connectorWaitBudget.ms;
        connectorWaitBudget.ms = ms;
        installFaultHook(async point => { if (point === 'consumer:preparing') await gate.promise; });
        const release = () => { installFaultHook(undefined); gate.resolve(); };
        try { await work(release); } finally { release(); connectorWaitBudget.ms = before; }
      };
      const fail = (source: CollectorSource) => engine.executeRaw("UPDATE persistence_requests SET state='failed', error_code='internal_error', error_message='synthetic' WHERE source_id=$1 AND NOT (state = ANY(ARRAY['committed','failed']))", [source.id]);
      const due = (source: CollectorSource) => engine.executeRaw("UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys, '{0,aside,0,tryAgainAt}', '0') WHERE op=$1 AND completed_keys->0->>'source_id'=$2", [COLLECTOR_STATE_OP, source.id]);

      test('text still on its way ends the run before a position passes it, and the next run adds it once', async () => {
        const { store, source } = await open();
        await store.withAccount(source, async run => { await run.addText(day(1, 'Good morning.\n')); await run.keep(1); });
        const late = day(2, 'Good evening.\n');
        await held(async release => {
          const short = (await import('../src/core/persistence/connector-sync.ts')).connectorWaitBudget;
          short.ms = 200;
          const result = await store.withAccount(source, async run => { await run.addText(late); await run.keep(2); });
          expect(result.stopped?.reason).toBe('run_limit');
          release();
        });
        await store.withAccount(source, async run => {
          expect(run.position<number>()).toBe(1);
          expect((await run.addText(late)).status).toMatch(/saved|unchanged/);
        });
        expect(times((await pages(source))['chat/day']!, 'Good evening.')).toBe(1);
      }, 60_000);

      test('private text never goes on a page whose closing was accepted and then failed', async () => {
        const { store, source } = await open();
        await store.withAccount(source, async run => { await run.addText(day(1, 'Open.\n', { private: false })); });
        const secret = day(2, 'Closed.\n');
        await held(async release => {
          const running = store.withAccount(source, async run => { expect((await run.addText(secret)).status).toBe('refused'); });
          await Bun.sleep(5_500);
          await fail(source);
          release();
          expect(await running).toMatchObject({ saved: 0, refused: 1, stopped: null });
        }, 15_000);
        expect((await pages(source))['chat/day']).not.toContain('Closed.');
        await store.withAccount(source, async run => { expect((await run.addText(secret)).status).toBe('saved'); });
        expect((await header(source, 'chat/day'))!.visibility).toBe('private');
        expect(times((await pages(source))['chat/day']!, 'Closed.')).toBe(1);
      }, 60_000);

      test('an item tried again stays set aside until it is in the brain', async () => {
        for (const again of ['savePage', 'deletePage'] as const) {
          const { store, source } = await open();
          const first = pageOf('1', 'One.');
          await store.withAccount(source, async run => {
            if (again === 'deletePage') await run.savePage(first);
            await run.setAside({ item: '1' }, new Error('unreadable'));
            await run.keep(1);
          });
          await due(source);
          await held(async release => {
            const result = await store.withAccount(source, async run => {
              expect(run.aside().map(({ item }) => item)).toEqual(['1']);
              expect((again === 'savePage' ? await run.savePage(first) : await run.deletePage('1', 'service_deleted')).status).toBe('pending');
              expect(run.aside()).toEqual([]);
            });
            expect(result).toMatchObject({ pending: 1, aside: 1 });
            await fail(source);
            release();
          });
          await store.withAccount(source, async run => {
            expect(run.position<number>()).toBe(1);
            expect(run.aside().map(({ item }) => item)).toEqual(['1']);
            expect((again === 'savePage' ? await run.savePage(first) : await run.deletePage('1', 'service_deleted')).status).toBe(again === 'savePage' ? 'saved' : 'deleted');
          });
          expect((await store.status(source)).lastRun).toMatchObject({ aside: 0 });
          expect(Object.keys(await pages(source))).toEqual(again === 'savePage' ? ['posts/1'] : []);
        }
      });

      test('a page still on its way is not written over by another item at the same path', async () => {
        const { store, source } = await open();
        await held(async release => {
          await store.withAccount(source, async run => {
            expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('pending');
            setTimeout(release, 200);
            expect(await run.savePage(pageOf('2', 'Two.', { path: 'posts/1.md' }))).toMatchObject({ status: 'refused', code: 'path_taken' });
          });
        }, 15_000);
        expect((await pages(source))['posts/1']).toContain('One.');
      });

      test('what came last about an item decides whether it stays set aside', async () => {
        const { store, source } = await open();
        await held(async release => {
          const result = await store.withAccount(source, async run => {
            for (const item of ['1', '2']) expect((await run.savePage(pageOf(item, 'First.'))).status).toMatch(/saved|pending/);
            setTimeout(release, 200);
            expect((await run.savePage(pageOf('1', 'Second.', { markdown: 'No header.' }))).status).toBe('refused');
            await run.setAside({ item: '2' }, new Error('unreadable'));
            await run.keep(2);
          });
          expect(result).toMatchObject({ saved: 2, pending: 0, aside: 2, stopped: null });
        }, 15_000);
        await due(source);
        await store.withAccount(source, async run => {
          expect(run.position<number>()).toBe(2);
          expect(run.aside().map(({ item }) => item)).toEqual(['1']);
        });
        expect(Object.keys(await pages(source)).sort()).toEqual(['posts/1', 'posts/2']);
      }, 30_000);

      test('a page that a broken-off run still had on its way is not written over by another item', async () => {
        const { store, source } = await open();
        await held(async release => {
          await store.withAccount(source, async run => { await run.savePage(pageOf('1', 'One.')); await make().loseLock(source); });
          const readPageSnapshot = engine.readPageSnapshot;
          try {
            await store.withAccount(source, async run => {
              engine.readPageSnapshot = (async (...args: Parameters<typeof readPageSnapshot>) => {
                engine.readPageSnapshot = readPageSnapshot;
                release();
                while (!(await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE source_id=$1 AND state='committed'", [source.id])).length) await Bun.sleep(20);
                return readPageSnapshot.apply(engine, args);
              }) as typeof readPageSnapshot;
              expect(await run.savePage(pageOf('2', 'Two.', { path: 'posts/1.md' }))).toMatchObject({ status: 'refused', code: 'page_identity_changed' });
            });
          } finally { engine.readPageSnapshot = readPageSnapshot; }
        });
        expect((await pages(source))['posts/1']).toContain('One.');
      }, 30_000);

      test('a position waits for the pages accepted before it', async () => {
        const { store, source } = await open();
        await store.withAccount(source, async run => { await run.keep(1); });
        const gate = Promise.withResolvers<void>();
        const before = connectorWaitBudget.ms;
        connectorWaitBudget.ms = 1_500;
        installFaultHook(async point => { if (point === 'consumer:preparing') await gate.promise; });
        try {
          const result = await store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('pending'); await run.keep(2); });
          expect(result).toMatchObject({ saved: 0, pending: 1 });
          expect(await pages(source)).toEqual({});
          const seen: unknown[] = [];
          await store.withAccount(source, async run => { seen.push(run.position()); });
          expect(seen).toEqual([1]);
        } finally { installFaultHook(undefined); gate.resolve(); connectorWaitBudget.ms = before; }
        await store.withAccount(source, async run => { expect((await run.savePage(pageOf('1', 'One.'))).status).toBe('unchanged'); await run.keep(2); });
        await store.withAccount(source, async run => { expect(run.position<number>()).toBe(2); });
        expect(Object.keys(await pages(source))).toEqual(['posts/1']);
      });
    }
  });
}
