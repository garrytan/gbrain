/**
 * Production chunk title + content-derived date headers (GST-6064).
 *
 * Surfaces a page's validated content-derived date (`effective_date` when
 * `effective_date_source` is an authored content date — `event_date`, `date`,
 * `published`, `filename`, or frontmatter `created` — never a row-timestamp
 * `fallback`/`updated`) alongside its sanitized title so CLI, recall, and
 * temporal reranking preserve relative-time anchors without bloating payloads.
 */
import { evidenceTitle } from './evidence-date.ts';

/** Effective-date sources that describe authored content rather than row-write fallbacks. */
export const CONTENT_DATE_SOURCES: ReadonlySet<string> = new Set([
  'event_date',
  'date',
  'published',
  'filename',
  'created',
]);

const ISO_DAY_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/;
const DEFAULT_TITLE_MAX_CHARS = 80;

export interface ChunkHeaderInput {
  title?: string | null;
  effective_date?: string | Date | null;
  effective_date_source?: string | null;
}

function isRealCalendarDay(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * Validated content-level ISO calendar day (`YYYY-MM-DD`) from a search hit,
 * or null when absent, malformed, out of range, or backed only by a row-write
 * fallback (`created` / `updated`).
 */
export function contentChunkDate(
  hit: Pick<ChunkHeaderInput, 'effective_date' | 'effective_date_source'>,
): string | null {
  if (!hit.effective_date_source || !CONTENT_DATE_SOURCES.has(hit.effective_date_source)) return null;
  const raw = hit.effective_date;
  if (raw == null) return null;
  const iso = raw instanceof Date
    ? (Number.isNaN(raw.getTime()) ? null : raw.toISOString().slice(0, 10))
    : typeof raw === 'string'
      ? raw.trim()
      : null;
  if (!iso) return null;
  const m = ISO_DAY_PREFIX_RE.exec(iso);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isRealCalendarDay(year, month, day)) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** Sanitize and bound a page title for one-line chunk headers (control/bidi/tag/UTF-16 safe). */
export function normalizeChunkTitle(title: string | null | undefined, maxLen = DEFAULT_TITLE_MAX_CHARS): string | null {
  const clean = evidenceTitle(title);
  if (!clean) return null;
  const codePoints = Array.from(clean);
  if (codePoints.length <= maxLen) return clean;
  return `${codePoints.slice(0, Math.max(1, maxLen - 1)).join('').trimEnd()}…`;
}

/**
 * Compact one-line chunk header carrying content date and/or title:
 *   `[2023-05-08 | Session 1 - May 8, 2023]`
 *   `[2023-05-08]`
 *   `[Session 1]`
 * Returns null when neither is present.
 */
export function formatChunkHeader(hit: ChunkHeaderInput, maxTitleChars = DEFAULT_TITLE_MAX_CHARS): string | null {
  const date = contentChunkDate(hit);
  const title = normalizeChunkTitle(hit.title, maxTitleChars);
  if (date && title) return `[${date} | ${title}]`;
  if (date) return `[${date}]`;
  if (title) return `[${title}]`;
  return null;
}

/** Compact leading-space date tag (` [YYYY-MM-DD]`) for single-line CLI rows, or empty string. */
export function formatDateBracket(
  hit: Pick<ChunkHeaderInput, 'effective_date' | 'effective_date_source'>,
): string {
  const date = contentChunkDate(hit);
  return date ? ` [${date}]` : '';
}

/**
 * Dated chunk header for compact CLI search rows: emits `[YYYY-MM-DD | Title]`
 * or `[YYYY-MM-DD]` only when a validated content date is present, keeping
 * undated rows byte-identical.
 */
export function formatDatedChunkHeader(hit: ChunkHeaderInput, maxTitleChars = DEFAULT_TITLE_MAX_CHARS): string | null {
  const date = contentChunkDate(hit);
  if (!date) return null;
  const title = normalizeChunkTitle(hit.title, maxTitleChars);
  return title ? `[${date} | ${title}]` : `[${date}]`;
}
