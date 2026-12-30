/**
 * #13158: `05.06.2024` is 5 June, as a page date and in a facts table. Protects the day a page and a fact are filed
 * under, and that an end written as `end of 2027` never closes a fact at the start of 2027. Fails when a dotted date is
 * read month first, a day over 12 drops the date, or a loose end hides a fact that still holds.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { bodySubjects } from '../src/core/belief/backfill.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { computeEffectiveDate, parseDateLoose } from '../src/core/effective-date.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractFactsFromFenceText } from '../src/core/facts/extract-from-fence.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY_FIRST: Array<[string, string]> = [
  ['05.06.2024', '2024-06-05'], ['5.6.2024', '2024-06-05'], ['05.06.24', '2024-06-05'], ['5. 6. 2024', '2024-06-05'], ['15.06.2024', '2024-06-15'],
  ['15/06/2024', '2024-06-15'], ['15-06-2024', '2024-06-15'], ['until 05.06.2024', '2024-06-05'],
];
const UNCHANGED: Array<[string, string]> = [
  ['2024-06-05', '2024-06-05'], ['2024/06/05', '2024-06-05'], ['05/06/2024', '2024-05-06'], ['06/15/2024', '2024-06-15'], ['06.15.2024', '2024-06-15'],
  ['June 5, 2024', '2024-06-05'], ['5 June 2024', '2024-06-05'], ['15-Mar-2024', '2024-03-15'], ['March 2024', '2024-03-01'], ['circa 2019', '2019-01-01'], ['2024-06', '2024-06-01'],
];
const HEAD = `## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
`;
const table = (from: string, until: string) => `${HEAD}| 1 | Rent is fixed | fact | 1.0 | world | medium | ${from} | ${until} | test | |\n<!--- gbrain:facts:end -->\n`;
const cells = (from: string, until: string) => {
  const row = extractFactsFromFenceText(parseFactsFence(table(from, until)).facts, 'people/alice-example', 'default')[0]!;
  return { from: row.valid_from?.toISOString() ?? null, until: row.valid_until?.toISOString() ?? null };
};
const at = (day: string) => `${day}T00:00:00.000Z`;

test.each(['UTC', 'Asia/Tokyo', 'America/Los_Angeles'])('a page and a facts table read the day that was written, on a host in %s', async TZ => {
  await withEnv({ TZ }, async () => {
    for (const [text, day] of [...DAY_FIRST, ...UNCHANGED]) {
      expect([text, parseDateLoose(text)?.toISOString()]).toEqual([text, at(day)]);
      expect([text, cells(text, '').from]).toEqual([text, at(day)]);
    }
  });
});

test('a dotted date with a time is that wall clock in brain.timezone, and a day that does not exist is no date', () => {
  expect(parseDateLoose('05.06.2024 10:30', 'Europe/Paris')?.toISOString()).toBe('2024-06-05T08:30:00.000Z');
  expect(['31.02.2024', '31/02/2024', '00.06.2024'].map(text => parseDateLoose(text))).toEqual([null, null, null]);
});

test('an end is the day it names, and one that names only a period is its last day', () => {
  for (const [text, day] of [['01.12.2027', '2027-12-01'], ['31.12.2027', '2027-12-31'], ['2027-12-01', '2027-12-01'], ['end of 2027', '2027-12-31'], ['fin 2027', '2027-12-31'],
    ['décembre 2027', '2027-12-31'], ['end of June 2027', '2027-06-30'], ['January 2027', '2027-01-31'], ['June 5, 2027', '2027-06-05']] as const) {
    expect([text, cells('', text).until]).toEqual([text, at(day)]);
  }
});

for (const backend of testBackends()) describe(`[${backend}] a brain with dates written 05.06.2024`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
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
  afterAll(() => close());

  test('a June search finds the page, and its fact is still open the day before it ends', async () => {
    const text = `---\ntitle: Alice Example\ntype: person\ndate: 05.06.2024\n---\n\nAlice rents the harbor office.\n\n${table('15.06.2024', '01.12.2027')}`;
    await importFromContent(engine, 'people/alice-example', text, { noEmbed: true, sourceId: 'default' });
    const june = await engine.searchKeyword('harbor', { sourceId: 'default', afterDate: '2024-06-01', beforeDate: '2024-06-30' } as never);
    expect(june.map(row => row.slug)).toContain('people/alice-example');
    await runExtractFacts(engine, { sourceId: 'default', slugs: ['people/alice-example'] });
    expect(await engine.executeRaw(`SELECT to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "from", to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS until
      FROM facts WHERE source_id = 'default' AND row_num = 1`)).toEqual([{ from: '2024-06-15', until: '2027-12-01' }]);
    const { subjects } = await bodySubjects(engine, 'page', text, 'world');
    expect(subjects.map(s => [s.validFrom, s.validUntil])).toEqual([[at('2024-06-15'), at('2027-12-01')]]);
  }, 120_000);
});

test('a page date before 1990 is kept in the dotted form as in the others', () => {
  const never = new Date(NaN);
  const day = (date: string) => computeEffectiveDate({ slug: 'notes/a', frontmatter: { date }, createdAt: never, updatedAt: never }).date?.toISOString();
  expect([day('12.04.1955'), day('1955-04-12')]).toEqual([at('1955-04-12'), at('1955-04-12')]);
});

test('a date written year first is read whatever stands after it', () => {
  expect(parseDateLoose('2024-03-15 (v1.99.00)')?.toISOString().slice(0, 10)).toBe('2024-03-15');
});
