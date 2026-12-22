/**
 * #13249: a WhatsApp, Discord or Teams export writes `3/5/24` or `05.03.24` by the region of the phone that made it. The
 * dates of the whole chat choose which number is the day, and every message keeps the day it was sent.
 *
 * Protects: each export layout of the issue through the extraction run, one order for the whole chat, no message dropped
 * for a month 15; `brain.date_order` and the notice when a chat fits both orders; a chat stored in segments, whose order
 * new messages or `--force` can still change; and that `--force` replaces the facts an earlier run dated wrongly.
 * Fails when: a layout is not read, two messages of one chat are read in different orders though both fit one, a guess
 * goes unreported, or a fact with the wrong day survives the rerun.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { createPatternDetector, parseConversation } from '../src/core/conversation-parser/parse.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const NNBSP = '\u202f';
const two = (n: number) => String(n).padStart(2, '0');
type Line = (month: number, day: number, minute: number, who: string, text: string) => string;
const LAYOUTS: Array<[string, Line]> = [
  ['iPhone, United States', (m, d, min, who, text) => `[${m}/${d}/24, 6:${min}:05${NNBSP}PM] ${who}: ${text}`],
  ['iPhone, United States, 24-hour clock', (m, d, min, who, text) => `[${m}/${d}/24, 18:${min}:05] ${who}: ${text}`],
  ['iPhone, United Kingdom', (m, d, min, who, text) => `[${two(d)}/${two(m)}/2024, 18:${min}:05] ${who}: ${text}`],
  ['iPhone, Germany', (m, d, min, who, text) => `[${two(d)}.${two(m)}.24, 18:${min}:05] ${who}: ${text}`],
  ['iPhone, Canada', (m, d, min, who, text) => `[2024-${two(m)}-${two(d)}, 6:${min}:05${NNBSP}p.m.] ${who}: ${text}`],
  ['Android, United States', (m, d, min, who, text) => `${m}/${d}/24, 6:${min}${NNBSP}PM - ${who}: ${text}`],
  ['Android, United Kingdom', (m, d, min, who, text) => `${two(d)}/${two(m)}/2024, 18:${min} - ${who}: ${text}`],
  ['Android, India', (m, d, min, who, text) => `${two(d)}/${two(m)}/24, 6:${min}${NNBSP}pm - ${who}: ${text}`],
  ['Android, Brazil', (m, d, min, who, text) => `${two(d)}/${two(m)}/2024 18:${min} - ${who}: ${text}`],
  ['Android, Germany', (m, d, min, who, text) => `${two(d)}.${two(m)}.24, 18:${min} - ${who}: ${text}`],
  ['Android, Netherlands', (m, d, min, who, text) => `${two(d)}-${two(m)}-2024 18:${min} - ${who}: ${text}`],
  ['Android, day first with PM', (m, d, min, who, text) => `${two(d)}/${two(m)}/24, 6:${min} PM - ${who}: ${text}`],
  ['Discord, day first', (m, d, min, who, text) => `[${two(d)}/${two(m)}/2024 6:${min} PM] ${who}\n${text}\n`],
  ['Discord, month first', (m, d, min, who, text) => `[${two(m)}/${two(d)}/2024 6:${min} PM] ${who}\n${text}\n`],
  ['Teams, day first', (m, d, min, who, text) => `${who}, ${two(d)}/${two(m)}/2024 6:${min} PM: ${text}`],
  ['Teams, month first', (m, d, min, who, text) => `${who}, ${m}/${d}/2024 6:${min} PM: ${text}`],
];
const FLAT: Array<[number, number, number, string, string]> = [
  [3, 5, 10, 'Alice Example', 'The deposit for the flat is 900 dollars.'], [3, 5, 11, 'Bob Example', 'I will pay it next week.'],
  [3, 15, 12, 'Bob Example', 'The deposit is paid.'], [3, 15, 13, 'Alice Example', 'Thank you!'],
];
const chat = (line: Line) => FLAT.map(message => line(...message)).join('\n');

const iphone = (...dates: string[]) => dates.map((date, i) => `[${date}, 18:10:05] ${i % 2 ? 'Bob' : 'Alice'} Example: message ${i}`).join('\n');
const pm = (...dates: string[]) => dates.map((date, i) => `${date}, 6:1${i} PM - ${i % 2 ? 'Bob' : 'Alice'} Example: message ${i}`).join('\n');
const read = (body: string, dateOrder?: 'day_first' | 'month_first') => {
  const result = parseConversation(body, { fallbackDate: '2024-12-22', dateOrder });
  return { days: result.messages.map(m => m.timestamp.slice(0, 10)), unclear: result.date_order_unclear, pattern: result.matched_pattern_id };
};

describe('one order for the whole chat', () => {
  test.each(LAYOUTS)('%s: every message has its sender, day and hour', (_name, line) => {
    const { messages, date_order_unclear } = parseConversation(chat(line), { fallbackDate: '2024-12-22' });
    expect(messages.map(m => [m.speaker, m.timestamp.slice(0, 16)])).toEqual(FLAT.map(([m, d, min, who]) => [who, `2024-${two(m)}-${two(d)}T18:${min}`]));
    expect(date_order_unclear).toBeUndefined();
  });

  test('without a day above 12, the order in which the chat never goes back in time', () => {
    const days = ['2024-03-05', '2024-03-11', '2024-04-02', '2024-04-09'];
    expect(read(iphone('3/5/24', '3/11/24', '4/2/24', '4/9/24'))).toMatchObject({ days, unclear: undefined });
    expect(read(iphone('05/03/24', '11/03/24', '02/04/24', '09/04/24'))).toMatchObject({ days, unclear: undefined });
    expect(read(pm('05/03/24', '11/03/24', '02/04/24', '09/04/24'))).toMatchObject({ days, unclear: undefined });
  });

  test("the chat's own dates win over brain.date_order", () => {
    expect(read(iphone('3/5/24', '3/15/24'), 'day_first').days).toEqual(['2024-03-05', '2024-03-15']);
    expect(read(iphone('05/03/24', '15/03/24'), 'month_first').days).toEqual(['2024-03-05', '2024-03-15']);
  });

  test('a chat that fits both orders is read in the default one and says so; brain.date_order settles it', () => {
    expect(read(iphone('05/03/24', '06/03/24'))).toMatchObject({ days: ['2024-03-05', '2024-03-06'], unclear: { text: '05/03/24', read: '2024-03-05', other: '2024-05-03' } });
    expect(read(pm('3/5/24', '3/6/24'))).toMatchObject({ days: ['2024-03-05', '2024-03-06'], unclear: { text: '3/5/24', read: '2024-03-05', other: '2024-05-03' } });
    expect(read(iphone('05.03.24', '06.03.24'))).toMatchObject({ days: ['2024-03-05', '2024-03-06'], unclear: { read: '2024-03-05' } });
    expect(read(iphone('05/03/24', '06/03/24'), 'month_first')).toMatchObject({ days: ['2024-05-03', '2024-06-03'], unclear: undefined });
    expect(read(pm('3/5/24', '3/6/24'), 'day_first')).toMatchObject({ days: ['2024-05-03', '2024-06-03'], unclear: undefined });
  });

  test('a date both orders read alike is nothing to report', () => {
    expect(read(iphone('05/05/24', '05/05/24'))).toMatchObject({ days: ['2024-05-05', '2024-05-05'], unclear: undefined });
  });

  test('two pieces of a US chat pasted in the wrong order keep the month first', () => {
    expect(read(pm('4/2/24', '3/5/24')).days).toEqual(['2024-04-02', '2024-03-05']);
  });

  test('a date that is no day at all takes the date of the page, and is counted', () => {
    const { messages, date_fallback_count } = parseConversation(iphone('31/02/24', '15/03/24', '16/03/24'), { fallbackDate: '2024-12-22' });
    expect([messages.map(m => m.timestamp.slice(0, 10)), date_fallback_count]).toEqual([['2024-12-22', '2024-03-15', '2024-03-16'], 1]);
  });

  test('midnight and noon on a 12-hour clock', () => {
    const { messages } = parseConversation(`[3/15/24, 12:05:05${NNBSP}AM] Alice Example: hi\n[3/15/24, 12:10:05 p.m.] Bob Example: hello`);
    expect(messages.map(m => m.timestamp.slice(0, 16))).toEqual(['2024-03-15T00:05', '2024-03-15T12:10']);
  });

  test('an attachment line, which opens with an invisible mark, keeps its own sender', () => {
    const { messages } = parseConversation('[15/03/24, 18:10:05] Alice Example: look\n\u200e[15/03/24, 18:11:05] Bob Example: \u200eimage omitted\n[15/03/24, 18:12:05] Alice Example: nice');
    expect(messages.map(m => m.speaker)).toEqual(['Alice Example', 'Bob Example', 'Alice Example']);
  });

  test('a chat read in pieces gets the order of the whole chat', () => {
    for (const body of [iphone(...Array(300).fill('3/5/24'), '3/15/24'), iphone('05/03/24', '06/03/24'), chat(LAYOUTS[12]![1])]) {
      let unclear: unknown;
      const detector = createPatternDetector({ onUnclearDate: date => { unclear = date; } });
      for (let i = 0; i < body.length; i += 97) detector.push(body.slice(i, i + 97));
      const whole = read(body);
      expect(detector.finish()).toBe(whole.pattern!);
      expect(unclear).toEqual(whole.unclear);
    }
  });
});

for (const backend of testBackends()) describe(`[${backend}] facts from a chat export`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let n = 0;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('embed.max_usd_per_page', 'off');
    await engine.setConfig('derive.max_usd_per_page', 'off');
  }, 180_000);
  afterEach(() => engine.executeRaw(`DELETE FROM config WHERE key = 'brain.date_order'`));
  afterAll(() => close());

  const save = (slug: string, body: string) => importFromContent(engine, slug, `---\ntype: conversation\ntitle: Flat\ndate: 2024-12-22\n---\n\n${body}\n`, { sourceId: 'default', noEmbed: true });
  async function extract(slug: string, opts: { force?: boolean } = {}) {
    let calls = 0;
    const lines: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation(chunk => { lines.push(String(chunk)); return true; });
    try {
      const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', types: ['conversation'], slugs: [slug], sleepMs: 0, force: opts.force,
        extractor: async input => { calls++; return [{ fact: `Claim ${Bun.hash(slug + input.turnText)}`, kind: 'fact', entity_slug: null, source: 'cli:extract-conversation-facts' }]; } });
      return { calls, result, notice: lines.join('').split('\n').find(line => line.includes('fit two orders')) };
    } finally { stderr.mockRestore(); }
  }
  const days = async (slug: string) => (await engine.executeRaw<{ day: string }>(
    `SELECT DISTINCT to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day FROM facts
     WHERE source_markdown_slug = $1 AND source = 'cli:extract-conversation-facts' AND expired_at IS NULL AND fact LIKE 'Claim %' ORDER BY 1`, [slug])).map(row => row.day);

  test.each(LAYOUTS)('%s: a fact from each day', async (_name, line) => {
    const slug = `conversations/flat-${++n}`;
    await save(slug, chat(line));
    const { notice, result } = await extract(slug);
    expect(await days(slug)).toEqual(['2024-03-05', '2024-03-15']);
    expect([notice, result.unclear_date_pages]).toEqual([undefined, undefined]);
  }, 60_000);

  test('a chat that fits both orders is named with both days, and the command it gives moves its facts', async () => {
    const slug = `conversations/unclear-${++n}`;
    await save(slug, iphone('05/03/24', '05/03/24', '06/03/24', '06/03/24'));
    const first = await extract(slug);
    expect(first.result.unclear_date_pages).toEqual([{ slug, text: '05/03/24', read: '2024-03-05', other: '2024-05-03' }]);
    expect(first.notice).toContain('05/03/24 was read as 2024-03-05 and could be 2024-05-03');
    expect(first.notice).toContain(`gbrain config set brain.date_order month_first; then gbrain extract-conversation-facts --source-id default --slug ${slug} --force`);
    expect((await days(slug))[0]).toBe('2024-03-05');
    await engine.setConfig('brain.date_order', 'month_first');
    const second = await extract(slug, { force: true });
    expect([second.notice, second.result.unclear_date_pages]).toEqual([undefined, undefined]);
    expect((await days(slug))[0]).toBe('2024-05-03');
    expect(await days(slug)).not.toContain('2024-03-05');
  }, 60_000);

  test('--force replaces the facts an earlier version dated two months late', async () => {
    const slug = `conversations/late-${++n}`;
    await save(slug, chat(LAYOUTS[1]![1]));
    await extract(slug);
    await engine.executeRaw(`UPDATE facts SET valid_from = '2024-05-03' WHERE source_markdown_slug = $1 AND fact LIKE 'Claim %'`, [slug]);
    expect(await days(slug)).toEqual(['2024-05-03']);
    await extract(slug, { force: true });
    expect(await days(slug)).toEqual(['2024-03-05', '2024-03-15']);
  }, 60_000);

  describe('a chat stored in segments', () => {
    const FILLER = 'word '.repeat(400);
    /** Two messages of 2,000 characters an hour apart, eight hours a day, for the days given as [month, day]. */
    const long = (dates: Array<[number, number]>) => dates.flatMap(([m, d]) => Array.from({ length: 60 }, (_, i) =>
      `[${m}/${d}/24, ${two(8 + Math.floor(i / 6))}:${two(i % 60)}:05] ${i % 2 ? 'Bob' : 'Alice'} Example: ${i} ${FILLER}`)).join('\n');
    /** The same day each month: both orders go forward, so nothing decides. */
    const UNCLEAR = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(day => [1, day] as [number, number]);
    const segments = async (slug: string) => Number((await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM page_segment_derivations d JOIN pages p ON p.id = d.page_id WHERE p.slug = $1`, [slug]))[0]!.n);

    test('is named once, keeps one order, and takes the other when a new message decides', async () => {
      const slug = `conversations/long-${++n}`;
      await save(slug, long(UNCLEAR));
      const first = await extract(slug);
      expect(await segments(slug)).toBeGreaterThan(1);
      expect(first.result.unclear_date_pages).toEqual([{ slug, text: '1/2/24', read: '2024-02-01', other: '2024-01-02' }]);
      expect((await days(slug)).slice(0, 3)).toEqual(['2024-01-01', '2024-02-01', '2024-03-01']);
      expect((await extract(slug, { force: true })).calls).toBe(0);

      await save(slug, `${long(UNCLEAR)}\n${long([[1, 15]])}`);
      const second = await extract(slug);
      expect(second.notice).toBeUndefined();
      expect(await days(slug)).toEqual([...UNCLEAR.map(([, d]) => `2024-01-${two(d)}`), '2024-01-15']);
    }, 180_000);

    test('is read again in the order of brain.date_order by --force', async () => {
      const slug = `conversations/long-${++n}`;
      await save(slug, long(UNCLEAR));
      await extract(slug);
      await engine.setConfig('brain.date_order', 'month_first');
      expect((await extract(slug, { force: true })).notice).toBeUndefined();
      expect(await days(slug)).toEqual(UNCLEAR.map(([, d]) => `2024-01-${two(d)}`));
    }, 180_000);
  });
});
