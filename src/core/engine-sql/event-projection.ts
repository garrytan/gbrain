import { storedEventDay } from '../chronicle/event-day.ts';
import type { BrainEngine } from '../engine.ts';

/**
 * #11758: the day view reads an event's text and day from its timeline row, so a written event page brings its row along:
 * the text from `event.what`, the day from `event.when` in chronicle.tz. A value the page doesn't have, or a date nobody
 * can read, leaves that part of the row. Runs in the page write's transaction; a page without a row gets none.
 */
export async function refreshEventProjection(db: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<void> {
  const rows = await db.executeRaw<{ id: number; date: string; summary: string; what: string | null; when: string | null; tz: string | null }>(
    `SELECT t.id, t.date::text AS date, t.summary, p.frontmatter->'event'->>'what' AS what, p.frontmatter->'event'->>'when' AS "when",
        (SELECT value FROM config WHERE key='chronicle.tz') AS tz
       FROM pages p JOIN timeline_entries t ON t.event_page_id=p.id
      WHERE p.source_id=$1 AND p.slug=$2 AND p.type='event'`, [sourceId, slug]);
  for (const row of rows) {
    const summary = row.what?.trim() ? row.what : row.summary;
    // (event_page_id, date) is unique: with several rows the day of each stays.
    const date = (rows.length === 1 && row.when && storedEventDay(row.when, row.tz?.trim() || 'UTC')) || row.date;
    if (summary !== row.summary || date !== row.date) {
      await db.executeRaw('UPDATE timeline_entries SET summary=$2, date=$3::date WHERE id=$1', [Number(row.id), summary, date]);
    }
  }
}
