/**
 * v0.29.1 — Compute a page's effective_date from frontmatter precedence.
 *
 * The "effective date" is the answer to "when was this page about?" It's
 * NOT updated_at (which churns from auto-link) and NOT created_at (which
 * is the row insert time). It's the user's stated content date.
 *
 * Precedence chain (default order):
 *   1. frontmatter.event_date    — meeting / event pages
 *   2. frontmatter.date          — dated essays
 *   3. frontmatter.published     — writing/
 *   4. filename-date             — leading YYYY-MM-DD in basename
 *   5. frontmatter created keys  — created / created_at / date_created
 *   6. created_at                — fallback: the stable creation anchor
 *   7. updated_at                — last resort
 *
 * Per-prefix override: for `daily/` and `meetings/` slug prefixes, the
 * filename-date jumps to position 1 — the filename is the user's primary
 * signal there ("daily/2024-03-15.md" the FILE date matters more than any
 * frontmatter the user pasted).
 *
 * Returns BOTH the parsed Date and the source label so the doctor's
 * `effective_date_health` check can detect "fell back to updated_at" rows
 * that look populated but are functionally equivalent to a NULL.
 *
 * Range validation: an explicit frontmatter date (event_date, date,
 * published, created keys) written as a calendar date, datetime or YAML date
 * accepts any year >= 1 up to NOW + 1 year, so historical works keep their
 * real date; the epoch-0 and 0001-01-01 placeholders are dropped. Inferred
 * dates (the filename, a bare month or year, bare numbers) and the
 * fallback timestamps must be in [1990-01-01, NOW + 1 year]. Out-of-range
 * values are dropped (the chain falls through to the next element). NaN /
 * unparseable strings drop the same way. Timeline entries keep their own
 * 1900-2199 window (src/core/ops/timeline.ts).
 *
 * Pure function. No DB. Tested in test/effective-date.test.ts.
 */

import type { EffectiveDateSource } from './types.ts';
import { readWrittenDate, zonedWallTime, type DateOrder, type DateReading } from './written-date.ts';

export interface EffectiveDateResult {
  date: Date | null;
  source: EffectiveDateSource | null;
}

export interface ComputeEffectiveDateOpts {
  slug: string;
  frontmatter: Record<string, unknown>;
  /** `brain.timezone`: IANA zone for offset-less datetimes. Unset or invalid = UTC. */
  timeZone?: string;
  /** `brain.date_order`: the reading of `05.06.2024` and `05/06/2024`. Unset = dots day first, slashes month first. */
  dateOrder?: DateOrder;
  /**
   * The page as it is stored. Its date stands when this write leaves the date fields as they are and one of them is
   * written in a form an earlier release read differently (#13158): only `gbrain reindex-frontmatter`, with the user's
   * yes, moves a stored date to the current reading.
   */
  stored?: StoredPageDate | null;
  /** Basename without extension, e.g. "2024-03-15-acme-call". May be null/empty. */
  filename?: string | null;
  updatedAt: Date;
  createdAt: Date;
}

export interface StoredPageDate {
  frontmatter?: Record<string, unknown> | null;
  effective_date?: Date | string | null;
  effective_date_source?: string | null;
}

/**
 * Slug prefixes where the filename date wins over frontmatter dates. The
 * user's primary signal in these directories is the filename, not arbitrary
 * frontmatter the importer might have copied.
 *
 * Hardcoded in v0.29.1 (commit 2). v0.29.1 commit 5 introduces the
 * recency-decay map; we could move this list there if we wanted user-tunable
 * filename-first prefixes, but the daily/ + meetings/ defaults are stable
 * enough that hardcoding is correct.
 */
const FILENAME_FIRST_PREFIXES = ['daily/', 'meetings/'];

/** Creation-date keys Obsidian and Notion exports carry; a content date after the others. */
const CREATED_KEYS = ['created', 'created_at', 'date_created', 'date created'];

/**
 * The fallback anchor for an undated page: a page that already fell back
 * keeps its stored date, a new file-backed page takes the earliest of its
 * file's birth time, modification time and (when opted in) git first-commit
 * date, and anything else takes the row's creation time. Never the time of
 * the latest write.
 */
export function fallbackCreatedAt(opts: {
  existing?: { effective_date?: Date | string | null; effective_date_source?: string | null; created_at?: Date | string | null } | null;
  fileTimes?: { birthtime?: Date; mtime?: Date; firstCommit?: Date } | null;
  now: Date;
}): Date {
  const { existing, fileTimes, now } = opts;
  if (existing?.effective_date_source === 'fallback' && existing.effective_date) return new Date(existing.effective_date);
  if (existing?.created_at) return new Date(existing.created_at);
  const times = [fileTimes?.birthtime, fileTimes?.mtime, fileTimes?.firstCommit]
    .filter((d): d is Date => d instanceof Date && d.getTime() > 0)
    .map(d => d.getTime());
  return times.length ? new Date(Math.min(...times)) : now;
}

const MIN_DATE_MS = Date.UTC(1990, 0, 1);
const FILENAME_DATE_RE = /^(\d{4}-\d{2}-\d{2})/;

function maxDateMs(): number {
  // NOW + 1 year, computed at call time so tests with a mocked Date.now()
  // see a moving boundary. Pages dated > 1 year in the future are almost
  // always corrupt (epoch math gone wrong, typoed century, bad parse).
  return Date.now() + 365 * 24 * 60 * 60 * 1000;
}

/**
 * Marks a frontmatter Date the YAML parser built from an offset-less datetime
 * (`2024-03-15T10:00:00`): its UTC fields hold the author's wall-clock time.
 */
export const NAIVE_DATETIME = Symbol.for('gbrain.naive-datetime');

/** Whether `timeZone` names an IANA zone this runtime knows. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format();
    return true;
  } catch {
    return false;
  }
}

/** The calendar day an instant falls on in `timeZone`, as YYYY-MM-DD. */
export function dayInZone(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

/**
 * The one rule for rendering a stored date as YYYY-MM-DD (think's `<page
 * date>`, C1 evidence headers): exactly midnight UTC is a day-only date and
 * renders as written; any other instant renders in `timeZone`
 * (`brain.timezone`; UTC when unset or invalid). Null for a missing or
 * invalid value. Which date to render (content vs observation) is the
 * caller's choice.
 */
export function formatBrainDay(value: Date | string | null | undefined, timeZone?: string | null): string | null {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return null;
  const iso = d.toISOString();
  if (iso.endsWith('T00:00:00.000Z')) return iso.slice(0, 10);
  return dayInZone(d, timeZone && isValidTimeZone(timeZone) ? timeZone : 'UTC');
}

/**
 * Parse a frontmatter value as a Date. Returns null on any failure.
 *
 * Text goes through the one written-date reader (written-date.ts): the same
 * day on every host, a datetime without an offset read in `timeZone`
 * (the brain's `brain.timezone`; UTC when unset), and `05.06.2024` in
 * `dateOrder` (`brain.date_order`).
 */
export function parseDateLoose(value: unknown, timeZone?: string, dateOrder?: DateOrder): Date | null {
  if (value == null) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    return timeZone && timeZone !== 'UTC' && (value as Date & { [NAIVE_DATETIME]?: boolean })[NAIVE_DATETIME] ? zonedWallTime(value, timeZone) : value;
  }
  if (typeof value === 'string') return readWrittenDate(value, { timeZone, dateOrder })?.date ?? null;
  if (typeof value === 'number') {
    // Plausibility: numbers are usually ms since epoch but YAML can yield
    // bare integers (year? month? day?) — accept only if the resulting Date
    // falls inside the valid window. validateInRange catches the rest.
    return Number.isFinite(value) ? new Date(value) : null;
  }
  return null;
}

function validateInRange(d: Date | null): Date | null {
  if (d === null) return null;
  const ms = d.getTime();
  if (!Number.isFinite(ms)) return null;
  if (ms < MIN_DATE_MS) return null;
  if (ms > maxDateMs()) return null;
  return d;
}

/**
 * #5742: an explicit frontmatter date that names a whole day keeps any year >= 1
 * (up to NOW + 1 year) except the epoch-0 and 0001-01-01 placeholders. A bare
 * month or year and a bare number are inference, so they keep the 1990 floor.
 */
function validateExplicit(value: unknown, reading: DateReading): Date | null {
  const written = typeof value === 'string' ? readWrittenDate(value, reading) : null;
  const d = typeof value === 'string' ? written?.date ?? null : parseDateLoose(value, reading.timeZone);
  if (!(value instanceof Date) && !written?.wholeDay) return validateInRange(d);
  if (d === null) return null;
  const ms = d.getTime();
  if (!Number.isFinite(ms) || ms === 0 || ms > maxDateMs()) return null;
  const year = d.getUTCFullYear();
  if (year < 1 || (year === 1 && d.getUTCMonth() === 0 && d.getUTCDate() === 1)) return null;
  return d;
}

function extractFilenameDate(filename: string | null | undefined): Date | null {
  if (!filename) return null;
  const m = filename.match(FILENAME_DATE_RE);
  if (!m) return null;
  return validateInRange(parseDateLoose(m[1]));
}

function hasFilenameFirstPrefix(slug: string): boolean {
  for (const p of FILENAME_FIRST_PREFIXES) {
    if (slug.startsWith(p)) return true;
  }
  return false;
}

const CONTENT_DATE_KEYS = ['event_date', 'date', 'published'] as const;
const DATE_KEYS = [...CONTENT_DATE_KEYS, ...CREATED_KEYS];

/** A date field an earlier release may have read as another day: text that is neither ISO nor a full English date. */
function unsettledText(value: unknown): boolean {
  return typeof value === 'string' && /\d/.test(value) && !readWrittenDate(value)?.settled;
}

/** The stored page's date when this write must keep it (`ComputeEffectiveDateOpts.stored`), else null. */
function keptStoredDate({ stored, frontmatter, slug, filename }: ComputeEffectiveDateOpts): EffectiveDateResult | null {
  if (!stored?.effective_date || !stored.effective_date_source || !DATE_KEYS.some(key => unsettledText(frontmatter[key]))) return null;
  // A file renamed to another day dates its page again, unless a date field that outranks the filename dated it.
  const named = extractFilenameDate(filename);
  const filenameRules = hasFilenameFirstPrefix(slug) || !(CONTENT_DATE_KEYS as readonly string[]).includes(stored.effective_date_source);
  if (named && filenameRules && named.getTime() !== new Date(stored.effective_date).getTime()) return null;
  const before = stored.frontmatter ?? {};
  const same = (a: unknown, b: unknown) => a === b || (!unsettledText(a) && !unsettledText(b) && parseDateLoose(a)?.getTime() === parseDateLoose(b)?.getTime());
  return DATE_KEYS.every(key => same(before[key], frontmatter[key]))
    ? { date: new Date(stored.effective_date), source: stored.effective_date_source as EffectiveDateSource } : null;
}

/** What a person should know about how a page's date field was read. */
export type PageDateNote =
  | { kind: 'unclear'; field: string; text: string; read: string; other: string }
  | { kind: 'unreadable'; field: string; text: string };

/**
 * #13158: the date fields of a page that were guessed at or skipped, in the order the page's date is looked for: a field
 * with two possible days, and every field above the one that dates the page whose text names no date. A field without a
 * digit ("TBD") states no date and is left out.
 */
export function pageDateNotes(page: { slug: string; frontmatter: Record<string, unknown>; filename?: string | null } & DateReading): PageDateNote[] {
  if (hasFilenameFirstPrefix(page.slug) && extractFilenameDate(page.filename ?? page.slug.split('/').pop())) return [];
  const notes: PageDateNote[] = [];
  for (const field of DATE_KEYS) {
    const value = page.frontmatter[field];
    if (typeof value === 'string' && /\d/.test(value)) {
      const text = value.trim(), written = readWrittenDate(text, page);
      if (!written) notes.push({ kind: 'unreadable', field, text });
      else if (written.other) {
        const day = (d: Date) => formatBrainDay(d, page.timeZone)!;
        notes.push({ kind: 'unclear', field, text, read: day(written.date), other: day(written.other) });
      }
    }
    if (validateExplicit(value, page) !== null) break;
  }
  return notes;
}

/**
 * Run the precedence chain. Returns the first valid (in-range) date and its
 * source label. Falls all the way through to updated_at / created_at as
 * 'fallback' when nothing in frontmatter or filename parses.
 */
export function computeEffectiveDate(opts: ComputeEffectiveDateOpts): EffectiveDateResult {
  const { slug, frontmatter, filename, updatedAt, createdAt } = opts;
  const filenameFirst = hasFilenameFirstPrefix(slug);
  const kept = keptStoredDate(opts);
  if (kept) return kept;
  const reading: DateReading = { timeZone: opts.timeZone && isValidTimeZone(opts.timeZone) ? opts.timeZone : undefined, dateOrder: opts.dateOrder };

  const [fmEvent, fmDate, fmPublished] = CONTENT_DATE_KEYS.map(key => validateExplicit(frontmatter[key], reading)) as [Date | null, Date | null, Date | null];
  const filenameDate = extractFilenameDate(filename);
  const fmCreated = CREATED_KEYS.map(key => validateExplicit(frontmatter[key], reading)).find(d => d !== null) ?? null;

  // Build the ordered candidate list. For filename-first prefixes
  // (daily/, meetings/) the filename moves to the head of the chain.
  const candidates: Array<{ date: Date | null; source: EffectiveDateSource }> = filenameFirst
    ? [
        { date: filenameDate, source: 'filename' },
        { date: fmEvent, source: 'event_date' },
        { date: fmDate, source: 'date' },
        { date: fmPublished, source: 'published' },
        { date: fmCreated, source: 'created' },
      ]
    : [
        { date: fmEvent, source: 'event_date' },
        { date: fmDate, source: 'date' },
        { date: fmPublished, source: 'published' },
        { date: filenameDate, source: 'filename' },
        { date: fmCreated, source: 'created' },
      ];

  for (const c of candidates) {
    if (c.date !== null) return { date: c.date, source: c.source };
  }

  // Fallback chain: the creation anchor, then updated_at. The anchor is
  // stable across edits (see fallbackCreatedAt), so an undated page keeps its
  // date instead of taking every write's time. Both are guaranteed non-null
  // by the schema; the validation here is defensive against bad fixtures.
  const cre = validateInRange(createdAt);
  if (cre !== null) return { date: cre, source: 'fallback' };
  const upd = validateInRange(updatedAt);
  if (upd !== null) return { date: upd, source: 'fallback' };

  return { date: null, source: null };
}
