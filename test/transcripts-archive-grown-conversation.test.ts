/**
 * Finished archive days are checked again when their conversation has grown, after the days that were never archived and
 * without a paid call. Synthetic sessions; PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ARCHIVE_BACKFILL_CAP_KEY, ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { redactSession } from '../src/core/transcripts/render.ts';
import { transcriptSlugId, type ParsedSession } from '../src/core/transcripts/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';

/** A conversation on one day, and the same one after it went on two days later. */
const talk = (day: number): { first: Turn[]; all: Turn[] } => {
  const first: Turn[] = [['user', `2026-02-${day}T10:00:00.000Z`, 'Order the paper cups.'], ['assistant', `2026-02-${day}T10:01:00.000Z`, 'I ordered 40 paper cups.']];
  return { first, all: [...first, ['user', `2026-02-${day + 2}T10:00:00.000Z`, 'They arrived.'], ['assistant', `2026-02-${day + 2}T10:01:00.000Z`, 'Noted.']] };
};
/** Stands in for text that reads differently once the whole conversation is known. */
const longerThan = (count: number) => (s: ParsedSession) => redactSession(s.messages.length > count ? { ...s, messages: s.messages.map(m => ({ ...m, text: m.text.replace('paper', 'glass') })) } : s);
const later = longerThan(2);

for (const backend of testBackends()) describe(`[${backend}] a conversation that has grown`, () => {
  let engine: BrainEngine;
  let close = async () => {};

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
  }, 180_000);
  afterAll(() => close(), 120_000);

  const backfill = (key: string, turns: Turn[], redact = later) => runTranscriptArchive(engine, {
    mode: 'backfill', from: '2026-02-01', readers: [staticReader('claude-code', [conversation('claude-code', key, turns)])], now: new Date('2026-03-01T00:00:00Z'), redact,
  });
  const old = async () => (await engine.executeRaw(
    `SELECT p.slug FROM pages p LEFT JOIN content_chunks c ON c.page_id = p.id WHERE p.deleted_at IS NULL AND (p.compiled_truth LIKE '%paper%' OR c.chunk_text LIKE '%paper%')`)).length;

  test('has its earlier day checked on the next backfill, which then settles', async () => {
    const { first, all } = talk(10);
    expect(await backfill('grows', first)).toMatchObject({ written: 1 });
    expect(await old()).toBeGreaterThan(0);
    expect(await backfill('grows', first)).toMatchObject({ written: 0, unchanged: 1 });

    expect(await backfill('grows', all)).toMatchObject({ written: 2, errors: [] });
    expect(await old()).toBe(0);
    expect(await backfill('grows', all)).toMatchObject({ written: 0, unchanged: 2 });
  }, 120_000);

  test('has its earlier day checked too when a message of another day has no time', async () => {
    const { first, all } = talk(11);
    const start: Turn[] = [['user', '2026-02-09T10:00:00.000Z', 'Good morning.'], ['assistant', '', 'Hello.']];
    const run = (turns: Turn[]) => backfill('undated', [...start, ...turns], longerThan(4));
    expect(await run(first)).toMatchObject({ written: 2 });
    expect(await old()).toBeGreaterThan(0);
    expect(await run(all)).toMatchObject({ written: 2, errors: [] });
    expect(await old()).toBe(0);
    expect(await run(all)).toMatchObject({ written: 0, days: [] });
  }, 120_000);

  test('keeps the days outside the dates a backfill was asked for as they are', async () => {
    const { first, all } = talk(17);
    const until = (to: string, turns: Turn[]) => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-02-01', to, readers: [staticReader('claude-code', [conversation('claude-code', 'bounded', turns)])], now: new Date('2026-03-01T00:00:00Z'), redact: later });
    expect(await until('2026-02-28', first)).toMatchObject({ written: 1 });
    const before = await archivedPages(engine);
    expect(await until('2026-02-16', all)).toMatchObject({ written: 0, days: [] });
    expect(await archivedPages(engine)).toEqual(before);
    expect(await until('2026-02-17', all)).toMatchObject({ written: 1 });
    expect(await old()).toBe(0);
  }, 120_000);

  test('a day whose text stays the same is checked once and keeps its page', async () => {
    const plain: Turn[] = [['user', '2026-02-14T10:00:00.000Z', 'Order the paper cups.']];
    const more: Turn[] = [...plain, ['user', '2026-02-15T10:00:00.000Z', 'They arrived.']];
    await backfill('plain', plain, redactSession);
    const page = async () => (await archivedPages(engine)).filter(p => p.slug.includes('/2026-02-14'));
    const before = await page();
    expect(await backfill('plain', more, redactSession)).toMatchObject({ written: 1, unchanged: 1 });
    expect(await page()).toEqual(before);
    const again = await backfill('plain', more, redactSession);
    expect(again).toMatchObject({ written: 0, unchanged: 2 });
    expect(again.days).toEqual([]);
  }, 120_000);

  for (const purge of [false, true]) test(`does not bring back an earlier day the user ${purge ? 'purged' : 'deleted'}`, async () => {
    const { first, all } = talk(purge ? 24 : 20);
    const key = purge ? 'purged' : 'deleted';
    const page = async () => (await archivedPages(engine)).map(p => p.slug).filter(slug => slug.startsWith(`conversations/claude-code/${first[0]![1].slice(0, 10)}/`));
    await backfill(key, first);
    const [slug] = await page();
    if (purge) await engine.deletePage(slug!, { sourceId: 'conversations' });
    else await engine.softDeletePage(slug!, { sourceId: 'conversations' });
    expect(await backfill(key, all)).toMatchObject({ written: 1, errors: [] });
    expect(await page()).toEqual([]);
  }, 120_000);

  test('days saved by an earlier release are checked after the days never archived, a capped number per run, with no paid call and no write', async () => {
    await engine.setConfig(ARCHIVE_BACKFILL_CAP_KEY, '3');
    const on = (n: number) => `2026-01-${String(n).padStart(2, '0')}`;
    const chats = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => conversation('codex', `upgraded-${from + i}`, [['user', `${on(from + i)}T09:00:00.000Z`, `Work on ${on(from + i)}.`]]));
    let paid = 0;
    const run = (convs: ReturnType<typeof chats>) => runTranscriptArchive(engine, {
      mode: 'backfill', from: on(1), to: on(31), readers: [staticReader('codex', convs)], now: new Date('2026-03-01T00:00:00Z'), embed: true, embedFn: async texts => { paid++; return texts.map(() => new Float32Array(1)); },
    });
    const days = (result: Awaited<ReturnType<typeof run>>, status: string) => result.days.filter(d => d.status === status).map(d => d.day).sort();
    const rows = () => engine.executeRaw(`SELECT p.slug, p.generation, p.updated_at, c.id, c.embedded_at FROM pages p LEFT JOIN content_chunks c ON c.page_id = p.id WHERE p.slug LIKE 'conversations/codex/%' ORDER BY p.slug, c.id`);
    const jobs = () => engine.executeRaw('SELECT count(*)::int AS n FROM minion_jobs');
    for (let i = 0; i < 2; i++) await run(chats(11, 15));
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'conversation')::text WHERE key LIKE 'transcripts.archive.ledger.%.codex.%'");
    const [before, queued] = [await rows(), await jobs()];

    const first = await run([...chats(1, 4), ...chats(11, 15)]);
    expect(days(first, 'written')).toEqual([2, 3, 4].map(on));
    expect(days(first, 'unchanged')).toEqual([13, 14, 15].map(on));
    expect(first.deferred_days).toEqual([1, 11, 12].map(on));
    const second = await run([...chats(1, 4), ...chats(11, 15)]);
    expect(days(second, 'written')).toEqual([on(1)]);
    expect(days(second, 'unchanged')).toEqual([11, 12].map(on));
    expect(second.deferred_days).toEqual([]);
    expect((await run([...chats(1, 4), ...chats(11, 15)])).days).toEqual([]);

    expect((await rows()).filter(row => before.some(b => b.slug === row.slug))).toEqual(before);
    expect(await jobs()).toEqual(queued);
    expect(paid).toBe(0);
  }, 120_000);

  test('a run past its time limit leaves the days to check for the next run', async () => {
    const at = (n: number) => conversation('codex', `late-${n}`, [['user', `2025-12-0${n}T09:00:00.000Z`, `Work on ${n}.`]]);
    const run = (convs: ReturnType<typeof at>[], deadlineAtMs?: number) => runTranscriptArchive(engine, { mode: 'backfill', from: '2025-12-01', to: '2025-12-09', readers: [staticReader('codex', convs)], now: new Date('2026-03-01T00:00:00Z'), deadlineAtMs });
    await run([at(1), at(2)]);
    await engine.executeRaw("UPDATE config SET value = (value::jsonb - 'conversation')::text WHERE key LIKE 'transcripts.archive.ledger.%.codex.%'");
    const limited = await run([at(1), at(2), at(3)], 1);
    expect(limited).toMatchObject({ written: 1, stopped_at_deadline: true, deferred_days: ['2025-12-01', '2025-12-02'] });
    expect(await run([at(1), at(2), at(3)], 1)).toMatchObject({ stopped_at_deadline: true });
    await run([at(1), at(2), at(3)]);
    expect((await run([at(1), at(2), at(3)])).days).toEqual([]);
  }, 120_000);

  test('the normal run checks the older days of a chat with a new message, up to the same number, and pays for none of them', async () => {
    await engine.setConfig(ARCHIVE_BACKFILL_CAP_KEY, '2');
    const on = (n: number) => `2025-10-${String(n).padStart(2, '0')}`;
    const chat = (days: number[]): Turn[] => days.map(n => ['user', `${on(n)}T09:00:00.000Z`, n === 3 ? 'Order the paper cups.' : `Work on ${n}.`]);
    const paid: string[] = [];
    const run = (days: number[], now: string, redact = later) => runTranscriptArchive(engine, {
      mode: 'run', readers: [staticReader('claude-code', [conversation('claude-code', 'daily', chat(days))])], now: new Date(now), redact,
      embed: true, embedFn: async texts => { paid.push(...texts); return texts.map(() => new Float32Array(1536).fill(0.1)); },
    });
    const pages = async () => new Map((await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/claude-code/2025-10')).map(p => [p.slug.split('/')[2]!, p]));
    await runTranscriptArchive(engine, { mode: 'backfill', from: on(1), to: on(9), readers: [staticReader('claude-code', [conversation('claude-code', 'daily', chat([1, 2, 3, 4]))])], now: new Date('2025-10-10T00:00:00Z'), redact: redactSession });
    await runTranscriptArchive(engine, { mode: 'backfill', from: on(1), to: on(9), readers: [staticReader('claude-code', [conversation('claude-code', 'daily', chat([1, 2, 3, 4]))])], now: new Date('2025-10-10T00:00:00Z'), redact: redactSession });
    const before = await pages();
    expect([...before.keys()].sort()).toEqual([1, 2, 3, 4].map(on));
    await engine.softDeletePage(before.get(on(2))!.slug, { sourceId: 'conversations' });

    const first = await run([1, 2, 3, 4, 20], `${on(21)}T09:00:00Z`);
    expect(first.days.map(d => [d.day, d.status]).sort()).toEqual([[on(2), 'deleted'], [on(3), 'written'], [on(4), 'unchanged'], [on(20), 'written']]);
    const second = await run([1, 2, 3, 4, 20], `${on(21)}T10:00:00Z`);
    expect(second.days.filter(d => d.status !== 'deleted').map(d => [d.day, d.status]).sort()).toEqual([[on(1), 'unchanged'], [on(20), 'unchanged']]);
    const third = await run([1, 2, 3, 4, 20], `${on(21)}T11:00:00Z`);
    expect(third.days.filter(d => d.status !== 'deleted').map(d => d.day)).toEqual([on(20)]);

    const after = await pages();
    expect(after.get(on(3))!.body).toContain('glass cups');
    expect([1, 4].map(n => after.get(on(n)))).toEqual([1, 4].map(n => before.get(on(n))));
    expect(after.has(on(2))).toBe(false);
    expect(paid.length).toBeGreaterThan(0);
    expect(paid.filter(text => !text.includes('Work on 20.'))).toEqual([]);
    expect(await engine.executeRaw(`SELECT c.id FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1 AND c.embedded_at IS NOT NULL`, [after.get(on(3))!.slug])).toEqual([]);
  }, 120_000);

  test('a conversation that lost messages leaves its finished days alone', async () => {
    const day = (n: number, text: string): Turn => ['user', `2025-09-0${n}T09:00:00.000Z`, text];
    const saved = [day(1, 'Order the paper cups.'), day(2, 'They arrived.'), day(3, 'Thanks.')];
    const run = (turns: Turn[], mode: 'run' | 'backfill') => runTranscriptArchive(engine, {
      mode, ...(mode === 'backfill' ? { from: '2025-09-01', to: '2025-09-09' } : {}), readers: [staticReader('claude-code', [conversation('claude-code', 'compacted', turns)])], now: new Date('2025-09-12T00:00:00Z'), redact: later,
    });
    await engine.setConfig(ARCHIVE_BACKFILL_CAP_KEY, '30');
    await run(saved, 'backfill');
    const pages = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/claude-code/2025-09-01'));
    const before = await pages();
    expect(before[0]!.body).toContain('glass cups');
    const shorter = [saved[0]!, day(3, 'Thanks.')];
    for (const turns of [shorter, [...shorter.slice(0, 1), ['user', '2025-09-11T09:00:00.000Z', 'More.'] as Turn]]) for (const mode of ['backfill', 'run'] as const) {
      expect((await run(turns, mode)).days.filter(d => d.day === '2025-09-01')).toEqual([]);
      expect(await pages()).toEqual(before);
    }
  }, 120_000);

  describe('a day read with a message that is no longer there', () => {
    const cups: Turn = ['user', '2025-08-01T09:00:00.000Z', 'Order the paper cups.'];
    const word: Turn = ['user', '2025-08-02T09:00:00.000Z', 'Leave out: paper'];
    const thanks: Turn = ['user', '2025-08-02T10:00:00.000Z', 'Thanks.'];
    const MARKER = '<REDACTED:user-pattern>';
    /** Marks each word that some message of the conversation asks to leave out. */
    const marked = (s: ParsedSession) => {
      const words = s.messages.flatMap(m => m.text.match(/(?<=^Leave out: )\w+/) ?? []);
      return redactSession({ ...s, messages: s.messages.map(m => ({ ...m, text: words.reduce((text, w) => text.replaceAll(w, MARKER), m.text) })) });
    };
    const run = (key: string, turns: Turn[], opts: { mode?: 'run' | 'backfill'; dryRun?: boolean; harness?: 'claude-code' | 'gemini-cli' } = {}) => {
      const chat = conversation(opts.harness ?? 'claude-code', key, turns, undefined, opts.harness ? { mutable_clean_parse: true } : undefined);
      return runTranscriptArchive(engine, { mode: opts.mode ?? 'run', ...(opts.mode === 'backfill' ? { from: '2025-08-01', to: '2025-08-09' } : {}), dryRun: opts.dryRun, readers: [staticReader(chat.harness, [chat])], now: new Date('2025-08-02T20:00:00Z'), redact: marked });
    };
    const page = async (day: string, key: string) => (await archivedPages(engine)).find(p => p.slug.includes(`/2025-08-0${day}/`) && p.slug.endsWith(transcriptSlugId(key).slice(0, 8)));
    const status = (result: Awaited<ReturnType<typeof run>>, day: string) => result.days.find(d => d.day === `2025-08-0${day}`)?.status;

    for (const [name, now] of [['dropped', [cups, thanks]], ['edited', [cups, [word[0], word[1], 'Never mind.'] as Turn, thanks]]] as Array<[string, Turn[]]>) {
      test(`keeps its page when the message was ${name}`, async () => {
        await run(name, [cups, word, thanks]);
        const before = await page('1', name);
        expect(before!.body).toContain(MARKER);
        expect(status(await run(name, now, { dryRun: true }), '1')).toBe('kept');
        for (const mode of ['run', 'backfill', 'run'] as const) {
          const result = await run(name, now, { mode });
          expect([undefined, 'kept']).toContain(status(result, '1'));
          expect(result.errors).toEqual([]);
          expect(await page('1', name)).toEqual(before!);
        }
      }, 120_000);
    }

    test('is written again as before while the message is there', async () => {
      await run('there', [cups]);
      expect((await page('1', 'there'))!.body).toContain('paper');
      expect(status(await run('there', [cups, word]), '1')).toBe('written');
      expect((await page('1', 'there'))!.body).toContain(`Order the ${MARKER} cups.`);
      const more: Turn = ['user', '2025-08-01T21:00:00.000Z', 'And 20 lids.'];
      expect(status(await run('there', [cups, more, word, thanks]), '1')).toBe('written');
      expect((await page('1', 'there'))!.body).toContain('And 20 lids.');
    }, 120_000);

    test('keeps its page when another word is marked at the same time', async () => {
      await run('both', [cups, word]);
      const before = await page('1', 'both');
      expect(status(await run('both', [cups, ['user', '2025-08-02T11:00:00.000Z', 'Leave out: Order']]), '1')).toBe('kept');
      expect(await page('1', 'both')).toEqual(before!);
    }, 120_000);

    test('goes on when the lost message changes nothing it says', async () => {
      const lids: Turn = ['user', '2025-08-02T12:00:00.000Z', 'And 20 lids.'];
      const early: Turn = ['user', '2025-08-01T08:00:00.000Z', 'Leave out: lids'];
      await run('goes-on', [cups, early, thanks]);
      expect(status(await run('goes-on', [cups, thanks, lids]), '2')).toBe('written');
      expect((await page('2', 'goes-on'))!.body).toContain('And 20 lids.');
    }, 120_000);

    test('is written again under other rules only while the message is there', async () => {
      const otherRules = () => engine.executeRaw("UPDATE config SET value = (value::jsonb || '{\"redaction\":\"other\"}')::text WHERE key LIKE 'transcripts.archive.ledger.%.claude-code.%'");
      await run('rules', [cups, word]);
      const before = await page('1', 'rules');
      await otherRules();
      expect(status(await run('rules', [cups, thanks], { mode: 'backfill' }), '1')).toBe('kept');
      expect(await page('1', 'rules')).toEqual(before!);
      expect(status(await runTranscriptArchive(engine, { mode: 'backfill', from: '2025-08-01', to: '2025-08-09', readers: [staticReader('claude-code', [conversation('claude-code', 'rules', [cups, word])])], now: new Date('2025-08-02T20:00:00Z'), redact: redactSession }), '1')).toBe('written');
      expect((await page('1', 'rules'))!.body).toContain('paper');
    }, 120_000);

    test('keeps a very long page as well', async () => {
      await engine.setConfig('pages.segmented_storage', 'on');
      try {
        const long: Turn[] = Array.from({ length: 220 }, (_, i) => ['assistant', `2025-08-01T09:${String(i % 60).padStart(2, '0')}:00.000Z`, `Line ${i}. ${'Cups and lids. '.repeat(400)}`]);
        await run('long', [cups, ...long, word]);
        const stored = () => engine.executeRaw(`SELECT slug, body_storage, content_hash, generation FROM pages WHERE slug LIKE 'conversations/claude-code/2025-08-01/%' AND slug LIKE $1`, [`%${transcriptSlugId('long').slice(0, 8)}%`]);
        const before = await stored();
        expect(before.map(row => row.body_storage)).toEqual(['segmented']);
        expect(status(await run('long', [cups, ...long, thanks]), '1')).toBe('kept');
        expect(await stored()).toEqual(before);
        expect(status(await run('long', [cups, ...long, ['user', '2025-08-01T21:00:00.000Z', 'And 20 lids.'], word]), '1')).toBe('written');
      } finally {
        await engine.setConfig('pages.segmented_storage', 'off');
      }
    }, 180_000);

    test('keeps its page in a chat whose tool rewrites messages in place', async () => {
      await run('in-place', [cups, word], { harness: 'gemini-cli' });
      const before = await page('1', 'in-place');
      expect(before!.body).toContain(MARKER);
      expect(status(await run('in-place', [cups, thanks], { harness: 'gemini-cli' }), '1')).toBe('kept');
      expect(await page('1', 'in-place')).toEqual(before!);
    }, 120_000);
  });
});
