/**
 * Target and slug-alias resolution SQL for links-fence projection, manual
 * add_link/remove_link operations, and automatic/reconciled link preparation.
 *
 * Every query uses bound parameters only and carries no engine-facade import,
 * keeping raw SQL inside src/core/engine-sql/** for both PGLite and Postgres.
 */
import { isMissingSchemaObject } from '../utils.ts';

export type LinksTargetExecutor = {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
};

export interface ResolvedFenceTarget {
  id: number;
  slug: string;
  /** 0 = live exact, 1 = live canonical via slug_aliases, 2 = soft-deleted canonical via slug_aliases, 3 = soft-deleted exact. */
  rank: number;
  deleted: boolean;
}

export interface ResolvedLinkTargetWithAliases extends ResolvedFenceTarget {
  /** Unshadowed aliases pointing to `slug` (no live page occupies the alias slug in `sourceId`). */
  aliases: string[];
}

/**
 * Resolve each requested slug within `sourceId` to its target page row:
 * live exact > live canonical via slug_aliases > soft-deleted canonical via slug_aliases > soft-deleted exact.
 * Falls back cleanly when `slug_aliases` does not yet exist on an unmigrated schema.
 */
export async function resolveLinksFenceTargets(
  tx: LinksTargetExecutor,
  sourceId: string,
  slugs: readonly string[],
): Promise<Map<string, ResolvedFenceTarget>> {
  const unique = [...new Set(slugs.filter(Boolean))];
  if (!unique.length) return new Map();
  let rows: Array<{ req_slug: string; id: number | string; slug: string; rank: number | string; deleted: boolean }>;
  try {
    rows = await tx.executeRaw(
      `SELECT DISTINCT ON (req_slug) req_slug, id, slug, rank, deleted FROM (
         SELECT slug AS req_slug, id, slug, 0 AS rank, false AS deleted
           FROM pages
          WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL
         UNION ALL
         SELECT a.alias_slug AS req_slug, p.id, p.slug,
                CASE WHEN p.deleted_at IS NULL THEN 1 ELSE 2 END AS rank,
                (p.deleted_at IS NOT NULL) AS deleted
           FROM slug_aliases a
           JOIN pages p ON p.source_id = a.source_id AND p.slug = a.canonical_slug
          WHERE a.source_id = $1 AND a.alias_slug = ANY($2::text[])
         UNION ALL
         SELECT slug AS req_slug, id, slug, 3 AS rank, true AS deleted
           FROM pages
          WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NOT NULL
       ) resolved
       ORDER BY req_slug, rank ASC, id ASC`,
      [sourceId, unique],
    );
  } catch (error) {
    if (!isMissingSchemaObject(error, 'table', 'slug_aliases')) throw error;
    rows = await tx.executeRaw(
      `SELECT DISTINCT ON (slug) slug AS req_slug, id, slug,
              CASE WHEN deleted_at IS NULL THEN 0 ELSE 3 END AS rank,
              (deleted_at IS NOT NULL) AS deleted
         FROM pages
        WHERE source_id = $1 AND slug = ANY($2::text[])
        ORDER BY slug, rank ASC, id ASC`,
      [sourceId, unique],
    );
  }
  const out = new Map<string, ResolvedFenceTarget>();
  for (const row of rows) {
    out.set(row.req_slug, {
      id: Number(row.id),
      slug: row.slug,
      rank: Number(row.rank),
      deleted: Boolean(row.deleted),
    });
  }
  return out;
}

/**
 * Resolve one target slug (canonical or alias, live or soft-deleted) and return
 * every unshadowed alias pointing to its canonical slug within `sourceId`.
 */
export async function resolveLinkTargetWithAliases(
  tx: LinksTargetExecutor,
  sourceId: string,
  slug: string,
): Promise<ResolvedLinkTargetWithAliases | null> {
  const resolved = (await resolveLinksFenceTargets(tx, sourceId, [slug])).get(slug);
  if (!resolved) return null;
  let aliases: string[] = [];
  try {
    const rows = await tx.executeRaw<{ alias_slug: string }>(
      `SELECT a.alias_slug
         FROM slug_aliases a
        WHERE a.source_id = $1 AND a.canonical_slug = $2
          AND NOT EXISTS (
            SELECT 1 FROM pages p
             WHERE p.source_id = a.source_id AND p.slug = a.alias_slug AND p.deleted_at IS NULL
          )
        ORDER BY a.alias_slug`,
      [sourceId, resolved.slug],
    );
    aliases = rows.map(row => row.alias_slug);
  } catch (error) {
    if (!isMissingSchemaObject(error, 'table', 'slug_aliases')) throw error;
  }
  return { ...resolved, aliases };
}

/**
 * Resolve live unshadowed slug aliases for explicit `(sourceId, targetSlug)` pairs.
 * Foreign sources are admitted only when non-archived (`s.archived IS NOT TRUE`);
 * callers gate cross-source pairs on link policy before passing them here.
 * Keys in the returned map are `${source_id}\u0000${alias_slug}`.
 */
export async function loadScopedLiveSlugAliases(
  tx: LinksTargetExecutor,
  originSourceId: string,
  pairs: readonly { sourceId: string; targetSlug: string }[],
): Promise<Map<string, string>> {
  if (!pairs.length) return new Map();
  const deduped = new Map<string, { sourceId: string; targetSlug: string }>();
  for (const pair of pairs) {
    if (!pair.sourceId || !pair.targetSlug) continue;
    deduped.set(`${pair.sourceId}\u0000${pair.targetSlug}`, pair);
  }
  if (!deduped.size) return new Map();
  const sourceIds: string[] = [];
  const targetSlugs: string[] = [];
  for (const pair of deduped.values()) {
    sourceIds.push(pair.sourceId);
    targetSlugs.push(pair.targetSlug);
  }
  try {
    const rows = await tx.executeRaw<{ source_id: string; alias_slug: string; canonical_slug: string }>(
      `SELECT a.source_id, a.alias_slug, a.canonical_slug
         FROM slug_aliases a
         JOIN sources s ON s.id = a.source_id
         JOIN unnest($1::text[], $2::text[]) AS q(source_id, alias_slug)
           ON a.source_id = q.source_id AND a.alias_slug = q.alias_slug
        WHERE (a.source_id = $3 OR s.archived IS NOT TRUE)
          AND NOT EXISTS (
            SELECT 1 FROM pages p
             WHERE p.source_id = a.source_id AND p.slug = a.alias_slug AND p.deleted_at IS NULL
          )
          AND EXISTS (
            SELECT 1 FROM pages c
             WHERE c.source_id = a.source_id AND c.slug = a.canonical_slug AND c.deleted_at IS NULL
          )`,
      [sourceIds, targetSlugs, originSourceId],
    );
    return new Map(rows.map(row => [`${row.source_id}\u0000${row.alias_slug}`, row.canonical_slug]));
  } catch (error) {
    if (isMissingSchemaObject(error, 'table', 'slug_aliases')) return new Map();
    throw error;
  }
}

/**
 * Load all live unshadowed slug aliases for `originSourceId` and (when
 * `includeCrossSource` is true) every non-archived source, keyed `${source_id}\u0000${alias_slug}`.
 */
export async function loadEffectiveScopedSlugAliases(
  tx: LinksTargetExecutor,
  originSourceId: string,
  includeCrossSource: boolean,
): Promise<Map<string, string>> {
  try {
    const rows = await tx.executeRaw<{ source_id: string; alias_slug: string; canonical_slug: string }>(
      `SELECT a.source_id, a.alias_slug, a.canonical_slug
         FROM slug_aliases a
         JOIN sources s ON s.id = a.source_id
        WHERE (a.source_id = $1 OR ($2::boolean AND s.archived IS NOT TRUE))
          AND NOT EXISTS (
            SELECT 1 FROM pages p
             WHERE p.source_id = a.source_id AND p.slug = a.alias_slug AND p.deleted_at IS NULL
          )
          AND EXISTS (
            SELECT 1 FROM pages c
             WHERE c.source_id = a.source_id AND c.slug = a.canonical_slug AND c.deleted_at IS NULL
          )`,
      [originSourceId, includeCrossSource],
    );
    return new Map(rows.map(row => [`${row.source_id}\u0000${row.alias_slug}`, row.canonical_slug]));
  } catch (error) {
    if (isMissingSchemaObject(error, 'table', 'slug_aliases')) return new Map();
    throw error;
  }
}
