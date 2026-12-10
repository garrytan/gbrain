import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { temporalLinkTypes } from '../link-validity.ts';
import { type RelationshipKey } from '../link-relationships.ts';
import type { SqlExecutor } from './executor.ts';

type Exec = Pick<SqlExecutor, 'executeRaw'>;

const keyRows = (rows: RelationshipKey[]) =>
  rows.map(r => ({ from_page_id: Number(r.from_page_id), to_page_id: Number(r.to_page_id), link_type: r.link_type }));

/** Render `fragment` and run it on master's raw path, unscoped. */
function rows<R>(exec: Exec, fragment: SqlFragment): Promise<R[]> {
  const { text, params } = renderFragment(fragment);
  return exec.executeRaw<R>(text, params);
}

/** Relationship keys with any evidence touching these pages (as endpoint or origin). */
export async function linkRelationshipKeysForPages(exec: Exec, ids: readonly number[]): Promise<RelationshipKey[]> {
  if (!ids.length) return [];
  const rows = await exec.executeRaw<RelationshipKey>(
    `SELECT DISTINCT from_page_id, to_page_id, link_type FROM links
      WHERE (from_page_id = ANY($1::int[]) OR to_page_id = ANY($1::int[]) OR origin_page_id = ANY($1::int[]))
        AND link_type = ANY($2::text[])
     UNION
     SELECT DISTINCT from_page_id, to_page_id, link_type FROM link_transitions
      WHERE from_page_id = ANY($1::int[]) OR to_page_id = ANY($1::int[]) OR origin_page_id = ANY($1::int[])
     UNION
     SELECT from_page_id, to_page_id, link_type FROM link_relationships
      WHERE from_page_id = ANY($1::int[]) OR to_page_id = ANY($1::int[])`,
    [[...ids], temporalLinkTypes()]);
  return keyRows(rows);
}

/** Relationships whose state is missing, older than their newest evidence, or orphaned, oldest first, up to `limit`. */
export async function staleLinkRelationshipKeys(exec: Exec, limit: number): Promise<RelationshipKey[]> {
  const rows = await exec.executeRaw<RelationshipKey>(
    `SELECT from_page_id, to_page_id, link_type FROM (
       SELECT l.from_page_id, l.to_page_id, l.link_type, max(l.created_at) AS newest
         FROM links l WHERE l.link_type = ANY($1::text[]) GROUP BY 1, 2, 3
       UNION ALL
       SELECT lt.from_page_id, lt.to_page_id, lt.link_type, max(lt.created_at)
         FROM link_transitions lt GROUP BY 1, 2, 3
     ) e
     WHERE NOT EXISTS (SELECT 1 FROM link_relationships lr WHERE lr.from_page_id = e.from_page_id
         AND lr.to_page_id = e.to_page_id AND lr.link_type = e.link_type AND lr.scope = 'all' AND lr.refreshed_at >= e.newest)
     GROUP BY from_page_id, to_page_id, link_type
     ORDER BY min(newest), from_page_id, to_page_id, link_type COLLATE "C" LIMIT $2`,
    [temporalLinkTypes(), limit]);
  // Relationships whose evidence-owning page was deleted, restored or edited
  // after the last refresh (soft deletes change no evidence row).
  const originChanged = rows.length >= limit ? [] : await exec.executeRaw<RelationshipKey>(
    `SELECT DISTINCT lr.from_page_id, lr.to_page_id, lr.link_type FROM link_relationships lr
       JOIN links l ON l.from_page_id = lr.from_page_id AND l.to_page_id = lr.to_page_id AND l.link_type = lr.link_type
       JOIN pages o ON o.id = COALESCE(l.origin_page_id, l.from_page_id)
      WHERE lr.scope = 'all' AND GREATEST(o.updated_at, COALESCE(o.deleted_at, o.updated_at)) > lr.refreshed_at
      LIMIT $1`, [limit - rows.length]);
  rows.push(...originChanged.filter(k => !rows.some(r => r.from_page_id === k.from_page_id && r.to_page_id === k.to_page_id && r.link_type === k.link_type)));
  // State rows whose evidence is gone entirely (raw deletes) are refreshed away too.
  const orphans = rows.length >= limit ? [] : await exec.executeRaw<RelationshipKey>(
    `SELECT lr.from_page_id, lr.to_page_id, lr.link_type FROM link_relationships lr
      WHERE lr.scope = 'all'
        AND NOT EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = lr.from_page_id AND l.to_page_id = lr.to_page_id AND l.link_type = lr.link_type)
        AND NOT EXISTS (SELECT 1 FROM link_transitions t WHERE t.from_page_id = lr.from_page_id AND t.to_page_id = lr.to_page_id AND t.link_type = lr.link_type)
      LIMIT $1`, [limit - rows.length]);
  return keyRows([...rows, ...orphans]);
}

/** Delete manual transitions of a relationship (all types when `linkType` is absent); returns the keys they belonged to. */
export async function removeManualLinkTransitions(exec: Exec,
  rel: { from: string; to: string; linkType?: string; sourceId: string; databaseOnly?: boolean }): Promise<RelationshipKey[]> {
  const keys = await exec.executeRaw<RelationshipKey>(
    `DELETE FROM link_transitions lt USING pages f, pages t
      WHERE f.id = lt.from_page_id AND t.id = lt.to_page_id AND f.slug = $1 AND t.slug = $2
        AND f.source_id = $3 AND t.source_id = $3 AND lt.producer = 'manual'
        AND ($4::text IS NULL OR lt.link_type = $4) AND (NOT $5::boolean OR lt.origin_page_id IS NULL)
      RETURNING lt.from_page_id, lt.to_page_id, lt.link_type`, [rel.from, rel.to, rel.sourceId, rel.linkType ?? null, rel.databaseOnly === true]);
  return keyRows(keys);
}

/** What doctor's edge_validity counts, before the lag and settings it reads itself. */
export interface EdgeValidityCounts {
  byStatus: Array<{ status: string; n: number }>;
  /** Up to `staleLimit` pages that still state a relationship their timeline ended, newest end first. */
  stale: Array<{ slug: string; target: string; link_type: string; ended: string | null }>;
  proposals: { proposed: number; undated: number; applied: number };
}

/** Relationship state by status, stale assertions and contradiction proposals; null when the state tables are absent. */
export async function edgeValidityCounts(exec: Exec, opts: { sourceIds?: readonly string[]; staleLimit: number }): Promise<EdgeValidityCounts | null> {
  const present = !!(await exec.executeRaw<{ lr: string | null }>(`SELECT to_regclass('link_relationships')::text AS lr`))[0]?.lr;
  if (!present) return null;
  const scope = opts.sourceIds?.length ? [...opts.sourceIds] : null;
  const byStatus = await rows<{ status: string; n: number }>(exec,
    sqlFragment`SELECT CASE WHEN semantics = 'event' THEN 'event' WHEN disputed THEN 'disputed' ELSE status_now END AS status, COUNT(*)::int AS n
       FROM link_relationships WHERE scope = 'all' AND (${scope}::text[] IS NULL OR source_id = ANY(${scope}::text[])) GROUP BY 1`);
  const stale = await rows<{ slug: string; target: string; link_type: string; ended: string | null }>(exec,
    sqlFragment`SELECT f.slug, t.slug AS target, lr.link_type, lr.last_end::text AS ended
       FROM link_relationships lr JOIN pages f ON f.id = lr.from_page_id JOIN pages t ON t.id = lr.to_page_id
      WHERE lr.scope = 'all' AND lr.semantics = 'state' AND lr.last_end IS NOT NULL AND lr.undated_present > 0
        AND NOT (lr.valid_ranges @> (now() AT TIME ZONE 'UTC')::date)
        AND (${scope}::text[] IS NULL OR lr.source_id = ANY(${scope}::text[]))
        AND EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = lr.from_page_id AND l.to_page_id = lr.to_page_id
          AND l.link_type = lr.link_type AND COALESCE(l.origin_page_id, l.from_page_id) = lr.from_page_id
          AND COALESCE(l.assertion_tense, 'present') = 'present')
      ORDER BY lr.last_end DESC, lr.from_page_id, lr.to_page_id, lr.link_type COLLATE "C" LIMIT ${Math.trunc(opts.staleLimit)}`);
  const [p] = await rows<{ proposed: number; undated: number; applied: number }>(exec,
    sqlFragment`SELECT COUNT(*) FILTER (WHERE status = 'proposed')::int AS proposed, COUNT(*) FILTER (WHERE status = 'undated_unresolved')::int AS undated,
            COUNT(*) FILTER (WHERE status = 'applied')::int AS applied
       FROM link_edge_proposals WHERE ${scope}::text[] IS NULL OR source_id = ANY(${scope}::text[])`);
  return {
    byStatus: byStatus.map(r => ({ status: r.status, n: Number(r.n) })),
    stale,
    proposals: { proposed: Number(p?.proposed ?? 0), undated: Number(p?.undated ?? 0), applied: Number(p?.applied ?? 0) },
  };
}

/** The raw frontmatter `status` of live pages by `(source_id, slug)`, for pages that have one. */
export async function listPageStatusByRef(exec: Exec, refs: ReadonlyArray<{ source_id: string; slug: string }>,
  scope: { excludePrivate: boolean; includeQuarantined?: boolean }): Promise<Array<{ source_id: string; slug: string; status: unknown }>> {
  if (!refs.length) return [];
  const priv = scope.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('p'))}` : sqlFragment``;
  const quarantine = scope.includeQuarantined ? sqlFragment`` : sqlFragment` AND ${trustedSql(quarantineFilterFragment('p'))}`;
  return rows<{ source_id: string; slug: string; status: unknown }>(exec, sqlFragment`SELECT p.source_id, p.slug, p.frontmatter->'status' AS status
       FROM pages p JOIN unnest(${refs.map(r => r.source_id)}::text[], ${refs.map(r => r.slug)}::text[]) AS u(s, g) ON p.source_id = u.s AND p.slug = u.g
      WHERE p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND p.frontmatter ? 'status'${priv}${quarantine}
      ORDER BY p.source_id COLLATE "C", p.slug COLLATE "C"`);
}

/**
 * The date `referenced_by` reports for a live page, `COALESCE(effective_date, updated_at)`, as UTC text with
 * microseconds (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), or null for a missing or soft-deleted page (the newer-mentions cutoff).
 */
export async function readPageReferenceDate(exec: Exec, sourceId: string, slug: string): Promise<string | null> {
  const [page] = await exec.executeRaw<{ d: string | null }>(
      `SELECT to_char(COALESCE(effective_date, updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS d
         FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL`, [sourceId, slug]);
  return page?.d ?? null;
}
