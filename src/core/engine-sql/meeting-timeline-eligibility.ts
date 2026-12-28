/**
 * Static SQL revalidation helper for meeting-timeline publication (#11255):
 * locks and confirms meeting and target entity pages are still live and non-retired
 * inside the publication transaction before inserting timeline_entries.
 */
import type { BrainEngine } from '../engine.ts';
import { parseFrontmatter } from '../backfill-effective-date.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { isDerivationPrivate } from '../search/private-visibility.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

export interface LiveMeetingSnapshot {
  slug: string;
  title: string;
  trustTier: string | null;
  contentHash: string | null;
}

export async function loadLiveMeetingTimelineEligibility(
  tx: Pick<BrainEngine, 'executeRaw'>,
  meetingIds: readonly number[],
  targets: ReadonlyArray<{ sourceId: string; slug: string }>,
  requiredAttendedPairs: ReadonlyArray<{ meetingId: number; targetSourceId: string; targetSlug: string }> = [],
  opts: { lockSources?: boolean } = {},
): Promise<{ liveMeetings: Map<number, LiveMeetingSnapshot>; liveTargetKeys: Set<string>; liveAttendedPairs: Set<string> }> {
  const uniqueIds = [...new Set(meetingIds.filter(id => Number.isInteger(id) && id > 0))];
  const uniqueTargets = [...new Map(targets.map(t => [`${t.sourceId}::${t.slug}`, t])).values()];
  if (uniqueIds.length === 0 && uniqueTargets.length === 0) {
    return { liveMeetings: new Map(), liveTargetKeys: new Set(), liveAttendedPairs: new Set() };
  }
  const sourceIds = uniqueTargets.map(t => t.sourceId);
  const slugs = uniqueTargets.map(t => t.slug);
  // #11441: an archive waits for this transaction, or it committed first and its source is left out here. A coordinated write passes
  // lockSources: false: the brain row it holds already makes a managed archive wait, and a source lock taken after its counters would deadlock with a core write.
  const sq = renderFragment(sqlFragment`
    SELECT id FROM sources
     WHERE (id = ANY(${sourceIds}::text[]) OR id IN (SELECT source_id FROM pages WHERE id = ANY(${uniqueIds}::int[])))
       AND archived IS NOT TRUE
     ORDER BY id ${trustedSql(opts.lockSources === false ? '' : 'FOR SHARE')}`);
  const activeSources = (await tx.executeRaw<{ id: string }>(sq.text, sq.params)).map(r => r.id);
  const q = renderFragment(sqlFragment`
    SELECT p.id::int AS id,
           p.source_id,
           p.slug,
           p.type,
           p.title,
           p.trust_tier,
           p.content_hash,
           p.frontmatter,
           (p.folder_rule_ids IS NOT NULL OR gbrain_access_pending_covers(p.source_id, p.slug) OR (SELECT gbrain_access_state_unreadable())) AS folder_restricted,
           (p.type = 'meeting' OR (p.type = 'note' AND p.frontmatter ->> 'legacy_type' = 'meeting')) AS is_meeting,
           ${trustedSql(quarantineFilterFragment('p'))} AS unquarantined
    FROM pages p
    WHERE p.id IN (
      SELECT id FROM pages WHERE id = ANY(${uniqueIds}::int[])
      UNION
      SELECT p2.id
      FROM unnest(${sourceIds}::text[], ${slugs}::text[]) AS v(source_id, slug)
      JOIN pages p2 ON p2.source_id = v.source_id AND p2.slug = v.slug
    )
      AND p.deleted_at IS NULL
      AND p.source_id = ANY(${activeSources}::text[])
      AND NOT ${trustedSql(retiredPageSql('p'))}
    ORDER BY p.id ASC
    FOR SHARE
  `);
  const rows = await tx.executeRaw<{ id: number; source_id: string; slug: string; type: string; title: string; trust_tier: string | null; content_hash: string | null; frontmatter: unknown; folder_restricted: boolean; is_meeting: boolean; unquarantined: boolean }>(q.text, q.params);
  const liveMeetings = new Map<number, LiveMeetingSnapshot>();
  const liveTargetKeys = new Set<string>();
  const personTargetIdByKey = new Map<string, number>();
  for (const r of rows) {
    if (r.is_meeting && Boolean(r.unquarantined) && !isDerivationPrivate({ frontmatter: parseFrontmatter(r.frontmatter), folder_restricted: Boolean(r.folder_restricted) })) {
      liveMeetings.set(Number(r.id), { slug: r.slug, title: r.title, trustTier: r.trust_tier ?? null, contentHash: r.content_hash ?? null });
    }
    const targetKey = `${r.source_id}::${r.slug}`;
    liveTargetKeys.add(targetKey);
    if (r.type === 'person') personTargetIdByKey.set(targetKey, Number(r.id));
  }
  const liveAttendedPairs = new Set<string>();
  const uniquePairs = [...new Map(
    requiredAttendedPairs
      .filter(pair => liveMeetings.has(pair.meetingId) && personTargetIdByKey.has(`${pair.targetSourceId}::${pair.targetSlug}`))
      .map(pair => [`${pair.meetingId}::${pair.targetSourceId}::${pair.targetSlug}`, { ...pair, targetId: personTargetIdByKey.get(`${pair.targetSourceId}::${pair.targetSlug}`)! }]),
  ).values()];
  if (uniquePairs.length > 0) {
    const pairMeetingIds = uniquePairs.map(p => p.meetingId);
    const pairTargetIds = uniquePairs.map(p => p.targetId);
    const pairKeys = uniquePairs.map(p => `${p.meetingId}::${p.targetSourceId}::${p.targetSlug}`);
    const eq = renderFragment(sqlFragment`
      SELECT l.id, v.pair_key
      FROM unnest(${pairMeetingIds}::int[], ${pairTargetIds}::int[], ${pairKeys}::text[]) AS v(meeting_id, target_id, pair_key)
      JOIN links l ON l.link_type = 'attended'
        AND ((l.from_page_id = v.meeting_id AND l.to_page_id = v.target_id)
          OR (l.from_page_id = v.target_id AND l.to_page_id = v.meeting_id))
      ORDER BY l.id ASC
      FOR SHARE OF l
    `);
    const edgeRows = await tx.executeRaw<{ pair_key: string }>(eq.text, eq.params);
    for (const edge of edgeRows) liveAttendedPairs.add(edge.pair_key);
  }
  return { liveMeetings, liveTargetKeys, liveAttendedPairs };
}

export async function loadSourceSlugAliasesSql(
  exec: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
): Promise<Array<{ alias_slug: string; canonical_slug: string }>> {
  const q = renderFragment(sqlFragment`SELECT alias_slug, canonical_slug FROM slug_aliases WHERE source_id = ${sourceId}`);
  return exec.executeRaw<{ alias_slug: string; canonical_slug: string }>(q.text, q.params);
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

/** Identify live type='note' pages carrying frontmatter.legacy_type='meeting' without materializing frontmatter JSONB. */
export async function findLegacyMeetingPageIdsSql(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  pageIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(pageIds.filter(id => /^\d+$/.test(id)))];
  if (uniqueIds.length === 0) return new Set();
  const q = renderFragment(sqlFragment`
    SELECT p.id::text AS id
    FROM pages p
    WHERE p.source_id = ${sourceId}
      AND p.id = ANY(${uniqueIds}::text[]::bigint[])
      AND p.deleted_at IS NULL
      AND p.type = 'note'
      AND p.frontmatter ->> 'legacy_type' = 'meeting'
  `);
  const rows = await engine.executeRaw<{ id: string }>(q.text, q.params);
  return new Set(rows.map(r => r.id));
}
