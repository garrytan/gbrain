/**
 * #13121: the reads and the one re-key behind facts saved under a slug a page no longer has, or under a name whose page
 * came later. `slug_aliases` and `slug_rename_history` are the only evidence of who an old slug named; nothing here
 * infers a page from resemblance.
 */
import type { BrainEngine } from '../engine.ts';
import { NAME_KEY_PAGE_DIRS } from '../entities/basename-dirs.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { renderFragment, sqlFragment } from './fragment.ts';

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

/** The old slugs that redirect to `slug` and that no page, live or deleted, holds now. */
export async function readUnheldOldSlugs(raw: Raw, sourceId: string, slug: string): Promise<string[]> {
  return (await withRenameTables(() => raw.executeRaw<{ alias_slug: string }>(
    `SELECT a.alias_slug FROM slug_aliases a WHERE a.source_id = $1 AND a.canonical_slug = $2 AND a.alias_slug <> $2
       AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = a.source_id AND p.slug = a.alias_slug) ORDER BY a.alias_slug`, [sourceId, slug]))).map(r => r.alias_slug);
}

/**
 * Which of `ids` may be about another page than `target`, so none of them is ever filed on it: saved before `target`
 * took a slug another page had, or keyed by a slug (or the bare name of one) that a rename record or a page purge says
 * another page had too.
 */
export async function readReusedSlugFacts(raw: Raw, sourceId: string, target: string, ids: ReadonlyArray<number | string>): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const read = renderFragment(sqlFragment`SELECT f.id FROM facts f JOIN pages p ON p.source_id = f.source_id AND p.slug = ${target} AND p.deleted_at IS NULL
      CROSS JOIN LATERAL (SELECT array_agg(d || '/' || f.entity_slug) || f.entity_slug AS slugs FROM unnest(${[...NAME_KEY_PAGE_DIRS]}::text[]) d) named
      WHERE f.source_id = ${sourceId} AND f.id = ANY(${ids.map(Number)}::bigint[]) AND (${SAVED_BEFORE_PAGE_TOOK_SLUG}
        OR f.entity_slug <> p.slug AND (EXISTS (SELECT 1 FROM ${RENAME_RECORDS} r WHERE r.source_id = f.source_id AND r.new_slug <> p.slug AND r.old_slug = ANY(named.slugs))
          OR EXISTS (SELECT 1 FROM page_purges g WHERE g.source_id = f.source_id AND g.slug = ANY(named.slugs))))`);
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

export interface PagelessKey { key: string; pages: string[]; ids: number[] }

/**
 * The keys of active database-only facts that no page holds, live or deleted, with the live pages each may name: the page
 * an old slug redirects to, or, for a bare name, the pages at that name, titled it or listing it as an alias. The
 * resolver, not this read, decides which one of them the key means, if any.
 */
export async function listPagelessKeys(raw: Raw, sourceId: string): Promise<PagelessKey[]> {
  const rows = await withRenameTables(() => raw.executeRaw<{ key: string; pages: string[]; ids: Array<number | string> }>(
    `WITH keys AS (
       SELECT f.entity_slug AS key, array_agg(f.id ORDER BY f.id) AS ids FROM facts f
        WHERE f.source_id = $1 AND f.row_num IS NULL AND f.dimension IS NULL AND f.expired_at IS NULL AND f.entity_slug IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug)
        GROUP BY f.entity_slug),
     bare AS (SELECT key, replace(key, '-', ' ') AS name FROM keys WHERE strpos(key, '/') = 0),
     hits AS (
       SELECT k.key, a.canonical_slug AS slug FROM keys k JOIN slug_aliases a ON a.source_id = $1 AND a.alias_slug = k.key WHERE strpos(k.key, '/') > 0
       UNION SELECT b.key, d || '/' || b.key FROM bare b CROSS JOIN unnest($2::text[]) d
       UNION SELECT b.key, t.slug FROM bare b JOIN pages t ON t.source_id = $1 AND t.deleted_at IS NULL AND lower(t.title) = b.name
       UNION SELECT b.key, pa.slug FROM bare b JOIN page_aliases pa ON pa.source_id = $1 AND pa.alias_norm IN (b.key, b.name))
     SELECT k.key, array_agg(DISTINCT p.slug) AS pages, k.ids FROM keys k JOIN hits h ON h.key = k.key
       JOIN pages p ON p.source_id = $1 AND p.slug = h.slug AND p.deleted_at IS NULL
      GROUP BY k.key, k.ids ORDER BY k.key`, [sourceId, [...NAME_KEY_PAGE_DIRS]]));
  return rows.map(r => ({ key: r.key, pages: r.pages, ids: r.ids.map(Number) }));
}

/** Re-keys these database-only facts from `key` to `target`, only while no page holds `key` and `target` is live. Returns the ids moved. */
export async function rekeyPagelessFacts(raw: Raw, sourceId: string, key: string, target: string, ids: readonly number[]): Promise<number[]> {
  const rows = await raw.executeRaw<{ id: number | string }>(
    `UPDATE facts SET entity_slug = $3 WHERE source_id = $1 AND entity_slug = $2 AND id = ANY($4::bigint[])
        AND row_num IS NULL AND expired_at IS NULL AND dimension IS NULL
        AND NOT EXISTS (SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2)
        AND EXISTS (SELECT 1 FROM pages WHERE source_id = $1 AND slug = $3 AND deleted_at IS NULL) RETURNING id`, [sourceId, key, target, [...ids]]);
  return rows.map(r => Number(r.id));
}
