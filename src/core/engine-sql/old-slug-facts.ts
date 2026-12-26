/**
 * #13121: the reads behind facts saved under a slug a page no longer has, or under a name whose page came later.
 * `slug_aliases` and `slug_rename_history` are the only evidence of who an old slug named; nothing here infers a page
 * from resemblance. The one write marks a slug that a page which is gone for good had after another page left it.
 */
import type { BrainEngine } from '../engine.ts';
import { NAME_KEY_PAGE_DIRS, nameKeyPagesSql } from '../entities/basename-dirs.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** Every rename on record: a page left `old_slug` at `at` and is now `new_slug`. */
const RENAME_RECORDS = sqlFragment`(SELECT source_id, alias_slug AS old_slug, canonical_slug AS new_slug, created_at AS at FROM slug_aliases
  UNION SELECT source_id, old_slug, new_slug, created_at FROM slug_rename_history)`;

/**
 * Fact `f` was saved before page `p` took a slug another page had: its own slug, or one it has left since (a rename
 * re-keys the facts of the old slug with the page). `left_by_other` is when the other page left the slug; `p` took it at
 * its next rename or creation after that. A page row older than that was deleted there and written again, so its last
 * deleted version, else its last change, stands for the date.
 */
const SAVED_BEFORE_PAGE_TOOK_SLUG = sqlFragment`EXISTS (
  SELECT 1 FROM (SELECT p.slug AS slug, 'infinity'::timestamptz AS left_at
      UNION ALL SELECT o.old_slug, max(o.at) FROM ${RENAME_RECORDS} o WHERE o.source_id = p.source_id AND o.new_slug = p.slug AND o.old_slug <> p.slug GROUP BY o.old_slug) held
    CROSS JOIN LATERAL (SELECT max(r.at) AS left_by_other FROM ${RENAME_RECORDS} r
      WHERE r.source_id = p.source_id AND r.old_slug = held.slug AND r.new_slug <> p.slug AND r.at <= held.left_at) other
   WHERE other.left_by_other IS NOT NULL AND f.created_at < COALESCE(
     GREATEST((SELECT max(h.at) FROM ${RENAME_RECORDS} h WHERE h.source_id = p.source_id AND h.new_slug = p.slug AND h.old_slug <> p.slug
         AND h.at >= other.left_by_other AND h.at < held.left_at),
       CASE WHEN p.created_at >= other.left_by_other THEN p.created_at END),
     CASE WHEN held.left_at < 'infinity' THEN held.left_at END,
     (SELECT max(v.snapshot_at) FROM page_versions v WHERE v.page_id = p.id AND v.is_deleted AND v.snapshot_at >= other.left_by_other),
     p.updated_at))`;

/** A brain whose schema predates the rename tables has no record to read. */
async function withRenameTables<T>(read: () => Promise<T[]>): Promise<T[]> {
  try { return await read(); } catch (error) {
    if (isMissingSchemaObject(error, 'table', ['slug_aliases', 'slug_rename_history', 'page_purges'])) return [];
    throw error;
  }
}

/** The slug `slug` redirects to (`slug_aliases`), whether or not a page holds either one. */
export async function readSlugRedirect(raw: Raw, sourceId: string, slugs: readonly string[]): Promise<string[]> {
  return (await withRenameTables(() => raw.executeRaw<{ canonical_slug: string }>(
    'SELECT DISTINCT canonical_slug FROM slug_aliases WHERE source_id = $1 AND alias_slug = ANY($2::text[]) ORDER BY canonical_slug', [sourceId, [...slugs]]))).map(r => r.canonical_slug);
}

/**
 * Alias `a` names one page: no other page ever left that slug or was purged from it, none holds it (a row deleted when the
 * page left it is that page's own), and the page it leads to was not deleted and written again since.
 */
const ONLY_ONE_PAGE_HAD_SLUG = sqlFragment`NOT EXISTS (SELECT 1 FROM slug_rename_history r WHERE r.source_id = a.source_id AND r.old_slug = a.alias_slug AND r.new_slug <> a.canonical_slug)
  AND NOT EXISTS (SELECT 1 FROM page_purges g WHERE g.source_id = a.source_id AND g.slug = a.alias_slug)
  AND NOT EXISTS (SELECT 1 FROM pages o WHERE o.source_id = a.source_id AND o.slug = a.alias_slug AND (o.deleted_at IS NULL OR o.deleted_at > a.created_at))
  AND NOT EXISTS (SELECT 1 FROM pages t JOIN page_versions v ON v.page_id = t.id WHERE t.source_id = a.source_id AND t.slug = a.canonical_slug AND v.is_deleted AND v.snapshot_at >= a.created_at)`;

/**
 * A page deleted for good leaves nothing that says it had its slug or the slugs it left. Where such a slug redirects to
 * another page, a rename row from the slug to itself records that a second page had it, so ONLY_ONE_PAGE_HAD_SLUG is
 * false from then on.
 */
export async function markSlugsHeldAgain(raw: Raw, sourceId: string, slugs: readonly string[]): Promise<void> {
  const mark = renderFragment(sqlFragment`INSERT INTO slug_rename_history (source_id, old_slug, new_slug)
    SELECT a.source_id, a.alias_slug, a.alias_slug FROM slug_aliases a WHERE a.source_id = ${sourceId} AND a.alias_slug = ANY(${[...slugs]}::text[]) ON CONFLICT DO NOTHING`);
  await raw.executeRaw(mark.text, mark.params);
}

/** The one page that ever had `slug`, under the slug it has now; null when no page left it, or when it may name another page too. */
export async function readRenamedPage(raw: Raw, sourceId: string, slug: string): Promise<string | null> {
  const read = renderFragment(sqlFragment`SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = ${sourceId} AND a.alias_slug = ${slug} AND ${ONLY_ONE_PAGE_HAD_SLUG}`);
  const [row] = await withRenameTables(() => raw.executeRaw<{ canonical_slug: string }>(read.text, read.params));
  return row?.canonical_slug ?? null;
}

/** The old slugs that only the page at `slug` ever had. With `excludePrivate`, none for a page the caller may not read. */
export async function readOldSlugs(raw: Raw, sourceId: string, slug: string, excludePrivate: boolean): Promise<string[]> {
  const readable = excludePrivate
    ? sqlFragment` AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = a.source_id AND p.slug = a.canonical_slug AND p.deleted_at IS NULL AND ${trustedSql(privatePagesFilterForCaller('p'))})`
    : sqlFragment``;
  const read = renderFragment(sqlFragment`SELECT a.alias_slug FROM slug_aliases a
    WHERE a.source_id = ${sourceId} AND a.canonical_slug = ${slug} AND a.alias_slug <> ${slug} AND ${ONLY_ONE_PAGE_HAD_SLUG}${readable} ORDER BY a.alias_slug`);
  return (await withRenameTables(() => raw.executeRaw<{ alias_slug: string }>(read.text, read.params))).map(r => r.alias_slug);
}

/**
 * Which of `ids` may be about another page than `target`, so none of them is ever filed on it: saved before `target`
 * took a slug another page had, or keyed by a slug (or the bare name of one) that a rename record or a page purge says
 * another page had too. A name also answers to a page by its title or alias, so a purge of the page's own slug counts for it.
 */
export async function readReusedSlugFacts(raw: Raw, sourceId: string, target: string, ids: ReadonlyArray<number | string>): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const read = renderFragment(sqlFragment`SELECT f.id FROM facts f JOIN pages p ON p.source_id = f.source_id AND p.slug = ${target} AND p.deleted_at IS NULL
      CROSS JOIN LATERAL (SELECT ${trustedSql(nameKeyPagesSql('f.entity_slug'))} || f.entity_slug AS slugs) named
      WHERE f.source_id = ${sourceId} AND f.id = ANY(${ids.map(Number)}::bigint[]) AND (${SAVED_BEFORE_PAGE_TOOK_SLUG}
        OR f.entity_slug <> p.slug AND (EXISTS (SELECT 1 FROM ${RENAME_RECORDS} r WHERE r.source_id = f.source_id AND r.new_slug <> p.slug AND r.old_slug = ANY(named.slugs))
          OR EXISTS (SELECT 1 FROM page_purges g WHERE g.source_id = f.source_id AND (g.slug = ANY(named.slugs) OR strpos(f.entity_slug, '/') = 0 AND g.slug = p.slug))))`);
  const rows = await withRenameTables(() => raw.executeRaw<{ id: number | string }>(read.text, read.params));
  return new Set(rows.map(r => Number(r.id)));
}

export interface ReusedSlugPage { source_id: string; slug: string; ids: number[]; fenced: number }

/** Every live page of these sources with active facts saved before it took another page's old slug. */
export async function listReusedSlugPages(raw: Raw, sourceIds: readonly string[]): Promise<ReusedSlugPage[]> {
  const read = renderFragment(sqlFragment`SELECT f.source_id, f.entity_slug AS slug, array_agg(f.id ORDER BY f.id) AS ids, count(*) FILTER (WHERE f.row_num IS NOT NULL) AS fenced
       FROM pages p JOIN facts f ON f.source_id = p.source_id AND f.entity_slug = p.slug AND f.expired_at IS NULL AND f.dimension IS NULL
      WHERE p.source_id = ANY(${[...sourceIds]}::text[]) AND p.deleted_at IS NULL AND ${SAVED_BEFORE_PAGE_TOOK_SLUG}
      GROUP BY f.source_id, f.entity_slug ORDER BY f.source_id, f.entity_slug`);
  const rows = await withRenameTables(() => raw.executeRaw<{ source_id: string; slug: string; ids: Array<number | string>; fenced: number | string }>(read.text, read.params));
  return rows.map(r => ({ source_id: r.source_id, slug: r.slug, ids: r.ids.map(Number), fenced: Number(r.fenced) }));
}

/**
 * The keys of active database-only facts that no page holds, live or deleted, and that a live page may answer to now: the
 * page an old slug redirects to, or, for a bare name, a page at that name or listing it as an alias. A cheap first
 * selection for doctor; the resolver decides which page a key means, if any.
 */
export async function listPagelessKeys(raw: Raw, sourceId: string, limit: number): Promise<string[]> {
  const rows = await withRenameTables(() => raw.executeRaw<{ key: string }>(
    `WITH keys AS (
       SELECT DISTINCT f.entity_slug AS key FROM facts f
        WHERE f.source_id = $1 AND f.row_num IS NULL AND f.dimension IS NULL AND f.expired_at IS NULL AND f.entity_slug IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug)),
     hits AS (
       SELECT k.key, a.canonical_slug AS slug FROM keys k JOIN slug_aliases a ON a.source_id = $1 AND a.alias_slug = k.key
       UNION SELECT k.key, d || '/' || k.key FROM keys k CROSS JOIN unnest($2::text[]) d WHERE strpos(k.key, '/') = 0
       UNION SELECT k.key, pa.slug FROM keys k JOIN page_aliases pa ON pa.source_id = $1 AND pa.alias_norm IN (k.key, replace(k.key, '-', ' ')) WHERE strpos(k.key, '/') = 0)
     SELECT DISTINCT h.key FROM hits h JOIN pages p ON p.source_id = $1 AND p.slug = h.slug AND p.deleted_at IS NULL ORDER BY h.key LIMIT $3`,
    [sourceId, [...NAME_KEY_PAGE_DIRS], limit]));
  return rows.map(r => r.key);
}

/** How many active database-only facts these keys hold. */
export async function countKeyedFacts(raw: Raw, sourceId: string, keys: readonly string[]): Promise<number> {
  const [row] = await raw.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM facts f WHERE f.source_id = $1 AND f.entity_slug = ANY($2::text[])
    AND f.row_num IS NULL AND f.dimension IS NULL AND f.expired_at IS NULL`, [sourceId, [...keys]]);
  return Number(row?.n ?? 0);
}
