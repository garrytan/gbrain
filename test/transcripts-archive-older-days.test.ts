/**
 * What the archive leaves alone: a normal run never writes a day before its range again, a preview writes nothing, and a
 * page somebody else put under the name of a chat day is not written over. Synthetic sessions; PGLite, and Postgres with
 * DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeContext } from '../src/cli/main.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { allowDeletedDay } from '../src/core/transcripts/archive-deleted.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled, type ArchiveRunOpts } from '../src/core/transcripts/archive.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, ledgerRows, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const OLD = '2026-02-10';
const first: Turn[] = [['user', `${OLD}T08:00:00.000Z`, 'the widget code is marigold'], ['assistant', `${OLD}T08:01:00.000Z`, 'Marigold it is.']];
const more: Turn[] = [...first, ['user', `${OLD}T12:00:00.000Z`, 'And the lid is teal.']];
const grown: Turn[] = [...first, ['user', '2026-02-20T08:00:00.000Z', 'Now the launch date.']];
const note = '---\ntype: note\ntitle: Garden\n---\n\nPlant the beans in May.\n';

for (const backend of testBackends()) describe(`[${backend}] the archive`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  let folder: string;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); }, 120_000);
  beforeEach(async () => {
    if (engine instanceof PGLiteEngine) await resetPgliteState(engine);
    else {
      await truncateCascade(engine, ['sources', 'op_checkpoints']);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.%' OR key LIKE 'brain.%'");
      await engine.executeRaw('DELETE FROM page_purges');
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    home = mkdtempSync(join(tmpdir(), 'gbrain-archive-older-'));
    folder = join(home, 'chats');
    await engine.setConfig('brain.audience', 'personal');
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    return () => rmSync(home, { recursive: true, force: true });
  });

  const local = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const git = (...args: string[]) => execFileSync('git', ['-C', folder, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  const checkout: Pick<ArchiveRunOpts, 'commitPaths' | 'syncSource'> = {
    commitPaths: async (_root, paths, message) => { git('add', '--', ...paths); git('commit', '-q', '-m', message); },
    syncSource: async (brain, sourceId, root) => {
      for (const path of git('ls-files').split('\n')) if (existsSync(join(root, path))) await importFromContent(brain, path.replace(/\.md$/, ''), readFileSync(join(root, path), 'utf8'), { sourceId, noEmbed: true, sourcePath: path });
    },
  };
  /** The archive's source: rows in the database alone, a plain folder, or a Git checkout. */
  const source = async (kind: 'no folder' | 'plain folder' | 'checkout') => {
    if (kind !== 'no folder') mkdirSync(folder);
    if (kind === 'checkout') { git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'init'); }
    if (kind !== 'no folder') await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', ['conversations', folder]);
    return (at: string, turns: Turn[], opts: Partial<ArchiveRunOpts> = {}) => local(() => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', [conversation('claude-code', 'widget-plan', turns)])],
      now: new Date(at), makeContext: id => makeContext(engine, { source: id, dry_run: false }), ...(kind === 'checkout' ? checkout : {}), ...opts }));
  };
  const op = (name: string, params: Record<string, unknown>) => local(async () => operations.find(o => o.name === name)!.handler(await makeContext(engine, { source: 'conversations', dry_run: false }), { source_id: 'conversations', ...params }));
  /** A classic Postgres brain deletes and restores a checkout's page by syncing its file. */
  const synced = () => engine.kind === 'postgres' && existsSync(folder);
  const remove = async (slug: string, bySync = false) => {
    if (!synced() && !bySync) return op('delete_page', { slug, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'conversations' }))?.revision });
    rmSync(join(folder, `${slug}.md`), { force: true });
    return engine.softDeletePage(slug, { sourceId: 'conversations' });
  };
  const restore = async (slug: string, file: string | undefined) => {
    if (!synced()) return op('restore_page', { slug, force: true });
    if (file) writeFileSync(join(folder, `${slug}.md`), file);
    return engine.restorePage(slug, { sourceId: 'conversations' });
  };
  const move = async (kind: string, from: string, to: string) => {
    if (kind === 'checkout') { mkdirSync(join(folder, to, '..'), { recursive: true }); renameSync(join(folder, `${from}.md`), join(folder, `${to}.md`)); }
    await engine.updateSlug(from, to, { sourceId: 'conversations' });
    if (kind === 'checkout') await engine.executeRaw('UPDATE pages SET source_path = $2 WHERE slug = $1', [to, `${to}.md`]);
    return to;
  };
  const expire = () => engine.executeRaw('DELETE FROM pages WHERE deleted_at IS NOT NULL');
  const oldDay = async () => (await archivedPages(engine)).filter(p => p.slug.includes(`/${OLD}/`));
  const files = () => (existsSync(folder) ? execFileSync('find', [folder, '-name', '*.md', '-path', `*${OLD}/*`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(f => readFileSync(f, 'utf8')) : []);
  const saved = async (run: Awaited<ReturnType<typeof source>>) => {
    expect(await run(`${OLD}T09:00:00Z`, first)).toMatchObject({ errors: [], written: 1 });
    await run('2026-02-12T09:00:00Z', first);
    return (await oldDay())[0]!.slug;
  };

  const INDEX = `conversations/days/${OLD}`;
  const places = [['no folder', false], ['plain folder', false], ['checkout', false], ['checkout', true]] as const;
  for (const [kind, committed] of places) for (const state of ['there', 'deleted', 'deleted and past its restore window'] as const) {
    if (state === 'there' && committed) continue;
    test(`${kind}${kind === 'checkout' && state !== 'there' ? `, removal ${committed ? '' : 'not '}committed` : ''}: a normal run leaves an older day that is ${state} as it is when its chat goes on`, async () => {
      const run = await source(kind);
      const slug = await saved(run);
      if (state !== 'there') await remove(slug);
      if (committed && git('status', '--porcelain')) git('commit', '-qam', 'remove a chat');
      if (state.endsWith('window')) await expire();
      const before = { pages: await oldDay(), files: files() };
      expect(before.pages).toHaveLength(state === 'there' ? 1 : 0);
      for (const at of ['2026-02-20T09:00:00Z', '2026-02-21T09:00:00Z']) {
        const result = await run(at, grown);
        expect({ pages: await oldDay(), files: files() }).toEqual(before);
        expect(result.errors).toEqual([]);
        expect(result.days.map(d => d.day)).not.toContain(OLD);
      }
      expect((await archivedPages(engine)).map(p => p.body).join()).toContain('Now the launch date.');
    }, 120_000);
  }

  for (const kind of ['no folder', 'plain folder', 'checkout'] as const) test(`${kind}: an older day deleted since the last run stays gone in a backfill after its restore window`, async () => {
    const run = await source(kind);
    await remove(await saved(run));
    await run('2026-02-20T09:00:00Z', grown);
    await expire();
    const back = await run('2026-02-24T09:00:00Z', grown, { mode: 'backfill', from: '2026-02-01', to: '2026-02-24' });
    expect(back).toMatchObject({ errors: [] });
    expect(back.days.find(d => d.day === OLD)?.status).toBe('deleted');
    expect({ pages: await oldDay(), files: files() }).toEqual({ pages: [], files: [] });
  }, 120_000);

  for (const kind of ['no folder', 'plain folder', 'checkout'] as const) for (const how of ['deleted', 'moved, then deleted', 'renamed, then deleted', 'deleted in a source with a belief ledger'] as const) test(`${kind}: a day that is ${how} stays gone when its page is purged before the archive runs again`, async () => {
    const run = await source(kind);
    await run(`${OLD}T09:00:00Z`, first);
    let { slug } = (await oldDay())[0]!;
    const moves = how.includes(', then');
    if (moves) slug = await move(kind, slug, how.startsWith('moved') ? 'notes/widget-plan' : `${slug}-personal`);
    if (how === 'deleted in a source with a belief ledger') await enableBeliefLedger(engine, 'conversations');
    await remove(slug, moves);
    expect((await local(() => purgeDeletedPagesCoordinated(engine, 0, { allowBulkPurge: true }))).slugs).toEqual([slug]);
    for (const at of [`${OLD}T13:00:00Z`, '2026-02-24T09:00:00Z']) {
      const back = await run(at, more, at.startsWith(OLD) ? {} : { mode: 'backfill', from: '2026-02-01', to: '2026-02-24' });
      expect(back).toMatchObject({ errors: [], written: 0 });
      expect(back.days.find(d => d.day === OLD)?.status).toBe('deleted');
      expect({ pages: await archivedPages(engine).then(pages => pages.filter(p => !p.slug.startsWith('conversations/days/'))), files: files() }).toEqual({ pages: [], files: [] });
      expect((await archivedPages(engine)).find(p => p.slug === INDEX)!.body).not.toContain('[[');
    }
  }, 120_000);

  for (const kind of ['no folder', 'plain folder', 'checkout'] as const) for (const part of [1, 2] as const) for (const how of ['deleted', 'left where it was moved'] as const) test(`${kind}: part ${part} of a long day that was moved and ${how} ${how === 'deleted' ? 'stays gone when it is purged before the archive runs again' : 'does not count as deleted'}`, async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    const run = await source(kind);
    const long: Turn[] = [...first, ...Array.from({ length: 12 }, (_, i): Turn => ['user', `${OLD}T08:${10 + i}:00.000Z`, `Note ${i}: ${'the lid is teal. '.repeat(300)}`])];
    await run(`${OLD}T09:00:00Z`, long);
    const slugs = (await oldDay()).map(p => p.slug).sort();
    expect(slugs).toEqual([slugs[0]!, `${slugs[0]}-p2`]);
    const moved = await move(kind, slugs[part - 1]!, 'notes/widget-plan');
    if (how === 'deleted') {
      await remove(moved, true);
      expect((await local(() => purgeDeletedPagesCoordinated(engine, 0, { allowBulkPurge: true }))).slugs).toEqual([moved]);
    }
    const before = { pages: (await oldDay()).map(p => [p.slug, p.body]), files: files() };
    const after = await run(`${OLD}T13:00:00Z`, [...long, ['user', `${OLD}T12:00:00.000Z`, 'And the launch is in May.']]);
    expect(after.days.map(d => d.status)).toEqual([how === 'deleted' ? 'deleted' : 'written']);
    if (how === 'deleted') expect({ pages: (await oldDay()).map(p => [p.slug, p.body]), files: files() }).toEqual(before);
    else expect((await archivedPages(engine)).map(p => p.slug)).toContain(moved);
  }, 120_000);

  for (const part of [1, 2] as const) test(`checkout: part ${part} of a long day stays gone once it is deleted, also when the sync of its first save stopped halfway`, async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    const run = await source('checkout');
    const long: Turn[] = [...first, ...Array.from({ length: 24 }, (_, i): Turn => ['user', `${OLD}T08:${10 + i}:00.000Z`, `Note ${i}: ${'the lid is teal. '.repeat(300)}`])];
    const stopped = await run(`${OLD}T09:00:00Z`, long, { syncSource: async (brain, sourceId, root) => {
      for (const path of git('ls-files').split('\n').filter(path => !/-p[34]\.md$/.test(path))) await importFromContent(brain, path.replace(/\.md$/, ''), readFileSync(join(root, path), 'utf8'), { sourceId, noEmbed: true, sourcePath: path });
      throw new Error('the sync stopped');
    } });
    expect(stopped.days.map(d => d.status)).toEqual(['error']);
    const slugs = (await oldDay()).map(p => p.slug).sort();
    expect(slugs).toEqual([slugs[0]!, `${slugs[0]}-p2`]);
    await remove(slugs[part - 1]!, true);
    const before = files();
    for (const at of [`${OLD}T13:00:00Z`, `${OLD}T14:00:00Z`]) {
      expect((await run(at, [...long, ['user', `${OLD}T12:00:00.000Z`, 'And the launch is in May.']])).days.map(d => d.status)).toEqual(['deleted']);
      expect((await oldDay()).map(p => p.slug)).not.toContain(slugs[part - 1]!);
      expect(files()).toEqual(before);
    }
  }, 120_000);

  for (const step of ['commit', 'record'] as const) test(`checkout: a day whose spare pages were being removed when the run stopped at its ${step} does not count as deleted`, async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    const run = await source('checkout');
    const long: Turn[] = [...first, ...Array.from({ length: 24 }, (_, i): Turn => ['user', `${OLD}T08:${10 + i}:00.000Z`, `Note ${i}: ${'the lid is teal. '.repeat(300)}`])];
    await run(`${OLD}T09:00:00Z`, long);
    expect((await oldDay()).length).toBeGreaterThan(3);
    await engine.setConfig('pages.max_bytes', '100000');
    const setConfig = engine.setConfig;
    let committed = false;
    engine.setConfig = async (key, value) => {
      if (committed && key.includes('.ledger.')) throw new Error('Connection terminated unexpectedly');
      return setConfig.call(engine, key, value);
    };
    const commitPaths: ArchiveRunOpts['commitPaths'] = async (...args) => {
      if (step === 'commit') throw new Error('the commit failed');
      await checkout.commitPaths!(...args);
      committed = true;
    };
    try { await run(`${OLD}T13:00:00Z`, long, { commitPaths }).catch(() => {}); } finally { engine.setConfig = setConfig; }
    if (step === 'commit') { git('add', '-A'); git('commit', '-qm', 'by hand'); }
    const turns: Turn[] = [...long, ['user', `${OLD}T12:00:00.000Z`, 'And the launch is in May.']];
    expect((await run(`${OLD}T14:00:00Z`, turns)).days.map(d => d.status)).toEqual(['written']);
    expect(files().join()).toContain('And the launch is in May.');
    expect(files()).toHaveLength(2);
  }, 120_000);

  test('checkout: a day keeps its messages when the sync of an update stopped and the chat tool shortens the chat next', async () => {
    const run = await source('checkout');
    await run(`${OLD}T09:00:00Z`, first);
    const last: Turn = ['user', `${OLD}T12:00:00.000Z`, 'And the launch is in May.'];
    expect((await run(`${OLD}T13:00:00Z`, [...first, last], { syncSource: async () => { throw new Error('the sync stopped'); } })).days.map(d => d.status)).toEqual(['error']);
    const before = files();
    expect((await run(`${OLD}T14:00:00Z`, [last])).days.map(d => d.status)).toEqual(['kept']);
    expect(files()).toEqual(before);
    expect((await oldDay()).map(p => p.body).join()).toContain(first[0]![2]);
    expect((await run(`${OLD}T15:00:00Z`, [...first, last])).days.map(d => d.status)).toEqual(['written']);
  }, 120_000);

  for (const kind of ['no folder', 'plain folder', 'checkout'] as const) test.skipIf(backend === 'postgres' && kind !== 'no folder')(`${kind}: a moved day the user purges at once stays gone, and the day index no longer lists it`, async () => {
    const run = await source(kind);
    await run(`${OLD}T09:00:00Z`, first);
    const slug = await move(kind, (await oldDay())[0]!.slug, 'notes/widget-plan');
    await op('delete_page', { slug, purge: true, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'conversations' }))?.revision });
    const before = files();
    const back = await run(`${OLD}T13:00:00Z`, more);
    expect(back).toMatchObject({ errors: [], written: 0, index_pages: [INDEX] });
    expect(back.days.map(d => d.status)).toEqual(['deleted']);
    expect({ pages: await oldDay(), files: files() }).toEqual({ pages: [], files: before });
    expect((await archivedPages(engine)).find(p => p.slug === INDEX)!.body).not.toContain('[[');
  }, 120_000);

  for (const kind of ['no folder', 'plain folder', 'checkout'] as const) for (const between of [false, true]) test(`${kind}: a later part of a long day that was deleted and purged ${between ? 'after' : 'before'} the next run keeps the day as it is`, async () => {
    const run = await source(kind);
    await run(`${OLD}T09:00:00Z`, first);
    const { slug } = (await oldDay())[0]!, part = `${slug}-p2`, file = (name: string) => join(folder, `${name}.md`);
    await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter) SELECT source_id, $2, type, title, compiled_truth, frontmatter FROM pages WHERE slug = $1", [slug, part]);
    if (kind === 'checkout') {
      writeFileSync(file(part), readFileSync(file(slug), 'utf8'));
      git('add', '-A');
      git('commit', '-qm', 'part 2');
    }
    const record = (await ledgerRows(engine)).find(row => row.key.includes('.ledger.'))!;
    await engine.setConfig(record.key, JSON.stringify({ ...JSON.parse(record.value), parts: 2 }));
    await remove(part, true);
    const before = { pages: (await oldDay()).map(p => [p.slug, p.body]), files: files() };
    expect(before.pages).toHaveLength(1);
    if (between) expect((await run(`${OLD}T12:30:00Z`, more)).days.map(d => d.status)).toEqual(['deleted']);
    expect((await local(() => purgeDeletedPagesCoordinated(engine, 0, { allowBulkPurge: true }))).slugs).toEqual([part]);
    expect((await run(`${OLD}T13:00:00Z`, more)).days.map(d => d.status)).toEqual(['deleted']);
    expect({ pages: (await oldDay()).map(p => [p.slug, p.body]), files: files() }).toEqual(before);
  }, 120_000);

  for (const kind of ['no folder', 'plain folder', 'checkout'] as const) test.skipIf(backend === 'postgres' && kind !== 'no folder')(`${kind}: a purged day whose moved copy the user keeps is left out, and the chat's next day is saved`, async () => {
    const run = await source(kind);
    await run(`${OLD}T09:00:00Z`, first);
    const { slug } = (await oldDay())[0]!;
    const copy = await move(kind, slug, 'notes/widget-plan');
    await run(`${OLD}T13:00:00Z`, more);
    expect((await oldDay()).map(p => p.slug)).toEqual([slug]);
    await op('delete_page', { slug, purge: true, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'conversations' }))?.revision });
    rmSync(join(folder, `${slug}.md`), { force: true });
    const after = await run('2026-02-11T09:00:00Z', [...more, ['user', '2026-02-11T08:00:00.000Z', 'Now the launch date.']]);
    expect(after).toMatchObject({ errors: [], written: 1 });
    expect(after.days.map(d => [d.day, d.status]).sort()).toEqual([[OLD, 'deleted'], ['2026-02-11', 'written']]);
    expect(await oldDay()).toEqual([]);
    expect((await archivedPages(engine)).map(p => p.slug)).toContain(copy);
  }, 120_000);

  for (const kind of ['no folder', 'plain folder', 'checkout'] as const) for (const mode of ['run', 'backfill'] as const) test(`${kind}: a preview of ${mode} after a page was deleted or restored changes nothing`, async () => {
    const run = await source(kind);
    await run(`${OLD}T09:00:00Z`, first);
    const [page] = await oldDay();
    const everything = async () => ({ pages: await engine.executeRaw('SELECT slug, generation, content_hash, deleted_at FROM pages ORDER BY slug'), rows: await ledgerRows(engine), files: files(), head: kind === 'checkout' ? [git('rev-parse', 'HEAD'), git('status', '--porcelain')] : [] });
    const preview = async () => {
      const before = await everything();
      expect(await run(`${OLD}T13:00:00Z`, more, { mode, dryRun: true, ...(mode === 'backfill' ? { from: '2026-02-01', to: OLD } : {}) })).toMatchObject({ dry_run: true, written: 0, errors: [] });
      expect(await everything()).toEqual(before);
    };
    const [file] = files();
    await remove(page!.slug);
    await preview();
    expect((await run(`${OLD}T13:00:00Z`, more)).days.map(d => d.status)).toEqual(['deleted']);
    await restore(page!.slug, file);
    await preview();
  }, 120_000);

  for (const how of ['the day was allowed again', 'the first save of the day was never confirmed', 'the chat was moved', 'there is no record of the day'] as const) test(`a note under the name of a chat day is left as it is when ${how}`, async () => {
    const run = await source('no folder');
    await run(`${OLD}T09:00:00Z`, first);
    const { slug } = (await oldDay())[0]!;
    if (how === 'the chat was moved') await engine.updateSlug(slug, 'notes/widget-plan', { sourceId: 'conversations' });
    else await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
    await op('put_page', { slug, content: note });
    const record = (await ledgerRows(engine)).find(row => row.key.includes('.ledger.'))!;
    if (how === 'the day was allowed again') {
      await run(`${OLD}T10:00:00Z`, more);
      expect(await local(async () => allowDeletedDay(await makeContext(engine, { source: 'conversations', dry_run: false }), { slug }))).toMatchObject({ slug });
    } else if (how === 'the first save of the day was never confirmed') {
      const { hash, parts: _parts, messages: _messages, ...row } = JSON.parse(record.value);
      await engine.setConfig(record.key, JSON.stringify({ ...row, pending: { requests: ['00000000-0000-0000-0000-000000000001'], hash, complete: false } }));
    } else if (how === 'there is no record of the day') await engine.executeRaw('DELETE FROM config WHERE key = $1', [record.key]);
    const before = await archivedPages(engine);
    const result = await run(`${OLD}T13:00:00Z`, more);
    expect(result).toMatchObject({ errors: [], written: 0 });
    expect(result.days.map(d => [d.status, d.message?.includes(slug)])).toEqual([['kept', true]]);
    expect((await archivedPages(engine)).filter(p => !p.slug.startsWith('conversations/days/'))).toEqual(before.filter(p => !p.slug.startsWith('conversations/days/')));
  }, 120_000);

  const nothing = { readers: [staticReader('claude-code', [])] };

  for (const kind of ['no folder', 'checkout'] as const) for (const how of ['only a deletion to record', 'new messages'] as const) test(`${kind}: a note under the name of a day index is left as it is by a run with ${how}`, async () => {
    const run = await source(kind);
    await run(`${OLD}T09:00:00Z`, first);
    const slug = (await oldDay())[0]!.slug;
    const read = async () => (kind === 'checkout' ? readFileSync(join(folder, `${INDEX}.md`), 'utf8') : (await archivedPages(engine)).find(p => p.slug === INDEX)!.body);
    if (kind === 'checkout') writeFileSync(join(folder, `${INDEX}.md`), note);
    else {
      await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [INDEX]);
      await op('put_page', { slug: INDEX, content: note });
    }
    const before = await read();
    if (how === 'new messages') expect(await run(`${OLD}T13:00:00Z`, more)).toMatchObject({ errors: [], written: 1, index_pages: [] });
    else {
      await remove(slug);
      const result = await run(`${OLD}T13:00:00Z`, more, nothing);
      expect(result).toMatchObject({ errors: [], written: 0, index_pages: [] });
      expect(result.info.join()).toContain(INDEX);
    }
    expect(await read()).toBe(before);
  }, 120_000);

  for (const [change, edit] of [['a line', (text: string) => `${text}\nmy own line\n`], ['a link', (text: string) => text.replace(/\[\[.+\]\]/, '[[my own line]]')]] as const) test(`in a checkout a day index somebody is editing (${change}) is left as it is until the change is committed, and one an earlier run could not commit is written`, async () => {
    const run = await source('checkout');
    await run(`${OLD}T09:00:00Z`, first);
    const file = join(folder, `${INDEX}.md`);
    const saved = readFileSync(file, 'utf8');
    const edited = edit(saved);
    expect(edited).toContain('my own line');
    writeFileSync(file, edited);
    await remove((await oldDay())[0]!.slug);
    expect((await run(`${OLD}T10:00:00Z`, first, nothing)).index_pages).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(edited);
    git('commit', '-q', '-m', 'my line', '--', `${INDEX}.md`);
    expect((await run(`${OLD}T11:00:00Z`, first, { ...nothing, commitPaths: async () => { throw new Error('no commit now'); } })).errors).toHaveLength(1);
    const uncommitted = readFileSync(file, 'utf8');
    expect(uncommitted).not.toContain('my own line');
    expect(git('show', `HEAD:${INDEX}.md`)).toContain('my own line');
    expect(await run(`${OLD}T12:00:00Z`, first, nothing)).toMatchObject({ errors: [], index_pages: [INDEX] });
    expect(git('show', `HEAD:${INDEX}.md`)).toBe(uncommitted.trim());
  }, 120_000);

  test('in a checkout the day index lists no day that was left out, and a run with nothing to write makes no commit', async () => {
    const run = await source('checkout');
    await run(`${OLD}T09:00:00Z`, first);
    const slug = (await oldDay())[0]!.slug;
    writeFileSync(join(folder, `${slug}.md`), note);
    git('commit', '-qam', 'use the name for a note');
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.archive.ledger.%'");
    const head = git('rev-parse', 'HEAD');
    const before = readFileSync(join(folder, `${INDEX}.md`), 'utf8');
    expect((await run(`${OLD}T13:00:00Z`, more)).days.map(d => d.status)).toEqual(['kept']);
    expect(readFileSync(join(folder, `${INDEX}.md`), 'utf8')).toBe(before);
    expect(git('rev-parse', 'HEAD')).toBe(head);
  }, 120_000);

  test('in a checkout an edited day page still counts as the day, and one whose frontmatter is broken is reported and left as it is', async () => {
    const run = await source('checkout');
    await run(`${OLD}T09:00:00Z`, first);
    const file = join(folder, `${(await oldDay())[0]!.slug}.md`);
    const good = readFileSync(file, 'utf8');
    const broken = good.replace('---\n', '---\nfoo: [unclosed\n');
    const as = (text: string) => { writeFileSync(file, text); git('commit', '-qam', 'edit'); };
    as(broken);
    expect((await run(`${OLD}T13:00:00Z`, more)).days.map(d => d.status)).toEqual(['kept']);
    expect(readFileSync(file, 'utf8')).toBe(broken);
    const unquoted = good.replace(/day: ['"]?(\d{4}-\d\d-\d\d)['"]?/g, 'day: $1');
    expect(unquoted).not.toBe(good);
    as(unquoted);
    expect((await run(`${OLD}T13:00:00Z`, more)).days.map(d => d.status)).toEqual(['written']);
    expect(readFileSync(file, 'utf8')).toContain('And the lid is teal.');
  }, 120_000);
});
