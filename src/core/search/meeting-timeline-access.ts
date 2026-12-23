/** The `source` of a timeline entry that extract-timeline-from-meetings.ts copied onto a page the meeting names, before the meeting's slug. */
export const MEETING_SOURCE_PREFIX = 'extract-timeline-from-meetings:';

/**
 * A timeline row copied from a meeting reads as that meeting does: `readable` is the reader's page predicate, asked about
 * the meeting as it is now. The meeting is looked up under its slug or the slug it was renamed to, in the row's own source
 * first and in another source only when the row's has none. A meeting that is gone hides the row, as a Life Chronicle
 * event's missing origin does. Every other row passes.
 */
export function meetingEntryReadableSql(timelineAlias: string, readable: (pageAlias: string) => string): string {
  const slug = `substr(${timelineAlias}.source, ${MEETING_SOURCE_PREFIX.length + 1})`;
  return `(NOT starts_with(COALESCE(${timelineAlias}.source, ''), '${MEETING_SOURCE_PREFIX}') OR COALESCE((
    SELECT bool_and((${readable('entry_meeting')}) IS TRUE)
    FROM pages entry_page CROSS JOIN sources entry_source
    CROSS JOIN LATERAL (SELECT * FROM pages WHERE source_id = entry_source.id AND slug IN (${slug},
      (SELECT canonical_slug FROM slug_aliases WHERE source_id = entry_source.id AND alias_slug = ${slug})) OFFSET 0) entry_meeting
    WHERE entry_page.id = ${timelineAlias}.page_id
    GROUP BY entry_meeting.source_id = entry_page.source_id
    ORDER BY entry_meeting.source_id = entry_page.source_id DESC LIMIT 1), false))`;
}
