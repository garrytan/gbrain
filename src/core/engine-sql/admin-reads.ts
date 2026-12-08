/**
 * The two reads of the admin operations (src/core/ops/admin.ts) that ran through `executeRaw`: which of the
 * `most_connected` slugs a remote caller may see, and the live pages the version history of a page belongs to.
 * The text and binds are the ones the operations built inline; the page policy part is picked by the caller
 * (`resolveExcludePrivatePages`) and rendered here in the caller's access record (search/private-visibility.ts).
 */
import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import type { PagePolicyPart } from './page-visibility.ts';
import { callerAccessAllowedSql, privatePagesFilterForCaller } from '../search/private-visibility.ts';

export type { EngineRawRead, PagePolicyPart };

/** The statement up to the page policy; `$1` is the slugs and `$2` the source scope, which the text uses twice. */
const VISIBLE_SLUGS_HEAD = `SELECT DISTINCT p.slug FROM pages p
    WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NULL AND ($2::text[] IS NULL OR p.source_id = ANY($2::text[]))
      AND `;

/**
 * The slugs among `slugs` that name a live page the caller's policy part admits, within the source scope when one is given
 * (`null` admits every source). Call inside the caller's access record.
 */
export async function listVisiblePageSlugs(raw: EngineRawRead, slugs: string[], sourceIds: string[] | null, policy: PagePolicyPart): Promise<string[]> {
  const sql = renderFragment(sqlFragment`${trustedSql(VISIBLE_SLUGS_HEAD)}${trustedSql(policy === 'access' ? callerAccessAllowedSql('p') : privatePagesFilterForCaller('p'))}`);
  const rows = await raw<{ slug: string }>(sql.text, [slugs, sourceIds]);
  return rows.map(r => r.slug);
}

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
