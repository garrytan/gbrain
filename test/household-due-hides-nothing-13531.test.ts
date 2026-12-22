/**
 * #13531: a household record must never hide a bill that is due.
 *
 * Protects: a date written without quotes in a page's front matter is read as its day; household_due, at_risk and the
 * CLI never read as an all-clear while a record in scope could not be read, was left out or was past the limit, or when
 * the call looked at part of the household only; a second mark for a period that is already settled leaves the next date
 * open and says so; buying a supply or keeping an appointment just before its date settles that date.
 * Fails when: the record reader refuses the stored form of an unquoted YAML date, the text is written from the ranked
 * items alone, or household_mark settles the next occurrence whatever day the mark is for.
 * Seams: put_page and the household ops through handleToolCall (the CLI's own path), and runHousehold's stdout. PGLite
 * always, Postgres when DATABASE_URL is set. Each test has its own source. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { calendarDay } from '../src/core/household/assess.ts';
import { dateOfDay, dayNumber } from '../src/core/household/record.ts';
import { runHousehold } from '../src/commands/household.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const AS_OF = '2026-12-01';
const TODAY = calendarDay(Date.now(), 'UTC');
const day = (offset: number) => dateOfDay(dayNumber(TODAY) + offset);

for (const backend of testBackends()) {
  describe(`${backend}: household records hide nothing that is due (#13531)`, () => {
    let engine: BrainEngine;
    let zoneBefore: string | null = null;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = new PostgresEngine();
        await pg.connect({ database_url: requirePostgresTestDatabase() });
        engine = pg;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        engine = lite;
      }
      await engine.initSchema();
      zoneBefore = await engine.getConfig('brain.timezone');
      await engine.setConfig('brain.timezone', 'UTC');
    }, 180_000);

    afterAll(async () => {
      if (zoneBefore !== null) await engine.setConfig('brain.timezone', zoneBefore);
      await engine.disconnect();
    });

    async function home() {
      const source = `home-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [source]);
      const call = (op: string, params: Record<string, unknown>) => handleToolCall(engine, op, { source_id: source, ...params }) as Promise<any>;
      return {
        source, call,
        page: (slug: string, title: string, fields: string[]) =>
          call('put_page', { slug, content: ['---', 'type: household', `title: ${title}`, ...fields, '---', '', `# ${title}`, ''].join('\n') }),
        add: async (params: Record<string, unknown>) => (await call('household_add', params)).slug as string,
        mark: (slug: string, event: string, on: string, extra: Record<string, unknown> = {}) => call('household_mark', { slug, event, on, ...extra }),
        refusal: async (slug: string, event: string, on: string, extra: Record<string, unknown> = {}) =>
          call('household_mark', { slug, event, on, ...extra }).then(() => { throw new Error('expected a refusal'); }, e => e),
        next: async (slug: string, asOf = AS_OF) => {
          const due = await call('household_due', { as_of: asOf, include: 'all', limit: 100 });
          const item = due.items.find((i: { slug: string }) => i.slug === slug);
          return item ? { next_due: item.next_due, state: item.state } : null;
        },
        stored: async (slug: string) => (await engine.getPage(slug, { sourceId: source }))!,
      };
    }

    async function cli(source: string, args: string[]): Promise<string> {
      const write = process.stdout.write;
      let out = '';
      process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof process.stdout.write;
      try { await runHousehold(engine, [...args, '--source', source]); } finally { process.stdout.write = write; }
      return out;
    }

    describe('dates written without quotes', () => {
      test('a bill page with an unquoted due date is due, can be marked, and keeps plain dates', async () => {
        const h = await home();
        const slug = 'household/money/bill/water';
        await h.page(slug, 'Water bill', ['kind: bill', 'due: 2026-12-03', 'recurs: monthly']);
        const due = await h.call('household_due', { as_of: AS_OF });
        expect(due.invalid).toEqual([]);
        expect(due.items.map((i: any) => [i.slug, i.next_due, i.state])).toEqual([[slug, '2026-12-03', 'at_risk']]);
        expect(due.text).toContain('Water bill is due 2026-12-03');
        await h.mark(slug, 'paid', '2026-12-03');
        expect((await h.next(slug, '2027-01-02'))).toEqual({ next_due: '2027-01-03', state: 'at_risk' });
        expect((await h.stored(slug)).frontmatter).toMatchObject({ due: '2026-12-03', done_through: '2026-12-03', last_paid: '2026-12-03' });
      }, 60_000);

      test('an unquoted last purchase, booked visit, cancel-by and renewal date are read', async () => {
        const h = await home();
        await h.page('household/supplies/coffee', 'Coffee beans', ['kind: supply', 'cadence: 14d', 'last_done: 2026-11-20']);
        await h.page('household/appointments/dentist', 'Dentist', ['kind: appointment', 'due: 2026-12-08']);
        await h.page('household/money/renewal/films', 'Film plan', ['kind: renewal', 'due: 2026-12-04', 'renews_on: 2026-12-05', 'recurs: monthly', 'done_through: 2026-11-04']);
        expect((await h.next('household/supplies/coffee'))!.next_due).toBe('2026-12-04');
        expect((await h.next('household/appointments/dentist'))!.next_due).toBe('2026-12-08');
        expect((await h.next('household/money/renewal/films'))!.next_due).toBe('2026-12-04');
        expect((await h.call('household_due', { as_of: AS_OF })).text).toContain('it renews on 2026-12-05');
      }, 60_000);

      test('control: a quoted date reads the same; an impossible day, a time of day and words stay unread', async () => {
        const h = await home();
        await h.page('household/money/bill/gas', 'Gas', ['kind: bill', 'due: "2026-12-05"']);
        await h.page('household/money/bill/rent', 'Rent', ['kind: bill', 'due: 2026-02-30']);
        await h.page('household/money/bill/phone', 'Phone', ['kind: bill', 'due: 2026-12-03T15:30:00Z']);
        await h.page('household/money/bill/power', 'Power', ['kind: bill', 'due: December 2']);
        const due = await h.call('household_due', { as_of: AS_OF, include: 'all' });
        expect(due.items.map((i: any) => [i.slug, i.next_due])).toEqual([['household/money/bill/gas', '2026-12-05']]);
        expect(due.invalid.filter((i: any) => i.reason === 'not_a_date').map((i: any) => i.slug).sort())
          .toEqual(['household/money/bill/phone', 'household/money/bill/power', 'household/money/bill/rent']);
      }, 60_000);
    });

    describe('the text is never an all-clear it cannot back', () => {
      const badBill = ['kind: bill', 'due: 2026-12-02', 'amount: 60'];

      test('one unread bill and nothing else due: due, at-risk and the CLI all say so and name it', async () => {
        const h = await home();
        await h.page('household/money/bill/water', 'Water bill', badBill);
        const texts = [(await h.call('household_due', { as_of: AS_OF })).text, (await h.call('at_risk', { as_of: AS_OF })).text,
          await cli(h.source, ['due', '--as-of', AS_OF]), await cli(h.source, ['list'])];
        for (const text of texts) {
          expect(text).not.toContain('Nothing at home');
          expect(text.split('\n')[0]).toContain('Not an all-clear');
          expect(text).toContain('household/money/bill/water');
          expect(text).toContain('three-letter code');
        }
      }, 60_000);

      test('an unread bill is named next to records that are due', async () => {
        const h = await home();
        await h.page('household/money/bill/water', 'Water bill', badBill);
        await h.add({ kind: 'bill', title: 'Gas bill', due: '2026-12-02' });
        for (const op of ['household_due', 'at_risk']) {
          const { text } = await h.call(op, { as_of: AS_OF });
          expect(text).toContain('Gas bill is due 2026-12-02');
          expect(text).toContain('Not an all-clear: 1 household record could not be read');
          expect(text).toContain('household/money/bill/water');
        }
      }, 60_000);

      test('many unread records are counted and the first ones named', async () => {
        const h = await home();
        for (let i = 1; i <= 7; i++) await h.page(`household/money/bill/bill-${i}`, `Bill ${i}`, badBill);
        const { text } = await h.call('household_due', { as_of: AS_OF });
        expect(text).toContain('7 household records could not be read');
        expect(text.match(/\[not read\]/g)).toHaveLength(6);
        expect(text).toContain('2 more');
      }, 60_000);

      test('a bill whose kind is misspelled is not hidden by --kinds bill', async () => {
        const h = await home();
        await h.page('household/money/bill/water', 'Water bill', ['kind: Bill', 'due: 2026-12-02']);
        const due = await h.call('household_due', { as_of: AS_OF, kinds: ['bill'] });
        expect(due.text).toContain('Not an all-clear');
        expect(due.invalid.map((i: any) => [i.slug, i.reason])).toEqual([['household/money/bill/water', 'unknown_kind']]);
      }, 60_000);

      test('a narrowed call says what it looked at instead of speaking for the whole home', async () => {
        const h = await home();
        await h.add({ kind: 'bill', title: 'Gas bill', due: '2026-12-02' });
        const supplies = await h.call('household_due', { as_of: AS_OF, kinds: ['supply'] });
        expect(supplies.text).toContain('kinds supply');
        const team = await h.call('at_risk', { as_of: AS_OF, audience: 'team' });
        expect(team.text).toContain('audience team');
        expect(team.text).not.toContain('No home or team records yet');
      }, 60_000);

      test('include at_risk with a bill only coming up does not say nothing is coming up', async () => {
        const h = await home();
        await h.add({ kind: 'bill', title: 'Gas bill', due: '2026-12-08' });
        const out = await h.call('household_due', { as_of: AS_OF, include: 'at_risk' });
        expect(out.items).toEqual([]);
        expect(out.text).not.toContain('Nothing');
        expect(out.text).toContain('1 coming up');
      }, 60_000);

      test('records past the limit are counted in the text', async () => {
        const h = await home();
        for (let i = 1; i <= 4; i++) await h.add({ kind: 'bill', title: `Bill ${i}`, due: '2026-12-02' });
        for (const op of ['household_due', 'at_risk']) expect((await h.call(op, { as_of: AS_OF, limit: 2 })).text).toContain('2 more not shown');
        expect((await h.call('household_due', { as_of: AS_OF })).text).not.toContain('not shown');
      }, 60_000);

      test('household list shows every record when nothing is due soon', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Insurance', due: day(400) });
        expect(await cli(h.source, ['list'])).toContain(slug);
      }, 60_000);

      test('control: every record read and nothing due stays one plain line', async () => {
        const h = await home();
        await h.add({ kind: 'bill', title: 'Insurance', due: '2027-06-01' });
        expect((await handleToolCall(engine, 'household_due', { source_id: h.source, as_of: AS_OF }) as any).text)
          .toMatch(/^Nothing at home .*is overdue, at risk or coming up as of 2026-12-01\.$/);
      }, 60_000);
    });

    describe('one mark settles one period', () => {
      test('a bill two people mark as paid is still due next month, and the second answer says so', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Water bill', due: '2026-12-03', recurs: 'monthly' });
        expect(await h.mark(slug, 'paid', '2026-12-02')).toMatchObject({ settled: '2026-12-03', next_due: '2027-01-03' });
        const second = await h.mark(slug, 'paid', '2026-12-03', { note: 'from the joint account' });
        expect(second).toMatchObject({ settled: null, next_due: '2027-01-03' });
        expect(second.message).toContain('2027-01-03');
        expect(await h.next(slug, '2027-01-02')).toEqual({ next_due: '2027-01-03', state: 'at_risk' });
        expect((await h.stored(slug)).timeline.match(/household — paid/g)).toHaveLength(2);
      }, 60_000);

      test('a bill paid late and marked twice more settles one month', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Gas bill', due: '2026-12-01', recurs: 'monthly' });
        for (const on of ['2026-12-20', '2026-12-20', '2026-12-21']) await h.mark(slug, 'paid', on);
        expect((await h.next(slug, '2026-12-31'))!.next_due).toBe('2027-01-01');
      }, 60_000);

      test('a renewal kept twice, on time or late, still asks before the next cancel-by date', async () => {
        const h = await home();
        const early = await h.add({ kind: 'renewal', title: 'Streaming plan', cancel_by: '2026-12-04', recurs: 'monthly' });
        for (const on of ['2026-12-01', '2026-12-02']) await h.mark(early, 'renewed', on);
        expect(await h.next(early, '2027-01-02')).toEqual({ next_due: '2027-01-04', state: 'at_risk' });
        const late = await h.add({ kind: 'renewal', title: 'Music plan', cancel_by: '2026-12-04', recurs: 'monthly' });
        for (const on of ['2026-12-24', '2026-12-25']) await h.mark(late, 'renewed', on);
        expect((await h.next(late, '2027-01-02'))!.next_due).toBe('2027-01-04');
      }, 60_000);

      test('a payment noted afterwards for a day before the settled date settles nothing more', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Internet bill', due: '2026-12-03', recurs: 'monthly' });
        await h.mark(slug, 'paid', '2026-12-03');
        await h.mark(slug, 'paid', '2026-11-05');
        expect((await h.next(slug, '2027-01-02'))!.next_due).toBe('2027-01-03');
      }, 60_000);

      test('a bill always paid weeks before its date moves on every month', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Card bill', due: '2026-10-30', recurs: 'monthly' });
        for (const on of ['2026-10-01', '2026-11-02', '2026-12-01']) expect((await h.mark(slug, 'paid', on)).settled).not.toBeNull();
        expect((await h.next(slug, '2026-12-02'))!.next_due).toBe('2027-01-30');
      }, 60_000);

      test('a late month marked with the day it was really paid settles that month', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Trash bill', due: '2026-10-05', recurs: 'monthly' });
        await h.mark(slug, 'paid', '2026-12-06');
        expect(await h.mark(slug, 'paid', '2026-11-03')).toMatchObject({ settled: '2026-11-05', next_due: '2026-12-05' });
      }, 60_000);

      test('a payment marked just after the same month was skipped leaves the next month open', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Heating bill', due: '2026-11-03', recurs: 'monthly' });
        await h.mark(slug, 'paid', '2026-11-03');
        await h.mark(slug, 'skip', '2026-12-01');
        expect(await h.mark(slug, 'paid', '2026-12-02')).toMatchObject({ settled: null, next_due: '2027-01-03' });
      }, 60_000);

      test('naming the date settles it ahead of time; a date already settled settles nothing; a later one is refused', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Rent', due: '2026-12-01', recurs: 'monthly' });
        await h.mark(slug, 'paid', '2026-12-01');
        expect(await h.mark(slug, 'paid', '2026-12-20', { due: '2026-12-01' })).toMatchObject({ settled: null, next_due: '2027-01-01' });
        const refused = await h.refusal(slug, 'paid', '2026-12-02', { due: '2027-02-01' });
        expect(refused.code).toBe('invalid_params');
        expect(refused.message).toContain('2027-01-01');
        expect(await h.mark(slug, 'paid', '2026-12-02', { due: '2027-01-01' })).toMatchObject({ settled: '2027-01-01', next_due: '2027-02-01' });
        expect((await h.next(slug, '2026-12-02'))!.next_due).toBe('2027-02-01');
      }, 60_000);

      test('control: late months one by one, each month in turn, and skip still move the date on', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Electric bill', due: '2026-10-05', recurs: 'monthly' });
        await h.mark(slug, 'paid', '2026-12-06');
        await h.mark(slug, 'paid', '2026-12-06');
        expect(await h.next(slug, '2026-12-06')).toEqual({ next_due: '2026-12-05', state: 'overdue' });
        await h.mark(slug, 'paid', '2026-12-06');
        await h.mark(slug, 'paid', '2027-01-03');
        expect((await h.next(slug, '2027-01-03'))!.next_due).toBe('2027-02-05');
        await h.mark(slug, 'skip', '2027-01-04');
        expect((await h.next(slug, '2027-01-04'))!.next_due).toBe('2027-03-05');
      }, 60_000);

      test('the CLI answer names the next date, or that nothing more was settled', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'bill', title: 'Water bill', due: '2026-12-03', recurs: 'monthly' });
        expect(await cli(h.source, ['mark', slug, 'paid', '--on', '2026-12-02'])).toContain('next due 2027-01-03');
        expect(await cli(h.source, ['mark', slug, 'paid', '--on', '2026-12-03'])).toContain('--due 2027-01-03');
      }, 60_000);
    });

    describe('a mark just before the date settles that date', () => {
      test('a supply bought three days early restarts its cadence', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'supply', title: 'Water filter', cadence: '30d', due: day(3) });
        await h.mark(slug, 'bought', TODAY);
        expect(await h.next(slug, TODAY)).toEqual({ next_due: day(30), state: 'ok' });
      }, 60_000);

      test('a restock date more than one cadence ahead stays', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'supply', title: 'Batteries', cadence: '14d', due: day(40) });
        await h.mark(slug, 'bought', TODAY);
        expect((await h.next(slug, TODAY))!.next_due).toBe(day(40));
      }, 60_000);

      test('an appointment kept two days early counts from that day', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'appointment', title: 'Dentist cleaning', cadence: '6m', last_done: day(-170) });
        await h.mark(slug, 'booked', TODAY, { due: day(2) });
        await h.mark(slug, 'done', TODAY);
        expect(await h.next(slug, TODAY)).toEqual({ next_due: day(180), state: 'ok' });
      }, 60_000);

      test('a follow-up visit already booked is kept when today\'s visit is marked done', async () => {
        const h = await home();
        const yearly = await h.add({ kind: 'appointment', title: 'Dentist cleaning', cadence: '6m', last_done: day(-180) });
        await h.mark(yearly, 'booked', TODAY, { due: day(21) });
        expect(await h.mark(yearly, 'done', TODAY)).toMatchObject({ next_due: day(21) });
        const weekly = await h.add({ kind: 'appointment', title: 'Piano lesson', cadence: '7d', last_done: day(-7) });
        await h.mark(weekly, 'booked', TODAY, { due: day(7) });
        await h.mark(weekly, 'done', TODAY);
        expect((await h.next(weekly, TODAY))!.next_due).toBe(day(7));
      }, 60_000);

      test('a supply to buy once is done when bought, early or on its date, and cannot be skipped', async () => {
        const h = await home();
        for (const [title, date] of [['Wrapping paper', day(4)], ['Party candles', TODAY]] as const) {
          const slug = await h.add({ kind: 'supply', title, due: date });
          expect((await h.refusal(slug, 'skip', TODAY)).code).toBe('invalid_params');
          expect(await h.mark(slug, 'bought', TODAY)).toMatchObject({ status: 'done' });
        }
        const due = await h.call('household_due', { as_of: day(10), include: 'all' });
        expect(due.invalid).toEqual([]);
        expect(due.counts).toMatchObject({ overdue: 0, at_risk: 0, upcoming: 0 });
      }, 60_000);

      test('control: skip on a repeating supply moves to the next date', async () => {
        const h = await home();
        const slug = await h.add({ kind: 'supply', title: 'Soap', cadence: '30d', due: day(3) });
        await h.mark(slug, 'skip', TODAY);
        expect((await h.next(slug, TODAY))!.next_due).toBe(day(33));
      }, 60_000);
    });
  });
}
