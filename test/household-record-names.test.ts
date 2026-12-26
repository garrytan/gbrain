/**
 * household_add names a record's page after its title. The letters of every script stay in the name, as in every other
 * page name: a name cut down to a-z would put every bill with a Russian title on the one page `household/money/bill/record`,
 * and the second bill would be refused as already recorded. A dot or an underscore becomes one hyphen, never two, because
 * new pages can't have two hyphens in a row.
 *
 * Real tool dispatch, a PGLite brain. Synthetic titles.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(() => engine.disconnect());

const call = async (op: string, params: Record<string, unknown>) => {
  const out = await dispatchToolCall(engine as never, op, params, { remote: false, sourceId: 'default' } as never) as { content: Array<{ text: string }>; isError?: boolean };
  return { refused: out.isError === true ? out.content[0]!.text : null, json: out.isError === true ? null : JSON.parse(out.content[0]!.text) };
};
const add = async (kind: string, title: string, more: Record<string, unknown> = {}) => {
  const { refused, json } = await call('household_add', { kind, title, due: '2026-12-09', ...more });
  return refused ?? json.slug as string;
};
const due = async () => ((await call('household_due', { as_of: '2026-12-01', include: 'all', window_days: 60, limit: 100 })).json.items as Array<{ title: string; slug: string }>);

test('two bills with Russian titles are two records, and paying one leaves the other due', async () => {
  expect([await add('bill', 'Аренда квартиры'), await add('bill', 'Интернет')])
    .toEqual(['household/money/bill/аренда-квартиры', 'household/money/bill/интернет']);
  expect((await due()).map(item => item.title).sort()).toEqual(['Аренда квартиры', 'Интернет']);
  expect((await call('household_mark', { slug: 'household/money/bill/интернет', event: 'paid' })).refused).toBeNull();
  expect((await due()).map(item => item.title)).toContain('Аренда квартиры');
}, 120_000);

for (const [title, kind, slug] of [
  ['歯医者', 'appointment', 'household/appointments/歯医者'],
  ['חשבון מים', 'bill', 'household/money/bill/חשבון-מים'],
  ['Λογαριασμός', 'bill', 'household/money/bill/λογαριασμος'],
  ['Visa 日本 trip', 'deadline', 'household/deadlines/visa-日本-trip'],
  ['Dr. Patel checkup', 'appointment', 'household/appointments/dr-patel-checkup'],
  ['U.S. passport', 'deadline', 'household/deadlines/u-s-passport'],
  ['Rent (St. James St. 5)', 'bill', 'household/money/bill/rent-st-james-st-5'],
] as const) test(`"${title}" is saved under its own name and comes up when it is due`, async () => {
  expect(await add(kind, title)).toBe(slug);
  expect(await due()).toContainEqual(expect.objectContaining({ title, slug }));
}, 120_000);

test('a name passed as slug is built in the same way', async () => {
  expect(await add('appointment', 'Dentist', { slug: 'Dr. Lee' })).toBe('household/appointments/dr-lee');
  expect(await add('appointment', 'Dentist', { slug: 'Зубной врач' })).toBe('household/appointments/зубнои-врач');
}, 120_000);

test('a long title in a script of three bytes a letter fits in a file name', async () => {
  expect(await add('deadline', '更新'.repeat(60))).toBe(`household/deadlines/${'更新'.repeat(39)}`);
}, 120_000);

test('control: other titles keep the page name they had', async () => {
  expect([await add('bill', 'Wi-Fi bill'), await add('bill', 'Example.com renewal'), await add('bill', 'Crème_brûlée class, May')])
    .toEqual(['household/money/bill/wi-fi-bill', 'household/money/bill/example-com-renewal', 'household/money/bill/creme-brulee-class-may']);
}, 120_000);
