/**
 * Deterministic (zero-LLM) calendar date/timeframe query parser, bounded
 * candidate rescue, and ranking boost against `effective_date` & `title`
 * (GST-6064, GBEV-249 LoCoMo10 temporal misses).
 *
 * Fires ONLY on explicit calendar dates/timeframes with a 4-digit year
 * (exact dates like "December 4, 2023" / "2023-12-04", month+year like
 * "May 2023" / "late May 2023", seasons like "end of summer 2023", quarters
 * like "Q3 2023"). Returns null for non-temporal queries, bare un-yeared
 * months/seasons ("May I...", "Spring Boot"), quoted strings, and duration
 * questions ("how many days ago...").
 *
 * Candidate rescue uses ONLY existing BrainEngine methods (`searchKeyword`,
 * `searchTitles`, `searchVector`), preserving full privacy/source/type/date
 * bounds across PGLite, Postgres, Rust, and repo-less brains with zero
 * migrations and zero raw SQL.
 */
import type { Page, SearchOpts, SearchResult } from '../types.ts';
import { addDays, asksForDuration, toDay, type DayRange } from '../temporal-grammar.ts';
import { applyEffectiveDate, warnOncePerProcess } from '../utils.ts';
import { CONTENT_DATE_SOURCES, contentChunkDate } from './chunk-header.ts';
import { filterExcludedRows } from './query-operators.ts';
import { resolveHardExcludes } from './source-boost.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { HybridRequest } from './hybrid/request.ts';
import type { ModalityMode } from './query-intent.ts';

export type CalendarSpecificity = 'day' | 'submonth' | 'month' | 'subseason' | 'season' | 'quarter';

export interface ParsedCalendarQuery {
  windows: DayRange[];
  specificity: CalendarSpecificity;
  residualQuery: string;
  hasResidualContentTerms: boolean;
  titleQueries: string[];
}

export interface CalendarDateMatch {
  strength: 'exact' | 'near';
  via: 'effective_date' | 'title';
  boost: number;
}

export const TEMPORAL_EXACT_DAY_BOOST = 1.5;
export const TEMPORAL_NEAR_DAY_BOOST = 1.2;
export const TEMPORAL_SUBMONTH_BOOST = 1.35;
export const TEMPORAL_MONTH_BOOST = 1.3;
export const TEMPORAL_SUBSEASON_BOOST = 1.25;
export const TEMPORAL_SEASON_BOOST = 1.2;
export const TEMPORAL_QUARTER_BOOST = 1.2;

const MAX_RESCUE_LIMIT = 20;
const MIN_RESCUE_LIMIT = 10;
const MAX_TITLE_QUERIES = 3;
const MAX_DISJOINT_MENTIONS = 2;

const FULL_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

const MONTH_INDEX: Record<string, number> = {
  january: 0, jan: 0,
  february: 1, feb: 1,
  march: 2, mar: 2,
  april: 3, apr: 3,
  may: 4,
  june: 5, jun: 5,
  july: 6, jul: 6,
  august: 7, aug: 7,
  september: 8, sept: 8, sep: 8,
  october: 9, oct: 9,
  november: 10, nov: 10,
  december: 11, dec: 11,
};

const MONTH_PATTERN =
  '(january|february|march|april|may|june|july|august|september|sept|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\\.?';
const QUAL_PATTERN =
  '(?:(?:the\\s+)?(early|beginning\\s+of|start\\s+of|mid|middle\\s+of|late|end\\s+of)(?:\\s+|-(?=\\w)))';
const YEAR_PATTERN = '((?:19|20|21)\\d{2})';

const SPECIFICITY_RANK: Record<CalendarSpecificity, number> = {
  day: 6,
  submonth: 5,
  month: 4,
  subseason: 3,
  season: 2,
  quarter: 1,
};

const RESIDUAL_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'between', 'by',
  'did', 'do', 'does', 'doing', 'done', 'during', 'for', 'from', 'had', 'happen',
  'happened', 'happening', 'has', 'have', 'how', 'in', 'into', 'is', 'it', 'its',
  'of', 'on', 'or', 'that', 'the', 'their', 'them', 'there', 'these', 'they',
  'this', 'those', 'through', 'to', 'until', 'was', 'were', 'what', 'when',
  'where', 'which', 'who', 'whom', 'why', 'with',
]);

function ymd(y: number, m0: number, d: number): string {
  return toDay(new Date(Date.UTC(y, m0, d)));
}

function lastDayOfMonth(y: number, m0: number): number {
  return new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
}

function isRealDay(y: number, m0: number, d: number): boolean {
  if (y < 1900 || y > 2199 || m0 < 0 || m0 > 11 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m0, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m0 && dt.getUTCDate() === d;
}

type QualifierKind = 'early' | 'mid' | 'late' | null;

function classifyQualifier(raw: string | undefined): QualifierKind {
  if (!raw) return null;
  const q = raw.toLowerCase().trim();
  if (q === 'early' || q.startsWith('beginning') || q.startsWith('start')) return 'early';
  if (q === 'mid' || q.startsWith('middle')) return 'mid';
  if (q === 'late' || q.startsWith('end')) return 'late';
  return null;
}

function monthWindow(year: number, month0: number, qual: QualifierKind): DayRange {
  const last = lastDayOfMonth(year, month0);
  if (qual === 'early') return { start: ymd(year, month0, 1), end: ymd(year, month0, 15) };
  if (qual === 'mid') return { start: ymd(year, month0, 9), end: ymd(year, month0, Math.min(22, last)) };
  if (qual === 'late') return { start: ymd(year, month0, 16), end: ymd(year, month0, last) };
  return { start: ymd(year, month0, 1), end: ymd(year, month0, last) };
}

function seasonWindows(year: number, seasonRaw: string, qual: QualifierKind): DayRange[] {
  const season = seasonRaw.toLowerCase();
  if (season === 'spring') {
    if (qual === 'early') return [{ start: ymd(year, 2, 1), end: ymd(year, 3, 15) }];
    if (qual === 'mid') return [{ start: ymd(year, 3, 1), end: ymd(year, 4, 15) }];
    if (qual === 'late') return [{ start: ymd(year, 4, 1), end: ymd(year, 5, 15) }];
    return [{ start: ymd(year, 2, 1), end: ymd(year, 4, 31) }];
  }
  if (season === 'summer') {
    if (qual === 'early') return [{ start: ymd(year, 5, 1), end: ymd(year, 6, 15) }];
    if (qual === 'mid') return [{ start: ymd(year, 6, 1), end: ymd(year, 7, 15) }];
    if (qual === 'late') return [{ start: ymd(year, 7, 1), end: ymd(year, 8, 22) }];
    return [{ start: ymd(year, 5, 1), end: ymd(year, 7, 31) }];
  }
  if (season === 'fall' || season === 'autumn') {
    if (qual === 'early') return [{ start: ymd(year, 8, 1), end: ymd(year, 9, 15) }];
    if (qual === 'mid') return [{ start: ymd(year, 9, 1), end: ymd(year, 10, 15) }];
    if (qual === 'late') return [{ start: ymd(year, 10, 1), end: ymd(year, 11, 20) }];
    return [{ start: ymd(year, 8, 1), end: ymd(year, 10, 30) }];
  }
  // winter YYYY can mean Jan-Feb YYYY (meteorological winter ending in YYYY) or Dec YYYY.
  const febLast = lastDayOfMonth(year, 1);
  if (qual === 'early') {
    return [
      { start: ymd(year - 1, 11, 1), end: ymd(year, 0, 15) },
      { start: ymd(year, 11, 1), end: ymd(year, 11, 31) },
    ];
  }
  if (qual === 'mid') return [{ start: ymd(year, 0, 1), end: ymd(year, 1, 15) }];
  if (qual === 'late') return [{ start: ymd(year, 1, 1), end: ymd(year, 2, 20) }];
  return [
    { start: ymd(year - 1, 11, 1), end: ymd(year, 1, febLast) },
    { start: ymd(year, 11, 1), end: ymd(year, 11, 31) },
  ];
}

function quotedSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const pairs: Record<string, string> = { '"': '"', '“': '”', "'": "'", '‘': '’' };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const closer = pairs[ch];
    if (!closer) continue;
    if ((ch === "'" || ch === '‘') && /\w/.test(text[i - 1] ?? '')) continue;
    let end = -1;
    const limit = Math.min(text.length, i + 122);
    for (let j = i + 1; j < limit; j++) {
      const c = text[j]!;
      if (c === '\n') break;
      if (c === closer) {
        if (closer === "'" && /\w/.test(text[j - 1] ?? '') && /\w/.test(text[j + 1] ?? '')) continue;
        end = j;
        break;
      }
    }
    if (end > i + 1) {
      spans.push([i, end + 1]);
      i = end;
    }
  }
  return spans;
}

function inSpans(index: number, spans: ReadonlyArray<[number, number]>): boolean {
  return spans.some(([a, b]) => index >= a && index < b);
}

interface RawCalendarMention {
  index: number;
  length: number;
  windows: DayRange[];
  specificity: CalendarSpecificity;
  directionalRejected?: boolean;
  isRangeEndConnector?: boolean;
}

/** Directional/exclusion boundary qualifiers right before a date: abstain rather than boost the excluded boundary. */
const DIRECTIONAL_BOUNDARY_PREFIX_RE =
  /\b(?:before|prior\s+to|earlier\s+than|after|following|since|until|till|up\s+to|except|excluding|not\s+in|not\s+on)\s+(?:the\s+)?$/i;

/** Ordinary numbering words before a bare Day Month Year (e.g. "top 10 Jan 2024", "page 12 May 2023"). */
const NUMBERING_PREFIX_RE =
  /\b(?:top|bottom|first|last|next|prev(?:ious)?|page|pages|chapter|section|item|items|no\.?|part|step|version|v|list|best|worst)\s+$/i;

interface CalendarRule {
  re: RegExp;
  resolve: (
    m: RegExpMatchArray,
    text: string,
    index: number,
    isQuery: boolean,
  ) => { windows: DayRange[]; specificity: CalendarSpecificity; invalidCalendarDay?: boolean } | null;
}

const CALENDAR_RULES: CalendarRule[] = [
  // ISO date: 2023-12-04 or 2023/12/04
  {
    re: /\b((?:19|20|21)\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/g,
    resolve: (m) => {
      const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
      if (!isRealDay(y, mo, d)) return { windows: [], specificity: 'day', invalidCalendarDay: true };
      const day = ymd(y, mo, d);
      return { windows: [{ start: day, end: day }], specificity: 'day' };
    },
  },
  // Month Day, Year: December 4, 2023 / Dec. 4th 2023
  {
    re: new RegExp(String.raw`\b${MONTH_PATTERN}\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+${YEAR_PATTERN}\b`, 'gi'),
    resolve: (m) => {
      const mo = MONTH_INDEX[m[1]!.toLowerCase()];
      const d = Number(m[2]), y = Number(m[3]);
      if (mo === undefined) return null;
      if (!isRealDay(y, mo, d)) return { windows: [], specificity: 'day', invalidCalendarDay: true };
      const day = ymd(y, mo, d);
      return { windows: [{ start: day, end: day }], specificity: 'day' };
    },
  },
  // Day Month Year: 4 December 2023 / the 4th of Dec, 2023
  {
    re: new RegExp(String.raw`\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH_PATTERN},?\s+${YEAR_PATTERN}\b`, 'gi'),
    resolve: (m, text, index, isQuery) => {
      const matched = m[0];
      if (isQuery && !/^(?:the\s+)|\d(?:st|nd|rd|th)\b|\bof\b/i.test(matched)) {
        const before = text.slice(Math.max(0, index - 24), index);
        if (NUMBERING_PREFIX_RE.test(before) || /#\s*$/.test(before)) return null;
      }
      const d = Number(m[1]), mo = MONTH_INDEX[m[2]!.toLowerCase()], y = Number(m[3]);
      if (mo === undefined) return null;
      if (!isRealDay(y, mo, d)) return { windows: [], specificity: 'day', invalidCalendarDay: true };
      const day = ymd(y, mo, d);
      return { windows: [{ start: day, end: day }], specificity: 'day' };
    },
  },
  // Qualified or plain Month + Year: May 2023 / mid-October 2023 / end of June 2023
  {
    re: new RegExp(String.raw`\b(?:${QUAL_PATTERN})?${MONTH_PATTERN}(?:\s+of|,)?\s+${YEAR_PATTERN}\b`, 'gi'),
    resolve: (m) => {
      const qual = classifyQualifier(m[1]);
      const mo = MONTH_INDEX[m[2]!.toLowerCase()];
      const y = Number(m[3]);
      if (mo === undefined || y < 1900 || y > 2199) return null;
      return {
        windows: [monthWindow(y, mo, qual)],
        specificity: qual ? 'submonth' : 'month',
      };
    },
  },
  // Qualified or plain Season + Year: end of summer 2023 / early spring 2024 / winter 2023
  {
    re: new RegExp(String.raw`\b(?:${QUAL_PATTERN})?(spring|summer|fall|autumn|winter)(?:\s+of)?\s+${YEAR_PATTERN}\b`, 'gi'),
    resolve: (m) => {
      const qual = classifyQualifier(m[1]);
      const y = Number(m[3]);
      if (y < 1900 || y > 2199) return null;
      return {
        windows: seasonWindows(y, m[2]!, qual),
        specificity: qual ? 'subseason' : 'season',
      };
    },
  },
  // Quarter + Year: Q3 2023 / Q1 of 2024
  {
    re: new RegExp(String.raw`\bQ([1-4])\s*(?:of\s+)?${YEAR_PATTERN}\b`, 'gi'),
    resolve: (m) => {
      const q = Number(m[1]) - 1;
      const y = Number(m[2]);
      if (y < 1900 || y > 2199) return null;
      return {
        windows: [{ start: ymd(y, q * 3, 1), end: ymd(y, q * 3 + 2, lastDayOfMonth(y, q * 3 + 2)) }],
        specificity: 'quarter',
      };
    },
  },
];

const UNTIL_BOUNDARY_PREFIX_RE = /\b(?:until|till)\s+(?:the\s+)?$/i;

function extractMentions(text: string, ignoreQuotes: boolean): RawCalendarMention[] {
  if (!text || text.length > 2000) return [];
  const quotes = ignoreQuotes ? quotedSpans(text) : [];
  const raw: RawCalendarMention[] = [];
  for (const rule of CALENDAR_RULES) {
    rule.re.lastIndex = 0;
    for (const m of text.matchAll(rule.re)) {
      const index = m.index ?? 0;
      if (ignoreQuotes && inSpans(index, quotes)) continue;
      const resolved = rule.resolve(m, text, index, ignoreQuotes);
      if (!resolved) continue;
      if (resolved.invalidCalendarDay) {
        // Record impossible day spans (e.g. "31 February 2023") as rejected sentinels so
        // overlap dedup swallows nested "February 2023" rather than falling through to a whole-month query.
        raw.push({
          index,
          length: m[0].length,
          windows: [],
          specificity: 'day',
          directionalRejected: true,
        });
        continue;
      }
      const prefix = ignoreQuotes ? text.slice(Math.max(0, index - 32), index) : '';
      const directionalRejected = ignoreQuotes && DIRECTIONAL_BOUNDARY_PREFIX_RE.test(prefix);
      const isRangeEndConnector = ignoreQuotes && UNTIL_BOUNDARY_PREFIX_RE.test(prefix);
      raw.push({
        index,
        length: m[0].length,
        windows: resolved.windows,
        specificity: resolved.specificity,
        ...(directionalRejected ? { directionalRejected: true } : {}),
        ...(isRangeEndConnector ? { isRangeEndConnector: true } : {}),
      });
    }
  }
  if (raw.length === 0) return [];
  raw.sort((a, b) => a.index - b.index || b.length - a.length || SPECIFICITY_RANK[b.specificity] - SPECIFICITY_RANK[a.specificity]);
  const kept: RawCalendarMention[] = [];
  for (const item of raw) {
    const prev = kept[kept.length - 1];
    if (prev && item.index < prev.index + prev.length) {
      if (item.length > prev.length) kept[kept.length - 1] = item;
      continue;
    }
    kept.push(item);
  }
  return kept;
}

function mergeWindows(windows: DayRange[]): DayRange[] {
  if (windows.length <= 1) return windows.slice();
  const sorted = windows.slice().sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  const merged: DayRange[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.start <= last.end) {
      if (cur.end > last.end) merged[merged.length - 1] = { start: last.start, end: cur.end };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function buildResidualQuery(query: string, mentions: readonly RawCalendarMention[]): { residualQuery: string; hasResidualContentTerms: boolean } {
  const spans: Array<[number, number]> = mentions.map(m => {
    const prefix = query.slice(0, m.index);
    const prepMatch = /(?:^|\s)(?:on|in|during|at|around|by|of|for|from|between|throughout|to|through|until|till)(?:\s+the)?\s*$/i.exec(prefix);
    const start = prepMatch ? m.index - prepMatch[0].length : m.index;
    return [Math.max(0, start), m.index + m.length];
  });
  let out = '';
  let pos = 0;
  for (const [start, end] of spans) {
    if (start > pos) out += query.slice(pos, start) + ' ';
    pos = Math.max(pos, end);
  }
  if (pos < query.length) out += query.slice(pos);
  const cleaned = out.replace(/[?!.,;:()\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
  const tokens = (cleaned.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const hasResidualContentTerms = tokens.some(t => t.length >= 2 && !RESIDUAL_STOPWORDS.has(t));
  return { residualQuery: cleaned, hasResidualContentTerms };
}

function buildTitleQueries(windows: readonly DayRange[], specificity: CalendarSpecificity): string[] {
  const out: string[] = [];
  const push = (q: string) => {
    if (out.length < MAX_TITLE_QUERIES && !out.includes(q)) out.push(q);
  };
  for (const w of windows) {
    if (specificity === 'day' && w.start === w.end) {
      const y = Number(w.start.slice(0, 4));
      const m0 = Number(w.start.slice(5, 7)) - 1;
      const d = Number(w.start.slice(8, 10));
      const monthName = FULL_MONTHS[m0];
      if (monthName) push(`${monthName} ${d} ${y}`);
      push(w.start);
      continue;
    }
    const startY = Number(w.start.slice(0, 4));
    const startM = Number(w.start.slice(5, 7)) - 1;
    const endY = Number(w.end.slice(0, 4));
    const endM = Number(w.end.slice(5, 7)) - 1;
    let y = startY;
    let m = startM;
    while ((y < endY || (y === endY && m <= endM)) && out.length < MAX_TITLE_QUERIES) {
      const monthName = FULL_MONTHS[m];
      if (monthName) push(`${monthName} ${y}`);
      m += 1;
      if (m > 11) { m = 0; y += 1; }
    }
  }
  return out;
}

/**
 * Parse explicit calendar dates or seasonal/monthly timeframes from a search
 * query. Returns null for non-temporal queries, bare un-yeared months/seasons,
 * quoted dates, duration questions, or invalid calendar dates.
 */
export function parseQueryCalendarDate(query: string): ParsedCalendarQuery | null {
  if (!query || !query.trim() || asksForDuration(query)) return null;
  const rawMentions = extractMentions(query, true);
  if (rawMentions.length === 0) return null;

  // Resolve range connectors BEFORE dropping directional mentions so:
  //   - "before 4 May 2023" drops the whole Day Month Year span (never re-matching nested "May 2023")
  //   - "from May 2023 until August 2023" preserves "August 2023" as the range endpoint
  //   - standalone "until Jan 2024" / "before May 2023" still abstains.
  const activeMentions: RawCalendarMention[] = [];
  const groups: Array<{ windows: DayRange[]; specificity: CalendarSpecificity }> = [];
  for (let i = 0; i < rawMentions.length; i++) {
    const cur = rawMentions[i]!;
    if (activeMentions.length > 0 && (!cur.directionalRejected || cur.isRangeEndConnector)) {
      const prevMention = activeMentions[activeMentions.length - 1]!;
      const between = query.slice(prevMention.index + prevMention.length, cur.index).trim().toLowerCase();
      if (/^(?:to|through|until|till|-|–|—)$/.test(between) || (between === 'and' && /\bbetween\s+$/i.test(query.slice(0, prevMention.index)))) {
        const prevGroup = groups[groups.length - 1]!;
        const curMaxEnd = cur.windows.reduce((acc, w) => (w.end > acc ? w.end : acc), cur.windows[0]!.end);
        const startCands = prevGroup.windows.filter(w => w.start <= curMaxEnd);
        const startPool = startCands.length > 0 ? startCands : prevGroup.windows;
        const minStart = startPool.reduce((acc, w) => (w.start < acc ? w.start : acc), startPool[0]!.start);
        const endsOnOrAfterStart = cur.windows.filter(w => w.start >= minStart);
        const endsReachingStart = cur.windows.filter(w => w.end >= minStart);
        const endPool = endsOnOrAfterStart.length > 0
          ? endsOnOrAfterStart
          : endsReachingStart.length > 0
            ? endsReachingStart
            : cur.windows;
        const maxEnd = endPool.reduce((acc, w) => (w.end > acc ? w.end : acc), endPool[0]!.end);
        prevGroup.windows = [{ start: minStart <= maxEnd ? minStart : maxEnd, end: maxEnd >= minStart ? maxEnd : minStart }];
        if (SPECIFICITY_RANK[cur.specificity] < SPECIFICITY_RANK[prevGroup.specificity]) {
          prevGroup.specificity = cur.specificity;
        }
        activeMentions.push(cur);
        continue;
      }
    }
    if (cur.directionalRejected) continue;
    activeMentions.push(cur);
    groups.push({ windows: cur.windows, specificity: cur.specificity });
  }
  if (groups.length === 0 || groups.length > MAX_DISJOINT_MENTIONS) return null;

  const windows = mergeWindows(groups.flatMap(g => g.windows));
  let specificity = groups[0]!.specificity;
  for (const g of groups) {
    if (SPECIFICITY_RANK[g.specificity] > SPECIFICITY_RANK[specificity]) specificity = g.specificity;
  }
  const { residualQuery, hasResidualContentTerms } = buildResidualQuery(query, activeMentions);
  const titleQueries = buildTitleQueries(windows, specificity);
  return { windows, specificity, residualQuery, hasResidualContentTerms, titleQueries };
}

/** Extract explicit calendar date ranges written inside a page title. */
export function parseTitleCalendarDates(title: string | null | undefined): DayRange[] {
  if (!title || !title.trim()) return [];
  const mentions = extractMentions(title, false);
  if (mentions.length === 0) return [];
  return mergeWindows(mentions.flatMap(m => m.windows));
}

function boostForSpecificity(specificity: CalendarSpecificity): number {
  switch (specificity) {
    case 'day': return TEMPORAL_EXACT_DAY_BOOST;
    case 'submonth': return TEMPORAL_SUBMONTH_BOOST;
    case 'month': return TEMPORAL_MONTH_BOOST;
    case 'subseason': return TEMPORAL_SUBSEASON_BOOST;
    case 'season': return TEMPORAL_SEASON_BOOST;
    case 'quarter': return TEMPORAL_QUARTER_BOOST;
  }
}

function rangesOverlap(a: DayRange, b: DayRange): boolean {
  return a.start <= b.end && b.start <= a.end;
}

function dayWithinOneDay(day: string, w: DayRange): boolean {
  return day >= addDays(w.start, -1) && day <= addDays(w.end, 1);
}

/**
 * Match a search hit's content-derived `effective_date` or `title` date
 * against a parsed calendar query. Never matches row-write fallback dates.
 */
export function matchCalendarDate(
  row: Pick<SearchResult, 'effective_date' | 'effective_date_source' | 'title'>,
  parsed: ParsedCalendarQuery,
): CalendarDateMatch | null {
  const exactBoost = boostForSpecificity(parsed.specificity);
  const allowNear = parsed.specificity === 'day';
  let best: CalendarDateMatch | null = null;

  const contentDay = contentChunkDate(row);
  if (contentDay) {
    const dayRange: DayRange = { start: contentDay, end: contentDay };
    if (parsed.windows.some(w => rangesOverlap(dayRange, w))) {
      return { strength: 'exact', via: 'effective_date', boost: exactBoost };
    }
    if (allowNear && parsed.windows.some(w => dayWithinOneDay(contentDay, w))) {
      best = { strength: 'near', via: 'effective_date', boost: TEMPORAL_NEAR_DAY_BOOST };
    }
  }

  const titleRanges = parseTitleCalendarDates(row.title);
  for (const tr of titleRanges) {
    const isCoarseTitle = tr.start !== tr.end;
    // Never let a coarse month/season title override a contradictory exact content date on a day query.
    if (allowNear && isCoarseTitle && contentDay) continue;
    if (parsed.windows.some(w => rangesOverlap(tr, w))) {
      if (allowNear && isCoarseTitle) {
        if (!best) best = { strength: 'near', via: 'title', boost: TEMPORAL_NEAR_DAY_BOOST };
        continue;
      }
      return { strength: 'exact', via: 'title', boost: exactBoost };
    }
    if (allowNear && !isCoarseTitle && !best && parsed.windows.some(w => dayWithinOneDay(tr.start, w))) {
      best = { strength: 'near', via: 'title', boost: TEMPORAL_NEAR_DAY_BOOST };
    }
  }

  return best;
}

interface BoundedDateRange {
  afterDate: string;
  afterDateInclusive: boolean;
  beforeDate: string;
  beforeDateInclusive: boolean;
}

function intersectWithCallerBounds(
  window: DayRange,
  slackDays: number,
  callerBounds: Pick<SearchOpts, 'afterDate' | 'afterDateInclusive' | 'beforeDate' | 'beforeDateInclusive'>,
): BoundedDateRange | null {
  const winStartIso = `${addDays(window.start, -slackDays)}T00:00:00.000Z`;
  // Exclusive next-day midnight covers the full final 999 microseconds of the end day in Postgres.
  const winEndIso = `${addDays(window.end, slackDays + 1)}T00:00:00.000Z`;
  const winStartMs = Date.parse(winStartIso);
  const winEndMs = Date.parse(winEndIso);

  const TZ_LESS_TIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/i;
  const MAX_TZ_OFFSET_MS = 15 * 3_600_000;

  let afterDate = winStartIso;
  let afterMs = winStartMs;
  let afterDateInclusive = true;
  let afterTzUncertain = false;
  if (callerBounds.afterDate) {
    const ms = Date.parse(callerBounds.afterDate);
    const callerInc = Boolean(callerBounds.afterDateInclusive);
    const tzLess = TZ_LESS_TIME_RE.test(callerBounds.afterDate.trim());
    if (Number.isFinite(ms)) {
      if (ms >= afterMs || (tzLess && ms + MAX_TZ_OFFSET_MS >= afterMs)) {
        afterDate = callerBounds.afterDate;
        afterDateInclusive = ms > afterMs ? callerInc : (afterDateInclusive && callerInc);
        afterMs = ms;
        afterTzUncertain = tzLess;
      }
    }
  }

  let beforeDate = winEndIso;
  let beforeMs = winEndMs;
  let beforeDateInclusive = false;
  let beforeTzUncertain = false;
  if (callerBounds.beforeDate) {
    const ms = Date.parse(callerBounds.beforeDate);
    const callerInc = Boolean(callerBounds.beforeDateInclusive);
    const tzLess = TZ_LESS_TIME_RE.test(callerBounds.beforeDate.trim());
    if (Number.isFinite(ms)) {
      if (ms <= beforeMs || (tzLess && ms - MAX_TZ_OFFSET_MS <= beforeMs)) {
        beforeDate = callerBounds.beforeDate;
        beforeDateInclusive = ms < beforeMs ? callerInc : (beforeDateInclusive && callerInc);
        beforeMs = ms;
        beforeTzUncertain = tzLess;
      }
    }
  }

  const tzMargin = (afterTzUncertain ? MAX_TZ_OFFSET_MS : 0) + (beforeTzUncertain ? MAX_TZ_OFFSET_MS : 0);
  if (afterMs - beforeMs > tzMargin) {
    return null;
  }
  // Only declare an equal-millisecond range empty when both bounds are the identical string
  // (preserving valid Postgres sub-millisecond ranges like .000100Z..000900Z).
  if (afterMs === beforeMs && afterDate === beforeDate && (!afterDateInclusive || !beforeDateInclusive)) {
    return null;
  }
  return { afterDate, afterDateInclusive, beforeDate, beforeDateInclusive };
}

/**
 * Bounded candidate rescue for calendar-date / timeframe queries using ONLY
 * existing BrainEngine methods (`searchKeyword`, `searchTitles`, `searchVector`).
 * Fail-open on transient errors; capability refusals still propagate.
 */
export async function fetchTemporalDateRescue(
  req: HybridRequest,
  parsed: ParsedCalendarQuery | null,
  opts?: { earlyModality?: ModalityMode; queryEmbedding?: Float32Array | null; embeddingColumn?: SearchOpts['embeddingColumn']; vectorOnly?: boolean },
): Promise<SearchResult[]> {
  if (!parsed || opts?.earlyModality === 'image') return [];
  const { engine, searchOpts, operators, limit } = req;
  const rescueLimit = Math.min(Math.max(limit, MIN_RESCUE_LIMIT), MAX_RESCUE_LIMIT);
  const slackDays = parsed.specificity === 'day' ? 1 : 0;

  const boundedWindows = parsed.windows
    .map(w => intersectWithCallerBounds(w, slackDays, searchOpts))
    .filter((w): w is BoundedDateRange => w !== null);

  if (boundedWindows.length === 0) return [];

  // Strip response-level telemetry callbacks and recall probes so broad auxiliary
  // date-rescue queries never falsely stamp the user's response as incomplete.
  const rescueBaseOpts: SearchOpts = {
    ...searchOpts,
    onKeywordIncomplete: undefined,
    onVectorPoolMeta: undefined,
    recallProbes: false,
    ...(searchOpts.cjkKeyword ? { cjkKeyword: { ...searchOpts.cjkKeyword, onMeta: undefined } } : {}),
  };

  const callerRequestedDateBound = Boolean(searchOpts.afterDate || searchOpts.beforeDate);
  const tasks: Array<Promise<SearchResult[]>> = [];
  // Auxiliary date rescue injects afterDate/beforeDate even when the caller asked for none;
  // fail open on engine_capability_missing for those injected bounds (e.g. Rust searchVector),
  // while still propagating capability refusals when the caller explicitly requested date bounds.
  const runSafe = (work: Promise<SearchResult[]>, allowCapabilityFailOpen = false): Promise<SearchResult[]> =>
    work.catch((err: unknown) => {
      if (!allowCapabilityFailOpen || callerRequestedDateBound) {
        rethrowCapabilityRefusal(err);
      }
      const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
      const msg = err instanceof Error ? err.message : String(err);
      if (code !== 'engine_capability_missing' && !msg.includes('engine_capability_missing')) {
        warnOncePerProcess('temporal-date-boost-rescue-failed', `[gbrain] temporal date rescue arm failed (fail-open): ${msg}`);
      }
      return [];
    });

  // 1. Date-bounded lexical rescue on residual non-date terms (e.g. "Sam").
  if (!opts?.vectorOnly && parsed.hasResidualContentTerms) {
    for (const bw of boundedWindows) {
      const kwOpts: SearchOpts = {
        ...rescueBaseOpts,
        limit: rescueLimit,
        offset: 0,
        orFallback: searchOpts.orFallback ?? true,
        afterDate: bw.afterDate,
        afterDateInclusive: bw.afterDateInclusive,
        beforeDate: bw.beforeDate,
        beforeDateInclusive: bw.beforeDateInclusive,
      };
      tasks.push(runSafe(engine.searchKeyword(parsed.residualQuery, kwOpts), true));
    }
  }

  // 2. Title-date rescue (catches pages whose date lives only in title).
  if (!opts?.vectorOnly) {
    for (const tq of parsed.titleQueries) {
      const titleOpts: SearchOpts = {
        ...rescueBaseOpts,
        limit: rescueLimit,
        offset: 0,
        orFallback: false,
      };
      tasks.push(runSafe(engine.searchTitles(tq, titleOpts), false));
    }
  }

  // 2b. Keyless / pure-date metadata rescue (e.g. "What happened on December 4, 2023?" where
  // there are no residual content terms and no vector search): bounded, read-policy-scoped
  // lookup by effective_date via engine.listPages + representative chunk lookup.
  if (
    !opts?.vectorOnly &&
    !parsed.hasResidualContentTerms &&
    !opts?.queryEmbedding &&
    typeof engine.listPages === 'function' &&
    !searchOpts.language &&
    !searchOpts.symbolKind &&
    !searchOpts.nearSymbol &&
    !searchOpts.minTrust &&
    !searchOpts.suppressFlagged
  ) {
    const excludeSlugs = searchOpts.exclude_slugs?.length ? new Set(searchOpts.exclude_slugs) : null;
    const allowedTypes = searchOpts.types?.length ? new Set(searchOpts.types) : null;
    const hardExcludes = resolveHardExcludes(searchOpts.exclude_slug_prefixes, searchOpts.include_slug_prefixes);
    const listSourceId = searchOpts.sourceId && searchOpts.sourceId !== '__all__' ? searchOpts.sourceId : undefined;
    for (const bw of boundedWindows) {
      const afterMs = Date.parse(bw.afterDate);
      const beforeMs = Date.parse(bw.beforeDate);
      const fetchDatePages = async (): Promise<SearchResult[]> => {
        const pages = await engine.listPages({
          effective_after: bw.afterDate,
          effective_before: bw.beforeDate,
          limit: Math.min(rescueLimit * 2, 40),
          excludePrivate: searchOpts.excludePrivate,
          sourceId: listSourceId,
          sourceIds: searchOpts.sourceIds,
          type: searchOpts.type ?? (searchOpts.types?.length === 1 ? searchOpts.types[0] : undefined),
          where: searchOpts.where,
          excludeSlugPrefixes: hardExcludes,
          omitBodies: true,
        });
        const matched: Page[] = [];
        for (const p of pages) {
          if (!p.effective_date_source || !CONTENT_DATE_SOURCES.has(p.effective_date_source)) continue;
          if (allowedTypes && !allowedTypes.has(p.type)) continue;
          if (excludeSlugs && excludeSlugs.has(p.slug)) continue;
          if (p.effective_date != null) {
            const pMs = p.effective_date instanceof Date ? p.effective_date.getTime() : Date.parse(String(p.effective_date));
            if (Number.isFinite(pMs)) {
              if (Number.isFinite(afterMs) && (bw.afterDateInclusive ? pMs < afterMs : pMs <= afterMs)) continue;
              if (Number.isFinite(beforeMs) && (bw.beforeDateInclusive ? pMs > beforeMs : pMs >= beforeMs)) continue;
            }
          }
          const rawEff: unknown = p.effective_date;
          const effDateStr = rawEff instanceof Date
            ? rawEff.toISOString().slice(0, 10)
            : typeof rawEff === 'string'
              ? rawEff.slice(0, 10)
              : null;
          const probe = { effective_date: effDateStr, effective_date_source: p.effective_date_source, title: p.title };
          if (!matchCalendarDate(probe, parsed)) continue;
          matched.push(p);
          if (matched.length >= rescueLimit) break;
        }
        const rows = await Promise.all(matched.map(async (p): Promise<SearchResult | null> => {
          let chunkId = 0;
          let chunkIndex = 0;
          let chunkText = p.title || '';
          let chunkSource: SearchResult['chunk_source'] = 'compiled_truth';
          let gotChunk = false;
          if (typeof engine.getChunks === 'function') {
            const chunks = await engine.getChunks(p.slug, {
              sourceId: p.source_id,
              excludePrivate: searchOpts.excludePrivate,
              requireSafeChunks: searchOpts.requireSafeChunks,
            }).catch((err: unknown) => {
              // silent-read-ok: best-effort representative chunk lookup for auxiliary date-only rescue; falls back to page title
              rethrowCapabilityRefusal(err);
              warnOncePerProcess('temporal-date-boost-chunk-fetch-failed', `[gbrain] temporal date rescue chunk fetch failed (fail-open): ${err instanceof Error ? err.message : String(err)}`);
              return [];
            });
            const rep = chunks.find(c => c.chunk_source === 'compiled_truth') ?? chunks[0];
            if (rep) {
              chunkId = rep.id;
              chunkIndex = rep.chunk_index;
              chunkText = rep.chunk_text;
              chunkSource = rep.chunk_source;
              gotChunk = true;
            }
          }
          if (searchOpts.requireSafeChunks && !gotChunk) return null;
          const row: SearchResult = {
            page_id: p.id,
            slug: p.slug,
            source_id: p.source_id,
            title: p.title,
            type: p.type,
            chunk_id: chunkId,
            chunk_index: chunkIndex,
            chunk_text: chunkText,
            chunk_source: chunkSource,
            score: 1,
            stale: false,
          };
          applyEffectiveDate(row, {
            effective_date: p.effective_date,
            effective_date_source: p.effective_date_source,
          });
          return row;
        }));
        return rows.filter((r): r is SearchResult => r !== null);
      };
      tasks.push(runSafe(fetchDatePages(), true));
    }
  }

  // 3. Date-bounded vector rescue reusing the already-computed query embedding (0 extra embed calls).
  // Skip on Rust engine where searchVector rejects afterDate/beforeDate by design.
  if (opts?.queryEmbedding && engine.kind !== 'rust') {
    for (const bw of boundedWindows) {
      const vecOpts: SearchOpts = {
        ...rescueBaseOpts,
        limit: rescueLimit,
        offset: 0,
        ...(opts.embeddingColumn !== undefined ? { embeddingColumn: opts.embeddingColumn } : {}),
        afterDate: bw.afterDate,
        afterDateInclusive: bw.afterDateInclusive,
        beforeDate: bw.beforeDate,
        beforeDateInclusive: bw.beforeDateInclusive,
      };
      tasks.push(runSafe(engine.searchVector(opts.queryEmbedding, vecOpts), true));
    }
  }

  if (tasks.length === 0) return [];
  const settled = await Promise.all(tasks);

  // Deduplicate by (source_id, slug), keeping only verified calendar matches.
  const bestByPage = new Map<string, { row: SearchResult; match: CalendarDateMatch }>();
  for (const list of settled) {
    const allowed = filterExcludedRows(list, operators);
    for (const row of allowed) {
      const match = matchCalendarDate(row, parsed);
      if (!match) continue;
      const key = `${row.source_id ?? 'default'}::${row.slug}`;
      const prev = bestByPage.get(key);
      if (
        !prev ||
        (match.strength === 'exact' && prev.match.strength !== 'exact') ||
        (match.strength === prev.match.strength && row.score > prev.row.score)
      ) {
        bestByPage.set(key, { row, match });
      }
    }
  }

  return Array.from(bestByPage.values())
    .sort((a, b) => {
      if (a.match.strength !== b.match.strength) return a.match.strength === 'exact' ? -1 : 1;
      return b.row.score - a.row.score;
    })
    .slice(0, rescueLimit)
    .map(entry => entry.row);
}

/**
 * Bounded ranking boost for rows matching a parsed calendar date/timeframe.
 *
 * - Non-temporal queries: immediate reference-preserving no-op.
 * - Pre-rerank (`reranked: false`): multiplies `score` by the bounded
 *   calendar boost once and re-sorts descending.
 * - Post-rerank (`reranked: true`): adjusts `rank_score` on rerank-scored
 *   non-pinned slots only, preserving pinned slots and unscored rows in place.
 */
export function applyTemporalDateBoost(
  results: SearchResult[],
  query: string,
  opts?: { reranked?: boolean; parsed?: ParsedCalendarQuery | null },
): SearchResult[] {
  if (results.length === 0) return results;
  const parsed = opts?.parsed !== undefined ? opts.parsed : parseQueryCalendarDate(query);
  if (!parsed) return results;

  const reranked = opts?.reranked === true && results.some(r => Number.isFinite(r.rerank_score));

  if (reranked) {
    const effectiveRerankScore = (r: SearchResult): number => {
      if (r.rank_score !== undefined && Number.isFinite(r.rank_score)) return r.rank_score;
      const base = r.rerank_score!;
      const fb = r.feedback_boost;
      if (fb !== undefined && Number.isFinite(fb) && fb > 0) {
        return base >= 0 ? base * fb : base / fb;
      }
      return base;
    };

    const boostedIndices = new Set<number>();
    const next = results.map((r, idx) => {
      if (r.relational_pinned || !Number.isFinite(r.rerank_score)) return r;
      const match = matchCalendarDate(r, parsed);
      if (!match) return r;
      boostedIndices.add(idx);
      const base = effectiveRerankScore(r);
      const boosted = base >= 0 ? base * match.boost : base / match.boost;
      return { ...r, temporal_date_boost: match.boost, rank_score: boosted };
    });
    if (boostedIndices.size === 0) return results;

    // Preserve exact relative order among unboosted rows (keeps applyFeedbackStage
    // and applyRankPriors ordering guarantees intact) while promoting boosted rows.
    const slots = next
      .map((_, i) => i)
      .filter(i => !next[i]!.relational_pinned && Number.isFinite(next[i]!.rerank_score));
    const seq: Array<{ row: SearchResult; orig: number }> = slots
      .filter(i => !boostedIndices.has(i))
      .map(i => ({ row: next[i]!, orig: i }));
    const boostedOrder = slots
      .filter(i => boostedIndices.has(i))
      .sort((a, b) => (next[b]!.rank_score! - next[a]!.rank_score!) || (a - b));
    for (const idx of boostedOrder) {
      const row = next[idx]!;
      const v = row.rank_score!;
      let maxPos = seq.findIndex(item => !boostedIndices.has(item.orig) && item.orig > idx);
      if (maxPos === -1) maxPos = seq.length;
      let at = maxPos;
      for (let j = 0; j < maxPos; j++) {
        if (effectiveRerankScore(seq[j]!.row) < v) {
          at = j;
          break;
        }
      }
      seq.splice(at, 0, { row, orig: idx });
    }
    slots.forEach((slot, pos) => { next[slot] = seq[pos]!.row; });
    return next;
  }

  let anyChanged = false;
  const next = results.map(r => {
    const match = matchCalendarDate(r, parsed);
    if (!match) return r;
    anyChanged = true;
    if (r.temporal_date_boost !== undefined) return r;
    return {
      ...r,
      base_score: r.base_score ?? r.score,
      temporal_date_boost: match.boost,
      score: r.score * match.boost,
    };
  });
  if (!anyChanged) return results;
  return next.sort((a, b) => b.score - a.score);
}

/** In-place pre-rerank temporal boost for runPostFusionStages (idempotent, fail-soft). */
export function applyTemporalDateBoostInPlace(
  results: SearchResult[],
  query: string | undefined,
  parsedArg?: ParsedCalendarQuery | null,
  floorThreshold = 0,
): void {
  try {
    if (!query || results.length === 0) return;
    const parsed = parsedArg !== undefined ? parsedArg : parseQueryCalendarDate(query);
    if (!parsed) return;
    for (const r of results) {
      if (r.temporal_date_boost !== undefined) continue;
      if (floorThreshold > 0 && r.score < floorThreshold) continue;
      const match = matchCalendarDate(r, parsed);
      if (!match) continue;
      r.base_score ??= r.score;
      r.temporal_date_boost = match.boost;
      r.score *= match.boost;
    }
  } catch {
    // Non-fatal; preserves the per-stage contract.
  }
}

/** Merge lexical/title base rescue with vector-side date rescue when an embedding is available. */
export async function resolveTemporalList(
  req: HybridRequest,
  temporalBase: readonly SearchResult[],
  effectiveModality: ModalityMode,
  queryEmbedding: Float32Array | null,
  embeddingColumn: SearchOpts['embeddingColumn'],
): Promise<SearchResult[]> {
  if (effectiveModality === 'image') return [];
  const parsed = parseQueryCalendarDate(req.query);
  if (!parsed || !queryEmbedding) return [...temporalBase];
  const temporalVector = await fetchTemporalDateRescue(req, parsed, {
    earlyModality: effectiveModality,
    queryEmbedding,
    embeddingColumn,
    vectorOnly: true,
  });
  return mergeTemporalRescueLists(temporalBase, temporalVector, MAX_RESCUE_LIMIT, parsed);
}

/** Merge lexical/title and vector temporal rescue lists, preserving stronger calendar matches before truncation. */
export function mergeTemporalRescueLists(
  primary: readonly SearchResult[],
  secondary: readonly SearchResult[],
  limit = MAX_RESCUE_LIMIT,
  parsed?: ParsedCalendarQuery | null,
): SearchResult[] {
  if (secondary.length === 0) return primary.slice(0, limit);
  if (primary.length === 0) return secondary.slice(0, limit);
  const rankStrength = (r: SearchResult): number => {
    if (!parsed) return 0;
    const m = matchCalendarDate(r, parsed);
    if (!m) return 0;
    return m.strength === 'exact' ? 2 : 1;
  };
  const merged: Array<{ row: SearchResult; strength: number; listIdx: number; pos: number }> = [];
  const byKey = new Map<string, number>();
  const ingest = (list: readonly SearchResult[], listIdx: number) => {
    for (let pos = 0; pos < list.length; pos++) {
      const row = list[pos]!;
      const key = `${row.source_id ?? 'default'}::${row.slug}`;
      const strength = rankStrength(row);
      const existingIdx = byKey.get(key);
      if (existingIdx !== undefined) {
        if (strength > merged[existingIdx]!.strength) {
          merged[existingIdx] = { row, strength, listIdx, pos };
        }
        continue;
      }
      byKey.set(key, merged.length);
      merged.push({ row, strength, listIdx, pos });
    }
  };
  ingest(primary, 0);
  ingest(secondary, 1);
  if (parsed) {
    merged.sort((a, b) => b.strength - a.strength || a.listIdx - b.listIdx || a.pos - b.pos);
  }
  return merged.slice(0, limit).map(entry => entry.row);
}
