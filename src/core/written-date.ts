/**
 * #13158: the one reader for a date a person wrote: a page's frontmatter date fields and the valid_from and valid_until
 * cells of its facts table.
 *
 * It answers the same on every host. `Date.parse`, which read these before, takes a dotted date month first, looks only
 * at the first three letters of a month, skips the words it does not know ("end of 2027" was 1 January) and uses the
 * host's midnight.
 *
 * 1. A date only one day fits is that day: ISO, a month named in English or one of 18 other languages, and a numeric
 *    date with a part over 12 (`15.06.2024`, `06.15.2024`).
 * 2. Otherwise `brain.date_order` decides. Unset, dots are day first and slashes and dashes month first, and `other`
 *    holds the second reading so sync and doctor can name the page.
 * 3. A text that names no month or day it can read is no date.
 *
 * Pure: no config, no database. `loadDateReading` (date-reading.ts) reads the two settings.
 */

export const DATE_ORDERS = ['day_first', 'month_first'] as const;
export type DateOrder = typeof DATE_ORDERS[number];
export const isDateOrder = (value: string): value is DateOrder => (DATE_ORDERS as readonly string[]).includes(value);

/** How this brain reads written dates: `brain.timezone` for a time without an offset, `brain.date_order` for 05.06.2024. */
export interface DateReading {
  timeZone?: string;
  dateOrder?: DateOrder;
}

export interface WrittenDate {
  date: Date;
  /** The other day the text may name; set only when nothing decided between the two. */
  other?: Date;
  /** The text names a whole day, not only a month or a year. */
  wholeDay: boolean;
  /** Words the reader does not know stood beside the date ("early June 2024", "circa 2019"). */
  loose: boolean;
  /** ISO, or English with the month named and a whole day: the forms every release has read the same way. */
  settled: boolean;
}

const MONTHS_EN: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
};
/** The other languages whose month names are read, from the runtime's locale data. No name stands for two months among them. */
const MONTH_LOCALES = ['cs', 'da', 'de', 'el', 'es', 'fi', 'fr', 'id', 'it', 'nb', 'nl', 'pl', 'pt', 'ro', 'ru', 'sv', 'tr', 'uk'];
let localMonths: Map<string, { month: number; whole: boolean }> | undefined;
let weekdays: Set<string> | undefined;
/** Words a date may carry without changing it: ordinals, and the "de" and "of" between day, month and year. */
const FILLERS = new Set(['st', 'nd', 'rd', 'th', 'er', 'º', 'ª', 'de', 'do', 'del', 'di', 'of', 'the', 'den', 'le', 'el', 'r', 'g', 'roku', 'года', 'г', 'року', 'р']);

const plain = (word: string) => word.normalize('NFC').toLowerCase();

function monthNamed(word: string): { month: number; whole: boolean } | undefined {
  const english = MONTHS_EN[word];
  if (english) return { month: english, whole: true };
  if (!localMonths) {
    localMonths = new Map();
    for (const locale of MONTH_LOCALES) for (const style of ['long', 'short'] as const) for (const shape of [{ month: style }, { month: style, day: 'numeric' as const }]) {
      const format = new Intl.DateTimeFormat(locale, { ...shape, timeZone: 'UTC' });
      for (let month = 1; month <= 12; month++) {
        const part = format.formatToParts(Date.UTC(2024, month - 1, 12)).find(p => p.type === 'month')?.value ?? '';
        const name = plain(part).replace(/\.$/, '');
        if (/^\p{L}+$/u.test(name) && !localMonths.get(name)?.whole) localMonths.set(name, { month, whole: style === 'long' });
      }
    }
  }
  return localMonths.get(word);
}

function isWeekday(word: string): boolean {
  if (!weekdays) {
    weekdays = new Set();
    for (const locale of [...MONTH_LOCALES, 'en']) for (const weekday of ['long', 'short'] as const) {
      const format = new Intl.DateTimeFormat(locale, { weekday, timeZone: 'UTC' });
      for (let day = 1; day <= 7; day++) for (const word of plain(format.format(Date.UTC(2024, 0, day))).match(/\p{L}+/gu) ?? []) weekdays.add(word);
    }
  }
  return weekdays.has(word);
}

const isFiller = (word: string) => FILLERS.has(word) || isWeekday(word);

/** A UTC calendar date, or null when Y/M/D does not name a real day (2024-02-30). */
export function utcCalendarDate(year: number, month: number, day: number, h = 0, m = 0, sec = 0, ms = 0): Date | null {
  const d = new Date(Date.UTC(2000, 0, 1, h, m, sec, ms));
  d.setUTCFullYear(year, month - 1, day);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day ? d : null;
}

/** The instant a wall-clock time (held in `wall`'s UTC fields) names in `timeZone`, DST included. */
export function zonedWallTime(wall: Date, timeZone: string): Date {
  const format = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric',
    day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const offsetAt = (instant: number) => {
    const part = (type: string) => +format.formatToParts(instant).find(p => p.type === type)!.value;
    return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) - (instant - instant % 1000);
  };
  const first = wall.getTime() - offsetAt(wall.getTime());
  return new Date(wall.getTime() - offsetAt(first));
}

const ISO_DATE_RE = /^(\d{4})([-/.])\s?(\d{1,2})\2\s?(\d{1,2})\.?$/;
const ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const NUMERIC_RE = /^(\d{1,2})([./-])\s?(\d{1,2})\2\s?(\d{4}|\d{2})\.?$/;
const NUMERIC_MONTH_RE = /^(?:(\d{4})[-./](\d{1,2})|(\d{1,2})[./](\d{4}))$/;
const CJK_RE = /^(\d{4})\s*[年년]\s*(\d{1,2})\s*[月월](?:\s*(\d{1,2})\s*[日일]?)?$/;
const YEAR_RE = /^[^\p{L}\d]*(?:(?:circa|ca|c|about|around|approx|approximately|since|from|in)\.?\s*)?(\d{4})[^\p{L}\d]*$/iu;
/** The one date in numbers among words or marks ("Wed 2024-06-05", "until 05.06.2024", "2024-06-05?"). */
const AMONG_WORDS_RE = /^(?:\D*[^\p{L}\d./-])?(\d{1,4}([-./])\s?\d{1,4}(?:\2\s?\d{1,4})?)(?!\p{L})\D*$/u;
/** Chat-export style "1:56 pm on 8 May, 2023": the clock time is dropped and the date read. */
const TIME_ON_PREFIX_RE = /^\d{1,2}:\d{2}\s*(?:am|pm)?\s+on\s+/i;
/** A clock time in or after the date, with the offset or US zone name that may follow it. */
const CLOCK_RE = /(?:^|[\s,T])(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?\s*(am|pm)?\s*(z|(?:utc|gmt)(?:[+-]\d{2}:?\d{2})?|[ecmp][sd]t|[+-]\d{2}:?\d{2})?(?=[.,?!]*(?:$|\s))/i;
/** A zone after a date with no clock time ("May 1, 2026 PDT"): the day starts at that zone's midnight. */
const ZONE_RE = /\s(utc|gmt|[ecmp][sd]t)$/i;
const US_ZONES: Record<string, string> = { est: '-0500', edt: '-0400', cst: '-0600', cdt: '-0500', mst: '-0700', mdt: '-0600', pst: '-0800', pdt: '-0700' };

type Day = Omit<WrittenDate, 'date' | 'other'> & { date: Date; other?: Date };

const fullYear = (text: string) => text.length === 4 ? +text : +text + (+text < 50 ? 2000 : 1900);

/** `05.06.2024` and its kin: the day it must be, or the one `dateOrder` (else its separator) picks, with the other beside it. */
function readNumeric(first: number, separator: string, second: number, yearText: string, dateOrder: DateOrder | undefined): Day | null {
  // 24-06-05 and 24/06/05 may start with their year; only dots always end with it.
  if (yearText.length === 2 && separator !== '.' && first > 12) return null;
  const year = fullYear(yearText);
  const dayFirst = utcCalendarDate(year, second, first), monthFirst = utcCalendarDate(year, first, second);
  const base = { wholeDay: true, loose: false, settled: false };
  if (!dayFirst || !monthFirst) { const date = dayFirst ?? monthFirst; return date && { date, ...base }; }
  if (first === second) return { date: dayFirst, ...base };
  const [date, other] = (dateOrder ?? (separator === '.' ? 'day_first' : 'month_first')) === 'day_first' ? [dayFirst, monthFirst] : [monthFirst, dayFirst];
  return dateOrder ? { date, ...base } : { date, other, ...base };
}

/** A date with its month named: one month, one year, at most one day. Words it does not know are tolerated beside a whole month name. */
function readNamed(text: string): Day | null {
  let named: { month: number; whole: boolean } | undefined, english = false, loose = false;
  const numbers: string[] = [];
  for (const token of text.match(/\p{L}[\p{L}\p{M}]*|\d+/gu) ?? []) {
    if (/^\d/.test(token)) { numbers.push(token); continue; }
    const word = plain(token);
    const month = monthNamed(word);
    if (month) {
      if (named) return null;
      named = month; english = word in MONTHS_EN;
    } else if (!isFiller(word)) loose = true;
  }
  if (!named || (loose && !named.whole) || numbers.some(n => n.length > 4 || n.length === 3)) return null;
  const years = numbers.filter(n => n.length === 4), days = numbers.filter(n => n.length < 3);
  // "5 June 24": without a four-digit year the last of two numbers is the year.
  if (!years.length && days.length === 2 && days[1]!.length === 2) years.push(days.pop()!);
  if (years.length !== 1 || days.length > 1) return null;
  const date = utcCalendarDate(fullYear(years[0]!), named.month, days.length ? +days[0]! : 1);
  return date && { date, wholeDay: days.length === 1, loose, settled: english && !loose && days.length === 1 && years[0]!.length === 4 };
}

function readDay(text: string, dateOrder: DateOrder | undefined): Day | null {
  const iso = ISO_DATE_RE.exec(text);
  if (iso) { const date = utcCalendarDate(+iso[1]!, +iso[3]!, +iso[4]!); return date && { date, wholeDay: true, loose: false, settled: true }; }
  const numeric = NUMERIC_RE.exec(text);
  if (numeric) return readNumeric(+numeric[1]!, numeric[2]!, +numeric[3]!, numeric[4]!, dateOrder);
  const month = NUMERIC_MONTH_RE.exec(text);
  if (month) {
    const date = utcCalendarDate(+(month[1] ?? month[4])!, +(month[2] ?? month[3])!, 1);
    return date && { date, wholeDay: false, loose: false, settled: false };
  }
  const cjk = CJK_RE.exec(text);
  if (cjk) { const date = utcCalendarDate(+cjk[1]!, +cjk[2]!, +(cjk[3] ?? 1)); return date && { date, wholeDay: cjk[3] !== undefined, loose: false, settled: false }; }
  const year = YEAR_RE.exec(text);
  if (year) { const date = utcCalendarDate(+year[1]!, 1, 1); return date && { date, wholeDay: false, loose: !/^\d{4}[.,]?$/.test(text), settled: false }; }
  return readNamed(text) ?? readAmongWords(text, dateOrder);
}

/** A date in numbers with words or marks beside it reads as it does alone. */
function readAmongWords(text: string, dateOrder: DateOrder | undefined): Day | null {
  const written = AMONG_WORDS_RE.exec(text)?.[1];
  const day = written && written !== text ? readDay(written, dateOrder) : null;
  return day && { ...day, loose: (text.match(/\p{L}[\p{L}\p{M}]*/gu) ?? []).some(word => !isFiller(plain(word))), settled: false };
}

/** The date `text` names, or null when it names none this reader is sure of. */
export function readWrittenDate(text: string, { timeZone, dateOrder }: DateReading = {}): WrittenDate | null {
  const trimmed = text.trim().normalize('NFC');
  if (!trimmed) return null;
  const at = (wall: Date, offset: string | undefined): Date => {
    if (!offset) return timeZone && timeZone !== 'UTC' ? zonedWallTime(wall, timeZone) : wall;
    const [, sign, hours, minutes] = /^([+-])(\d{2}):?(\d{2})?$/.exec(offset) ?? [];
    return sign ? new Date(wall.getTime() - (sign === '-' ? -1 : 1) * (+hours! * 60 + +(minutes ?? 0)) * 60_000) : wall;
  };
  const iso = ISO_DATETIME_RE.exec(trimmed);
  if (iso) {
    const [, y, mo, d, h, mi, sec, frac, offset] = iso;
    if (+h! > 23 || +mi! > 59 || +(sec ?? 0) > 59) return null;
    const wall = utcCalendarDate(+y!, +mo!, +d!, +h!, +mi!, +(sec ?? 0), frac ? Math.round(+frac * 1000) : 0);
    return wall && { date: at(wall, offset), wholeDay: true, loose: false, settled: true };
  }
  const dated = trimmed.replace(TIME_ON_PREFIX_RE, '').replace(/\s*\([^()]*\)\s*$/, '');
  const clock = CLOCK_RE.exec(dated);
  if (!clock) {
    const zone = ZONE_RE.exec(dated);
    const day = zone && readDay(dated.slice(0, zone.index), dateOrder);
    if (!day?.wholeDay) return day || readDay(dated, dateOrder);
    const offset = US_ZONES[zone![1]!.toLowerCase()] ?? 'z';
    return { ...day, date: at(day.date, offset), ...(day.other ? { other: at(day.other, offset) } : {}), settled: false };
  }
  const day = readDay(`${dated.slice(0, clock.index)} ${dated.slice(clock.index + clock[0].length)}`.trim().replace(/,$/, ''), dateOrder);
  if (!day?.wholeDay) return day;
  const [, h, mi, sec, frac, half, zone] = clock;
  const hour = half ? +h! % 12 + (half.toLowerCase() === 'pm' ? 12 : 0) : +h!;
  if ((half && (+h! < 1 || +h! > 12)) || hour > 23 || +mi! > 59 || +(sec ?? 0) > 59) return null;
  const ms = ((hour * 60 + +mi!) * 60 + +(sec ?? 0)) * 1000 + (frac ? Math.round(+frac * 1000) : 0);
  const named = zone?.toLowerCase();
  const offset = named === undefined ? undefined : US_ZONES[named] ?? (named.replace(/^(?:utc|gmt)/, '') || 'z');
  const timed = (date: Date) => at(new Date(date.getTime() + ms), offset);
  return { ...day, date: timed(day.date), ...(day.other ? { other: timed(day.other) } : {}), settled: false };
}
