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
 * (`created_at <= a.created_at`) remain active aliases. Purging the reused page removes that evidence, so an alias
 * alone never proves which page a links-fence row meant: `oldNameLinks` (links-fence-projection.ts) decides that.
 */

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
 * (matching `recordRenameAlias`). A row that holds a note of its own (page_to_alias keeps text of the page it replaced
 * there) stays, dated before the page at the slug, which disables it as long as that page is stored.
 */
export async function retireStaleSlugAlias(tx: LinksTargetExecutor, sourceId: string, slug: string): Promise<void> {
  const [tables] = await tx.executeRaw<{ aliases: boolean; history: boolean }>(
    `SELECT to_regclass('slug_aliases') IS NOT NULL AS aliases, to_regclass('slug_rename_history') IS NOT NULL AS history`,
  );
  if (tables?.aliases) await deleteSlugAlias(tx, sourceId, slug, tables.history);
}

async function deleteSlugAlias(tx: LinksTargetExecutor, sourceId: string, slug: string, archive: boolean): Promise<void> {
  const params: [string, string] = [sourceId, slug];
  if (archive) await archiveSlugAlias(tx, params);
  await tx.executeRaw(
    `DELETE FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2 AND COALESCE(notes, '') IN ('', 'rename', 'frontmatter_slug_line')`,
    params,
  );
  await tx.executeRaw(
    `UPDATE slug_aliases a SET created_at = p.created_at - interval '1 second' FROM pages p
      WHERE a.source_id = $1 AND a.alias_slug = $2 AND p.source_id = a.source_id AND p.slug = a.alias_slug AND a.created_at >= p.created_at`,
    params,
  );
}

/** Keeps the redirect's own date: a row dated now would read as a page deleted right after it was merged (`PHANTOM_RESIDUE_TOMBSTONES_SQL`). */
const archiveSlugAlias = (tx: LinksTargetExecutor, params: [string, string]) => tx.executeRaw(
  `INSERT INTO slug_rename_history (source_id, old_slug, new_slug, created_at)
   SELECT source_id, alias_slug, canonical_slug, created_at FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2
   ON CONFLICT DO NOTHING`,
  params,
);

/**
 * Before a page is merged away: the redirect its slug had before the page existed is older than the page, which disables
 * it. Dating it now lets `recordRenameAlias` point it at the page merged into, with its note kept. Archived first.
 */
export async function renewSlugAlias(tx: LinksTargetExecutor, sourceId: string, slug: string): Promise<void> {
  const [tables] = await tx.executeRaw<{ aliases: boolean; history: boolean }>(
    `SELECT to_regclass('slug_aliases') IS NOT NULL AS aliases, to_regclass('slug_rename_history') IS NOT NULL AS history`,
  );
  if (!tables?.aliases) return;
  if (tables.history) await archiveSlugAlias(tx, [sourceId, slug]);
  await tx.executeRaw('UPDATE slug_aliases SET created_at = now() WHERE source_id = $1 AND alias_slug = $2', [sourceId, slug]);
}

/** For each of `names`, the slugs of the pages it once led to, also where another page has the name now. */
export async function loadFormerNames(tx: LinksTargetExecutor, sourceId: string, names: readonly string[]): Promise<Map<string, Set<string>>> {
  const [tables] = await tx.executeRaw<{ aliases: boolean; history: boolean }>(
    `SELECT to_regclass('slug_aliases') IS NOT NULL AS aliases, to_regclass('slug_rename_history') IS NOT NULL AS history`,
  );
  const params = [sourceId, [...new Set(names)]];
  type Row = { name: string; slug: string };
  const rows = [
    ...(tables?.aliases ? await tx.executeRaw<Row>('SELECT alias_slug AS name, canonical_slug AS slug FROM slug_aliases WHERE source_id = $1 AND alias_slug = ANY($2::text[])', params) : []),
    ...(tables?.history ? await tx.executeRaw<Row>('SELECT old_slug AS name, new_slug AS slug FROM slug_rename_history WHERE source_id = $1 AND old_slug = ANY($2::text[])', params) : []),
  ];
  const out = new Map<string, Set<string>>();
  for (const { name, slug } of rows) out.set(name, (out.get(name) ?? new Set()).add(slug));
  return out;
}

/** The page's newest saved versions that name a links fence, newest first. `unknown`: its body is stored in parts, or the version after it was pruned. */
export async function versionsWithLinksFence(tx: LinksTargetExecutor, pageId: number): Promise<{ compiled_truth: string | null; timeline: string | null; unknown: boolean }[]> {
  return tx.executeRaw(
    `SELECT compiled_truth, timeline, (body_storage IS NOT DISTINCT FROM 'segmented' OR successor_pruned IS TRUE) AS unknown FROM page_versions
      WHERE page_id = $1 AND (body_storage IS NOT DISTINCT FROM 'segmented' OR successor_pruned IS TRUE
        OR compiled_truth LIKE '%gbrain:links:%' OR timeline LIKE '%gbrain:links:%')
      ORDER BY id DESC LIMIT 10`,
    [pageId],
  );
}

/** Those of `slugs` whose page had another name before: a rename or merge points to it. */
export async function slugsWithFormerNames(tx: LinksTargetExecutor, sourceId: string, slugs: readonly string[]): Promise<Set<string>> {
  if (!slugs.length) return new Set();
  const [tables] = await tx.executeRaw<{ aliases: boolean; history: boolean }>(
    `SELECT to_regclass('slug_aliases') IS NOT NULL AS aliases, to_regclass('slug_rename_history') IS NOT NULL AS history`,
  );
  const rows = [
    ...(tables?.aliases ? await tx.executeRaw<{ slug: string }>('SELECT canonical_slug AS slug FROM slug_aliases WHERE source_id = $1 AND canonical_slug = ANY($2::text[])', [sourceId, slugs]) : []),
    ...(tables?.history ? await tx.executeRaw<{ slug: string }>('SELECT new_slug AS slug FROM slug_rename_history WHERE source_id = $1 AND new_slug = ANY($2::text[])', [sourceId, slugs]) : []),
  ];
  return new Set(rows.map(row => row.slug));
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
