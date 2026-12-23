/**
 * What the archive leaves alone: a normal run never writes a day before its range again, a preview writes nothing, and a
 * page somebody else put under the name of a chat day is not written over. Synthetic sessions; PGLite, and Postgres with
 * DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeContext } from '../src/cli/main.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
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
  const remove = async (slug: string) => {
    if (!synced()) return op('delete_page', { slug, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'conversations' }))?.revision });
    rmSync(join(folder, `${slug}.md`), { force: true });
    return engine.softDeletePage(slug, { sourceId: 'conversations' });
  };
  const restore = async (slug: string, file: string | undefined) => {
    if (!synced()) return op('restore_page', { slug, force: true });
    if (file) writeFileSync(join(folder, `${slug}.md`), file);
    return engine.restorePage(slug, { sourceId: 'conversations' });
  };
  const expire = () => engine.executeRaw('DELETE FROM pages WHERE deleted_at IS NOT NULL');
  const oldDay = async () => (await archivedPages(engine)).filter(p => p.slug.includes(`/${OLD}/`));
  const files = () => (existsSync(folder) ? execFileSync('find', [folder, '-name', '*.md', '-path', `*${OLD}/*`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(f => readFileSync(f, 'utf8')) : []);
  const saved = async (run: Awaited<ReturnType<typeof source>>) => {
    expect(await run(`${OLD}T09:00:00Z`, first)).toMatchObject({ errors: [], written: 1 });
    await run('2026-02-12T09:00:00Z', first);
    return (await oldDay())[0]!.slug;
  };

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
