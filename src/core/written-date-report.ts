/**
 * #13158: which stored dates rest on text gbrain had to guess at or could not read, for `gbrain sync` and doctor
 * `effective_date_health`. A page's date fields and its facts table's valid_from and valid_until cells are read again by
 * the one written-date reader and compared with what is stored. Read-only: a page's stored date moves only through
 * `gbrain reindex-frontmatter`, and a stored fact follows its cell when the page's facts table is next read.
 */
import type { BrainEngine } from './engine.ts';
import type { Notice } from './agent-output.ts';
import { computeEffectiveDate, formatBrainDay, pageDateNotes, type PageDateNote } from './effective-date.ts';
import { parseFrontmatter } from './backfill-effective-date.ts';
import { loadDateReading } from './date-reading.ts';
import { parseFactsFence } from './facts-fence.ts';
import { readFactDateCell } from './facts/extract-from-fence.ts';
import { isDatedTimelineLine } from './timeline-citations.ts';
import { readWrittenDate, type DateReading } from './written-date.ts';

export const WRITTEN_DATE_UNCLEAR = 'written_date_unclear';
export const WRITTEN_DATE_DOCS = 'docs/guides/time-aware-recall.md#dates-you-write';
/** Newest pages one scan reads: their date fields, and the facts tables and dated lines of their bodies. */
export const WRITTEN_DATE_PAGES = 20_000;
export const WRITTEN_DATE_BODY_PAGES = 1_000;
const EXAMPLES = 3;
const DATED_LINE_RE = /^\s*(?:-\s*)?\*\*([^*]*\d[^*]*)\*\*\s*[|–—-]+\s*\S/;
const DATE_KEYS_SQL = `ARRAY['event_date','date','published','created','created_at','date_created','date created']`;

interface Tally { count: number; examples: string[] }
export interface WrittenDateReport {
  /** Dates with two possible days, read by the default order because `brain.date_order` is unset. */
  unclear: Tally;
  unreadable: Tally;
  /** Pages stored under another day than their date fields now say. */
  pages_moved: Tally;
  /** Facts stored with another day than their cell now says. */
  facts_moved: Tally;
  /** Dated timeline lines that file no entry, because the timeline takes only YYYY-MM-DD and 2024年6月5日. */
  timeline_skipped: Tally;
}

const add = (tally: Tally, example: string) => { tally.count++; if (tally.examples.length < EXAMPLES) tally.examples.push(example); };

function addNote(report: WrittenDateReport, slug: string, note: PageDateNote): void {
  if (note.kind === 'unclear') add(report.unclear, `${slug} (${note.field}: ${note.text}, read as ${note.read}, could be ${note.other})`);
  else add(report.unreadable, `${slug} (${note.field}: ${note.text})`);
}

/** What a facts table cell says beyond a plain date, in the page notes' terms; null when it is clear, empty or states no number. */
function cellNote(field: string, cell: string | undefined, dates: DateReading): PageDateNote | null {
  const text = cell?.trim();
  if (!text || !/\d/.test(text)) return null;
  const read = readFactDateCell(text, field === 'valid_until', dates);
  if (!read) return { kind: 'unreadable', field, text };
  const other = read.other && (read.at === read.other ? read.date : read.other);
  return other ? { kind: 'unclear', field, text, read: formatBrainDay(read.at)!, other: formatBrainDay(other)! } : null;
}

/** `scope.slugs` or `scope.since` narrows the scan to what one sync changed, whose facts tables may not be filed yet; without either it reads the newest pages. */
export async function scanWrittenDates(engine: BrainEngine, scope: { sourceIds?: readonly string[]; slugs?: readonly string[]; since?: string } = {}): Promise<WrittenDateReport> {
  const dates = await loadDateReading(engine);
  const empty = (): Tally => ({ count: 0, examples: [] });
  const report: WrittenDateReport = { unclear: empty(), unreadable: empty(), pages_moved: empty(), facts_moved: empty(), timeline_skipped: empty() };
  const bound = [scope.sourceIds ?? null, scope.slugs ?? null, scope.since ?? null];
  const scoped = `p.deleted_at IS NULL AND ($1::text[] IS NULL OR p.source_id = ANY($1::text[])) AND ($2::text[] IS NULL OR p.slug = ANY($2::text[]))
    AND ($3::text IS NULL OR p.updated_at >= $3::text::timestamptz)`;

  const pages = await engine.executeRaw<{ slug: string; frontmatter: unknown; import_filename: string | null; effective_date: string | null;
    effective_date_source: string | null; created_at: string; updated_at: string }>(
    `SELECT slug, frontmatter, import_filename, effective_date, effective_date_source, created_at, updated_at
       FROM (SELECT * FROM pages p WHERE ${scoped} ORDER BY p.id DESC LIMIT ${WRITTEN_DATE_PAGES}) p
      WHERE EXISTS (SELECT 1 FROM unnest(${DATE_KEYS_SQL}) AS k(key)
        WHERE p.frontmatter ->> k.key ~ '[0-9]' AND p.frontmatter ->> k.key !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ].*)?$')
      ORDER BY id`, bound);
  for (const page of pages) {
    const frontmatter = parseFrontmatter(page.frontmatter);
    const filename = page.import_filename ?? page.slug.split('/').pop() ?? null;
    for (const note of pageDateNotes({ slug: page.slug, frontmatter, filename, ...dates })) addNote(report, page.slug, note);
    if (page.effective_date === null) continue;
    const never = new Date(Number.NaN);
    const now = computeEffectiveDate({ slug: page.slug, frontmatter, filename, ...dates, createdAt: never, updatedAt: never });
    const stored = formatBrainDay(page.effective_date, dates.timeZone), current = formatBrainDay(now.date, dates.timeZone);
    if (current && current !== stored) add(report.pages_moved, `${page.slug} (stored ${stored}, its ${now.source === 'filename' ? 'filename' : 'date field'} says ${current})`);
  }

  // Both reads return only the facts tables and the dated lines, never a whole body, and only of inline pages.
  const tables = await engine.executeRaw<{ source_id: string; slug: string; tables: string[] }>(
    `SELECT source_id, slug, ARRAY(SELECT (regexp_matches(body, '(<!--- gbrain:facts:begin -->.*?<!--- gbrain:facts:end -->)', 'g'))[1]) AS tables
       FROM (SELECT p.source_id, p.slug, COALESCE(p.compiled_truth, '') || E'\\n' || COALESCE(p.timeline, '') AS body FROM pages p
         WHERE ${scoped} AND p.body_storage = 'inline' AND (EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.row_num IS NOT NULL)
           OR (COALESCE($2::text[]::text, $3::text) IS NOT NULL AND strpos(COALESCE(p.compiled_truth, '') || COALESCE(p.timeline, ''), 'gbrain:facts:begin') > 0))
         ORDER BY p.id DESC LIMIT ${WRITTEN_DATE_BODY_PAGES}) p`, bound);
  for (const page of tables) {
    const rows = page.tables.flatMap(table => parseFactsFence(table).facts)
      .filter(row => [row.validFrom, row.validUntil].some(cell => cell && /\d/.test(cell) && !readWrittenDate(cell)?.settled));
    if (!rows.length) continue;
    const stored = new Map((await engine.executeRaw<{ row_num: number; valid_from: string | null; valid_until: string | null }>(
      'SELECT row_num, valid_from, valid_until FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num = ANY($3::int[])',
      [page.source_id, page.slug, rows.map(row => row.rowNum)])).map(row => [Number(row.row_num), row]));
    for (const row of rows) {
      const fact = stored.get(row.rowNum);
      for (const [field, cell] of [['valid_from', row.validFrom], ['valid_until', row.validUntil]] as const) {
        const note = cellNote(field, cell, dates);
        if (note) addNote(report, `${page.slug} fact ${row.rowNum}`, note);
        const day = formatBrainDay(readFactDateCell(cell, field === 'valid_until', dates)?.at), held = formatBrainDay(fact?.[field]);
        if (fact && cell?.trim() && row.active && day !== held && (day !== null || field === 'valid_until')) {
          add(report.facts_moved, `${page.slug} fact ${row.rowNum} (${field} stored ${held ?? 'empty'}, its cell says ${day ?? 'no date it can read'})`);
        }
      }
    }
  }

  const lines = await engine.executeRaw<{ slug: string; line: string }>(
    `SELECT slug, (regexp_matches(body, '^([ \\t]*(?:- *)?[*][*][^*\\n]*[0-9][^*\\n]*[*][*][ \\t]*[|–—-][^\\n]{0,40})', 'gn'))[1] AS line
       FROM (SELECT p.slug, COALESCE(p.compiled_truth, '') || E'\\n' || COALESCE(p.timeline, '') AS body FROM pages p
         WHERE ${scoped} AND p.body_storage = 'inline' ORDER BY p.id DESC LIMIT ${WRITTEN_DATE_BODY_PAGES}) p`, bound);
  for (const { slug, line } of lines) {
    const text = isDatedTimelineLine(line) ? undefined : DATED_LINE_RE.exec(line)?.[1]?.trim();
    const read = text ? readWrittenDate(text, dates) : null;
    if (read?.wholeDay && !read.loose) add(report.timeline_skipped, `${slug} (${text})`);
  }
  return report;
}

const named = (tally: Tally) => `${tally.examples.join('; ')}${tally.count > tally.examples.length ? `; and ${tally.count - tally.examples.length} more` : ''}`;

/** The findings a person settles by hand: an order to choose, and text to rewrite. */
export function writtenDateSentences(report: WrittenDateReport): string[] {
  return [
    ...(report.unclear.count ? [`${report.unclear.count} date(s) can be read as two days: ${named(report.unclear)}. `
      + 'If your notes write the day first run `gbrain config set brain.date_order day_first`, if the month first `gbrain config set brain.date_order month_first`; '
      + 'then `gbrain reindex-frontmatter --dry-run` shows the stored page dates that would change'] : []),
    ...(report.timeline_skipped.count ? [`${report.timeline_skipped.count} dated line(s) are not in the timeline, which takes only YYYY-MM-DD: ${named(report.timeline_skipped)}. Write the date that way`] : []),
    ...(report.unreadable.count ? [`${report.unreadable.count} date(s) can't be read and were not used: ${named(report.unreadable)}. Write them as YYYY-MM-DD`] : []),
  ];
}

/** The dates one sync stored that a person should look at, as one notice; null when there are none or the read failed. */
export async function writtenDateRunNotice(engine: BrainEngine, sourceId: string, scope: { slugs: readonly string[] } | { since: string }): Promise<Notice | null> {
  try {
    const report = await scanWrittenDates(engine, { sourceIds: [sourceId], ...scope });
    const sentences = writtenDateSentences(report);
    if (!sentences.length) return null;
    return { code: WRITTEN_DATE_UNCLEAR, kind: 'ask', why: `This sync of ${sourceId} read dates that are not certain. ${sentences.join('. ')}.`,
      ...(report.unclear.count ? { user_message: `Some of your notes have dates that can be read as two days, such as ${report.unclear.examples[0]}. Do you write the day first or the month first?` } : {}),
      fix: { argv: ['gbrain', 'doctor', '--only', 'effective_date_health', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Read-only: names the pages and facts whose dates gbrain guessed at, could not read or stores under another day.', docs: WRITTEN_DATE_DOCS } };
  } catch {
    return null;
  }
}
