import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment } from './fragment.ts';
import { sqlFragment } from './fragment.ts';



export interface VersionPageRow { id: number | string; slug: string; source_id: string; frontmatter: Record<string, unknown> }


/** The live pages with these ids: slug, source and frontmatter, which the version history uses to hide quarantined bodies. */
export async function readPagesForVersionHistory(raw: EngineRawRead, pageIds: number[]): Promise<VersionPageRow[]> {
  return raw<VersionPageRow>('SELECT id, slug, source_id, frontmatter FROM pages WHERE id = ANY($1::bigint[])', [pageIds]);
}


/** The pages a version history is checked against: the ids it names, and the live pages at its slug within the source scope (`sourceIds` when not empty, else `sourceId`, else every source). */
export interface VersionHistoryPageSpec { ids: readonly number[]; slug: string; sourceId?: string; sourceIds?: readonly string[] }

/** One page of that check, by id: its source and whether it is soft-deleted. */
export interface VersionHistoryPageRow { id: number; source_id: string; deleted: boolean }


/**
 * Every page whose id is in `ids` (deleted or not) and every live page named `slug` in the source scope, in id order: id, source and
 * deleted flag. The version history uses it to drop versions of pages the caller may no longer see. The scope filters the slug match only.
 * Call inside the caller's source-scope binding (`withScopedReadTransaction`).
 */
export async function readVersionHistoryPageRows(raw: EngineRawRead, spec: VersionHistoryPageSpec): Promise<VersionHistoryPageRow[]> {
  const scope = spec.sourceIds && spec.sourceIds.length > 0
    ? sqlFragment` AND source_id = ANY(${[...spec.sourceIds]}::text[])`
    : spec.sourceId ? sqlFragment` AND source_id = ${spec.sourceId}` : sqlFragment``;
  const sql = renderFragment(sqlFragment`SELECT id, source_id, deleted_at IS NOT NULL AS deleted FROM pages WHERE id = ANY(${[...spec.ids]}::bigint[]) OR (slug = ${spec.slug} AND deleted_at IS NULL${scope}) ORDER BY id`);
  const rows = await raw<{ id: number | string; source_id: string; deleted: boolean }>(sql.text, sql.params);
  return rows.map(r => ({ id: Number(r.id), source_id: r.source_id, deleted: r.deleted === true }));
}
