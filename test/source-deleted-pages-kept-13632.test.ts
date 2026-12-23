/**
 * #13632: an item deleted at its source (a GitHub issue, a Slack day, an iMessage day, a meeting, a transcript part) took
 * the owner's take and timeline entry on its page with it: at once on a brain without managed persistence, after 72 hours
 * on a managed one. The page is hidden at once either way, the retention purge now keeps it while it holds something the
 * owner added, and only the owner erases it. PGLite always; Postgres too when DATABASE_URL is allowed.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { deleteConnectorPage, type ConnectorPublishCtx } from '../src/core/connectors/api-source.ts';
import { checkKeptDeletedPages } from '../src/commands/doctor/checks/purge-parks.ts';
import { runPages } from '../src/commands/pages.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { operationsByName } from '../src/core/operations.ts';
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { countKeptPages, listKeptPages, SOURCE_DELETE_TOMBSTONE_OP } from '../src/core/persistence/source-delete-hold.ts';
import { contact, createConnectorFixture, githubConfig, githubFetch, googleConfig, json, options, withGoogleAccount } from './helpers/connector-fixture.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';
import { makeContext } from '../src/cli/main.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';

const { home, engines, env, source, setup, teardown } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown);

const slug = 'gh/acme-example/app/1';
type Row = { live: number; hidden: number; takes: number; timeline: number };
const ctx = (engine: BrainEngine, sourceId: string, remote = false): any => ({ engine, sourceId, config: { engine: engine.kind }, remote, dryRun: false,
  logger: { info() {}, warn() {}, error() {} }, ...(remote ? { auth: { clientId: 'agent-example', scopes: ['read', 'write'], sourceId } } : {}) });
const op = (engine: BrainEngine, sourceId: string, name: string, params: Record<string, unknown>, remote = false): Promise<any> =>
  operationsByName[name].handler(ctx(engine, sourceId, remote), params) as Promise<any>;
const revision = async (engine: BrainEngine, sourceId: string, page = slug) => (await engine.readPageSnapshot(page, { sourceId, includeDeleted: true }))!.revision;
const managed = (engine: BrainEngine, on: boolean) => engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [on]);

async function stored(engine: BrainEngine, sourceId: string, page = slug): Promise<Row> {
  const [row] = await engine.executeRaw<Row>(`SELECT count(*) FILTER (WHERE p.deleted_at IS NULL)::int AS live, count(*) FILTER (WHERE p.deleted_at IS NOT NULL)::int AS hidden,
    (SELECT count(*)::int FROM takes t JOIN pages tp ON tp.id=t.page_id WHERE tp.source_id=$1 AND tp.slug=$2 AND t.active) AS takes,
    (SELECT count(*)::int FROM timeline_entries e JOIN pages ep ON ep.id=e.page_id WHERE ep.source_id=$1 AND ep.slug=$2) AS timeline
    FROM pages p WHERE p.source_id=$1 AND p.slug=$2`, [sourceId, page]);
  return row!;
}
const KEPT: Row = { live: 0, hidden: 1, takes: 1, timeline: 1 };
const LIVE: Row = { live: 1, hidden: 0, takes: 1, timeline: 1 };
const GONE: Row = { live: 0, hidden: 0, takes: 0, timeline: 0 };

async function addTake(engine: BrainEngine, sourceId: string, page = slug): Promise<void> {
  await op(engine, sourceId, 'takes_add', { slug: page, claim: 'Synthetic owner claim about this item', kind: 'take', holder: 'world', weight: 0.5 });
}
async function addEntry(engine: BrainEngine, sourceId: string, page = slug): Promise<void> {
  await op(engine, sourceId, 'add_timeline_entry', { slug: page, date: '2026-01-05', summary: 'Synthetic owner entry' });
}
/** Unrelated live pages, so the purge's bulk breaker (over half of the store) stays out of it. */
async function filler(engine: BrainEngine, sourceId: string, wasManaged: boolean): Promise<void> {
  await managed(engine, false);
  for (let i = 0; i < 6; i++) await importFromContent(engine, `notes/filler-${i}`, `---\ntitle: Filler ${i}\n---\nfiller ${i}\n`, { sourceId, noEmbed: true });
  await managed(engine, wasManaged);
}
/** Moves a tombstone and its record 73 hours back, as if that much time had passed. */
async function age(engine: BrainEngine, sourceId: string, wasManaged: boolean, page = slug): Promise<void> {
  await managed(engine, false);
  await engine.executeRaw(`UPDATE pages SET deleted_at=deleted_at-interval '73 hours' WHERE source_id=$1 AND slug=$2 AND deleted_at IS NOT NULL`, [sourceId, page]);
  await engine.executeRaw(`UPDATE op_checkpoints o SET completed_keys=jsonb_set(o.completed_keys,'{0,deleted_at}',to_jsonb(p.deleted_at)), updated_at=now()-interval '30 days'
    FROM pages p WHERE o.op=$1 AND o.fingerprint=p.id::text AND p.source_id=$2 AND p.slug=$3`, [SOURCE_DELETE_TOMBSTONE_OP, sourceId, page]);
  await managed(engine, wasManaged);
}
async function github(engine: BrainEngine, isManaged: boolean) {
  const f = await source(engine, githubConfig);
  await managed(engine, isManaged);
  const cfg = parseGitHubSourceConfig(githubConfig, f.dir);
  const sync = (extra: Record<string, unknown> = {}, deleted = false) => runGitHubSync(engine, f.id, cfg, { ...options, ...extra } as never, githubFetch({ deleted }));
  await sync();
  await filler(engine, f.id, isManaged);
  return { ...f, sync, deleteItem: () => sync({ githubItem: { repo: 'acme-example/app', number: 1, kind: 'issue', deleted: true } }) };
}
const each = async (run: (engine: BrainEngine, isManaged: boolean) => Promise<void>) => withEnv(env, async () => {
  for (const engine of engines) for (const isManaged of [true, false]) {
    try { await run(engine, isManaged); } catch (error) { throw new Error(`${engine.kind} ${isManaged ? 'managed' : 'classic'}: ${(error as Error).message}`, { cause: error }); }
    finally { await managed(engine, true); }
  }
});

describe('a GitHub item deleted at the source', () => {
  test('keeps the take and the entry past 72 hours, and restore brings page, take and entry back', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await addTake(engine, f.id); await addEntry(engine, f.id);
    await f.deleteItem();
    expect(await stored(engine, f.id)).toEqual(KEPT);
    await age(engine, f.id, isManaged);
    await purgeStaleCheckpoints(engine);
    const purge = await purgeDeletedPagesForCycle(engine, 72);
    expect({ slugs: purge.slugs, failed: purge.failed, bulk: purge.bulk_purge_aborted }).toEqual({ slugs: [], failed: 0, bulk: undefined });
    expect(await stored(engine, f.id)).toEqual(KEPT);
    const refused = await op(engine, f.id, 'restore_page', { slug, expected_revision: await revision(engine, f.id) }).catch(error => error);
    expect(refused.message).toContain('is no longer in the checkout');
    expect(refused.fix.argv).toEqual(['gbrain', 'restore', slug, '--source-id', f.id, '--detach', '--expected-revision', await revision(engine, f.id)]);
    await op(engine, f.id, 'restore_page', refused.fix.mcp.arguments);
    expect(await stored(engine, f.id)).toEqual(LIVE);
    await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, () => f.sync({ full: true }, true));
    expect(await stored(engine, f.id)).toEqual(LIVE);
    expect(await countKeptPages(engine, 0)).toBe(0);
  }), 240_000);

  test('hides the page at once from every reader, and keeps it hidden after 72 hours', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await addTake(engine, f.id); await addEntry(engine, f.id);
    const reads = async (remote: boolean) => {
      const count = async (name: string, params: Record<string, unknown>) => JSON.stringify(await op(engine, f.id, name, params, remote).catch(error => String(error.code)));
      return { search: (await count('search', { query: 'synthetic issue body' })).includes(slug), list: (await count('list_pages', { limit: 100 })).includes(slug),
        get: (await count('get_page', { slug })).includes('useful synthetic issue'), timeline: (await count('get_timeline', { slug })).includes('owner entry'),
        takes: (await count('takes_list', { page_slug: slug })).includes('owner claim'), takesSearch: (await count('takes_search', { query: 'Synthetic owner claim' })).includes('owner claim') };
    };
    const HIDDEN = { search: false, list: false, get: false, timeline: false, takes: false, takesSearch: false };
    expect(await reads(false)).toEqual({ search: true, list: true, get: true, timeline: true, takes: true, takesSearch: true });
    const before = (await engine.getStats()).page_count;
    await f.deleteItem();
    for (const step of ['at once', 'after the purge']) {
      if (step !== 'at once') { await age(engine, f.id, isManaged); await purgeDeletedPagesForCycle(engine, 72); }
      expect(await reads(false)).toEqual(HIDDEN);
      expect(await reads(true)).toEqual(HIDDEN);
      expect((await engine.getStats()).page_count).toBe(before - 1);
      expect((await engine.listAllPageRefs()).some(ref => ref.source_id === f.id && ref.slug === slug)).toBe(false);
    }
    expect(await stored(engine, f.id)).toEqual(KEPT);
  }), 240_000);

  test('include_deleted, history, restore and writes tell a connected agent nothing about it, and show it to the owner', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await addTake(engine, f.id); await addEntry(engine, f.id);
    await op(engine, f.id, 'put_page', { slug: 'notes/own-delete', content: '---\ntitle: Own\n---\nowner deleted this\n' });
    await op(engine, f.id, 'delete_page', { slug: 'notes/own-delete', expected_revision: await revision(engine, f.id, 'notes/own-delete') });
    await registerLocalWriter(engine, 'stdio');
    expect((await op(engine, f.id, 'put_page', { slug: 'notes/agent-page', content: '---\ntitle: Agent\n---\nagent text\n' }, true)).slug).toBe('notes/agent-page');
    await f.deleteItem();
    const answers = async (caller: { remote: boolean; owner?: boolean }, page: string) => {
      const run = (name: string, params: Record<string, unknown>) => {
        const call = () => op(engine, f.id, name, params, caller.remote).then(value => JSON.stringify(value), error => `${error.code}: ${error.message}`);
        return caller.owner ? withCallerAccess({ owner: true }, call) : call();
      };
      return { get: await run('get_page', { slug: page, include_deleted: true }), plain: await run('get_page', { slug: page }), list: await run('list_pages', { include_deleted: true, limit: 100 }),
        versions: await run('get_versions', { slug: page }), known: await run('get_page', { slug: page, include_deleted: true, known_as_of: new Date().toISOString() }) };
    };
    for (const step of ['at once', 'after the purge']) {
      if (step !== 'at once') { await age(engine, f.id, isManaged); await purgeDeletedPagesForCycle(engine, 72); }
      const agent = await answers({ remote: true }, slug);
      const missing = await answers({ remote: true }, 'gh/acme-example/app/2');
      expect({ ...agent, list: '' }).toEqual(JSON.parse(JSON.stringify({ ...missing, list: '' }).replaceAll('app/2', 'app/1')));
      expect(agent.list).not.toContain(slug);
      expect(agent.list).toContain('notes/own-delete');
      for (const caller of [{ remote: false }, { remote: true, owner: true }]) {
        const seen = await answers(caller, slug);
        expect(seen.get).toContain('useful synthetic issue');
        expect(seen.list).toContain(slug);
      }
      const before = await stored(engine, f.id);
      const current = await revision(engine, f.id);
      for (const [name, params] of [['restore_page', { expected_revision: current }], ['restore_page', { detach: true, expected_revision: current }],
        ['put_page', { content: '---\ntitle: Taken over\n---\nagent text\n', expected_revision: current }], ['delete_page', { expected_revision: current }]] as const) {
        const refused = await op(engine, f.id, name, { slug, ...params }, true).then(() => 'accepted', error => String(error.code));
        expect({ step, name, refused }).toEqual({ step, name, refused: 'page_not_found' });
      }
      expect(await stored(engine, f.id)).toEqual(before);
    }
  }), 240_000);

  test('is erased after 72 hours when the owner added nothing', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await f.deleteItem();
    expect(await stored(engine, f.id)).toEqual({ ...KEPT, takes: 0, timeline: 0 });
    await age(engine, f.id, isManaged);
    expect((await purgeDeletedPagesForCycle(engine, 72)).slugs).toEqual([slug]);
    expect(await stored(engine, f.id)).toEqual(GONE);
  }), 240_000);

  test('the full sweep deletes the same way', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await addTake(engine, f.id);
    await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, () => f.sync({ full: true }, true));
    expect(await stored(engine, f.id)).toEqual({ ...KEPT, timeline: 0 });
    expect((await listKeptPages(engine, 0)).filter(page => page.source_id === f.id).map(page => [page.slug, page.deleted_by, page.added.total])).toEqual([[slug, 'github', 1]]);
  }), 240_000);

  test('an item that comes back has its take and entry', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await addTake(engine, f.id); await addEntry(engine, f.id);
    await f.deleteItem();
    await age(engine, f.id, isManaged);
    await purgeDeletedPagesForCycle(engine, 72);
    await f.sync({ full: true });
    expect(await stored(engine, f.id)).toEqual(LIVE);
  }), 240_000);

  test('a page the owner deleted is erased after 72 hours, whatever it holds', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await addTake(engine, f.id); await addEntry(engine, f.id);
    await op(engine, f.id, 'delete_page', { slug, expected_revision: await revision(engine, f.id) });
    await f.deleteItem();
    await age(engine, f.id, isManaged);
    expect((await purgeDeletedPagesForCycle(engine, 72)).slugs).toEqual([slug]);
    expect(await stored(engine, f.id)).toEqual(GONE);
  }), 240_000);

  test('the listed command erases a kept page, and it stays purged', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await addTake(engine, f.id); await addEntry(engine, f.id);
    await f.deleteItem();
    await age(engine, f.id, isManaged);
    const [page] = (await listKeptPages(engine, 72)).filter(kept => kept.source_id === f.id);
    expect(page!.purge_argv).toEqual(['gbrain', 'delete', slug, '--purge', '--source-id', f.id, '--expected-revision', await revision(engine, f.id)]);
    await op(engine, f.id, 'delete_page', { slug, purge: true, expected_revision: await revision(engine, f.id) });
    expect(await stored(engine, f.id)).toEqual(GONE);
    await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, () => f.sync({ full: true }, true));
    expect(await stored(engine, f.id)).toEqual(GONE);
  }), 240_000);
});

test('only the owner\'s machine lists kept pages: doctor and the purge give a count and a command per page', () => each(async (engine, isManaged) => {
  const f = await github(engine, isManaged);
  await addTake(engine, f.id); await addEntry(engine, f.id);
  await f.deleteItem();
  await age(engine, f.id, isManaged);
  const check = await checkKeptDeletedPages(engine);
  expect(check.status).toBe('ok');
  expect(Number(check.details!.kept)).toBeGreaterThanOrEqual(1);
  expect(check.message).toContain('gbrain pages purge-deleted --dry-run');
  expect(JSON.stringify(check)).not.toContain(slug);
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
  try { await runPages(engine, ['purge-deleted', '--dry-run']); } finally { log.mockRestore(); }
  const text = lines.join('\n');
  expect(text).toContain(`${f.id}/${slug}  "`);
  expect(text).toContain('added by you: 2');
  expect(text).toContain(`gbrain delete ${slug} --purge --source-id ${f.id} --expected-revision ${await revision(engine, f.id)}`);
  expect(text).toContain(`gbrain restore ${slug} --source-id ${f.id} --expected-revision ${await revision(engine, f.id)}`);
  await expect(op(engine, f.id, 'purge_deleted_pages', { older_than_hours: 72 }, true)).rejects.toThrow();
}), 240_000);

test('a connector page deleted before the upgrade, within its 72 hours, is kept too', () => withEnv(env, async () => {
  for (const engine of engines) {
    const f = await github(engine, true);
    await addTake(engine, f.id);
    await f.deleteItem();
    await engine.executeRaw('DELETE FROM op_checkpoints WHERE op=$1', [SOURCE_DELETE_TOMBSTONE_OP]);
    await purgeDeletedPagesForCycle(engine, 0);
    expect(await stored(engine, f.id)).toEqual({ ...KEPT, timeline: 0 });
    expect((await listKeptPages(engine, 0)).filter(page => page.source_id === f.id).map(page => page.deleted_by)).toEqual(['github']);
  }
}), 120_000);

test('a caller outside the machine cannot mark a deletion as the source\'s', () => withEnv(env, async () => {
  for (const engine of engines) {
    const f = await github(engine, true);
    await expect(op(engine, f.id, 'delete_page', { slug, source_deleted: 'github', expected_revision: await revision(engine, f.id) }, true)).rejects.toThrow();
    expect((await stored(engine, f.id)).live).toBe(1);
  }
}), 120_000);

describe('a transcript part that is gone after a re-import', () => {
  const stalePart = async (engine: BrainEngine, sourceId: string, page: string) => {
    await managed(engine, false);
    await importFromContent(engine, page, '---\ntitle: Synthetic later part\n---\nlater messages\n', { sourceId, noEmbed: true });
  };
  test('stays stored with the take on it, and without one it is erased', () => each(async (engine, isManaged) => {
    const f = await source(engine, githubConfig);
    await managed(engine, false);
    const file = (text: string) => {
      const message = (role: string, at: number, part: string) => ({ author: { role }, create_time: at, content: { content_type: 'text', parts: [part] } });
      const path = join(home, `${f.id}.json`);
      writeFileSync(path, JSON.stringify([{ title: 'Synthetic chat', create_time: 1786080000, update_time: 1786080015, conversation_id: `chat-${f.id}`, current_node: 'n2', mapping: {
        root: { id: 'root', parent: null, children: ['n1'], message: null },
        n1: { id: 'n1', parent: 'root', children: ['n2'], message: message('user', 1786080005, 'Synthetic question') },
        n2: { id: 'n2', parent: 'n1', children: [], message: message('assistant', 1786080015, text) } } }]));
      return path;
    };
    const ingest = async (text: string) => runTranscriptsIngest(engine, { paths: [file(text)], sourceId: f.id, format: 'chatgpt',
      ...(isManaged ? { context: await makeContext(engine, { source: f.id }) } : {}) });
    await ingest('first answer');
    const [chat] = await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND slug LIKE 'conversations/%'`, [f.id]);
    const [held, plain] = [`${chat!.slug}-p2`, `${chat!.slug}-p3`];
    await stalePart(engine, f.id, held); await stalePart(engine, f.id, plain);
    await managed(engine, isManaged);
    await addTake(engine, f.id, held);
    expect((await ingest('a changed answer')).partsDeleted).toBe(2);
    await filler(engine, f.id, isManaged);
    for (const page of [held, plain]) { expect((await stored(engine, f.id, page)).hidden).toBe(1); await age(engine, f.id, isManaged, page); }
    await purgeDeletedPagesForCycle(engine, 72);
    expect(await stored(engine, f.id, held)).toEqual({ ...KEPT, timeline: 0 });
    expect(await stored(engine, f.id, plain)).toEqual(GONE);
  }), 240_000);

  test('the archive does the same', () => withEnv(env, async () => {
    for (const engine of engines) try {
      await managed(engine, false);
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await setArchiveEnabled(engine, true);
      const key = `agent:main:kept-${engine.kind}`;
      const turns: Turn[] = [['user', '2026-11-09T08:00:00.000Z', 'monday one'], ['assistant', '2026-11-09T08:01:00.000Z', 'monday two']];
      const run = (all: Turn[]) => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('openclaw', [conversation('openclaw', key, all)])], now: new Date('2026-11-10T23:00:00Z') });
      expect((await run(turns)).errors).toEqual([]);
      const day = (await archivedPages(engine)).find(page => page.slug.startsWith('conversations/openclaw/'))!.slug;
      await stalePart(engine, 'conversations', `${day}-p2`);
      await addTake(engine, 'conversations', `${day}-p2`);
      // The ledger of an earlier run that wrote this day in two parts.
      await engine.executeRaw(`UPDATE config SET value=jsonb_set(value::jsonb,'{parts}','2')::text WHERE key LIKE 'transcripts.archive.%' AND value LIKE $1`, [`%"slug":"${day}"%`]);
      expect((await run([...turns, ['user', '2026-11-09T09:00:00.000Z', 'monday three']])).errors).toEqual([]);
      expect(await stored(engine, 'conversations', `${day}-p2`)).toEqual({ ...KEPT, timeline: 0 });
      expect((await listKeptPages(engine, 0)).filter(page => page.source_id === 'conversations').map(page => [page.slug, page.deleted_by])).toEqual([[`${day}-p2`, 'transcripts']]);
    } finally { await managed(engine, true); }
  }), 120_000);
});

describe('what counts as the owner\'s', () => {
  const page = 'slack/c-example/2026-01-05';
  /** One page of a connector on a brain without managed persistence, deleted through the shared connector delete. */
  async function connector(engine: BrainEngine, tag: string, add: (sourceId: string) => Promise<void>): Promise<string[]> {
    const f = await source(engine, githubConfig);
    await managed(engine, false);
    await importFromContent(engine, page, '---\ntitle: Example day\n---\nSynthetic day text.\n', { sourceId: f.id, noEmbed: true });
    await add(f.id);
    await deleteConnectorPage({ engine, sourceId: f.id, managed: null, summary: { deleted: 0, factsRetired: 0 } as never, label: tag, tag, record: 'database', dir: null } as ConnectorPublishCtx,
      `${page}.md`, 'unused', 'the synthetic item is gone');
    expect((await stored(engine, f.id, page)).hidden).toBe(1);
    return (await listKeptPages(engine, 0)).filter(kept => kept.source_id === f.id).map(kept => JSON.stringify(kept.added));
  }
  const added = (part: Record<string, unknown>) => [JSON.stringify({ takes: 0, timeline_entries: 0, facts: 0, tags: 0, links: 0, edited_text: false, total: 1, ...part })];
  const fact = (values: string, columns = '') => (engine: BrainEngine) => (sourceId: string) => engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, source_markdown_slug, row_num${columns}) VALUES ($1, $2, 'Synthetic fact', 'fact', ${values})`, [sourceId, page]).then(() => undefined);

  test('takes, entries, saved facts and edited text keep the page; what a connector or extractor wrote does not', () => withEnv(env, async () => {
    for (const engine of engines) try {
      for (const tag of ['slack', 'meetings', 'imessage']) expect(await connector(engine, tag, id => addTake(engine, id, page))).toEqual(added({ takes: 1 }));
      expect(await connector(engine, 'slack', id => addEntry(engine, id, page))).toEqual(added({ timeline_entries: 1 }));
      expect(await connector(engine, 'slack', async id => { await op(engine, id, 'put_page', { slug: page, content: '---\ntitle: Example day\n---\nMy own note.\n', expected_revision: await revision(engine, id, page) }); })).toEqual(added({ edited_text: true }));
      expect(await connector(engine, 'slack', async id => { await op(engine, id, 'add_tag', { slug: page, tag: 'my-tag' }); })).toEqual(added({ tags: 1 }));
      expect(await connector(engine, 'slack', async id => {
        await importFromContent(engine, 'notes/other', '---\ntitle: Other\n---\nother\n', { sourceId: id, noEmbed: true });
        await op(engine, id, 'add_link', { from: 'notes/other', to: page, link_type: 'related_to' });
      })).toEqual(added({ links: 1 }));
      expect(await connector(engine, 'slack', fact(`'the owner said so', $2, 1`)(engine))).toEqual(added({ facts: 1 }));
      expect(await connector(engine, 'slack', fact(`'sync:import', $2, 1`)(engine))).toEqual([]);
      expect(await connector(engine, 'slack', fact(`'cli:extract-conversation-facts', $2, 1`)(engine))).toEqual([]);
      expect(await connector(engine, 'slack', async () => undefined)).toEqual([]);
      // A row that says nothing about its writer counts as the owner's.
      expect(await connector(engine, 'slack', async id => { await addTake(engine, id, page); await engine.executeRaw(`UPDATE takes SET write_origin=NULL WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)`, [id, page]); })).toEqual(added({ takes: 1 }));
      expect(await connector(engine, 'slack', async id => { await addTake(engine, id, page); await engine.executeRaw(`UPDATE takes SET write_origin='{"channel":"connector:connector_v2_import"}' WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)`, [id, page]); })).toEqual([]);
      // Pages named after a person are left out until #13087.
      expect(await connector(engine, 'apple-contacts', id => addTake(engine, id, page))).toEqual([]);
    } finally { await managed(engine, true); }
  }), 240_000);
});

test('Google contacts behave as before: gone at once on a classic brain, erased after 72 hours on a managed one', () => each(async (engine, isManaged) => {
  const f = await source(engine, googleConfig);
  await managed(engine, isManaged);
  const cfg = parseGoogleSourceConfig(googleConfig, f.dir);
  let gone = false;
  const fetcher = withGoogleAccount(async () => json({ connections: gone ? [{ resourceName: 'people/c1', metadata: { deleted: true } }] : [contact('c1', 'Alice Example')], nextSyncToken: gone ? 't2' : 't1' }));
  await runGoogleSync(engine, f.id, cfg, options as never, fetcher as never);
  await filler(engine, f.id, isManaged);
  const [person] = await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND slug LIKE 'people/%'`, [f.id]);
  await addTake(engine, f.id, person!.slug);
  gone = true;
  await runGoogleSync(engine, f.id, cfg, options as never, fetcher as never);
  expect((await stored(engine, f.id, person!.slug)).hidden).toBe(isManaged ? 1 : 0);
  expect(await engine.executeRaw(`SELECT 1 FROM op_checkpoints o JOIN pages p ON p.id::text=o.fingerprint WHERE o.op=$1 AND p.source_id=$2`, [SOURCE_DELETE_TOMBSTONE_OP, f.id])).toEqual([]);
  await age(engine, f.id, isManaged, person!.slug);
  await purgeDeletedPagesForCycle(engine, 72);
  expect(await stored(engine, f.id, person!.slug)).toEqual(GONE);
}), 240_000);
