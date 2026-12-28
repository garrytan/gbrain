/**
 * A conversation day whose archive page the user deleted or purged is not saved again by itself: not on a later run,
 * not after a new message that day, not on a backfill or in unattended upkeep, and not once the deleted page is purged.
 * `restore_page`, `gbrain pages unpurge` and `gbrain transcripts archive allow` bring it back. A purged page that was
 * saved again since is named as still there by run, status and doctor. Synthetic sessions; PGLite, and Postgres
 * with DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeContext } from '../src/cli/main.ts';
import { checkTranscriptArchiveFreshness } from '../src/commands/doctor/checks/transcript-archive.ts';
import { runTranscriptsArchive } from '../src/commands/transcripts-archive.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer, startPersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { allowDeletedDay } from '../src/core/transcripts/archive-deleted.ts';
import { promotePendingLedger, readArchiveLedger, writeArchiveLedger } from '../src/core/transcripts/archive-pending.ts';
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

  test.each([['restored', false, false], ['unpurged', true, false], ['restored before a run by hand', false, true]] as const)('a day %s days later gets what was said while it was deleted from the next upkeep', async (_, purge, byHand) => {
    const turns = [...morning, noon, nextDay];
    const upkeep = (at: string) => local(() => runArchiveMaintenance(engine, { runner: 'test', now: new Date(`${at}:00:00Z`), readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns)])] }));
    const slug = await save();
    await remove(slug, purge);
    for (const at of ['2026-11-10T22', '2026-11-12T22', '2026-11-20T22']) expect((await upkeep(at)).record).toMatchObject({ status: 'ok', errors: [] });
    expect((await pages()).map(p => p.slug)).not.toContain(slug);
    await (purge ? op('unpurge_page', { slug }) : op('restore_page', { slug, force: true }));
    if (byHand) await archive('2026-11-21T08', turns);
    expect((await upkeep('2026-11-21T09')).record).toMatchObject({ status: 'ok', errors: [] });
    const body = (await pages()).find(p => p.slug === slug)?.body ?? '';
    for (const words of [SECRET, 'that is all for today']) expect(body.split(words).length).toBe(2);
    const state = await engine.getConfig('transcripts.archive.backfill_state');
    expect((await upkeep('2026-11-21T20')).record?.written).toBe(0);
    expect(JSON.parse(state!).through >= '2026-11-19').toBe(true);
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

  test('a page the archive itself replaced under a new name does not count as deleted', async () => {
    const group = (at: string, turns: Turn[]) => local(() => runTranscriptArchive(engine, { mode: 'run', now: new Date(`${at}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }),
      readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns, { chatType: 'group', verified: true })])] }));
    const slug = await save();
    const [old] = (await ledgerRows(engine)).filter(row => row.key.includes('.ledger.'));
    expect(await group('2026-11-10T10', morning)).toMatchObject({ errors: [], written: 1 });
    const moved = (await pages()).map(p => p.slug);
    expect(moved).not.toEqual([slug]);
    await engine.setConfig(old!.key, old!.value);
    expect(await group('2026-11-10T13', [...morning, noon])).toMatchObject({ errors: [], written: 1 });
    expect((await pages()).map(p => p.slug)).toEqual(moved);
    expect((await pages())[0]!.body).toContain('that is all for today');
  }, 120_000);

  const row = async (day = '2026-11-10') => (await readArchiveLedger(engine, 'conversations')).find(r => r.day === day)!;
  const long = (n: number): Turn[] => Array.from({ length: n }, (_, i): Turn => [i % 2 ? 'assistant' : 'user', new Date(Date.UTC(2026, 10, 10, 8, i)).toISOString(), `Part ${i}. ${`word${i} `.repeat(500)}`.trim()]);
  const purgeAll = () => local(() => purgeDeletedPagesCoordinated(engine, 0));

  test('a long day of which the user deleted one page stays as it is, also once that page is purged', async () => {
    await engine.setConfig('pages.max_bytes', '32768');
    expect(await archive('2026-11-10T09', long(20))).toMatchObject({ errors: [], written: 1 });
    const all = (await pages()).map(p => p.slug);
    expect(all.length).toBeGreaterThan(1);
    await remove(all[0]!, false);
    expect(status(await archive('2026-11-10T10', long(20)))).toBe('deleted');
    await purgeAll();
    expect(status(await archive('2026-11-10T13', [...long(20), noon]))).toBe('deleted');
    expect((await pages()).map(p => p.slug)).toEqual(all.slice(1));
    expect(await local(() => allowDeletedDay(engine, 'conversations', all[0]!))).toMatchObject({ slug: all[0]! });
    const rest = long(20).slice(0, 2);
    expect(status(await archive('2026-11-10T14', [...rest, noon]))).toBe('written');
    const text = (await pages()).map(p => p.body).join();
    for (const words of ['Part 0.', 'Part 19.', 'that is all for today']) expect(text).toContain(words);
    await engine.unsetConfig('pages.max_bytes');
  }, 180_000);

  test('a page the archive removed itself does not count, whatever became of the write that replaced it', async () => {
    const slug = await save();
    const before = await row();
    await remove(slug, false);
    await writeArchiveLedger(engine, { ...before, replaced: [slug] });
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('written');
    expect((await row()).replaced).toBeUndefined();
    await remove(slug, false);
    expect(status(await archive('2026-11-10T14', [...morning, noon]))).toBe('deleted');
  }, 120_000);

  test('a page the archive was to remove but left counts again', async () => {
    const slug = await save();
    await writeArchiveLedger(engine, { ...await row(), replaced: [slug] });
    await archive('2026-11-10T10', morning);
    expect((await row()).replaced).toBeUndefined();
    await remove(slug, false);
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('deleted');
  }, 120_000);

  test('a day renamed only in part stays deleted when the user deletes the page with the new name', async () => {
    const slug = await save();
    const old = await row();
    const next = slug.replace(/[^/]+$/, 'group-00000000-00000000');
    const { frontmatter } = (await pages())[0]!;
    await op('put_page', { slug: next, content: `---\n${Object.entries(frontmatter).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n\nThe same day.\n` });
    await writeArchiveLedger(engine, { ...old, pending: { requests: [], hash: 'h', complete: false, slug: next, parts: 1, messages: 2, ids: old.ids, partial_commit: true, stale_slugs: [slug] } });
    await remove(next, false);
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('deleted');
  }, 120_000);

  test('a purge counts for a page the archive was to remove, and a finished write takes its notes along', async () => {
    const slug = await save();
    const saved = await row();
    expect(promotePendingLedger({ ...saved, replaced: [slug], pending: { requests: [], hash: 'h', complete: true, slug } }).replaced).toBeUndefined();
    await writeArchiveLedger(engine, { ...saved, replaced: [slug] });
    await remove(slug, true);
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('deleted');
  }, 120_000);

  test('another page under the name of a purged day is left as it is', async () => {
    const slug = await save();
    await remove(slug, true);
    await op('put_page', { slug, content: '---\ntype: note\ntitle: Garden\n---\n\nPlant the beans in May.\n' });
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('deleted');
    expect((await archivedPages(engine)).find(p => p.slug === slug)!.body).toContain('Plant the beans');
  }, 120_000);

  test.each([['deleted', false], ['purged', true]] as const)('a day %s while the run is reading the chats is not saved again', async (_, purge) => {
    const slug = await save();
    const run = await local(() => runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-10T13:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }),
      readers: [{ harness: 'claude-code', name: 'claude-code', list: async () => { await remove(slug, purge); return [conversation('claude-code', KEY, [...morning, noon])]; } }] }));
    expect(run).toMatchObject({ errors: [], written: 0 });
    expect(status(run)).toBe('deleted');
    expect(await pages()).toEqual([]);
    expect((await row()).deleted).toBe(purge ? 'purged' : 'deleted');
  }, 120_000);

  test('a page that was saved although the rest of its write failed stays deleted too', async () => {
    const slug = await save();
    const { hash, complete, slug: _, parts, messages, ids, ...key } = await row();
    await writeArchiveLedger(engine, { ...key, pending: { requests: [], hash: hash!, complete: complete!, slug, parts, messages, ids, partial_commit: true, incomplete: true } });
    await remove(slug, false);
    expect(status(await archive('2026-11-10T13', [...morning, noon]))).toBe('deleted');
    expect(await archiveStatus(engine, { readers: [] })).toMatchObject({ deleted: [{ day: '2026-11-10', slug }] });
    await purgeAll();
    expect(status(await archive('2026-11-10T14', [...morning, noon]))).toBe('deleted');
    expect(await local(() => allowDeletedDay(engine, 'conversations', slug))).toMatchObject({ slug });
    expect(status(await archive('2026-11-10T15', [...morning, noon]))).toBe('written');
  }, 120_000);

  test('a day allowed again keeps the times its messages were saved with', async () => {
    const slug = await save();
    const times = morning.map(turn => turn[1]);
    await writeArchiveLedger(engine, { ...await row(), times });
    await remove(slug, false);
    await archive('2026-11-10T10', morning);
    const { ids } = await row();
    await local(() => allowDeletedDay(engine, 'conversations', slug));
    const after = await row();
    expect(after).toMatchObject({ ids, times });
    expect(after.hash).toBeUndefined();
    expect(status(await archive('2026-11-10T13', morning, { backfill: true }))).toBe('written');
    expect((await pages()).map(p => p.slug)).toEqual([slug]);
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

  /** An earlier version did not look for the purge record, so its next run saved the day again. */
  const byEarlierVersion = async (turns: Turn[]) => {
    await engine.executeRaw("UPDATE page_purges SET slug = 'unseen/' || slug");
    expect(status(await archive('2026-11-10T12', turns))).toBe('written');
    await engine.executeRaw("UPDATE page_purges SET slug = replace(slug, 'unseen/', '')");
  };
  /** What a run, `status` and `doctor` tell the owner. */
  const told = async (at: string, turns: Turn[]) => {
    const run = await archive(at, turns);
    expect(status(run)).toBe('deleted');
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await local(() => runTranscriptsArchive(engine, ['status']));
      const doctor = await local(() => checkTranscriptArchiveFreshness(engine, { readers: [], nowMs: Date.parse('2026-11-10T14:00:00Z') }));
      return { run: run.info.join('\n'), status: log.mock.calls.map(call => String(call[0])).join('\n'), doctor: doctor.message, record: await archiveStatus(engine, { readers: [] }) };
    } finally { log.mockRestore(); }
  };
  const NOTE = '1 page(s) you purged were saved again since and are still there';

  test('a purged page an earlier version saved again is named as still there until the owner removes it', async () => {
    const slug = await save();
    await remove(slug, true);
    await byEarlierVersion([...morning, noon]);
    const there = await told('2026-11-10T13', [...morning, noon]);
    expect(there.run).toContain(NOTE);
    expect(there.doctor).toContain(NOTE);
    expect(there.status).toContain('still there: ' + slug);
    expect(there.status).toContain(`gbrain delete ${slug} --purge --source-id conversations --dry-run`);
    expect(there.status).toContain(`gbrain pages unpurge ${slug} --source conversations`);
    expect(there.status).not.toContain('not saved again');
    expect(there.record).toMatchObject({ archived_days: 0, deleted: [{ slug }], still_there: [slug] });
    expect((await pages()).map(p => [p.slug, p.body.includes(SECRET)])).toEqual([[slug, true]]);

    await remove(slug, true);
    const gone = await told('2026-11-10T14', [...morning, noon]);
    expect(JSON.stringify(gone)).not.toContain('still there');
    expect(gone.status).toContain('deleted by you, not saved again: ' + slug);
    expect(gone.record.still_there).toEqual([]);
    expect(await pages()).toEqual([]);
  }, 120_000);

  test('a purged page an earlier version saved again counts as saved once the purge is taken back', async () => {
    const slug = await save();
    await remove(slug, true);
    await byEarlierVersion([...morning, noon]);
    await told('2026-11-10T13', [...morning, noon]);
    await op('unpurge_page', { slug });
    expect(status(await archive('2026-11-10T14', [...morning, noon, ['user', '2026-11-10T13:30:00.000Z', 'One more thing.']]))).toBe('written');
    expect((await pages())[0]!.body).toContain('One more thing.');
    expect(await archiveStatus(engine, { readers: [] })).toMatchObject({ archived_days: 1, deleted: [], still_there: [] });
  }, 120_000);

  test.each(['a cleaned copy', 'another note'])('%s the user saved under the name of a purged day is not called still there', async (what) => {
    const slug = await save();
    const { frontmatter, body } = (await pages())[0]!;
    await remove(slug, true);
    const own = what === 'another note' ? { frontmatter: { type: 'note', title: 'Garden' }, body: 'Plant the beans in May.' } : { frontmatter, body: body.replace(SECRET, 'left out') };
    await op('put_page', { slug, content: `---\n${Object.entries(own.frontmatter).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n\n${own.body}\n` });
    const text = await told('2026-11-10T13', [...morning, noon]);
    expect(JSON.stringify(text)).not.toContain('still there');
    expect(text.record.still_there).toEqual([]);
  }, 120_000);

  test('in a Git checkout, where a page does not say who saved it, status has the owner read it before any step that removes it', async () => {
    const slug = await save();
    const { frontmatter, body } = (await pages())[0]!;
    await remove(slug, true);
    await op('put_page', { slug, content: `---\n${Object.entries(frontmatter).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n\n${body.replace(SECRET, 'left out')}\n` });
    await engine.executeRaw("UPDATE pages SET ingested_via = NULL, source_path = slug || '.md' WHERE slug = $1", [slug]);
    const text = await told('2026-11-10T13', [...morning, noon]);
    expect(text.doctor).toContain(NOTE);
    expect(JSON.stringify([text.run, text.status, text.doctor])).not.toContain('earlier version');
    const steps = text.status.split('\n').filter(line => line.includes('gbrain ') && line.includes(slug));
    expect(steps[0]).toContain(`gbrain get ${slug} --source-id conversations`);
    expect(steps.findIndex(line => line.includes('gbrain delete'))).toBeGreaterThan(0);
    expect(text.status).toContain("if you want it as it is, leave it: the archive doesn't change it");
    expect((await pages()).map(p => p.body.includes('left out') && !p.body.includes(SECRET))).toEqual([true]);
  }, 120_000);

  test.each([['deleted', false], ['purged', true]] as const)('of a long day status names the page that was %s, not one that is there', async (_, purge) => {
    await engine.setConfig('pages.max_bytes', '32768');
    await archive('2026-11-10T09', long(20));
    const second = (await pages()).map(p => p.slug).find(slug => slug.endsWith('-p2'))!;
    await remove(second, purge);
    const gone = await told('2026-11-10T13', [...long(20), noon]);
    expect(gone.record).toMatchObject({ deleted: [{ slug: second }], still_there: [] });
    expect(gone.status).toContain('not saved again: ' + second);
    await engine.unsetConfig('pages.max_bytes');
  }, 180_000);
});
