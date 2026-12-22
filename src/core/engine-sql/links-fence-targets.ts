/**
 * Target and slug-alias resolution SQL for links-fence projection, manual
 * add_link/remove_link operations, and automatic/reconciled link preparation.
 *
 * Every query uses static SQL with bound parameters only and carries no
 * engine-facade import, keeping raw SQL inside src/core/engine-sql/** for
 * both PGLite and Postgres.
 *
 * A slug_aliases row `a` is shadowed whenever a live page currently owns
 * `a.alias_slug`, OR a page created AFTER the alias was recorded
 * (`created_at > a.created_at`) reused `a.alias_slug` and was later
 * soft-deleted. Twin-merge / page-to-alias soft-deleted redirects
 * (`created_at <= a.created_at`) remain active aliases. Purging the reused page removes that evidence, so the purge
 * dates the redirect `REUSED_NAME_DATE`, which every query here skips.
 */
import { REUSED_NAME_DATE } from './rename-alias-rows.ts';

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
  /** Unshadowed aliases pointing to `slug` (no live or newer reused page occupies the alias slug in `sourceId`). */
  aliases: string[];
}

async function hasSlugAliasesTable(tx: LinksTargetExecutor): Promise<boolean> {
  const [row] = await tx.executeRaw<{ present: boolean }>(
    `SELECT to_regclass('slug_aliases') IS NOT NULL AS present`,
  );
  return row?.present === true;
}

/**
 * Retire the `slug_aliases` row under `slug` in `sourceId`, archiving it into
 * `slug_rename_history` first so GBRA-218 folder-rule lineage stays intact
 * (matching `recordRenameAlias`).
 */
export async function retireStaleSlugAlias(tx: LinksTargetExecutor, sourceId: string, slug: string): Promise<void> {
  const [tables] = await tx.executeRaw<{ aliases: boolean; history: boolean }>(
    `SELECT to_regclass('slug_aliases') IS NOT NULL AS aliases, to_regclass('slug_rename_history') IS NOT NULL AS history`,
  );
  if (tables?.aliases) await deleteSlugAlias(tx, sourceId, slug, tables.history);
}

async function deleteSlugAlias(tx: LinksTargetExecutor, sourceId: string, slug: string, archive: boolean): Promise<void> {
  const params = [sourceId, slug];
  if (!archive) {
    await tx.executeRaw(`DELETE FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2`, params);
    return;
  }
  await tx.executeRaw(
    `WITH retired AS (
       DELETE FROM slug_aliases
        WHERE source_id = $1 AND alias_slug = $2
       RETURNING source_id, alias_slug, canonical_slug
     )
     INSERT INTO slug_rename_history (source_id, old_slug, new_slug)
     SELECT source_id, alias_slug, canonical_slug FROM retired
     ON CONFLICT DO NOTHING`,
    params,
  );
}

/**
 * Before the pages `pageIds` are hard-deleted: disable, for links, each redirect older than the page holding its slug.
 * The page reused the name, and its row is all that disables the redirect, so without this the purge would send links
 * written to that page to the renamed one. The redirect itself stays, so reading the old name still opens the renamed
 * page (#6619), and its `notes`, which privacy checks of derived pages read, are unchanged. A redirect newer than the
 * page is where the page was merged, and stays enabled.
 */
export async function disableRedirectsReusedByPages(tx: LinksTargetExecutor, pageIds: readonly number[]): Promise<void> {
  if (!pageIds.length) return;
  if (!await hasSlugAliasesTable(tx)) return;
  await tx.executeRaw(
    `UPDATE slug_aliases a SET created_at = ${REUSED_NAME_DATE} FROM pages p
      WHERE p.id = ANY($1::int[]) AND a.source_id = p.source_id AND a.alias_slug = p.slug AND a.created_at < p.created_at`,
    [[...pageIds]],
  );
}

/** `retireStaleSlugAlias` when a live page owns `slug`; returns that page's id, or null when none does. */
export async function retireAliasUnderLivePage(tx: LinksTargetExecutor, sourceId: string, slug: string): Promise<number | null> {
  const [state] = await tx.executeRaw<{ live_id: number | string | null; aliases: boolean; history: boolean }>(
    `SELECT (SELECT id FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL) AS live_id,
            to_regclass('slug_aliases') IS NOT NULL AS aliases, to_regclass('slug_rename_history') IS NOT NULL AS history`,
    [sourceId, slug],
  );
  if (state?.live_id == null) return null;
  if (state.aliases) await deleteSlugAlias(tx, sourceId, slug, state.history);
  return Number(state.live_id);
}

/**
 * Resolve each requested slug within `sourceId` to its target page row:
 * live exact > live canonical via unshadowed slug_aliases > soft-deleted canonical via unshadowed slug_aliases > soft-deleted exact.
 * Probes `to_regclass('slug_aliases')` first so unmigrated schemas never abort a caller's transaction.
 */
export async function resolveLinksFenceTargets(
  tx: LinksTargetExecutor,
  sourceId: string,
  slugs: readonly string[],
): Promise<Map<string, ResolvedFenceTarget>> {
  const unique = [...new Set(slugs.filter(Boolean))];
  if (!unique.length) return new Map();
  const hasAliases = await hasSlugAliasesTable(tx);
  const rows = hasAliases
    ? await tx.executeRaw<{ req_slug: string; id: number | string; slug: string; rank: number | string; deleted: boolean }>(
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
            AND a.created_at > ${REUSED_NAME_DATE}
            AND NOT EXISTS (
              SELECT 1 FROM pages s
               WHERE s.source_id = a.source_id AND s.slug = a.alias_slug
                 AND (s.deleted_at IS NULL OR s.created_at > a.created_at)
            )
         UNION ALL
         SELECT slug AS req_slug, id, slug, 3 AS rank, true AS deleted
           FROM pages
          WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NOT NULL
       ) resolved
       ORDER BY req_slug, rank ASC, id ASC`,
      [sourceId, unique],
    )
    : await tx.executeRaw<{ req_slug: string; id: number | string; slug: string; rank: number | string; deleted: boolean }>(
      `SELECT DISTINCT ON (slug) slug AS req_slug, id, slug,
              CASE WHEN deleted_at IS NULL THEN 0 ELSE 3 END AS rank,
              (deleted_at IS NOT NULL) AS deleted
         FROM pages
        WHERE source_id = $1 AND slug = ANY($2::text[])
        ORDER BY slug, rank ASC, id ASC`,
      [sourceId, unique],
    );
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
 * Resolve one target slug (canonical or unshadowed alias, live or soft-deleted)
 * and return every unshadowed alias pointing to its canonical slug within `sourceId`.
 */
export async function resolveLinkTargetWithAliases(
  tx: LinksTargetExecutor,
  sourceId: string,
  slug: string,
): Promise<ResolvedLinkTargetWithAliases | null> {
  const resolved = (await resolveLinksFenceTargets(tx, sourceId, [slug])).get(slug);
  if (!resolved) return null;
  let aliases: string[] = [];
  if (await hasSlugAliasesTable(tx)) {
    const rows = await tx.executeRaw<{ alias_slug: string }>(
      `SELECT a.alias_slug
         FROM slug_aliases a
        WHERE a.source_id = $1 AND a.canonical_slug = $2
          AND a.created_at > ${REUSED_NAME_DATE}
          AND NOT EXISTS (
            SELECT 1 FROM pages s
             WHERE s.source_id = a.source_id AND s.slug = a.alias_slug
               AND (s.deleted_at IS NULL OR s.created_at > a.created_at)
          )
        ORDER BY a.alias_slug`,
      [sourceId, resolved.slug],
    );
    aliases = rows.map(row => row.alias_slug);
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
  if (!deduped.size || !await hasSlugAliasesTable(tx)) return new Map();
  const sourceIds: string[] = [];
  const targetSlugs: string[] = [];
  for (const pair of deduped.values()) {
    sourceIds.push(pair.sourceId);
    targetSlugs.push(pair.targetSlug);
  }
  const rows = await tx.executeRaw<{ source_id: string; alias_slug: string; canonical_slug: string }>(
    `SELECT a.source_id, a.alias_slug, a.canonical_slug
       FROM slug_aliases a
       JOIN sources s ON s.id = a.source_id
       JOIN unnest($1::text[], $2::text[]) AS q(source_id, alias_slug)
         ON a.source_id = q.source_id AND a.alias_slug = q.alias_slug
      WHERE (a.source_id = $3 OR s.archived IS NOT TRUE)
        AND a.created_at > ${REUSED_NAME_DATE}
        AND NOT EXISTS (
          SELECT 1 FROM pages s
           WHERE s.source_id = a.source_id AND s.slug = a.alias_slug
             AND (s.deleted_at IS NULL OR s.created_at > a.created_at)
        )
        AND EXISTS (
          SELECT 1 FROM pages c
           WHERE c.source_id = a.source_id AND c.slug = a.canonical_slug AND c.deleted_at IS NULL
        )`,
    [sourceIds, targetSlugs, originSourceId],
  );
  return new Map(rows.map(row => [`${row.source_id}\u0000${row.alias_slug}`, row.canonical_slug]));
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
  if (!await hasSlugAliasesTable(tx)) return new Map();
  const rows = await tx.executeRaw<{ source_id: string; alias_slug: string; canonical_slug: string }>(
    `SELECT a.source_id, a.alias_slug, a.canonical_slug
       FROM slug_aliases a
       JOIN sources s ON s.id = a.source_id
      WHERE (a.source_id = $1 OR ($2::boolean AND s.archived IS NOT TRUE))
        AND a.created_at > ${REUSED_NAME_DATE}
        AND NOT EXISTS (
          SELECT 1 FROM pages s
           WHERE s.source_id = a.source_id AND s.slug = a.alias_slug
             AND (s.deleted_at IS NULL OR s.created_at > a.created_at)
        )
        AND EXISTS (
          SELECT 1 FROM pages c
           WHERE c.source_id = a.source_id AND c.slug = a.canonical_slug AND c.deleted_at IS NULL
        )`,
    [originSourceId, includeCrossSource],
  );
  return new Map(rows.map(row => [`${row.source_id}\u0000${row.alias_slug}`, row.canonical_slug]));
}
