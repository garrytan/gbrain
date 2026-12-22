import type { BrainEngine } from '../engine.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
type Raw = Pick<BrainEngine,'executeRaw'>;
export async function readLatestVersionId(tx: Raw, pageId: number): Promise<number | null> {
  const [r] = await tx.executeRaw<{ last: number | string | null }>('SELECT max(id) AS last FROM page_versions WHERE page_id = $1', [pageId]);
  return r?.last == null ? null : Number(r.last);
}

export async function stampVersionChangeReason(tx: Raw, spec: { pageId: number; afterVersionId: number; reason: string }): Promise<number> {
  const stamped = await tx.executeRaw<{ id: number }>(
    'UPDATE page_versions SET change_reason = $2 WHERE page_id = $1 AND id > $3 RETURNING id', [spec.pageId, spec.reason, spec.afterVersionId]);
  return stamped.length;
}

/**
 * Sets `replacement` on each named version of `sourceId`'s pages only while it holds the reason it is named with;
 * answers the ids that took it, by id (gbrain repair purged-change-reasons, rust/crates/gbrain-store/src/repair_versions.rs).
 */
export async function replaceVersionChangeReasons(raw: EngineRawRead, sourceId: string, rows: ReadonlyArray<{ id: number; reason: string }>, replacement: string): Promise<number[]> {
  if (!rows.length) return [];
  const set = await raw<{ id: number | string }>(
    `UPDATE page_versions v SET change_reason = $1 FROM pages p, unnest($3::bigint[], $4::text[]) AS t(id, reason)
      WHERE p.id = v.page_id AND p.source_id = $2 AND v.id = t.id AND v.change_reason = t.reason RETURNING v.id`,
    [replacement, sourceId, rows.map(row => row.id), rows.map(row => row.reason)]);
  return set.map(row => Number(row.id)).sort((a, b) => a - b);
}

/**
 * Marks every saved version of `pageId` as `visibility: private` so deleted text archived before
 * hiding cannot become readable again through `get_versions` or dated `get_page` reads if the page
 * later returns to public visibility.
 */
export async function markPageVersionsPrivate(tx: Raw, pageId: number): Promise<number> {
  const updated = await tx.executeRaw<{ id: number }>(
    `UPDATE page_versions
        SET frontmatter = jsonb_set(COALESCE(frontmatter, '{}'::jsonb), '{visibility}', '"private"', true)
      WHERE page_id = $1 AND COALESCE(frontmatter->>'visibility', '') <> 'private'
      RETURNING id`,
    [pageId],
  );
  await tx.executeRaw(
    `UPDATE belief_events e
        SET visibility = 'private'
       FROM belief_page_lifetimes l
      WHERE l.page_id = $1
        AND e.page_lifetime = l.page_lifetime
        AND e.visibility <> 'private'`,
    [pageId],
  );
  return updated.length;
}

/** Clears Git path bindings on a non-canonical private connector page whose file was removed. */
export async function markPagePrivateDatabaseOnly(tx: Raw, sourceId: string, slug: string): Promise<void> {
  await tx.executeRaw(
    `UPDATE pages SET database_only_reason='private', source_path=NULL, source_uri=NULL WHERE source_id=$1 AND slug=$2`,
    [sourceId, slug],
  );
}
