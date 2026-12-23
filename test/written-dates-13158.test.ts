/**
 * #13158: a date written the way most of the world writes it is stored as the day it names, and a date that could be
 * two days is never settled without a word.
 *
 * Protects: every form of the issue as a page date and as a facts table's valid_from and valid_until, on any host zone;
 * the default order (dots day first, slashes month first) and `brain.date_order`; the sync notice and doctor
 * `effective_date_health`; and that a stored date never moves on a rebuild, an edit of the body or a routine backfill,
 * only through `gbrain reindex-frontmatter` with the approved plan.
 * Fails when: a form reads as another day, an unreadable end date closes a fact, a guess goes unreported, or an upgrade
 * moves a stored date by itself.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildChecks } from '../src/commands/doctor.ts';
import { runReindexFrontmatter } from '../src/commands/reindex-frontmatter.ts';
import { performSync } from '../src/commands/sync.ts';
import { resolveObservationDate } from '../src/core/ai/date-grounding.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { backfillEffectiveDate } from '../src/core/backfill-effective-date.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { isChronicleEligible } from '../src/core/chronicle/eligibility.ts';
import { computeEffectiveDate, parseDateLoose } from '../src/core/effective-date.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { segmentObservationDate } from '../src/core/facts/conversation-window-extract.ts';
import { extractFactsFromFenceText } from '../src/core/facts/extract-from-fence.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { loadDateReading } from '../src/core/date-reading.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

/** Forms only one day fits, or that the default order settles, and the day each is. */
const FORMS: Array<[string, string]> = [
  ['05.06.2024', '2024-06-05'], ['5.6.2024', '2024-06-05'], ['05.06.24', '2024-06-05'], ['5. 6. 2024', '2024-06-05'],
  ['15.06.2024', '2024-06-15'], ['15/06/2024', '2024-06-15'], ['15-06-2024', '2024-06-15'],
  ['12 juin 2024', '2024-06-12'], ['vendredi 14 juin 2024', '2024-06-14'], ['14 juil. 2024', '2024-07-14'], ['juin 2024', '2024-06-01'],
  ['12 août 2024', '2024-08-12'], ['12 août 2024'.normalize('NFD'), '2024-08-12'], ['1er décembre 2024', '2024-12-01'],
  ['12. Juni 2024', '2024-06-12'], ['Mittwoch, 12. Mai 2024', '2024-05-12'], ['März 2024', '2024-03-01'],
  ['1.º de marzo de 2024', '2024-03-01'], ['12 de enero de 2024', '2024-01-12'], ['agosto de 2024', '2024-08-01'], ['3 de março de 2024', '2024-03-03'],
  ['12 mei 2024', '2024-05-12'], ['12 października 2024', '2024-10-12'], ['12 marraskuuta 2024', '2024-11-12'], ['12 июня 2024 г.', '2024-06-12'],
  ['2024年6月5日', '2024-06-05'], ['5 June 24', '2024-06-05'],
];
/** What master already read right stays right. */
const KEPT: Array<[string, string]> = [
  ['2024-06-05', '2024-06-05'], ['2024/06/05', '2024-06-05'], ['June 5, 2024', '2024-06-05'], ['5 June 2024', '2024-06-05'], ['Fri, June 14 2024', '2024-06-14'],
  ['05/06/2024', '2024-05-06'], ['05/06/24', '2024-05-06'], ['06/15/2024', '2024-06-15'], ['06.15.2024', '2024-06-15'],
  ['March 2024', '2024-03-01'], ['15-Mar-2024', '2024-03-15'], ['early June 2024', '2024-06-01'], ['circa 2019', '2019-01-01'],
];
/** A date in numbers with a word or a mark beside it is that date, as master reads it. */
const AMONG_WORDS: Array<[string, string]> = [
  ['Wed 2024-06-05', '2024-06-05'], ['Published on 2024-06-05', '2024-06-05'], ['since 2024/06/05', '2024-06-05'], ['until: 2024-06-05', '2024-06-05'], ['on/about 2024-06-05', '2024-06-05'],
  ['Sat, 06/15/2024', '2024-06-15'], ['Updated 05/06/2024', '2024-05-06'], ['bis 05.06.2024', '2024-06-05'], ['mar 11.06.2024', '2024-06-11'], ['2024-06-05?', '2024-06-05'], ['~ 2024-06-05', '2024-06-05'], ['2024-06-05,', '2024-06-05'],
  ['since 2024-06', '2024-06-01'], ['since 2019', '2019-01-01'], ['2019?', '2019-01-01'],
];
const NO_DATE = ['until 31.02.2024', '2024-06-05 to 2024-07-01', 'v2 2024-06-05', 'until 2027', '24-06-05', '31.02.2024', '31 juin 2024', 'end of 2027', 'fin 2027', 'spring 2024', "June '24", '12 április 2024'];

const FENCE_HEAD = `## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
`;
const factRow = (n: number, claim: string, from: string, until: string) => `| ${n} | ${claim} | fact | 1.0 | world | medium | ${from} | ${until} | test | |\n`;
const fence = (...rows: string[]) => `${FENCE_HEAD}${rows.join('')}<!--- gbrain:facts:end -->\n`;
const cells = (from: string, until: string) => extractFactsFromFenceText(parseFactsFence(fence(factRow(1, 'Rent is fixed', from, until))).facts, 'people/alice-example', 'default')[0]!;

describe('one reader for written dates', () => {
  test.each(['UTC', 'Europe/Paris', 'Asia/Tokyo', 'America/Los_Angeles'])('every form is its calendar day on a host in %s', async (TZ) => {
    await withEnv({ TZ }, () => {
      const all = [...FORMS, ...KEPT, ...AMONG_WORDS];
      expect(all.map(([text]) => [text, parseDateLoose(text)?.toISOString() ?? null])).toEqual(all.map(([text, day]) => [text, `${day}T00:00:00.000Z`]));
    });
  });

  test('text that names no day it is sure of is no date, never the first of January', () => {
    expect(NO_DATE.map(text => [text, parseDateLoose(text)])).toEqual(NO_DATE.map(text => [text, null]));
  });

  test('a time after the date is a wall clock in brain.timezone unless it names its offset', () => {
    expect(parseDateLoose('05.06.2024 10:30', 'Europe/Paris')?.toISOString()).toBe('2024-06-05T08:30:00.000Z');
    expect(parseDateLoose('June 5, 2024 10:30 PM', 'Europe/Paris')?.toISOString()).toBe('2024-06-05T20:30:00.000Z');
    expect(parseDateLoose('Wed Jun 05 2024 10:30:00 GMT+0200 (CEST)')?.toISOString()).toBe('2024-06-05T08:30:00.000Z');
    expect(parseDateLoose('June 5, 2024 PDT', 'Europe/Rome')?.toISOString()).toBe('2024-06-05T07:00:00.000Z');
    expect(parseDateLoose('Wed 2024-06-05 10:30', 'Europe/Paris')?.toISOString()).toBe('2024-06-05T08:30:00.000Z');
    expect(parseDateLoose('Sat 06/15/2024 3:30 PM.')?.toISOString()).toBe('2024-06-15T15:30:00.000Z');
    expect(parseDateLoose('2024-06-05 10:30:00.123+00')?.toISOString()).toBe('2024-06-05T10:30:00.123Z');
  });

  test('a facts table reads both of its dates the same way', () => {
    for (const [text, day] of FORMS) expect([text, cells(text, '').valid_from?.toISOString()]).toEqual([text, `${day}T00:00:00.000Z`]);
    for (const [text, day] of [['31.12.2027', '2027-12-31'], ['1. Dezember 2027', '2027-12-01'], ['décembre 2027', '2027-12-01'], ['diciembre de 2027', '2027-12-01']] as const) {
      expect([text, cells('', text).valid_until?.toISOString()]).toEqual([text, `${day}T00:00:00.000Z`]);
    }
  });

  test('a meeting that has not happened waits for its end, read in the order of brain.date_order', () => {
    const now = new Date('2026-12-22T00:00:00Z');
    const check = (start: string, end: string, dateOrder?: 'day_first' | 'month_first') =>
      isChronicleEligible({ type: 'meeting', slug: 'meetings/review', body: 'x'.repeat(100), frontmatter: { start, end } }, { now, recentDays: 30, dateOrder });
    expect(check('01/05/2027 09:00', '01/05/2027 10:00')).toEqual({ ok: false, reason: 'not_yet_happened', wait: true, until: new Date('2027-01-05T10:00:00Z') });
    expect(check('01/05/2027 09:00', '01/05/2027 10:00', 'day_first')).toEqual({ ok: false, reason: 'not_yet_happened', wait: true, until: new Date('2027-05-01T10:00:00Z') });
    expect(check('01.05.2027', '')).toMatchObject({ reason: 'not_yet_happened', until: new Date('2027-05-01T00:00:00Z') });
    expect(check('05/06/2024 09:00', '05/06/2024 10:00')).toEqual({ ok: false, reason: 'history' });
  });

  test('a page keeps its stored date only while its filename still says the same day', () => {
    const never = new Date(NaN);
    const compute = (slug: string, filename: string, source: string, frontmatter: Record<string, unknown>) => computeEffectiveDate({ slug, filename, frontmatter, createdAt: never, updatedAt: never,
      stored: { effective_date: new Date('2024-06-05T00:00:00Z'), effective_date_source: source, frontmatter } }).date?.toISOString().slice(0, 10);
    expect(compute('notes/call', '2024-06-06-call.md', 'filename', { created: '05.07.2024' })).toBe('2024-06-06');
    expect(compute('notes/call', '2024-06-05-call.md', 'filename', { created: '05.07.2024' })).toBe('2024-06-05');
    expect(compute('meetings/call', '2024-06-06-call.md', 'filename', { date: '05.07.2024' })).toBe('2024-06-06');
    expect(compute('notes/call', '2024-06-06-call.md', 'date', { date: '05.07.2024' })).toBe('2024-06-05');
  });

  test('an end date with two possible days takes the later one, and one that names none closes nothing', () => {
    expect(['01.12.2027', '12.01.2027', '01/12/2027', '12/01/2027'].map(text => cells('', text).valid_until?.toISOString().slice(0, 10)))
      .toEqual(['2027-12-01', '2027-12-01', '2027-12-01', '2027-12-01']);
    expect(['end of 2027', 'fin 2027', 'end of June 2027', 'until 2027', 'until 2027-06'].map(text => cells('', text).valid_until)).toEqual([null, null, null, null, null]);
  });

  test('an end that names its day closes the fact on it, whatever word stands before', () => {
    const ends = ['until 2027-06-05', 'by 2027-06-05', 'Sat 2027-06-05', 'until June 5, 2027', 'by 5 June 2027', 'until 05/06/2027'];
    expect(ends.map(text => [text, cells('', text).valid_until?.toISOString()])).toEqual(ends.map(text => [text, '2027-06-05T00:00:00.000Z']));
  });
});

for (const backend of testBackends()) describe(`[${backend}] written dates in a brain`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  let n = 0;

  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-written-dates-')));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engine = lite;
      close = () => lite.disconnect();
    }
  }, 180_000);
  // Doctor reads the whole brain; each test sees only its own pages.
  afterEach(() => engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE deleted_at IS NULL'));
  afterAll(async () => { await close(); rmSync(home, { recursive: true, force: true }); });

  const day = async (sourceId: string, slug: string) => (await engine.executeRaw<{ day: string; source: string }>(
    `SELECT to_char(effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, effective_date_source AS source FROM pages WHERE source_id = $1 AND slug = $2`, [sourceId, slug]))[0]!;
  const factDays = (sourceId: string) => engine.executeRaw<{ row_num: number; from: string | null; until: string | null }>(
    `SELECT row_num, to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS from, to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS until
     FROM facts WHERE source_id = $1 AND row_num IS NOT NULL ORDER BY row_num`, [sourceId]);
  const health = async () => (await buildChecks(engine, [])).find(check => check.name === 'effective_date_health')!;

  /** A git source holding `files`, synced once. */
  async function synced(files: Record<string, string>) {
    const sourceId = `dates-${++n}`, repo = join(home, sourceId);
    mkdirSync(repo);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, `${name}.md`), text);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes');
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [sourceId, repo]);
    const result = await withEnv({ GBRAIN_HOME: home }, () => performSync(engine, { repoPath: repo, sourceId, noPull: true, noEmbed: true, concurrency: 1 } as never));
    return { sourceId, result };
  }
  const note = (name: string, frontmatter: string, body = 'The widget contract was signed yesterday.') => `---\ntitle: Widget ${name}\ntype: note\n${frontmatter}\n---\n\n${body}\n`;

  test('sync stores each page on the day it names, and search finds it there', async () => {
    const dates: Record<string, string> = { dots: '05.06.2024', dots15: '15.06.2024', slash15: '15/06/2024', french: '12 juin 2024', month: 'juin 2024' };
    const { sourceId } = await synced(Object.fromEntries(Object.entries(dates).map(([name, date]) => [name, note(name, `date: ${date}`)])));
    const rows = await engine.executeRaw<{ slug: string; day: string; source: string; frontmatter: Record<string, unknown> | string }>(
      `SELECT slug, to_char(effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, effective_date_source AS source, frontmatter FROM pages WHERE source_id = $1 ORDER BY slug`, [sourceId]);
    const expected = { dots: '2024-06-05', dots15: '2024-06-15', french: '2024-06-12', month: '2024-06-01', slash15: '2024-06-15' };
    expect(Object.fromEntries(rows.map(r => [r.slug, `${r.day} ${r.source}`]))).toEqual(Object.fromEntries(Object.entries(expected).map(([slug, d]) => [slug, `${d} date`])));
    const june = await engine.searchKeyword('widget', { sourceId, afterDate: '2024-05-31T12:00:00Z', beforeDate: '2024-07-01T00:00:00Z' } as never);
    expect([...new Set(june.map(r => r.slug))].sort()).toEqual(Object.keys(expected).sort());
    // The day the fact extractor resolves "yesterday" against.
    expect(Object.fromEntries(rows.map(r => [r.slug, resolveObservationDate({ slug: r.slug, frontmatter: typeof r.frontmatter === 'string' ? JSON.parse(r.frontmatter) : r.frontmatter })?.date]))).toEqual(expected);
  }, 120_000);

  test('a page with 05.06.2024 and 05/06/2024 keeps each reading, and both are named by sync and doctor until brain.date_order is set', async () => {
    const page = `---\ntitle: Alice Example\ntype: person\ndate: 05.06.2024\n---\n\nAlice rents the Harbor Street office.\n\n${fence(factRow(1, 'Rent is fixed', '05/06/2024', '01/12/2027'), factRow(2, 'Alice has a parking space', '05.06.2024', 'end of 2027'))}`;
    const { sourceId, result } = await synced({ 'alice-example': page });
    expect(await day(sourceId, 'alice-example')).toEqual({ day: '2024-06-05', source: 'date' });
    await runExtractFacts(engine, { sourceId, slugs: ['alice-example'] });
    expect(await factDays(sourceId)).toEqual([{ row_num: 1, from: '2024-05-06', until: '2027-12-01' }, { row_num: 2, from: '2024-06-05', until: null }]);

    const notice = (result as { written_date_notice?: { code: string; why: string; user_message?: string } }).written_date_notice;
    expect(notice?.code).toBe('written_date_unclear');
    expect(notice?.why).toContain('alice-example (date: 05.06.2024, read as 2024-06-05, could be 2024-05-06)');
    expect(notice?.why).toContain('alice-example fact 1 (valid_from: 05/06/2024, read as 2024-05-06, could be 2024-06-05)');
    expect(notice?.why).toContain('alice-example fact 2 (valid_until: end of 2027)');
    expect(notice?.why).toContain('gbrain config set brain.date_order day_first');

    const before = await health();
    expect(before.status).toBe('warn');
    expect(before.message).toContain('alice-example (date: 05.06.2024, read as 2024-06-05, could be 2024-05-06)');
    try {
      await engine.setConfig('brain.date_order', 'day_first');
      const after = await health();
      expect(after.message).not.toContain('can be read as two days');
      expect(after.message).toContain('alice-example fact 1 (valid_from stored 2024-05-06, its cell says 2024-06-05)');
      await runExtractFacts(engine, { sourceId, slugs: ['alice-example'] });
      expect((await factDays(sourceId))[0]).toEqual({ row_num: 1, from: '2024-06-05', until: '2027-12-01' });
      await engine.setConfig('brain.date_order', 'month_first');
      await importFromContent(engine, 'month-first', note('month', 'date: 05.06.2024'), { noEmbed: true, sourceId });
      expect((await day(sourceId, 'month-first')).day).toBe('2024-05-06');
    } finally {
      await engine.unsetConfig('brain.date_order');
    }
  }, 120_000);

  test.each([
    ['America/Los_Angeles', '2026-10-01 18:30', '2026-10-01'],
    ['America/Los_Angeles', '"2026-10-01T18:30:00"', '2026-10-01'],
    ['Asia/Tokyo', '2026-10-01 08:00', '2026-10-01'],
    ['Asia/Tokyo', '2026-10-01', '2026-10-01'],
    ['America/Los_Angeles', '05.06.2024 18:30', '2024-06-05'],
    ['', '2026-10-01 18:30', '2026-10-01'],
  ])('with brain.timezone "%s", facts from a note dated %s count from the day written on it', async (zone, date, written) => {
    const sourceId = `dates-${++n}`;
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('brain.timezone', zone);
    const model = 'anthropic:claude-haiku-4-5';
    const given: string[] = [];
    configureGateway({ embedding_disabled: true, chat_model: model, env: { ANTHROPIC_API_KEY: 'synthetic' } } as never);
    await engine.setConfig('facts.extraction_model', model);
    __setChatTransportForTests(async request => {
      const text = JSON.stringify({ facts: [{ fact: `Alice signs the lease for office ${sourceId}`, kind: 'event', entity: null, confidence: 0.9, notability: 'high' }] });
      given.push(/Observation date: (\S+)/.exec(String(request.messages[0]!.content))?.[1] ?? 'none');
      return { text, blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model, providerId: 'anthropic' } as never;
    });
    try {
      await importFromContent(engine, 'lease', note('lease', `date: ${date}`, 'Spoke with the agent about the office. Alice signs the lease tomorrow, after a last look at the rooms.'), { noEmbed: true, sourceId });
      const page = (await engine.getPage('lease', { sourceId }))!;
      await runFactsBackstop({ slug: page.slug, type: page.type, compiled_truth: page.compiled_truth, frontmatter: page.frontmatter } as never,
        { engine, sourceId, sessionId: null, source: 'sync:import', mode: 'inline' });
      const facts = await engine.executeRaw<{ day: string }>(`SELECT to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day FROM facts WHERE source_id = $1`, [sourceId]);
      expect({ given: [...new Set(given)], stored: facts.map(f => f.day) }).toEqual({ given: [written], stored: [written] });
      expect(segmentObservationDate({ slug: page.slug, frontmatter: page.frontmatter, effective_date: null } as never, undefined, await loadDateReading(engine))?.date).toBe(written);
    } finally {
      __setChatTransportForTests(null);
      resetGateway();
      await engine.unsetConfig('brain.timezone');
    }
  }, 60_000);

  test('a stored date stays until reindex-frontmatter is approved', async () => {
    const sourceId = `dates-${++n}`;
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
    const old = [['dots', '05.06.2024', '2024-05-06', 'date'], ['month', 'juin 2024', '2024-01-01', 'date'], ['dots15', '15.06.2024', '2026-11-02', 'fallback'], ['iso', '2024-06-05', '2024-06-05', 'date']] as const;
    const load = (slug: string, date: string, body: string, opts: object = {}) => importFromContent(engine, slug, note(slug, `date: ${date}`, body), { noEmbed: true, sourceId, ...opts });
    for (const [slug, date, stored, source] of old) {
      await load(slug, date, 'The widget contract.');
      await engine.executeRaw('UPDATE pages SET effective_date = $3::timestamptz, effective_date_source = $4 WHERE source_id = $1 AND slug = $2', [sourceId, slug, `${stored}T00:00:00Z`, source]);
    }
    const stored = Object.fromEntries(old.map(([slug, , d, source]) => [slug, { day: d, source }]));
    const now = async () => Object.fromEntries(await Promise.all(old.map(async ([slug]) => [slug, await day(sourceId, slug)] as const)));

    for (const [slug, date] of old) await load(slug, date, 'The widget contract.', { forceRechunk: true });
    expect(await now()).toEqual(stored);
    for (const [slug, date] of old) await load(slug, date, 'The widget contract, second edition.');
    expect(await now()).toEqual(stored);

    const report = await health();
    expect(report.status).toBe('warn');
    expect(report.message).toContain('are stored under another day than they say');
    expect(report.message).toContain('month (stored 2024-01-01, its date field says 2024-06-01)');
    expect(report.message).toContain('dots15 (stored 2026-11-02, its date field says 2024-06-15)');

    const preview = await runReindexFrontmatter(engine, { sourceId, dryRun: true });
    expect(preview.updated).toBe(3);
    expect(preview.changes).toEqual([{ slug: 'dots', from: '2024-05-06', to: '2024-06-05' }, { slug: 'month', from: '2024-01-01', to: '2024-06-01' }, { slug: 'dots15', from: '2026-11-02', to: '2024-06-15' }]);
    expect(await now()).toEqual(stored);
    await runReindexFrontmatter(engine, { sourceId, yes: true, expect: preview.plan_hash, json: true });
    expect(await now()).toEqual({ dots: { day: '2024-06-05', source: 'date' }, month: { day: '2024-06-01', source: 'date' }, dots15: { day: '2024-06-15', source: 'date' }, iso: stored.iso! });
    expect((await backfillEffectiveDate(engine, { sourceId, dryRun: true })).updated).toBe(0);
  }, 120_000);

  test('a page whose date field changes takes the new day at once', async () => {
    const sourceId = `dates-${++n}`;
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
    await importFromContent(engine, 'moved', note('moved', 'date: 05.06.2024'), { noEmbed: true, sourceId });
    await engine.executeRaw(`UPDATE pages SET effective_date = '2024-05-06T00:00:00Z' WHERE source_id = $1`, [sourceId]);
    await importFromContent(engine, 'moved', note('moved', 'date: 07.06.2024'), { noEmbed: true, sourceId });
    expect(await day(sourceId, 'moved')).toEqual({ day: '2024-06-07', source: 'date' });
  }, 60_000);

  test('a dated line the timeline does not take is named, not lost without a word', async () => {
    const { result } = await synced({ timeline: note('timeline', 'date: 2024-06-05', '## Timeline\n\n- **05.06.2024** | Alice signed the lease\n- **2024-06-07** | Alice moved in') });
    expect((result as { written_date_notice?: { why: string } }).written_date_notice?.why).toContain('timeline (05.06.2024)');
  }, 60_000);
});
