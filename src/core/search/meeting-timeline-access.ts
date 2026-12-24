import { renamedSlugSql } from '../persistence/atom-origin.ts';

/** The `source` of a timeline entry that extract-timeline-from-meetings.ts copied onto a page the meeting names, before the meeting's slug. */
export const MEETING_SOURCE_PREFIX = 'extract-timeline-from-meetings:';

/**
 * A timeline row copied from a meeting reads as that meeting does: `readable` is the reader's page predicate, asked about
 * the meeting as it is now. The meeting is any page at its slug or at a slug it was renamed to (a later page may hold the
 * old one, so each of them has to pass), in the row's own source first and in another source only when the row's has none.
 * A meeting in another source also has to be in `sources`, the sources the reader was granted (undefined: no such list),
 * and not in `hidden`, the personal sources it doesn't read.
 * When no such page is left the row passes only with `missing`, for the owner. Every other row passes.
 */
export function meetingEntryReadableSql(timelineAlias: string, readable: (pageAlias: string) => string,
  reader: { missing?: boolean; sources?: readonly string[]; hidden?: readonly string[] } = {}): string {
  const slug = `substr(${timelineAlias}.source, ${MEETING_SOURCE_PREFIX.length + 1})`;
  // One probe of the unique (source_id, slug) key per slug, fenced, so no estimate turns it into a scan of the source.
  const pagesIn = (source: string) => `(SELECT ${slug} AS slug UNION ALL SELECT ${renamedSlugSql(source, slug)}
        UNION ALL SELECT moved.new_slug FROM slug_rename_history moved WHERE moved.source_id = ${source} AND moved.old_slug = ${slug}) entry_slug
        CROSS JOIN LATERAL (SELECT id FROM pages WHERE source_id = ${source} AND slug = entry_slug.slug OFFSET 0) held`;
  const elsewhere = (test: string, ids: readonly string[]) => ` AND (entry_meeting.source_id = entry_page.source_id OR ${test}(entry_meeting.source_id = ANY(ARRAY[${
    ids.map(id => `'${id.replaceAll("'", "''")}'`).join(',')}]::text[])))`;
  const granted = `${reader.sources ? elsewhere('', reader.sources) : ''}${reader.hidden?.length ? elsewhere('NOT ', reader.hidden) : ''}`;
  return `(NOT starts_with(COALESCE(${timelineAlias}.source, ''), '${MEETING_SOURCE_PREFIX}') OR COALESCE((
    SELECT bool_and((${readable('entry_meeting')}${granted}) IS TRUE)
    FROM pages entry_page CROSS JOIN LATERAL (
      SELECT held.id FROM ${pagesIn('entry_page.source_id')}
      UNION ALL
      SELECT elsewhere.id FROM sources entry_source CROSS JOIN LATERAL (SELECT held.id FROM ${pagesIn('entry_source.id')} OFFSET 0) elsewhere
      WHERE entry_source.id <> entry_page.source_id AND NOT EXISTS (SELECT 1 FROM ${pagesIn('entry_page.source_id')})
    ) entry_at JOIN pages entry_meeting ON entry_meeting.id = entry_at.id WHERE entry_page.id = ${timelineAlias}.page_id), ${reader.missing === true}))`;
}
