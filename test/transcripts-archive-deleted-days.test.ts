/**
 * A conversation day whose archive page the user deleted or purged is not saved again by itself: not on a later run,
 * not after a new message that day, not on a backfill or in unattended upkeep, and not once the deleted page is purged.
 * `restore_page`, `gbrain pages unpurge` and `gbrain transcripts archive allow` bring it back. Synthetic sessions; PGLite,
 * and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeContext } from '../src/cli/main.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer, startPersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { allowDeletedDay } from '../src/core/transcripts/archive-deleted.ts';
import { runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { ARCHIVE_TIMEZONE_KEY, archiveStatus, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, ledgerRows, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const KEY = 'session-widget-plan';
const SECRET = 'the widget code is marigold';
const morning: Turn[] = [['user', '2026-11-10T08:00:00.000Z', SECRET], ['assistant', '2026-11-10T08:01:00.000Z', 'Marigold it is.']];
const noon: Turn = ['user', '2026-11-10T12:00:00.000Z', 'Thanks, that is all for today.'];
const nextDay: Turn = ['user', '2026-11-11T08:00:00.000Z', 'Now the launch date.'];

for (const backend of testBackends()) for (const managed of [false, true]) describe(`[${backend}] ${managed ? 'a writer-claimed' : 'an unclaimed'} brain`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;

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
    await stopPersistenceConsumer(engine);
    await disposePersistenceConsumer(engine);
    if (engine instanceof PGLiteEngine) await resetPgliteState(engine);
    else {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await truncateCascade(engine, ['sources', 'op_checkpoints', 'persistence_requests']);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'transcripts.%' OR key LIKE 'brain.%'");
      await engine.executeRaw('DELETE FROM page_purges');
    }
    home = mkdtempSync(join(tmpdir(), 'gbrain-archive-deleted-'));
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`);
    if (managed) await withEnv({ GBRAIN_HOME: home }, () => registerLocalWriter(engine, 'cli'));
    return () => rmSync(home, { recursive: true, force: true });
  });

  const local = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  const ctx = () => makeContext(engine, { source: 'conversations', dry_run: false });
  const archive = (at: string, turns: Turn[], opts: { harness?: 'claude-code' | 'codex' | 'gemini-cli'; backfill?: boolean } = {}) => {
    const harness = opts.harness ?? 'claude-code';
    return local(() => runTranscriptArchive(engine, { ...(opts.backfill ? { mode: 'backfill' as const, from: '2026-11-09', to: at.slice(0, 10) } : { mode: 'run' as const }),
      readers: [staticReader(harness, [conversation(harness, KEY, turns)])], now: new Date(`${at}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
  };
  const pages = async () => (await archivedPages(engine)).filter(p => !p.slug.startsWith('conversations/days/'));
  const op = (name: string, params: Record<string, unknown>) => local(async () => operations.find(o => o.name === name)!.handler(await ctx(), { source_id: 'conversations', ...params }));
  const remove = async (slug: string, purge: boolean) => {
    const revision = (await engine.readPageSnapshot(slug, { sourceId: 'conversations' }))?.revision;
    await op('delete_page', { slug, ...(purge ? { purge: true } : {}), expected_revision: revision });
    expect((await pages()).map(p => p.slug)).not.toContain(slug);
  };
  const save = async (harness?: 'claude-code' | 'codex' | 'gemini-cli') => {
    expect(await archive('2026-11-10T09', morning, { harness })).toMatchObject({ errors: [], written: 1 });
    return (await pages())[0]!.slug;
  };

  const status = (run: Awaited<ReturnType<typeof archive>>, day = '2026-11-10') => run.days.find(d => d.day === day)?.status;

  for (const harness of ['claude-code', 'codex', 'gemini-cli'] as const) test.each([['deleted', false], ['purged', true]] as const)(`a ${harness} day the user %s stays gone on every later run`, async (_, purge) => {
    await remove(await save(harness), purge);
    const stays = async (at: string, turns: Turn[], backfill = false) => {
      const run = await archive(at, turns, { harness, backfill });
      expect(run).toMatchObject({ errors: [], held: 0 });
      expect(status(run)).toBe('deleted');
      expect(run.info.join()).toContain('1 conversation day(s) whose page you deleted were left out');
      for (const page of await archivedPages(engine)) expect(JSON.stringify(page)).not.toMatch(/marigold|\/2026-11-10\//i);
      return run;
    };
    await stays('2026-11-10T09', morning);
    await stays('2026-11-10T13', [...morning, noon]);
    expect(await stays('2026-11-11T09', [...morning, noon, nextDay])).toMatchObject({ written: 1 });
    expect((await pages()).map(p => p.frontmatter.date)).toEqual(['2026-11-11']);
    await stays('2026-11-13T09', [...morning, noon, nextDay], true);
    expect(JSON.stringify(await ledgerRows(engine))).not.toMatch(/marigold/i);
  }, 120_000);

  test.each([['deleted', false], ['purged', true]] as const)('unattended upkeep does not save a %s day again, in its forward run or its backfill', async (_, purge) => {
    await remove(await save(), purge);
    const upkeep = (at: string, turns: Turn[]) => local(() => runArchiveMaintenance(engine, { runner: 'serve', now: new Date(`${at}:00:00Z`), readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns)])] }));
    expect((await upkeep('2026-11-10T13', [...morning, noon])).record).toMatchObject({ status: 'ok', written: 0, errors: [] });
    expect((await upkeep('2026-11-11T09', [...morning, noon, nextDay])).record).toMatchObject({ status: 'ok', written: 1, errors: [] });
    expect((await upkeep('2026-11-20T09', [...morning, noon, nextDay])).record).toMatchObject({ status: 'ok', errors: [], backfill: { done: true } });
    expect((await pages()).map(p => p.frontmatter.date)).toEqual(['2026-11-11']);
  }, 120_000);

  test('a deleted day stays gone once its page is purged after the restore window', async () => {
    const slug = await save();
    await remove(slug, false);
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('deleted');
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '30 days' WHERE slug = $1", [slug]);
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`);
    await local(() => purgeDeletedPagesCoordinated(engine, 72));
    expect(await engine.executeRaw('SELECT 1 FROM pages WHERE slug = $1', [slug])).toEqual([]);
    expect(status(await archive('2026-11-12T09', [...morning, noon, nextDay]))).toBe('deleted');
    expect(await local(() => allowDeletedDay(engine, 'conversations', slug))).toMatchObject({ slug, day: '2026-11-10' });
    expect(status(await archive('2026-11-12T10', [...morning, noon, nextDay]))).toBe('written');
    expect((await pages()).map(p => p.slug)).toContain(slug);
  }, 120_000);

  test('a restored page goes on growing', async () => {
    const slug = await save();
    await remove(slug, false);
    expect(status(await archive('2026-11-10T10', morning))).toBe('deleted');
    await op('restore_page', { slug, force: true });
    expect(await archive('2026-11-10T13', [...morning, noon])).toMatchObject({ errors: [], written: 1 });
    const page = (await pages()).find(p => p.slug === slug)!;
    expect(page.body).toContain(SECRET);
    expect(page.body).toContain('that is all for today');
    expect((await archivedPages(engine)).find(p => p.slug === 'conversations/days/2026-11-10')!.body).toContain(slug);
  }, 120_000);

  test('a purged day comes back after unpurge, not through allow', async () => {
    const slug = await save();
    await remove(slug, true);
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('deleted');
    expect(await local(() => allowDeletedDay(engine, 'conversations', slug))).toMatchObject({ purged: slug });
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('deleted');
    await op('unpurge_page', { slug });
    expect(status(await archive('2026-11-10T14', [...morning, noon]))).toBe('written');
  }, 120_000);

  test('a page of something else under the name of a deleted day is left as it is', async () => {
    const slug = await save();
    await remove(slug, false);
    expect(status(await archive('2026-11-10T10', morning))).toBe('deleted');
    await local(() => purgeDeletedPagesCoordinated(engine, 0));
    await op('put_page', { slug, content: '---\ntype: note\ntitle: Garden\n---\n\nPlant the beans in May.\n' });
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('deleted');
    expect((await archivedPages(engine)).find(p => p.slug === slug)!.body).toContain('Plant the beans');
  }, 120_000);

  test('a dry run marks nothing, and status lists a deleted day apart from the archived ones', async () => {
    const slug = await save();
    await remove(slug, false);
    const before = await ledgerRows(engine);
    const dry = await local(() => runTranscriptArchive(engine, { mode: 'run', dryRun: true, readers: [staticReader('claude-code', [conversation('claude-code', KEY, morning)])], now: new Date('2026-11-10T10:00:00Z') }));
    expect(status(dry)).toBe('deleted');
    expect(await ledgerRows(engine)).toEqual(before);
    await archive('2026-11-10T10', morning);
    expect(await archiveStatus(engine, { readers: [] })).toMatchObject({ archived_days: 0, deleted: [{ harness: 'claude-code', day: '2026-11-10', slug }] });
  }, 120_000);
});
