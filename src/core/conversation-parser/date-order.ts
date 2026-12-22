/**
 * #13249: chat exports whose date is two numbers and a year (`3/5/24`). The phone's region decides which one is the day,
 * so one pattern reads both orders and the dates of the whole page choose one order for all of it.
 *
 * A pattern with `date_order` is listed once, in the order its format mostly has. In the other order it is the same
 * pattern under another id (`whatsapp-iso:month_first`), so a page read in pieces keeps the order its id names.
 * Pure: no config, no database.
 */
import { DATE_ORDERS, utcCalendarDate, type DateOrder } from '../written-date.ts';
import { BUILTIN_PATTERNS } from './builtins.ts';
import type { PatternEntry, UnclearDateOrder } from './types.ts';

const otherOrder = (order: DateOrder): DateOrder => order === 'day_first' ? 'month_first' : 'day_first';

/** The day (YYYY-MM-DD) each order gives a numeric date; null where the calendar has no such day. A leading year leaves one reading. */
function numericDays(text: string): Record<DateOrder, string | null> {
  const [first, second, third] = text.split(/[/.-]/).map(Number) as [number, number, number];
  const day = (y: number, m: number, d: number) => utcCalendarDate(y < 100 ? 2000 + y : y, m, d)?.toISOString().slice(0, 10) ?? null;
  if (/^\d{4}/.test(text)) { const only = day(first, second, third); return { day_first: only, month_first: only }; }
  return { day_first: day(third, second, first), month_first: day(third, first, second) };
}

/** A numeric date in the page's order; one that is no day in that order is read in the other, and null when it is no day at all. */
export function numericDay(text: string, order: DateOrder): string | null {
  const days = numericDays(text);
  return days[order] ?? days[otherOrder(order)];
}

/** `entry` reading its dates in `order`. */
function inOrder(entry: PatternEntry, order: DateOrder): PatternEntry {
  return entry.date_order === order ? entry : { ...entry, id: `${entry.id}:${order}`, date_order: order };
}

/** The built-in pattern an id names, `:day_first` and `:month_first` included. */
export function builtinPattern(id: string): PatternEntry | undefined {
  const [base, order] = id.split(':');
  const entry = BUILTIN_PATTERNS.find(p => p.id === base);
  if (order === undefined) return entry;
  const named = DATE_ORDERS.find(o => o === order);
  return entry?.date_order && named ? inOrder(entry, named) : undefined;
}

/**
 * Chooses a page's order from its message lines, fed in order:
 * 1. the order more of its dates fit (3/15 can only be 15 March);
 * 2. else the order in which the chat never goes back in time, when the other one does. Two dates are too few to say so
 *    against `6:10 PM`, which is how a US phone writes the time: they may be two pieces pasted in the wrong order;
 * 3. else `brain.date_order`;
 * 4. else the day first for dots, the month first for `6:10 PM`, and the day first for the rest. The page is then
 *    unclear, and `unclear` holds a date with both readings.
 */
export function dateOrderScan(entry: PatternEntry, preferred: DateOrder | undefined): { line(line: string): void; choose(): { entry: PatternEntry; unclear?: UnclearDateOrder } } {
  const tally = { day_first: { only: 0, back: 0, last: '' }, month_first: { only: 0, back: 0, last: '' } };
  const dates = new Set<string>();
  let example: string | undefined;
  let upper = 0;
  let messages = 0;
  return {
    line(line) {
      const m = entry.quick_reject && !entry.quick_reject.test(line) ? null : entry.regex.exec(line);
      if (!m) return;
      const text = m[entry.captures.date_group!]!;
      const days = numericDays(text);
      messages++;
      if (/^[AP]M$/.test(m[entry.captures.ampm_group!] ?? '')) upper++;
      if (dates.size < 3) dates.add(text);
      if (days.day_first && days.month_first && days.day_first !== days.month_first) example ??= text;
      for (const order of DATE_ORDERS) {
        const day = days[order], count = tally[order];
        if (!day) continue;
        if (!days[otherOrder(order)]) count.only++;
        if (day < count.last) count.back++;
        count.last = day;
      }
    },
    choose() {
      const { day_first: d, month_first: m } = tally;
      const us = upper * 2 > messages;
      if (d.only !== m.only) return { entry: inOrder(entry, d.only > m.only ? 'day_first' : 'month_first') };
      if (d.back && !m.back) return { entry: inOrder(entry, 'month_first') };
      if (m.back && !d.back && (dates.size > 2 || !us)) return { entry: inOrder(entry, 'day_first') };
      if (preferred) return { entry: inOrder(entry, preferred) };
      const order = us && !example?.includes('.') ? 'month_first' : 'day_first';
      return { entry: inOrder(entry, order), ...(example ? { unclear: { text: example, read: numericDays(example)[order]!, other: numericDays(example)[otherOrder(order)]! } } : {}) };
    },
  };
}
