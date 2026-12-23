/**
 * A conversation day the user deleted or purged stays gone: the archive never saves it again by itself, on a later run,
 * after a new message that day, or on a backfill. What gbrain or the chat tool takes away itself does not count as
 * deleted. `gbrain restore` and `gbrain transcripts archive allow` bring the day back. Synthetic sessions; PGLite, and
 * Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { makeContext } from '../src/cli/main.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import type { ExtractedFact } from '../src/core/facts/extract.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer, startPersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { allowDeletedDay } from '../src/core/transcripts/archive-deleted.ts';
import { runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, ledgerRows, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { waitFor } from './helpers/wait-for.ts';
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
  /** A change past the coordinator. */
  const directly = async (change: () => Promise<unknown>) => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await change();
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = ${managed} WHERE singleton = 1`);
  };
  const save = async (harness?: 'claude-code' | 'codex' | 'gemini-cli') => {
    expect(await archive('2026-11-10T09', morning, { harness })).toMatchObject({ errors: [], written: 1 });
    return (await pages())[0]!.slug;
  };

  for (const harness of ['claude-code', 'codex', 'gemini-cli'] as const) test.each([['deleted', false], ['purged', true]] as const)(`a ${harness} day the user %s stays gone on every later run`, async (_, purge) => {
    const slug = await save(harness);
    await remove(slug, purge);
    const stays = async (at: string, turns: Turn[], backfill = false) => {
      const run = await archive(at, turns, { harness, backfill });
      expect(run).toMatchObject({ errors: [], held: 0 });
      expect(run.days.find(d => d.day === '2026-11-10')?.status).toBe('deleted');
      expect(run.info.join()).toContain('1 conversation day(s) you deleted were not saved again');
      for (const page of await archivedPages(engine)) expect(JSON.stringify(page)).not.toMatch(/marigold|\/2026-11-10\//i);
      return run;
    };
    await stays('2026-11-10T09', morning);
    await stays('2026-11-10T13', [...morning, noon]);
    expect(await stays('2026-11-11T09', [...morning, noon, nextDay])).toMatchObject({ written: 1 });
    expect((await pages()).map(p => p.frontmatter.date)).toEqual(['2026-11-11']);
    await stays('2026-11-12T09', [...morning, noon, nextDay]);
    await stays('2026-11-13T09', [...morning, noon, nextDay], true);
    expect(JSON.stringify(await ledgerRows(engine))).not.toMatch(/marigold/i);
  }, 120_000);

  test.each([['deleted', false], ['purged', true]] as const)('unattended upkeep does not save a %s day again, in its forward run or its backfill', async (_, purge) => {
    await remove(await save(), purge);
    const upkeep = (at: string, turns: Turn[]) => local(() => runArchiveMaintenance(engine, { runner: 'serve', now: new Date(`${at}:00:00Z`), readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns)])] }));
    expect((await upkeep('2026-11-10T13', [...morning, noon])).record).toMatchObject({ status: 'ok', written: 0, errors: [] });
    expect((await upkeep('2026-11-11T09', [...morning, noon, nextDay])).record).toMatchObject({ status: 'ok', written: 1, errors: [] });
    expect((await upkeep('2026-11-20T09', [...morning, noon, nextDay])).record).toMatchObject({ status: 'ok', written: 0, errors: [] });
    expect((await pages()).map(p => p.frontmatter.date)).toEqual(['2026-11-11']);
  }, 120_000);

  test('a page of something else under the name of a deleted day is not the day, and is left as it is', async () => {
    const slug = await save();
    await remove(slug, true);
    await op('put_page', { slug, content: '---\ntype: note\ntitle: Garden\n---\n\nPlant the beans in May.\n' });
    const note = async () => (await archivedPages(engine)).find(p => p.slug === slug)!.body;
    const before = await note();
    for (const [at, turns, backfill] of [['2026-11-10T13', [...morning, noon], false], ['2026-11-12T09', [...morning, noon, nextDay], true]] as const) {
      const run = await archive(at, [...turns], { backfill });
      expect(run).toMatchObject({ errors: [] });
      expect(run.days.find(d => d.day === '2026-11-10')?.status).toBe('deleted');
      expect(await note()).toBe(before);
    }
  }, 120_000);

  test('the same day of a chat in another tool does not count as the deleted day', async () => {
    const slug = await save('claude-code');
    expect(await archive('2026-11-10T09', morning, { harness: 'codex' })).toMatchObject({ errors: [], written: 1 });
    await remove(slug, false);
    expect((await archive('2026-11-10T13', [...morning, noon])).days.map(d => d.status)).toEqual(['deleted']);
    expect(await archive('2026-11-10T13', [...morning, noon], { harness: 'codex' })).toMatchObject({ errors: [], written: 1 });
    expect((await pages()).map(p => p.slug.split('/')[1])).toEqual(['codex']);
  }, 120_000);

  test('a restored day goes on growing', async () => {
    const slug = await save();
    await remove(slug, false);
    await archive('2026-11-10T13', [...morning, noon]);
    await op('restore_page', { slug, force: true });
    expect(await archive('2026-11-10T14', [...morning, noon])).toMatchObject({ errors: [], written: 1 });
    expect((await pages()).map(p => p.body).join()).toContain('that is all for today');
    expect((await archivedPages(engine)).find(p => p.slug.startsWith('conversations/days/'))!.body).toContain(slug);
    expect((await archive('2026-11-11T09', [...morning, noon])).days.map(d => d.status)).not.toContain('deleted');
  }, 120_000);

  test.each([['deleted', false], ['purged', true]] as const)('the owner can allow a %s day again; nothing else is allowed by it', async (_, purge) => {
    const slug = await save();
    const allow = (name: string) => local(async () => allowDeletedDay(await ctx(), { slug: name }));
    expect(await allow(slug)).toBeNull();
    await remove(slug, purge);
    await archive('2026-11-10T13', [...morning, noon]);
    expect(await allow('conversations/claude-code/2026-11-10/other-0000')).toBeNull();
    expect(await allow(slug)).toEqual({ slug, harness: 'claude-code', day: '2026-11-10', source_id: 'conversations' });
    expect(await archive('2026-11-10T14', morning)).toMatchObject({ errors: [], written: 1 });
    expect((await pages()).map(p => p.body).join()).toContain(SECRET);
  }, 120_000);

  test('the owner can allow a day again that was purged under another name', async () => {
    const slug = await save();
    await directly(() => engine.updateSlug(slug, 'notes/widget-plan', { sourceId: 'conversations' }));
    await remove('notes/widget-plan', true);
    expect((await archive('2026-11-10T13', [...morning, noon])).days.map(d => d.status)).toEqual(['deleted']);
    expect(await local(async () => allowDeletedDay(await ctx(), { slug }))).toMatchObject({ slug });
    expect(await archive('2026-11-10T14', [...morning, noon])).toMatchObject({ errors: [], written: 1 });
    expect((await pages()).map(p => p.slug)).toEqual([slug]);
  }, 120_000);

  test('allowing a moved day again lets no other page back in that was purged under its former name', async () => {
    const slug = await save();
    await directly(() => engine.updateSlug(slug, 'notes/widget-plan', { sourceId: 'conversations' }));
    const note = '---\ntype: note\ntitle: Widget list\nid: widget-list\n---\n\nThe spare lids are in the shed.\n';
    await op('put_page', { slug, content: note });
    await remove(slug, true);
    const purges = () => engine.executeRaw<{ slug: string }>('SELECT DISTINCT slug FROM page_purges ORDER BY slug').then(rows => rows.map(r => r.slug));
    await remove('notes/widget-plan', true);
    expect(await purges()).toEqual([slug, 'notes/widget-plan']);
    expect((await archive('2026-11-10T13', [...morning, noon])).days.map(d => d.status)).toEqual(['deleted']);
    expect(await local(async () => allowDeletedDay(await ctx(), { slug }))).toMatchObject({ slug });
    expect(await purges()).toEqual([slug]);
  }, 120_000);

  test('a day that is live and whose moved copy was purged says how its next part gets in', async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    const slug = await save();
    await directly(() => engine.updateSlug(slug, 'notes/widget-plan', { sourceId: 'conversations' }));
    expect((await archive('2026-11-10T13', [...morning, noon])).days.map(d => d.status)).toEqual(['written']);
    await remove('notes/widget-plan', true);
    const grown = await archive('2026-11-10T14', [...longDay(12), noon]);
    expect(grown.days.map(d => d.status)).toEqual(['error']);
    expect(grown.errors.map(e => e.message).join()).toContain('gbrain pages unpurge notes/widget-plan');
    expect((await pages()).map(p => p.slug)).toEqual([slug]);
  }, 120_000);

  test.each([['deleted', false], ['purged', true]] as const)('a fact taken from a day goes with the day when it is %s', async (_, purge) => {
    const slug = await save();
    const claim = 'The widget code is marigold.';
    const extractor = async () => [{ fact: claim, kind: 'fact', confidence: 0.9, entity_slug: 'projects/widget', source: 'test', notability: 'high' } as ExtractedFact];
    const extracted = await local(() => runExtractConversationFactsCore(engine, { sourceId: 'conversations', slugs: [slug], sleepMs: 0, overrideDisabled: true, workers: 1, extractor }));
    expect(extracted).toMatchObject({ pages_failed: 0, facts_inserted: 1 });
    const facts = (live: boolean) => engine.executeRaw(`SELECT f.id FROM facts f WHERE f.fact = $1 ${live ? 'AND f.expired_at IS NULL AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL)' : ''}`, [claim]);
    expect(await facts(true)).toHaveLength(1);
    await remove(slug, purge);
    await archive('2026-11-11T09', [...morning, noon]);
    expect(await facts(true)).toEqual([]);
    expect(await facts(false)).toHaveLength(purge ? 0 : 1);
  }, 120_000);

  test('a day the chat tool shortened keeps its page, and does not count as deleted', async () => {
    await save();
    expect((await archive('2026-11-10T13', [noon])).days.map(d => d.status)).toContain('kept');
    expect((await archive('2026-11-10T14', [...morning, noon])).written).toBe(1);
    expect((await pages()).map(p => p.body).join()).toContain(SECRET);
  }, 120_000);

  test('deleting one part of a long day keeps the day from being written over what is left', async () => {
    const slug = await save();
    const [row] = (await ledgerRows(engine)).filter(r => r.key.includes('.ledger.'));
    await engine.setConfig(row!.key, JSON.stringify({ ...JSON.parse(row!.value), parts: 2 }));
    expect((await archive('2026-11-10T13', [...morning, noon])).days.map(d => d.status)).toEqual(['deleted']);
    expect((await pages()).map(p => [p.slug, p.body.includes('that is all for today')])).toEqual([[slug, false]]);
  }, 120_000);

  test.skipIf(!managed).each([['deleted', false], ['purged', true]] as const)('a day %s after a queued update of it stays gone', async (_, purge) => {
    const slug = await save();
    const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { tickPromise?: Promise<void>; doTick?: () => Promise<void>; wake(now: boolean): void };
    consumer.doTick = async () => {};
    await consumer.tickPromise;
    const queued = await local(() => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', [conversation('claude-code', KEY, [...morning, noon])])], now: new Date('2026-11-10T13:00:00Z'),
      deadlineAtMs: Date.now() + 1_500, makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    expect(queued.accepted).toBeGreaterThanOrEqual(1);
    delete consumer.doTick;
    consumer.wake(true);
    await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')")).length === 0, { timeoutMs: 30_000, label: 'the queued update ends' });
    await remove(slug, purge);
    expect((await archive('2026-11-10T14', [...morning, noon])).days.map(d => d.status)).toEqual(['deleted']);
    expect((await archive('2026-11-11T09', [...morning, noon])).days.map(d => d.status)).toEqual(['deleted']);
    expect(await pages()).toEqual([]);
  }, 120_000);

  test.skipIf(!managed).each([['with', true], ['without', false]] as const)('a day whose first save was only accepted stays gone once it is deleted and past its restore window, %s a run in between', async (_, between) => {
    const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { tickPromise?: Promise<void>; doTick?: () => Promise<void>; wake(now: boolean): void };
    consumer.doTick = async () => {};
    await consumer.tickPromise;
    const run = (at: string, opts: { backfill?: boolean; deadlineAtMs?: number } = {}) => local(() => runTranscriptArchive(engine, { ...(opts.backfill ? { mode: 'backfill' as const, from: '2026-11-09', to: '2026-11-14' } : { mode: 'run' as const }),
      readers: [staticReader('claude-code', [conversation('claude-code', KEY, morning)])], now: new Date(`${at}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }), ...(opts.deadlineAtMs ? { deadlineAtMs: opts.deadlineAtMs } : {}) }));
    expect((await run('2026-11-10T09', { deadlineAtMs: Date.now() + 1_500 })).accepted).toBe(1);
    delete consumer.doTick;
    consumer.wake(true);
    await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')")).length === 0, { timeoutMs: 30_000, label: 'the first save publishes' });
    await remove((await pages())[0]!.slug, false);
    if (between) expect((await run('2026-11-10T14')).days.map(d => d.status)).toEqual(['deleted']);
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.executeRaw('DELETE FROM pages WHERE deleted_at IS NOT NULL');
    await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    for (const backfill of [false, true, true]) {
      expect((await run('2026-11-14T09', { backfill })).days.map(d => d.status)).toEqual(backfill ? ['deleted'] : []);
      expect(await pages()).toEqual([]);
    }
  }, 120_000);

  test.skipIf(!managed).each([['deleted', 'no run'], ['deleted and past its restore window', 'no run'], ['deleted and past its restore window', 'a run'], ['purged', 'no run']] as const)('a later part of a long day whose first save was only accepted stays gone once it is %s, with %s in between', async (how, between) => {
    await engine.setConfig('pages.max_bytes', '50000');
    const long: Turn[] = [...morning, ...Array.from({ length: 12 }, (_, i): Turn => ['user', `2026-11-10T08:${10 + i}:00.000Z`, `Note ${i}: ${'the lid is teal. '.repeat(300)}`])];
    const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { tickPromise?: Promise<void>; doTick?: () => Promise<void>; wake(now: boolean): void };
    consumer.doTick = async () => {};
    await consumer.tickPromise;
    const run = (at: string, turns: Turn[], deadlineAtMs?: number) => local(() => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns)])], now: new Date(`${at}:00:00Z`),
      ...(deadlineAtMs ? { deadlineAtMs } : {}), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    expect((await run('2026-11-10T09', long, Date.now() + 1_500)).days.map(d => d.status)).toEqual(['accepted']);
    delete consumer.doTick;
    consumer.wake(true);
    await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')")).length === 0, { timeoutMs: 30_000, label: 'the first save publishes' });
    const [slug, part] = (await pages()).map(p => p.slug).sort();
    expect(part).toBe(`${slug}-p2`);
    await remove(part!, how === 'purged');
    if (between === 'a run') expect((await run('2026-11-10T12', long)).days.map(d => d.status)).toEqual(['deleted']);
    if (how.endsWith('window')) {
      await directly(() => engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE deleted_at IS NOT NULL"));
      expect((await local(() => purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true }))).slugs).toEqual([part]);
    }
    const before = await pages();
    for (const at of ['2026-11-10T13', '2026-11-10T14']) {
      expect((await run(at, [...long, noon])).days.map(d => d.status)).toEqual(['deleted']);
      expect(await pages()).toEqual(before);
    }
  }, 120_000);

  const longDay = (notes: number): Turn[] => [...morning, ...Array.from({ length: notes }, (_, i): Turn => ['user', `2026-11-10T08:${10 + i}:00.000Z`, `Note ${i}: ${'the lid is teal. '.repeat(300)}`])];
  const staysGone = async (part: string, how: string, turns: Turn[]) => {
    await remove(part, how === 'purged');
    if (how.endsWith('window')) {
      await directly(() => engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE deleted_at IS NOT NULL"));
      expect((await local(() => purgeDeletedPagesCoordinated(engine, 72, { allowBulkPurge: true }))).slugs).toEqual([part]);
    }
    const before = await pages();
    for (const at of ['2026-11-10T13', '2026-11-10T14']) {
      expect((await archive(at, [...turns, noon])).days.map(d => d.status)).toEqual(['deleted']);
      expect(await pages()).toEqual(before);
    }
  };

  for (const [queued, removed] of [['', '-p2'], ['-p2', ''], ['-p3', '-p2']] as const) test.skipIf(!managed).each(['deleted', 'deleted and past its restore window', 'purged'] as const)(`part ${removed.slice(2) || 1} of a long day saved at once while part ${queued.slice(2) || 1} was only accepted stays gone once it is %s`, async how => {
    await engine.setConfig('pages.max_bytes', '50000');
    const turns = longDay(queued === '-p3' ? 24 : 12);
    const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { active: Set<unknown>; tickPromise?: Promise<void>; doTick?: () => Promise<void>; wake(now: boolean): void };
    const tick = consumer.doTick!.bind(consumer);
    // Only for a part that already waits: the next part must not arrive between this look and the claim.
    consumer.doTick = async () => {
      const waiting = (await engine.executeRaw<{ slug: string }>("SELECT slug FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')")).map(r => r.slug);
      if (queued ? !consumer.active.size && waiting.length > 0 && !waiting.some(slug => slug.endsWith(queued)) : waiting.some(slug => slug.endsWith('-p2')) || !!consumer.active.size) await tick();
    };
    await consumer.tickPromise;
    const first = await local(() => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns)])], now: new Date('2026-11-10T09:00:00Z'),
      makeContext: async source => ({ ...(await makeContext(engine, { source, dry_run: false })), writeWaitMs: 3_000 }) }));
    expect(first.days.map(d => d.status)).toEqual(['accepted']);
    delete consumer.doTick;
    consumer.wake(true);
    await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')")).length === 0, { timeoutMs: 30_000, label: 'the first save publishes' });
    const slugs = (await pages()).map(p => p.slug).sort();
    expect(slugs.length).toBeGreaterThanOrEqual(queued === '-p3' ? 3 : 2);
    await staysGone(`${slugs[0]}${removed}`, how, turns);
  }, 120_000);

  /** The archive run of a long day while the database refuses the day's third page. */
  const failedAtPart3 = async (turns: Turn[], errcode: string, at = '2026-11-10T09') => {
    await engine.setConfig('pages.max_bytes', '50000');
    return refusing('-p3', errcode, () => archive(at, turns).then(result => result.days.map(d => d.status), () => ['stopped']));
  };
  const refusing = async <T>(suffix: string, errcode: string, run: () => Promise<T>, table = 'pages') => {
    await engine.executeRaw(`CREATE FUNCTION refuse_part() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.slug LIKE '%${suffix}' THEN RAISE EXCEPTION 'no room' USING ERRCODE = '${errcode}'; END IF; RETURN NEW; END $$`);
    await engine.executeRaw(`CREATE TRIGGER refuse_part BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_part()`);
    try { return await run(); }
    finally { await engine.executeRaw(`DROP TRIGGER refuse_part ON ${table}`); await engine.executeRaw('DROP FUNCTION refuse_part()'); }
  };

  for (const [status, errcode] of [['error', '23514'], ['stopped', '42501']] as const) for (const removed of ['', '-p2'] as const) test.skipIf(managed).each(['deleted', 'deleted and past its restore window', 'purged'] as const)(`part ${removed.slice(2) || 1} of a long day whose first save ended at part 3 (${status}) stays gone once it is %s`, async how => {
    const turns = longDay(24);
    expect(await failedAtPart3(turns, errcode)).toEqual([status]);
    const slugs = (await pages()).map(p => p.slug).sort();
    expect(slugs).toEqual([slugs[0]!, `${slugs[0]}-p2`]);
    await staysGone(`${slugs[0]}${removed}`, how, turns);
  }, 120_000);

  test.skipIf(managed).each([['error', '23514'], ['stopped', '42501']] as const)('a long day whose first save ended at part 3 (%s) is saved whole by the next run', async (status, errcode) => {
    const turns = longDay(24);
    expect(await failedAtPart3(turns, errcode)).toEqual([status]);
    expect((await archive('2026-11-10T09', turns)).days.map(d => d.status)).toEqual(['written']);
    expect((await pages()).map(p => p.body).join()).toContain('Note 23:');
    expect((await archive('2026-11-10T10', turns)).days.map(d => d.status)).toEqual(['unchanged']);
  }, 120_000);

  test.skipIf(managed).each([['error', '23514'], ['stopped', '42501']] as const)('a long day whose update ended at part 3 (%s) keeps its pages when the chat tool shortens the chat next', async (status, errcode) => {
    await engine.setConfig('pages.max_bytes', '50000');
    expect(await archive('2026-11-10T09', longDay(12))).toMatchObject({ errors: [], written: 1 });
    expect(await failedAtPart3(longDay(24), errcode, '2026-11-10T10')).toEqual([status]);
    const before = (await pages()).map(p => [p.slug, p.body]);
    expect(before).toHaveLength(2);
    for (const [left, day] of [[[noon], 'kept'], [longDay(12), 'unchanged']] as const) {
      expect((await archive('2026-11-10T13', [...left])).days.map(d => d.status)).toEqual([day]);
      expect((await pages()).map(p => [p.slug, p.body])).toEqual(before);
    }
    expect((await archive('2026-11-10T14', [...longDay(24), noon])).days.map(d => d.status)).toEqual(['written']);
    expect((await pages()).map(p => p.body).join()).toContain('Note 23:');
  }, 120_000);

  test.skipIf(managed)('the pages a day no longer needs are removed also when its update failed halfway', async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    expect(await archive('2026-11-10T09', longDay(24))).toMatchObject({ errors: [], written: 1 });
    expect((await pages()).length).toBeGreaterThan(3);
    await engine.setConfig('pages.max_bytes', '100000');
    const turns = [...longDay(24), noon];
    expect(await refusing('-p2', '23514', () => archive('2026-11-10T13', turns))).toMatchObject({ days: [{ status: 'error' }] });
    expect(await archive('2026-11-10T14', turns)).toMatchObject({ errors: [], written: 1 });
    const slugs = (await pages()).map(p => p.slug).sort();
    expect(slugs).toEqual([slugs[0]!, `${slugs[0]}-p2`]);
    expect((await archive('2026-11-10T15', turns)).days.map(d => d.status)).toEqual(['unchanged']);
  }, 120_000);

  test.skipIf(managed).each([['saved whole', false], ['whose own last update failed too', true]] as const)('a page of a day (%s) that is deleted after an update failed halfway can still be restored', async (_, twice) => {
    await engine.setConfig('pages.max_bytes', '50000');
    if (twice) {
      expect(await archive('2026-11-10T08', longDay(12))).toMatchObject({ errors: [], written: 1 });
      expect(await refusing('-p4', '23514', () => archive('2026-11-10T09', longDay(24)))).toMatchObject({ days: [{ status: 'error' }] });
    } else expect(await archive('2026-11-10T09', longDay(24))).toMatchObject({ errors: [], written: 1 });
    await engine.setConfig('pages.max_bytes', '100000');
    const turns = [...longDay(24), noon];
    expect(await refusing('-p2', '23514', () => archive('2026-11-10T13', turns))).toMatchObject({ days: [{ status: 'error' }] });
    const part = (await pages()).map(p => p.slug).find(slug => slug.endsWith('-p3'))!;
    await remove(part, false);
    const before = await pages();
    expect((await archive('2026-11-10T14', turns)).days.map(d => d.status)).toEqual(['deleted']);
    expect(await pages()).toEqual(before);
    expect(await engine.restorePage(part, { sourceId: 'conversations' })).toBe(true);
    expect((await archive('2026-11-10T15', turns)).days.map(d => d.status)).toEqual(['written']);
    expect((await pages()).map(p => p.slug).sort()).toEqual([part.replace(/-p3$/, ''), part.replace(/-p3$/, '-p2')]);
    expect((await pages()).map(p => p.body).join()).toContain('Note 19:');
  }, 120_000);

  test('a day whose spare pages were removed right before the run stopped does not count as deleted', async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    expect(await archive('2026-11-10T09', longDay(24))).toMatchObject({ errors: [], written: 1 });
    await engine.setConfig('pages.max_bytes', '100000');
    const setConfig = engine.setConfig;
    engine.setConfig = async (key, value) => {
      if (key.includes('.ledger.') && !(await pages()).some(p => p.slug.endsWith('-p3'))) throw new Error('Connection terminated unexpectedly');
      return setConfig.call(engine, key, value);
    };
    try { await archive('2026-11-10T13', longDay(24)).catch(() => {}); } finally { engine.setConfig = setConfig; }
    expect((await pages()).some(p => p.slug.endsWith('-p3'))).toBe(false);
    expect((await archive('2026-11-10T14', [...longDay(24), noon])).days.map(d => d.status)).toEqual(['written']);
    expect((await pages()).length).toBe(2);
    expect((await pages()).map(p => p.body).join()).toContain('that is all for today');
    expect((await archive('2026-11-10T15', [...longDay(24), noon])).days.map(d => d.status)).toEqual(['unchanged']);
  }, 120_000);

  test.each([['part 3', '-p3'], ['part 4', '-p4']] as const)('a day whose spare %s was removed although the removal reported an error does not count as deleted', async (_, suffix) => {
    await engine.setConfig('pages.max_bytes', '50000');
    expect(await archive('2026-11-10T09', longDay(24))).toMatchObject({ errors: [], written: 1 });
    await engine.setConfig('pages.max_bytes', '100000');
    const { deletePages, softDeletePage } = engine;
    const lost = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    engine.deletePages = async (slugs, opts) => { const done = await deletePages.call(engine, slugs, opts); if (slugs.some(slug => slug.endsWith(suffix))) throw lost(); return done; };
    try { await archive('2026-11-10T13', longDay(24)).catch(() => {}); } finally { Object.assign(engine, { deletePages, softDeletePage }); }
    expect((await archive('2026-11-10T14', [...longDay(24), noon])).days.map(d => d.status)).toEqual(['written']);
    expect((await archive('2026-11-10T15', [...longDay(24), noon])).days.map(d => d.status)).toEqual(['unchanged']);
    expect((await pages()).length).toBe(2);
    expect((await pages()).map(p => p.body).join()).toContain('that is all for today');
  }, 120_000);

  test.skipIf(managed)('a day keeps its messages when its old page was removed although the removal reported an error and the chat tool shortens the chat next', async () => {
    const run = (at: string, turns: Turn[], named = true) => local(() => runTranscriptArchive(engine, { mode: 'run', now: new Date(`${at}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }),
      readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns, named ? { chatType: 'direct', verified: true } : undefined)])] }));
    const slug = await save(), { deletePages } = engine;
    engine.deletePages = async (slugs, opts) => { await deletePages.call(engine, slugs, opts); throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); };
    try { await run('2026-11-10T13', [...morning, noon]).catch(() => {}); } finally { Object.assign(engine, { deletePages }); }
    const before = (await pages()).map(p => [p.slug, p.body]);
    expect(before).toHaveLength(1);
    expect(before[0]![0]).not.toBe(slug);
    expect((await run('2026-11-10T14', [noon])).days.map(d => d.status)).toEqual(['kept']);
    expect((await pages()).map(p => [p.slug, p.body])).toEqual(before);
    expect((await run('2026-11-10T15', [...morning, noon])).days.map(d => d.status)).toEqual(['written']);
    expect((await run('2026-11-10T16', [...morning, noon])).days.map(d => d.status)).toEqual(['unchanged']);
  }, 120_000);

  test.skipIf(managed)('a part that an unfinished update saved is left when the chat has lost its messages since', async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    expect(await archive('2026-11-10T09', longDay(12))).toMatchObject({ errors: [], written: 1 });
    expect(await refusing('-p4', '23514', () => archive('2026-11-10T10', longDay(24)))).toMatchObject({ days: [{ status: 'error' }] });
    const part3 = async () => (await pages()).find(p => p.slug.endsWith('-p3'))?.body;
    const before = await part3();
    expect(before).toContain('Note 19: ');
    expect((await archive('2026-11-10T13', [...longDay(12), noon])).days.map(d => d.status)).toEqual(['written']);
    expect(await part3()).toBe(before);
    expect((await archive('2026-11-10T14', [...longDay(12), noon])).days.map(d => d.status)).toEqual(['unchanged']);
  }, 120_000);

  test.skipIf(managed)('the spare pages of a day are removed in the end when the run stopped between two of them and the next update failed', async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    expect(await archive('2026-11-10T09', longDay(24))).toMatchObject({ errors: [], written: 1 });
    await engine.setConfig('pages.max_bytes', '100000');
    const { setConfig, deletePages } = engine;
    engine.deletePages = async (slugs, opts) => {
      await deletePages.call(engine, slugs, opts);
      engine.setConfig = async () => { throw new Error('Connection terminated unexpectedly'); };
      throw Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' });
    };
    try { await archive('2026-11-10T13', longDay(24)).catch(() => {}); } finally { Object.assign(engine, { setConfig, deletePages }); }
    expect((await pages()).map(p => p.slug.slice(-3))).toContain('-p4');
    const turns = [...longDay(24), noon];
    expect(await refusing('-p2', '23514', () => archive('2026-11-10T14', turns))).toMatchObject({ days: [{ status: 'error' }] });
    expect((await archive('2026-11-10T15', turns)).days.map(d => d.status)).toEqual(['written']);
    expect((await pages()).length).toBe(2);
  }, 120_000);

  test.skipIf(managed).each([['under a new name', true], ['under its own name', false]] as const)('a day goes on growing after its next save %s was refused and a draft in it was replaced', async (_, renamed) => {
    const run = (at: string, turns: Turn[]) => local(() => runTranscriptArchive(engine, { mode: 'run', now: new Date(`${at}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }),
      readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns, renamed && at > '2026-11-10T09' ? { chatType: 'direct', verified: true } : undefined)])] }));
    const slug = await save(), next = renamed ? 'conversations/claude-code/2026-11-10/dm-d44afe81' : slug;
    expect(await refusing(next, '23514', () => run('2026-11-10T13', [...morning, ['user', '2026-11-10T11:00:00.000Z', 'A draft.']]))).toMatchObject({ days: [{ status: 'error' }] });
    expect((await run('2026-11-10T14', [...morning, noon])).days.map(d => d.status)).toEqual(['written']);
    expect((await pages()).map(p => [p.slug, p.body.includes('that is all for today')])).toEqual([[next, true]]);
    expect((await run('2026-11-10T15', [...morning, noon])).days.map(d => d.status)).toEqual(['unchanged']);
  }, 120_000);

  test.skipIf(managed)('a day saved right before the run stopped at another day is in its day index after the next run', async () => {
    const run = (at: string) => local(() => runTranscriptArchive(engine, { mode: 'run', now: new Date(`${at}:00:00Z`), makeContext: source => makeContext(engine, { source, dry_run: false }),
      readers: [staticReader('claude-code', [conversation('claude-code', 'chat-a', morning), conversation('claude-code', 'chat-b', [['user', '2026-11-09T08:00:00.000Z', 'Where is the lid?']])])] }));
    const indexes = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/days/')).map(p => p.slug).sort();
    await engine.executeRaw(`CREATE FUNCTION refuse_day() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF NEW.slug LIKE '%/2026-11-09/%' THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'refused'; END IF; RETURN NEW; END $f$`);
    await engine.executeRaw('CREATE TRIGGER refuse_day BEFORE INSERT OR UPDATE ON pages FOR EACH ROW EXECUTE FUNCTION refuse_day()');
    try { await expect(run('2026-11-10T09')).rejects.toThrow(); } finally {
      await engine.executeRaw('DROP TRIGGER refuse_day ON pages');
      await engine.executeRaw('DROP FUNCTION refuse_day()');
    }
    expect((await pages()).map(p => p.slug.split('/')[2])).toEqual(['2026-11-10']);
    expect(await indexes()).toEqual([]);
    expect(await run('2026-11-10T10')).toMatchObject({ errors: [] });
    expect(await indexes()).toEqual(['conversations/days/2026-11-09', 'conversations/days/2026-11-10']);
  }, 120_000);

  describe.skipIf(!managed)('a day that gets a new name while its writes wait', () => {
    const DM = 'conversations/claude-code/2026-11-10/dm-d44afe81';
    const run = (at: string, turns: Turn[], opts: { named?: boolean; wait?: number } = {}) => local(() => runTranscriptArchive(engine, { mode: 'run', now: new Date(`${at}:00:00Z`), ...(opts.wait ? { deadlineAtMs: Date.now() + opts.wait } : {}),
      readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns, opts.named ? { chatType: 'direct', verified: true } : undefined)])], makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    const stall = async () => {
      const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { tickPromise?: Promise<void>; doTick?: () => Promise<void>; wake(now: boolean): void };
      consumer.doTick = async () => {};
      await consumer.tickPromise;
      return async () => {
        delete consumer.doTick;
        consumer.wake(true);
        await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')")).length === 0, { timeoutMs: 40_000, label: 'accepted writes published' });
      };
    };

    test('is saved again when the save came to nothing, the old page was removed and the chat tool shortened the chat', async () => {
      const slug = await save(), publish = await stall();
      expect((await run('2026-11-10T10', morning, { named: true, wait: 1500 })).days.map(d => d.status)).toEqual(['accepted']);
      await engine.executeRaw("UPDATE persistence_requests SET state = 'cancelled' WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict') AND operation = 'put_page' AND slug = $1", [DM]);
      await publish();
      expect((await pages()).map(p => p.slug)).not.toContain(slug);
      expect((await run('2026-11-10T14', [noon], { named: true })).days.map(d => d.status)).toEqual(['written']);
      expect((await run('2026-11-10T16', [noon, ['user', '2026-11-10T15:00:00.000Z', 'The lid is teal.']], { named: true })).days.map(d => d.status)).toEqual(['written']);
      expect((await pages()).map(p => [p.slug, p.body.includes('The lid is teal.')])).toEqual([[DM, true]]);
    }, 120_000);

    const cancel = (where = 'true') => engine.executeRaw(`UPDATE persistence_requests SET state = 'cancelled' WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict') AND ${where}`);
    const later: Turn = ['user', '2026-11-10T11:30:00.000Z', 'The lid is teal.'], draft: Turn = ['user', '2026-11-10T11:00:00.000Z', 'A draft.'];
    const growsWithoutTheDraft = async (turns: Turn[]) => {
      expect((await run('2026-11-10T14', [...turns, later])).days.map(d => d.status)).toEqual(['written']);
      expect((await run('2026-11-10T15', [...turns, later, noon])).days.map(d => d.status)).toEqual(['written']);
      expect((await pages()).map(p => p.body).join()).toContain('that is all for today');
      expect((await run('2026-11-10T16', [...turns, later, noon])).days.map(d => d.status)).toEqual(['unchanged']);
    };

    test('goes on growing after two updates that waited at the same time came to nothing and a draft in them was replaced', async () => {
      await save();
      const publish = await stall();
      for (const turns of [[...morning, draft], [...morning, draft, later]]) expect((await run('2026-11-10T13', turns, { wait: 1500 })).days.map(d => d.status)).toEqual(['accepted']);
      await cancel();
      await publish();
      await growsWithoutTheDraft(morning);
    }, 120_000);

    test('goes on growing after an accepted update came to nothing, the next one was refused at part 2 and a draft in them was replaced', async () => {
      await engine.setConfig('pages.max_bytes', '50000');
      expect(await run('2026-11-10T09', longDay(12))).toMatchObject({ errors: [], written: 1 });
      const publish = await stall();
      expect((await run('2026-11-10T12', [...longDay(12), draft], { wait: 1500 })).days.map(d => d.status)).toEqual(['accepted']);
      await cancel();
      expect((await refusing('-p2', '23514', () => run('2026-11-10T13', [...longDay(12), draft, later], { wait: 1500 }), 'persistence_requests')).days.map(d => d.status)).toEqual(['error']);
      await cancel();
      await publish();
      await growsWithoutTheDraft(longDay(12));
    }, 120_000);

    test('stays gone when its page is deleted after a save under a new name came to nothing', async () => {
      const slug = await save(), publish = await stall();
      expect((await run('2026-11-10T10', morning, { named: true, wait: 1500 })).days.map(d => d.status)).toEqual(['accepted']);
      await cancel();
      await publish();
      expect((await pages()).map(p => p.slug)).toEqual([slug]);
      await remove(slug, false);
      expect((await run('2026-11-10T14', [...morning, noon], { named: true })).days.map(d => d.status)).toEqual(['deleted']);
      expect(await pages()).toEqual([]);
    }, 120_000);

    test('is saved again when the save came to nothing, the old page was removed and the run had stopped before it could say so', async () => {
      const slug = await save(), publish = await stall(), { setConfig } = engine;
      let writes = 0;
      engine.setConfig = async (key: string, value: string) => { if (key.includes('.ledger.') && writes++) throw new Error('Connection terminated unexpectedly'); return setConfig.call(engine, key, value); };
      try { await run('2026-11-10T10', morning, { named: true, wait: 1500 }).catch(() => {}); } finally { Object.assign(engine, { setConfig }); }
      await cancel("operation = 'put_page'");
      await publish();
      expect((await pages()).map(p => p.slug)).not.toContain(slug);
      expect((await run('2026-11-10T14', [noon], { named: true })).days.map(d => d.status)).toEqual(['written']);
      expect((await pages()).map(p => p.slug)).toEqual([DM]);
    }, 120_000);

    test.each([['deleted', false], ['purged', true]] as const)('stays gone when a part that only the first of two waiting updates saved is %s', async (_, purge) => {
      await engine.setConfig('pages.max_bytes', '50000');
      const publish = await stall();
      expect((await run('2026-11-10T09', longDay(12), { wait: 1500 })).days.map(d => d.status)).toEqual(['accepted']);
      const first = (await engine.executeRaw<{ id: string }>('SELECT id::text AS id FROM persistence_requests')).map(r => r.id);
      expect((await run('2026-11-10T10', longDay(14), { wait: 1500 })).days.map(d => d.status)).toEqual(['accepted']);
      await cancel(`slug LIKE '%-p2' AND NOT id::text IN (${first.map(id => `'${id}'`).join()})`);
      await publish();
      const slug = (await pages()).map(p => p.slug).find(name => name.endsWith('-p2'))!;
      await remove(slug, purge);
      expect((await run('2026-11-10T13', longDay(14))).days.map(d => d.status)).toEqual(['deleted']);
      expect((await pages()).map(p => p.slug)).not.toContain(slug);
    }, 120_000);

    test.each([['the page name', false], ['a new page name', true]] as const)('keeps its messages when a queued update of it under %s came to nothing and the chat tool shortened the chat', async (_, named) => {
      await save();
      const before = (await pages()).map(p => [p.slug, p.body]), publish = await stall(), cancel = () => engine.executeRaw("UPDATE persistence_requests SET state = 'cancelled' WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')");
      for (const turns of [[...morning, noon], [...morning, noon, ['user', '2026-11-10T13:00:00.000Z', 'A draft.'] as Turn]]) {
        expect((await run('2026-11-10T13', turns, { named, wait: 1500 })).days.map(d => d.status)).toEqual(['accepted']);
        await cancel();
      }
      await publish();
      expect((await run('2026-11-10T14', [noon], { named })).days.map(d => d.status)).toEqual(['kept']);
      expect((await pages()).map(p => [p.slug, p.body])).toEqual(before);
      expect((await run('2026-11-10T15', [...morning, noon], { named })).days.map(d => d.status)).toEqual(['written']);
      expect((await pages()).map(p => p.body.includes('that is all for today'))).toEqual([true]);
    }, 120_000);

    test('leaves no page under the old name behind when that page was published only after its removal', async () => {
      const publish = await stall();
      for (const named of [false, true]) expect((await run('2026-11-10T09', morning, { named, wait: 1500 })).days.map(d => d.status)).toEqual(['accepted']);
      await publish();
      await run('2026-11-10T10', morning, { named: true });
      expect((await pages()).map(p => p.slug)).toEqual([DM]);
      expect((await run('2026-11-10T11', morning, { named: true })).days.map(d => d.status)).toEqual(['unchanged']);
    }, 120_000);

    test('leaves no page under the old name behind when the save under the new one was refused, and stays gone once deleted', async () => {
      await engine.setConfig('pages.max_bytes', '50000');
      const publish = await stall();
      expect((await run('2026-11-10T09', longDay(12), { wait: 1500 })).days.map(d => d.status)).toEqual(['accepted']);
      expect((await refusing('-p2', '23514', () => run('2026-11-10T10', longDay(12), { named: true, wait: 1500 }), 'persistence_requests')).days.map(d => d.status)).toEqual(['error']);
      await publish();
      expect((await run('2026-11-10T14', longDay(14), { named: true })).days.map(d => d.status)).toEqual(['written']);
      expect((await pages()).map(p => p.slug).sort()).toEqual([DM, `${DM}-p2`]);
      await remove(DM, false);
      expect((await run('2026-11-10T16', [...longDay(14), noon], { named: true })).days.map(d => d.status)).toEqual(['deleted']);
      expect((await pages()).map(p => p.slug)).toEqual([`${DM}-p2`]);
    }, 120_000);
  });

  test.skipIf(!managed)('a part stays gone when its own save was published after a later update had failed', async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { tickPromise?: Promise<void>; doTick?: () => Promise<void>; wake(now: boolean): void };
    consumer.doTick = async () => {};
    await consumer.tickPromise;
    const run = (at: string, turns: Turn[]) => local(() => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns)])], now: new Date(`${at}:00:00Z`),
      deadlineAtMs: Date.now() + 1_500, makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    expect((await run('2026-11-10T09', longDay(12))).days.map(d => d.status)).toEqual(['accepted']);
    expect((await refusing('-p2', '23514', () => run('2026-11-10T13', longDay(14)), 'persistence_requests')).days.map(d => d.status)).toEqual(['error']);
    delete consumer.doTick;
    consumer.wake(true);
    await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')")).length === 0, { timeoutMs: 30_000, label: 'the saves publish' });
    await staysGone((await pages()).map(p => p.slug).find(slug => slug.endsWith('-p2'))!, 'deleted', longDay(14));
  }, 120_000);

  test.skipIf(!managed)('a long day keeps its pages when a save under a new name came to nothing and the chat tool shortens the chat next', async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    expect(await archive('2026-11-10T09', longDay(12))).toMatchObject({ errors: [], written: 1 });
    const before = (await pages()).map(p => [p.slug, p.body]);
    expect(before).toHaveLength(2);
    const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { tickPromise?: Promise<void>; doTick?: () => Promise<void> };
    consumer.doTick = async () => {};
    await consumer.tickPromise;
    const run = (at: string, turns: Turn[], deadlineAtMs?: number) => local(() => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns, { chatType: 'direct', verified: true })])], now: new Date(`${at}:00:00Z`),
      ...(deadlineAtMs ? { deadlineAtMs } : {}), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    expect((await refusing('-p2', '23514', () => run('2026-11-10T13', longDay(12), Date.now() + 1_500), 'persistence_requests')).days.map(d => d.status)).toEqual(['error']);
    expect(await engine.executeRaw("UPDATE persistence_requests SET state = 'cancelled' WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict') RETURNING slug")).toMatchObject([{ slug: 'conversations/claude-code/2026-11-10/dm-d44afe81' }]);
    delete consumer.doTick;
    expect((await run('2026-11-10T14', [noon])).days.map(d => d.status)).toEqual(['kept']);
    expect((await pages()).map(p => [p.slug, p.body])).toEqual(before);
    expect((await run('2026-11-10T15', [...longDay(12), noon])).days.map(d => d.status)).toEqual(['written']);
    expect((await pages()).map(p => p.slug.replace(/^.*\//, ''))).toEqual(['dm-d44afe81', 'dm-d44afe81-p2']);
  }, 120_000);

  test.skipIf(!managed).each([['before', false], ['after', true]] as const)('a day keeps its messages when the chat tool shortens the chat %s a queued update of it is published', async (_, published) => {
    await save();
    const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { tickPromise?: Promise<void>; doTick?: () => Promise<void>; wake(now: boolean): void };
    consumer.doTick = async () => {};
    await consumer.tickPromise;
    const queued = await local(() => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', [conversation('claude-code', KEY, [...morning, noon])])], now: new Date('2026-11-10T13:00:00Z'),
      deadlineAtMs: Date.now() + 1_500, makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    expect(queued.days.map(d => d.status)).toEqual(['accepted']);
    const publish = async () => {
      delete consumer.doTick;
      consumer.wake(true);
      await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')")).length === 0, { timeoutMs: 30_000, label: 'the queued update ends' });
    };
    if (published) await publish();
    expect((await archive('2026-11-10T14', [noon])).days.map(d => d.status)).toEqual(['kept']);
    if (!published) await publish();
    expect((await archive('2026-11-10T15', [noon])).days.map(d => d.status)).toEqual(['kept']);
    const body = (await pages()).map(p => p.body).join();
    expect(body).toContain(SECRET);
    expect(body).toContain('that is all for today');
  }, 120_000);

  test.skipIf(!managed)('a part gbrain took away itself does not count as deleted while its last write was only accepted', async () => {
    const slug = await save();
    const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { tickPromise?: Promise<void>; doTick?: () => Promise<void>; wake(now: boolean): void };
    const row = (await ledgerRows(engine)).find(r => r.key.includes('.ledger.'))!;
    await op('put_page', { slug: `${slug}-p2`, content: (await engine.getPage(slug, { sourceId: 'conversations' }).then(page => `---\n${JSON.stringify({ ...page!.frontmatter, type: 'conversation', title: page!.title, id: 'part-2' })}\n---\n\nMarigold, part 2.\n`)) });
    await engine.setConfig(row.key, JSON.stringify({ ...JSON.parse(row.value), parts: 2, hash: 'earlier' }));
    consumer.doTick = async () => {};
    await consumer.tickPromise;
    const run = (at: string, turns: Turn[], deadlineAtMs?: number) => local(() => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('claude-code', [conversation('claude-code', KEY, turns)])], now: new Date(`${at}:00:00Z`),
      ...(deadlineAtMs ? { deadlineAtMs } : {}), makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    expect((await run('2026-11-10T13', [...morning, noon], Date.now() + 1_500)).days.map(d => d.status)).toEqual(['accepted']);
    delete consumer.doTick;
    consumer.wake(true);
    await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state NOT IN ('committed', 'failed', 'cancelled', 'conflict')")).length === 0, { timeoutMs: 30_000, label: 'the queued update ends' });
    expect((await pages()).map(p => p.slug)).toEqual([slug]);
    expect((await run('2026-11-10T14', [...morning, noon, ['user', '2026-11-10T13:30:00.000Z', 'One more thing.']])).days.map(d => d.status)).toEqual(['written']);
    expect((await pages()).map(p => p.body).join()).toContain('One more thing.');
  }, 120_000);

  test.skipIf(!managed)('a day whose first part was never saved is not deleted because another part was', async () => {
    const slug = await save();
    const row = (await ledgerRows(engine)).find(r => r.key.includes('.ledger.'))!;
    const { hash, parts: _parts, messages: _messages, ...rest } = JSON.parse(row.value);
    const other = await engine.executeRaw<{ id: string }>("SELECT request_id::text AS id FROM persistence_requests WHERE state = 'committed' AND slug <> $1 LIMIT 1", [slug]);
    expect(other).toHaveLength(1);
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    await engine.setConfig(row.key, JSON.stringify({ ...rest, pending: { requests: other.map(r => r.id), hash, complete: false } }));
    expect((await archive('2026-11-10T13', [...morning, noon])).days.map(d => d.status)).toEqual(['written']);
    expect((await pages()).map(p => p.slug)).toEqual([slug]);
  }, 120_000);

  test.skipIf(managed)('a day deleted while the brain was personal stays gone when it becomes shared and archives into the owner\'s source', async () => {
    await engine.setConfig('brain.audience', 'personal');
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', ['conversations', home]);
    const slug = await save();
    await engine.softDeletePage(slug, { sourceId: 'conversations' }); // A classic Postgres brain deletes a checkout's page by syncing its file away.
    await engine.setConfig('brain.audience', 'shared');
    for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
    await setOwner(engine, 'alice-example');
    const run = await archive('2026-11-10T13', [...morning, noon]);
    expect(run).toMatchObject({ source_id: 'conversations-owner', errors: [] });
    expect(run.days.map(d => d.status)).toEqual(['deleted']);
    expect(await archivedPages(engine, 'conversations-owner')).toEqual([]);
    expect(await local(async () => allowDeletedDay(await ctx(), { slug }))).toMatchObject({ slug });
    expect((await archive('2026-11-10T14', [...morning, noon])).written).toBe(1);
    expect((await archivedPages(engine, 'conversations-owner')).map(p => p.body).join()).toContain(SECRET);
  }, 120_000);

  test.skipIf(managed)('a page the user moved was not deleted: the archive goes on saving the day', async () => {
    const slug = await save();
    await engine.updateSlug(slug, 'notes/widget-plan', { sourceId: 'conversations' });
    expect(await archive('2026-11-10T13', [...morning, noon])).toMatchObject({ errors: [], written: 1 });
    expect((await pages()).map(p => p.body).join()).toContain('that is all for today');
  }, 120_000);
});
