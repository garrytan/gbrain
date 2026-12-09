/**
 * Static SQL revalidation helper for meeting-timeline publication (#11255):
 * locks and confirms meeting and target entity pages are still live and non-retired
 * inside the publication transaction before inserting timeline_entries.
 */
import type { BrainEngine } from '../engine.ts';
import { parseFrontmatter } from '../backfill-effective-date.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import { isDerivationPrivate } from '../search/private-visibility.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

export async function loadLiveMeetingTimelineEligibility(
  tx: Pick<BrainEngine, 'executeRaw'>,
  meetingIds: readonly number[],
  targets: ReadonlyArray<{ sourceId: string; slug: string }>,
): Promise<{ liveMeetingIds: Set<number>; liveTargetKeys: Set<string> }> {
  const uniqueIds = [...new Set(meetingIds.filter(id => Number.isInteger(id) && id > 0))];
  const uniqueTargets = [...new Map(targets.map(t => [`${t.sourceId}::${t.slug}`, t])).values()];
  if (uniqueIds.length === 0 && uniqueTargets.length === 0) {
    return { liveMeetingIds: new Set(), liveTargetKeys: new Set() };
  }
  const sourceIds = uniqueTargets.map(t => t.sourceId);
  const slugs = uniqueTargets.map(t => t.slug);
  const q = renderFragment(sqlFragment`
    SELECT p.id::int AS id,
           p.source_id,
           p.slug,
           p.frontmatter,
           (p.folder_rule_ids IS NOT NULL OR gbrain_access_pending_covers(p.source_id, p.slug) OR (SELECT gbrain_access_state_unreadable())) AS folder_restricted,
           (p.type = 'meeting' OR (p.type = 'note' AND p.frontmatter ->> 'legacy_type' = 'meeting')) AS is_meeting
    FROM pages p
    WHERE p.deleted_at IS NULL
      AND NOT ${trustedSql(retiredPageSql('p'))}
      AND (
        p.id = ANY(${uniqueIds}::int[])
        OR (p.source_id, p.slug) IN (
          SELECT v.source_id, v.slug
          FROM unnest(${sourceIds}::text[], ${slugs}::text[]) AS v(source_id, slug)
        )
      )
    ORDER BY p.id ASC
    FOR SHARE
  `);
  const rows = await tx.executeRaw<{ id: number; source_id: string; slug: string; frontmatter: unknown; folder_restricted: boolean; is_meeting: boolean }>(q.text, q.params);
  const liveMeetingIds = new Set<number>();
  const liveTargetKeys = new Set<string>();
  for (const r of rows) {
    if (r.is_meeting && !isDerivationPrivate({ frontmatter: parseFrontmatter(r.frontmatter), folder_restricted: Boolean(r.folder_restricted) })) {
      liveMeetingIds.add(Number(r.id));
    }
    liveTargetKeys.add(`${r.source_id}::${r.slug}`);
  }
  return { liveMeetingIds, liveTargetKeys };
}

/** Evaluate retired-page status in SQL without materializing the frontmatter JSONB payload. */
export async function isPageRetiredByIdSql(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  pageId: string,
): Promise<boolean> {
  const q = renderFragment(sqlFragment`
    SELECT ${trustedSql(retiredPageSql('p'))} AS retired
    FROM pages p
    WHERE p.source_id = ${sourceId}
      AND p.id = ${pageId}::bigint
      AND p.deleted_at IS NULL
  `);
  const [row] = await engine.executeRaw<{ retired: boolean }>(q.text, q.params);
  return row?.retired === true;
}
