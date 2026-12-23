/**
 * #13632: an item deleted at its source (a GitHub issue, a Slack day, an iMessage day, a meeting, a transcript part) took
 * the owner's take and timeline entry on its page with it: at once on a brain without managed persistence, after 72 hours
 * on a managed one. The page is hidden at once either way, the retention purge now keeps it while it holds something the
 * owner added, and only the owner erases it. PGLite always; Postgres too when DATABASE_URL is allowed.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { deleteConnectorPage, type ConnectorPublishCtx } from '../src/core/connectors/api-source.ts';
import { checkKeptDeletedPages } from '../src/commands/doctor/checks/purge-parks.ts';
import { connectorFactsSession, retireFactsFromPage } from '../src/core/facts/retire.ts';
import { applyHistoryPrune, planHistoryPrune } from '../src/core/page-state/history-prune.ts';
import { compactWriteReceipts } from '../src/core/persistence/journal.ts';
import { runPages } from '../src/commands/pages.ts';
import { itemPagePath, parseGitHubSourceConfig, runGitHubSync } from '../src/core/github-source.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { operationsByName } from '../src/core/operations.ts';
import { purgeDeletedPagesForCycle } from '../src/core/persistence/purge-deleted.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { countKeptPages, listKeptPages, sourceDeletedSql, SOURCE_DELETE_TOMBSTONE_OP } from '../src/core/persistence/source-delete-hold.ts';
import { contact, createConnectorFixture, githubConfig, githubFetch, googleConfig, issueFixture, json, options, withGoogleAccount } from './helpers/connector-fixture.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withTrustKeep } from '../src/core/persistence/context.ts';
import { withEnv } from './helpers/with-env.ts';
import { makeContext } from '../src/cli/main.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { deleteStaleTranscriptPart, runTranscriptsIngest, submitTranscriptPart } from '../src/core/transcripts/ingest.ts';
import { softDeleteSourcePages } from '../src/core/persistence/source-delete-tombstones.ts';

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
/** Moves a tombstone and its record 73 hours back, as if that much time had passed; the page keeps its recorded writer. */
async function age(engine: BrainEngine, sourceId: string, wasManaged: boolean, page = slug): Promise<void> {
  await managed(engine, false);
  await engine.transaction(tx => withTrustKeep(tx, ['pages'], () => tx.executeRaw(`UPDATE pages SET deleted_at=deleted_at-interval '73 hours' WHERE source_id=$1 AND slug=$2 AND deleted_at IS NOT NULL`, [sourceId, page])));
  await engine.executeRaw(`UPDATE op_checkpoints o SET completed_keys=jsonb_set(o.completed_keys,'{0,deleted_at}',to_jsonb(p.deleted_at)), updated_at=now()-interval '30 days'
    FROM pages p WHERE o.op=$1 AND o.fingerprint=p.id::text AND p.source_id=$2 AND p.slug=$3`, [SOURCE_DELETE_TOMBSTONE_OP, sourceId, page]);
  await managed(engine, wasManaged);
}
/** The item as the source has it after someone changed it there. */
const changedItem = { ...issueFixture, body: 'A synthetic body changed at the source.', updated_at: '2026-01-03T00:00:00Z' };
const changedFetch = async (url: string) => {
  const path = new URL(url).pathname;
  return path.endsWith('/issues') ? json([changedItem]) : path.endsWith('/issues/1') ? json(changedItem) : githubFetch()(url);
};
async function github(engine: BrainEngine, isManaged: boolean) {
  const f = await source(engine, githubConfig);
  await managed(engine, isManaged);
  const cfg = parseGitHubSourceConfig(githubConfig, f.dir);
  const sync = (extra: Record<string, unknown> = {}, deleted = false) => runGitHubSync(engine, f.id, cfg, { ...options, ...extra } as never, githubFetch({ deleted }));
  await sync();
  await filler(engine, f.id, isManaged);
  const change = () => runGitHubSync(engine, f.id, cfg, { ...options, full: true } as never, changedFetch as never);
  return { ...f, sync, change, deleteItem: () => sync({ githubItem: { repo: 'acme-example/app', number: 1, kind: 'issue', deleted: true } }) };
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

describe('the owner\'s additions count however they were saved', () => {
  const OWN = '---\ntitle: Example issue\n---\nMy own note about this item.\n';
  const edit = async (engine: BrainEngine, id: string) => { await op(engine, id, 'put_page', { slug, content: OWN, expected_revision: await revision(engine, id) }); };
  const keptAfterPurge = async (engine: BrainEngine, id: string, isManaged: boolean) => {
    await age(engine, id, isManaged);
    await purgeDeletedPagesForCycle(engine, 72);
    return (await listKeptPages(engine, 72)).filter(page => page.source_id === id).map(page => page.added);
  };
  const NONE = { takes: 0, timeline_entries: 0, facts: 0, tags: 0, links: 0, edited_text: false, total: 1 };

  test('text saved with capture', () => each(async (engine, isManaged) => {
    const captured = await github(engine, isManaged);
    await op(engine, captured.id, 'capture', { slug, content: OWN, expected_revision: await revision(engine, captured.id) });
    await captured.deleteItem();
    expect(await keptAfterPurge(engine, captured.id, isManaged)).toEqual([{ ...NONE, edited_text: true }]);
  }), 240_000);

  test('text brought back with revert_version', () => each(async (engine, isManaged) => {
    const reverted = await github(engine, isManaged);
    await edit(engine, reverted.id);
    await op(engine, reverted.id, 'put_page', { slug, content: OWN.replace('My own', 'A later'), expected_revision: await revision(engine, reverted.id) });
    const versions = await engine.getVersions(slug, { sourceId: reverted.id });
    await op(engine, reverted.id, 'revert_version', { slug, version_id: versions.find(version => version.compiled_truth.includes('My own'))!.id, expected_revision: await revision(engine, reverted.id) });
    await reverted.deleteItem();
    expect(await keptAfterPurge(engine, reverted.id, isManaged)).toEqual([{ ...NONE, edited_text: true }]);
  }), 240_000);

  for (const way of ['restore', 'import'] as const) test(`an edit survives a second deletion, after ${way === 'restore' ? 'a restore' : 'the item came back'}`, () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await edit(engine, f.id);
    await f.deleteItem();
    expect(await keptAfterPurge(engine, f.id, isManaged)).toEqual([{ ...NONE, edited_text: true }]);
    if (way === 'restore') await op(engine, f.id, 'restore_page', { slug, detach: true, expected_revision: await revision(engine, f.id) });
    else await f.sync({ full: true });
    expect((await stored(engine, f.id)).live).toBe(1);
    await f.deleteItem();
    expect({ way, kept: await keptAfterPurge(engine, f.id, isManaged) }).toEqual({ way, kept: [{ ...NONE, edited_text: true }] });
    expect((await engine.executeRaw(`SELECT 1 FROM pages p LEFT JOIN page_versions v ON v.page_id=p.id WHERE p.source_id=$1 AND p.slug=$2
      AND (p.compiled_truth LIKE '%My own note%' OR v.compiled_truth LIKE '%My own note%') LIMIT 1`, [f.id, slug])).length).toBe(1);
  }), 360_000);

  /** As if everything saved so far dated from before writers were recorded; `journaled` keeps the write requests that saved it. */
  const unrecorded = async (engine: BrainEngine, id: string, isManaged: boolean, journaled: boolean) => {
    await managed(engine, false);
    await engine.executeRaw('ALTER TABLE page_versions DISABLE TRIGGER USER');
    try {
      await engine.executeRaw(`UPDATE pages SET write_origin=NULL${journaled ? '' : ',revision_write_request_id=NULL'} WHERE source_id=$1 AND slug=$2`, [id, slug]);
      await engine.executeRaw(`UPDATE page_versions SET write_origin=NULL${journaled ? '' : ',write_request_id=NULL'} WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)`, [id, slug]);
    } finally { await engine.executeRaw('ALTER TABLE page_versions ENABLE TRIGGER USER'); }
    await managed(engine, isManaged);
  };
  for (const way of ['changed', 'came back'] as const) test(`an edit from before writers were recorded, after the item ${way}`, () => each(async (engine, isManaged) => {
    for (const journaled of [true, false]) {
      const f = await github(engine, isManaged);
      await edit(engine, f.id);
      await unrecorded(engine, f.id, isManaged, journaled);
      if (way === 'changed') await f.change();
      else { await f.deleteItem(); await f.sync({ full: true }); }
      expect((await stored(engine, f.id)).live).toBe(1);
      await f.deleteItem();
      expect({ journaled, kept: await keptAfterPurge(engine, f.id, isManaged) }).toEqual({ journaled, kept: [{ ...NONE, edited_text: true }] });
      expect((await engine.executeRaw(`SELECT 1 FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.source_id=$1 AND p.slug=$2 AND v.compiled_truth LIKE '%My own note%'`, [f.id, slug])).length).toBeGreaterThan(0);
    }
  }), 360_000);

  test('such an edit still counts once the older versions were pruned', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await edit(engine, f.id);
    await f.change();
    await unrecorded(engine, f.id, isManaged, false);
    const plan = await planHistoryPrune(engine, { slug, sourceId: f.id, keep: 1 });
    expect((await applyHistoryPrune(engine, plan)).versions).toBeGreaterThan(0);
    const left = await engine.getVersions(slug, { sourceId: f.id });
    expect(left.map(version => version.compiled_truth.includes('My own note'))).toEqual([true]);
    await f.sync({ full: true });
    await f.deleteItem();
    expect(await keptAfterPurge(engine, f.id, isManaged)).toEqual([{ ...NONE, edited_text: true }]);
  }), 240_000);

  test('a page from before writers were recorded that nobody edited is erased', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await unrecorded(engine, f.id, isManaged, false);
    await f.change();
    await f.deleteItem();
    expect(await keptAfterPurge(engine, f.id, isManaged)).toEqual([]);
    if (!isManaged) return;
    const journal = await github(engine, true);
    await journal.change();
    await unrecorded(engine, journal.id, true, true);
    await journal.sync({ full: true });
    await journal.deleteItem();
    expect(await keptAfterPurge(engine, journal.id, true)).toEqual([]);
  }), 360_000);

  test('a page from before writers were recorded that was saved once is erased', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await unrecorded(engine, f.id, isManaged, false);
    await f.deleteItem();
    expect(await keptAfterPurge(engine, f.id, isManaged)).toEqual([]);
  }), 240_000);

  test('an unrecorded edit with no saved version to compare it with', () => withEnv(env, async () => {
    for (const engine of engines) try {
      const f = await github(engine, false);
      await edit(engine, f.id);
      await unrecorded(engine, f.id, false, false);
      await engine.executeRaw('DELETE FROM page_versions WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)', [f.id, slug]);
      await f.deleteItem();
      expect(await keptAfterPurge(engine, f.id, false)).toEqual([{ ...NONE, edited_text: true }]);
      const day = 'slack/c-example/2026-01-06';
      await importFromContent(engine, day, '---\ntitle: Example day\n---\nSynthetic day text.\n', { sourceId: f.id, noEmbed: true, content_author: 'connector:slack' });
      await engine.putPage(day, { type: 'note', title: 'Example day', compiled_truth: 'My own note', timeline: '', frontmatter: {} }, { sourceId: f.id });
      expect(await engine.getVersions(day, { sourceId: f.id })).toEqual([]);
      await softDeleteSourcePages(engine, f.id, [day], { deletedBy: 'slack' });
      expect((await listKeptPages(engine, 0)).filter(page => page.slug === day && page.source_id === f.id).map(page => page.added.edited_text)).toEqual([true]);
    } finally { await managed(engine, true); }
  }), 240_000);

  // As `gbrain migrate --to` before 0.60.273.0 left it: neither versions, writers nor write requests.
  for (const way of ['changed', 'deleted'] as const) test(`an edit from before a move that kept no history, when the source first ${way} the item`, () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await managed(engine, false);
    await engine.putPage(slug, { type: 'note', title: 'Example issue', compiled_truth: 'My own note about this item.', timeline: '', frontmatter: {} }, { sourceId: f.id });
    await engine.executeRaw('DELETE FROM page_versions WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)', [f.id, slug]);
    await unrecorded(engine, f.id, isManaged, false);
    if (way === 'changed') {
      rmSync(itemPagePath(f.dir, 'acme-example/app', 1), { force: true });
      await f.change();
      expect((await engine.getPage(slug, { sourceId: f.id }))!.compiled_truth).toContain(changedItem.body);
    }
    await f.deleteItem();
    expect(await keptAfterPurge(engine, f.id, isManaged)).toEqual([{ ...NONE, edited_text: true }]);
    expect((await engine.executeRaw(`SELECT 1 FROM pages p LEFT JOIN page_versions v ON v.page_id=p.id WHERE p.source_id=$1 AND p.slug=$2
      AND (p.compiled_truth LIKE '%My own note%' OR v.compiled_truth LIKE '%My own note%') LIMIT 1`, [f.id, slug])).length).toBe(1);
  }), 240_000);

  test('an edit of a page over 1 MiB that keeps the connector\'s mark', () => each(async (engine, isManaged) => {
    await engine.setConfig('pages.segmented_storage', 'on');
    try {
      const f = await source(engine, githubConfig);
      await managed(engine, false);
      const large = (last: string) => `---\ntitle: Example issue\ntrust_tier: external_untrusted\n---\n${Array.from({ length: 24_000 }, (_, i) => `Synthetic line ${i} of a very long item at the source.`).join('\n')}\n${last}\n`;
      for (const page of ['long/edited', 'long/untouched']) await importFromContent(engine, page, large(page), { sourceId: f.id, noEmbed: true, content_author: 'connector:github' });
      await managed(engine, isManaged);
      await op(engine, f.id, 'put_page', { slug: 'long/edited', content: large('My own note'), expected_revision: await revision(engine, f.id, 'long/edited') });
      await managed(engine, false);
      await softDeleteSourcePages(engine, f.id, ['long/edited', 'long/untouched'], { deletedBy: 'github' });
      expect((await listKeptPages(engine, 0)).filter(page => page.source_id === f.id).map(page => page.slug)).toEqual(['long/edited']);
    } finally { await engine.setConfig('pages.segmented_storage', 'off'); }
  }), 360_000);

  test('an unrecorded edit of a page over 1 MiB, whose row holds no text', () => each(async (engine, isManaged) => {
    await engine.setConfig('pages.segmented_storage', 'on');
    try {
      const f = await github(engine, isManaged);
      const large = (last: string) => `---\ntitle: Example issue\n---\n${Array.from({ length: 24_000 }, (_, i) => `Synthetic line ${i} of a very long item at the source.`).join('\n')}\n${last}\n`;
      const save = async (text: string) => { await op(engine, f.id, 'put_page', { slug, content: large(text), expected_revision: await revision(engine, f.id) }); };
      await save('the end');
      await managed(engine, false);
      await engine.executeRaw('DELETE FROM page_versions WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)', [f.id, slug]);
      await managed(engine, isManaged);
      await save('My own note');
      await unrecorded(engine, f.id, isManaged, false);
      const bodies = await engine.executeRaw<{ inline: boolean }>(`SELECT compiled_truth IS NOT NULL AS inline FROM pages WHERE source_id=$1 AND slug=$2
        UNION ALL SELECT v.compiled_truth IS NOT NULL FROM page_versions v JOIN pages p ON p.id=v.page_id WHERE p.source_id=$1 AND p.slug=$2`, [f.id, slug]);
      expect(bodies).toEqual([{ inline: false }, { inline: false }]);
      await f.deleteItem();
      expect(await keptAfterPurge(engine, f.id, isManaged)).toEqual([{ ...NONE, edited_text: true }]);
    } finally { await engine.setConfig('pages.segmented_storage', 'off'); }
  }), 360_000);

  test('a saved fact whose provenance names a transcript or connector', () => each(async (engine, isManaged) => {
    for (const provenance of ['transcript: planning meeting', 'connector: example']) {
      const f = await github(engine, isManaged);
      await op(engine, f.id, 'remember', { fact: 'Alice Example owns this item', entity: slug, provenance });
      await f.deleteItem();
      expect({ provenance, facts: (await keptAfterPurge(engine, f.id, isManaged)).map(added => added.facts) }).toEqual({ provenance, facts: [1] });
    }
  }), 240_000);

  test('a link with its own provenance', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await op(engine, f.id, 'add_link', { from: 'notes/filler-1', to: slug, link_type: 'related_to', link_source: 'citation-graph' });
    await f.deleteItem();
    expect(await keptAfterPurge(engine, f.id, isManaged)).toEqual([{ ...NONE, links: 1 }]);
  }), 360_000);

  test('what the owner added still counts after the source changed the item', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await addTake(engine, f.id); await addEntry(engine, f.id);
    await op(engine, f.id, 'remember', { fact: 'Alice Example owns this item', entity: slug, provenance: 'chat' });
    await f.change();
    expect((await engine.getPage(slug, { sourceId: f.id }))!.compiled_truth).toContain('changed at the source');
    await f.deleteItem();
    const [added] = await keptAfterPurge(engine, f.id, isManaged);
    expect(added).toEqual({ ...NONE, takes: 1, timeline_entries: 1, facts: 1, total: 3 });
  }), 240_000);

  test('a page the source changed, with nothing of the owner\'s, is erased', () => each(async (engine, isManaged) => {
    const f = await github(engine, isManaged);
    await f.change();
    await f.deleteItem();
    expect(await keptAfterPurge(engine, f.id, isManaged)).toEqual([]);
    expect(await stored(engine, f.id)).toEqual(GONE);
  }), 240_000);

  test('a page whose extracted facts the connector struck is erased, unless the owner edited it before', () => withEnv(env, async () => {
    for (const engine of engines) for (const edited of [false, true]) {
      const f = await github(engine, true);
      if (edited) await edit(engine, f.id);
      await op(engine, f.id, 'remember', { fact: 'A synthetic extracted claim', entity: slug, provenance: 'sync:import' });
      await managed(engine, false);
      await engine.executeRaw(`UPDATE facts SET source='sync:import', context=$2, source_session=$3 WHERE source_id=$1`, [f.id, slug, connectorFactsSession(f.id, slug)]);
      await managed(engine, true);
      expect(await retireFactsFromPage(engine, { sourceId: f.id, slug, reason: 'item gone', managed: true })).toEqual({ retired: 1, pages: [slug], failed: 0 });
      const [row] = await engine.executeRaw<{ channel: string; tier: string }>(`SELECT write_origin->>'channel' AS channel, trust_tier AS tier FROM pages WHERE source_id=$1 AND slug=$2`, [f.id, slug]);
      expect(row).toEqual({ channel: 'derive:connector_facts', tier: 'external_untrusted' });
      await f.deleteItem();
      expect(await keptAfterPurge(engine, f.id, true)).toEqual(edited ? [{ ...NONE, edited_text: true }] : []);
      expect((await stored(engine, f.id)).hidden).toBe(edited ? 1 : 0);
    }
  }), 240_000);
});

test('a connected agent can neither add to a hidden page nor release it', () => each(async (engine, isManaged) => {
  const f = await github(engine, isManaged);
  await op(engine, f.id, 'add_link', { from: 'notes/filler-1', to: slug, link_type: 'related_to' });
  await op(engine, f.id, 'put_raw_data', { slug, source: 'example', data: { owner: true } });
  await registerLocalWriter(engine, 'stdio');
  await f.deleteItem();
  const missing = 'gh/acme-example/app/2';
  for (const [name, params] of [['put_raw_data', (to: string) => ({ slug: to, source: 'example', data: { agent: true } })], ['add_link', (to: string) => ({ from: 'notes/filler-2', to, link_type: 'related_to' })],
    ['remove_link', (to: string) => ({ from: to === slug ? 'notes/filler-1' : 'notes/filler-3', to, link_type: 'related_to' })]] as const) {
    const answer = (to: string) => op(engine, f.id, name, params(to), true).then(value => JSON.stringify(value), error => String(error.code));
    expect({ name, answer: await answer(slug) }).toEqual({ name, answer: (await answer(missing)).replaceAll('app/2', 'app/1') });
  }
  const [row] = await engine.executeRaw<{ links: number; raw: string }>(`SELECT (SELECT count(*)::int FROM links l WHERE p.id IN (l.from_page_id,l.to_page_id)) AS links,
    (SELECT data::text FROM raw_data r WHERE r.page_id=p.id LIMIT 1) AS raw FROM pages p WHERE p.source_id=$1 AND p.slug=$2`, [f.id, slug]);
  expect({ links: row!.links, raw: JSON.parse(row!.raw) }).toEqual({ links: 1, raw: { owner: true } });
}), 240_000);

test('a file path does not name a hidden page to a connected agent', () => each(async (engine, isManaged) => {
  const f = await github(engine, isManaged);
  await addTake(engine, f.id);
  await f.deleteItem();
  const git = (...args: string[]) => execFileSync('git', ['-C', f.dir, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
  git('init', '-q'); git('commit', '-q', '--allow-empty', '-m', 'synthetic');
  await managed(engine, false);
  await engine.executeRaw('UPDATE pages SET source_path=$3 WHERE source_id=$1 AND slug=$2', [f.id, slug, `${slug}.md`]);
  const resolve = (remote: boolean) => op(engine, f.id, 'sources_resolve_path', { id: f.id, paths: [`${slug}.md`] }, remote).then(value => value.paths[0].page);
  expect(await resolve(true)).toBeNull();
  expect((await resolve(false)).slug).toBe(slug);
}), 240_000);

describe('a page a connector deleted before the upgrade', () => {
  const before = async (engine: BrainEngine, add: (id: string) => Promise<void>) => {
    const f = await github(engine, true);
    await add(f.id);
    await f.deleteItem();
    await engine.executeRaw('DELETE FROM op_checkpoints WHERE op=$1', [SOURCE_DELETE_TOMBSTONE_OP]);
    return f;
  };
  const compact = async (engine: BrainEngine, id: string) => {
    await managed(engine, false);
    await engine.executeRaw(`UPDATE persistence_effects SET state='committed' WHERE request_id IN (SELECT id FROM persistence_requests WHERE source_id=$1)`, [id]);
    await managed(engine, true);
    while (await compactWriteReceipts(engine, 0) > 0);
    expect((await engine.executeRaw(`SELECT 1 FROM persistence_requests WHERE source_id=$1 AND intent->>'kind'='connector_v2_delete'`, [id])).length).toBe(0);
  };
  test('stays kept and hidden from agents after its receipt is compacted', () => withEnv(env, async () => {
    for (const engine of engines) {
      const f = await before(engine, id => addTake(engine, id));
      await compact(engine, f.id);
      await expect(op(engine, f.id, 'get_page', { slug, include_deleted: true }, true)).rejects.toThrow();
      await purgeDeletedPagesForCycle(engine, 0);
      expect((await listKeptPages(engine, 0)).filter(page => page.source_id === f.id).map(page => [page.deleted_by, page.added.takes])).toEqual([['github', 1]]);
    }
  }), 240_000);

  test('stays kept when only its text was edited', () => withEnv(env, async () => {
    for (const engine of engines) {
      const f = await before(engine, async id => { await op(engine, id, 'put_page', { slug, content: '---\ntitle: Example issue\n---\nMy own note.\n', expected_revision: await revision(engine, id) }); });
      await purgeDeletedPagesForCycle(engine, 0);
      expect((await listKeptPages(engine, 0)).filter(page => page.source_id === f.id).map(page => [page.deleted_by, page.added.edited_text])).toEqual([['github', true]]);
    }
  }), 240_000);

  test('a receipt that deleted nothing does not make the owner\'s own deletion the source\'s', () => withEnv(env, async () => {
    for (const engine of engines) {
      const f = await before(engine, id => addTake(engine, id));
      await managed(engine, false);
      await engine.executeRaw(`UPDATE persistence_requests SET outcome=jsonb_set(outcome,'{noop}','true') WHERE source_id=$1 AND intent->>'kind'='connector_v2_delete'`, [f.id]);
      await managed(engine, true);
      expect((await listKeptPages(engine, 0)).filter(page => page.source_id === f.id)).toEqual([]);
    }
  }), 120_000);
});

test('a database role that cannot read the records treats every deleted page as deleted at its source', () => withEnv(env, async () => {
  for (const engine of engines.filter(e => e.kind === 'postgres')) {
    const f = await github(engine, true);
    await op(engine, f.id, 'delete_page', { slug, expected_revision: await revision(engine, f.id) });
    const hidden = (db: BrainEngine) => db.executeRaw<{ hidden: boolean }>(`SELECT ${sourceDeletedSql('p')} AS hidden FROM pages p WHERE p.source_id=$1 AND p.slug=$2`, [f.id, slug]).then(rows => rows[0]?.hidden);
    expect(await hidden(engine)).toBe(false);
    const role = `kept_reader_${process.pid}`;
    await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    try {
      await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT SELECT ON pages, op_checkpoints, persistence_requests TO ${role}`);
      await engine.executeRaw('ALTER TABLE op_checkpoints ENABLE ROW LEVEL SECURITY');
      await engine.executeRaw(`CREATE POLICY ${role} ON pages FOR SELECT TO ${role} USING (true)`);
      expect(await engine.transaction(async tx => { await tx.executeRaw(`SET LOCAL ROLE ${role}`); return hidden(tx); })).toBe(true);
    } finally {
      await engine.executeRaw(`DROP OWNED BY ${role}`);
      await engine.executeRaw(`DROP ROLE ${role}`);
    }
  }
}), 120_000);

describe('a transcript part that is gone after a re-import', () => {
  const stalePart = async (engine: BrainEngine, sourceId: string, page: string) => {
    await managed(engine, false);
    await importFromContent(engine, page, '---\ntitle: Synthetic later part\n---\nlater messages\n', { sourceId, noEmbed: true, ingested_via: 'cli:transcripts-ingest' });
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

  for (const via of ['cli:transcripts-ingest', 'cli:transcripts-archive']) test(`stays stored with the owner's text on it, and is erased when only ${via} wrote it`, () => each(async (engine, isManaged) => {
    const f = await source(engine, githubConfig);
    await managed(engine, isManaged);
    const provenance = { source_kind: 'transcript:chatgpt', source_uri: 'synthetic.json', ingested_via: via };
    const write = async (page: string, text: string) => {
      const content = `---\ntitle: Synthetic part\ntype: conversation\n---\n${text}\n`;
      const wrote = isManaged ? await submitTranscriptPart(await makeContext(engine, { source: f.id }), engine, f.id, { slug: page, content } as never, provenance)
        : await importFromContent(engine, page, content, { sourceId: f.id, noEmbed: true, ...provenance });
      expect(wrote.status).toBe('imported');
    };
    const note = async (page: string, tool: 'append_page' | 'put_page') => {
      await op(engine, f.id, tool, { slug: page, expected_revision: await revision(engine, f.id, page), ...(tool === 'append_page' ? { text: 'My own note', request_id: crypto.randomUUID() }
        : { content: '---\ntitle: Synthetic part\ntype: conversation\n---\nMy own note\n' }) });
    };
    const part = (n: number) => `conversations/chatgpt/synthetic-p${n}`;
    for (const n of [2, 3, 4, 5]) await write(part(n), `first text of part ${n}`);
    await note(part(2), isManaged ? 'append_page' : 'put_page');
    await note(part(3), 'put_page');
    await write(part(3), 'the importer wrote this part again');
    await write(part(4), 'the importer wrote this part again');
    if (isManaged) await compactWriteReceipts(engine, 0);
    // Part 6 was edited before a move that kept neither versions nor writers.
    await write(part(6), 'first text of part 6');
    await managed(engine, false);
    await engine.putPage(part(6), { type: 'conversation', title: 'Synthetic part', compiled_truth: 'My own note', timeline: '', frontmatter: {} }, { sourceId: f.id });
    await engine.executeRaw('DELETE FROM page_versions WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)', [f.id, part(6)]);
    await engine.executeRaw('UPDATE pages SET write_origin=NULL, revision_write_request_id=NULL WHERE source_id=$1 AND slug=$2', [f.id, part(6)]);
    await managed(engine, isManaged);
    await write(part(6), 'the importer wrote this part again');
    // Part 5 dates from before the importer marked its writes: only the write request names it, or on a classic brain the page itself.
    await write(part(5), 'the importer wrote this part again');
    await managed(engine, false);
    await engine.executeRaw(`UPDATE pages SET write_origin=${isManaged ? "write_origin - 'importer'" : 'NULL'} WHERE source_id=$1 AND slug=$2`, [f.id, part(5)]);
    await managed(engine, isManaged);
    if (!isManaged) await engine.executeRaw('DELETE FROM page_versions WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)', [f.id, part(5)]);
    for (const n of [2, 3, 4, 5, 6]) {
      if (isManaged) await deleteStaleTranscriptPart(await makeContext(engine, { source: f.id }), engine, f.id, part(n));
      else await softDeleteSourcePages(engine, f.id, [part(n)], { deletedBy: 'transcripts' });
    }
    await filler(engine, f.id, isManaged);
    for (const n of [2, 3, 4, 5, 6]) { expect((await stored(engine, f.id, part(n))).hidden).toBe(1); await age(engine, f.id, isManaged, part(n)); }
    await purgeDeletedPagesForCycle(engine, 72);
    expect((await listKeptPages(engine, 72)).filter(page => page.source_id === f.id).map(page => [page.slug, page.added.edited_text])).toEqual([[part(2), true], [part(3), true], [part(6), true]]);
    for (const n of [4, 5]) expect(await stored(engine, f.id, part(n))).toEqual(GONE);
  }), 240_000);

  test('the version saved before the importer writes again names who wrote it, not the importer', () => each(async (engine, isManaged) => {
    const f = await source(engine, githubConfig);
    await managed(engine, isManaged);
    const provenance = { source_kind: 'transcript:chatgpt', source_uri: 'synthetic.json', ingested_via: 'cli:transcripts-ingest' };
    const part = (n: number) => `conversations/chatgpt/order-p${n}`, content = (text: string) => `---\ntitle: Synthetic part\ntype: conversation\n---\n${text}\n`;
    const write = async (n: number, text: string) => isManaged ? submitTranscriptPart(await makeContext(engine, { source: f.id }), engine, f.id, { slug: part(n), content: content(text) } as never, provenance)
      : importFromContent(engine, part(n), content(text), { sourceId: f.id, noEmbed: true, ...provenance });
    // Postgres sends the statements of one write without waiting, so a wrong order shows only in some of the writes.
    for (let n = 1; n <= 20; n++) {
      await write(n, `first text of part ${n}`);
      await op(engine, f.id, 'put_page', { slug: part(n), content: content('My own note'), expected_revision: await revision(engine, f.id, part(n)) });
      await write(n, `the importer wrote part ${n} again`);
    }
    const notes = await engine.executeRaw<{ importer: string | null }>(`SELECT v.write_origin->>'importer' AS importer FROM page_versions v JOIN pages p ON p.id=v.page_id
      WHERE p.source_id=$1 AND p.slug LIKE 'conversations/chatgpt/order-%' AND v.compiled_truth LIKE '%My own note%'`, [f.id]);
    expect(notes).toEqual(Array.from({ length: 20 }, () => ({ importer: null })));
  }), 240_000);

  test('of more than 1 MiB stays stored with the owner\'s text on it, and is erased without', () => each(async (engine, isManaged) => {
    await engine.setConfig('pages.segmented_storage', 'on');
    try {
      const f = await source(engine, githubConfig);
      await managed(engine, isManaged);
      const provenance = { source_kind: 'transcript:chatgpt', source_uri: 'synthetic.json', ingested_via: 'cli:transcripts-ingest' };
      const large = (n: number, last: string) => `---\ntitle: Synthetic part ${n}\ntype: conversation\ntrust_tier: external_untrusted\n---\n${Array.from({ length: 24_000 }, (_, i) => `Synthetic message ${i} of a very long conversation, part ${n}.`).join('\n')}\n${last}\n`;
      const part = (n: number) => `conversations/chatgpt/long-p${n}`;
      for (const n of [2, 3]) {
        const wrote = isManaged ? await submitTranscriptPart(await makeContext(engine, { source: f.id }), engine, f.id, { slug: part(n), content: large(n, 'the end') } as never, provenance)
          : await importFromContent(engine, part(n), large(n, 'the end'), { sourceId: f.id, noEmbed: true, ...provenance });
        expect(wrote.status).toBe('imported');
      }
      await op(engine, f.id, 'put_page', { slug: part(2), content: large(2, 'My own note'), expected_revision: await revision(engine, f.id, part(2)) });
      expect((await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE source_id=$1 AND slug=ANY($2::text[])', [f.id, [part(2), part(3)]])).map(row => row.body_storage)).toEqual(['segmented', 'segmented']);
      for (const n of [2, 3]) {
        if (isManaged) await deleteStaleTranscriptPart(await makeContext(engine, { source: f.id }), engine, f.id, part(n));
        else await softDeleteSourcePages(engine, f.id, [part(n)], { deletedBy: 'transcripts' });
      }
      await filler(engine, f.id, isManaged);
      for (const n of [2, 3]) await age(engine, f.id, isManaged, part(n));
      await purgeDeletedPagesForCycle(engine, 72);
      expect((await listKeptPages(engine, 72)).filter(page => page.source_id === f.id).map(page => [page.slug, page.added.edited_text])).toEqual([[part(2), true]]);
      expect(await stored(engine, f.id, part(3))).toEqual(GONE);
    } finally { await engine.setConfig('pages.segmented_storage', 'off'); }
  }), 360_000);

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
  async function connector(engine: BrainEngine, tag: string, add: (sourceId: string) => Promise<void>, deleteWith: (sourceId: string) => BrainEngine = () => engine): Promise<string[]> {
    const f = await source(engine, githubConfig);
    await managed(engine, false);
    await importFromContent(engine, page, '---\ntitle: Example day\n---\nSynthetic day text.\n', { sourceId: f.id, noEmbed: true, content_author: `connector:${tag}` });
    await add(f.id);
    await deleteConnectorPage({ engine: deleteWith(f.id), sourceId: f.id, managed: null, summary: { deleted: 0, factsRetired: 0 } as never, label: tag, tag, record: 'database', dir: null } as ConnectorPublishCtx,
      `${page}.md`, 'unused', 'the synthetic item is gone');
    expect((await stored(engine, f.id, page)).hidden).toBe(1);
    return (await listKeptPages(engine, 0)).filter(kept => kept.source_id === f.id).map(kept => JSON.stringify(kept.added));
  }
  test('an edit that lands while the deletion retires the page\'s facts keeps the page', () => withEnv(env, async () => {
    for (const engine of engines) try {
      const kept = await connector(engine, 'slack', async () => undefined, sourceId => {
        let edited = false;
        return new Proxy(engine, { get(target, key) {
          const value = Reflect.get(target, key, target);
          if (key !== 'executeRaw') return typeof value === 'function' ? value.bind(target) : value;
          return async (sql: string, params?: unknown[]) => {
            if (!edited && /FROM facts\b/.test(sql)) {
              edited = true;
              await op(engine, sourceId, 'put_page', { slug: page, content: '---\ntitle: Example day\n---\nMy own late note.\n', expected_revision: await revision(engine, sourceId, page) });
            }
            return target.executeRaw(sql, params);
          };
        } });
      });
      expect(kept).toEqual(added({ edited_text: true }));
    } finally { await managed(engine, true); }
  }), 120_000);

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
      const later = (id: string) => importFromContent(engine, page, '---\ntitle: Example day\n---\nSynthetic day text.\n\nA later message.\n', { sourceId: id, noEmbed: true, content_author: 'connector:slack' });
      expect(await connector(engine, 'slack', async id => { await later(id); })).toEqual([]);
      // Text from before writers were recorded: the connector's own is recognized by the page's content author, any other may be an edit.
      const forget = (id: string) => engine.executeRaw(`UPDATE pages SET write_origin=NULL WHERE source_id=$1 AND slug=$2`, [id, page])
        .then(() => engine.executeRaw(`UPDATE page_versions SET write_origin=NULL WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)`, [id, page]));
      expect(await connector(engine, 'slack', async id => { await later(id); await forget(id); })).toEqual([]);
      expect(await connector(engine, 'slack', async id => {
        await op(engine, id, 'put_page', { slug: page, content: '---\ntitle: Example day\n---\nMy own old note.\n', expected_revision: await revision(engine, id, page) });
        await forget(id);
      })).toEqual(added({ edited_text: true }));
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
