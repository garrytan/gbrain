/**
 * What the rename records say about who had a page name when a fact `f` was written (persistence/context-facts.ts says what they can't tell).
 * It imports nothing, so the modules that delete pages and the ones that judge facts can both build on it.
 */
/** Every rename on record, whether its alias or its history row holds it. */
export const RENAMES = `(SELECT source_id, old_slug, new_slug, created_at AS at FROM slug_rename_history
  UNION ALL SELECT source_id, alias_slug, canonical_slug, created_at FROM slug_aliases a WHERE a.notes = 'rename'
    AND NOT EXISTS (SELECT 1 FROM slug_rename_history h WHERE h.source_id = a.source_id AND h.old_slug = a.alias_slug AND h.new_slug = a.canonical_slug AND h.created_at >= a.created_at))`;
/** `OFFSET 0` makes Postgres look the names up by index for each fact. Joined to the facts instead, it read every rename of the brain once per fact. */
export const record = (which: string) => `EXISTS (SELECT 1 FROM ${RENAMES} e WHERE e.source_id = f.source_id AND ${which} OFFSET 0)`;
/** Another page left the name `old` after fact `f` was written and before `left`, when page `led` first did, so that other page had it. */
export const heldByEarlier = (old: string, led: string, left: string, after = '>=') => record(`e.old_slug = ${old} AND e.new_slug NOT IN (${old}, ${led}) AND e.at ${after} f.created_at AND e.at < ${left}`);
/**
 * Page `p` had left the name before fact `f` was written, and a page that took it since had it then: it was new or came
 * from elsewhere, has the name now or left it later, and is neither back from a deletion nor joined by another page since.
 */
const HELD_BY_LATER = `r.at <= f.created_at AND EXISTS (SELECT 1 FROM pages q CROSS JOIN LATERAL (SELECT 'infinity'::timestamptz AS at WHERE q.slug = r.old_slug
    UNION ALL SELECT e.at FROM ${RENAMES} e WHERE e.source_id = q.source_id AND e.old_slug = r.old_slug AND e.new_slug = q.slug AND e.at >= f.created_at) gone
  WHERE q.source_id = f.source_id AND q.id <> p.id AND q.deleted_at IS NULL
    AND (q.created_at BETWEEN r.at AND f.created_at OR ${record('e.new_slug = q.slug AND e.old_slug <> r.old_slug AND e.at BETWEEN r.at AND f.created_at')})
    AND NOT ${record('e.new_slug = q.slug AND e.old_slug NOT IN (r.old_slug, q.slug) AND e.at > f.created_at AND e.at < gone.at')}
    AND NOT EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = q.id AND v.is_deleted AND v.snapshot_at >= f.created_at))`;
/** The records show another page at the name `old`, which leads to `led` since `left`, when fact `f` was written; `r` is that rename of page `p`. */
export const heldByAnother = (old: string, led: string, left: string) => `(${heldByEarlier(old, led, left)} OR (${HELD_BY_LATER}))`;
/**
 * Whether the rename records show that fact `f`, which names page `p` by its earlier name `name`, was written while another page had that name.
 * A move at the very time of the fact tells nothing, and a page that came back to the name it has now may have been back at `name` too.
 */
export const writtenUnderAnotherPageSql = (name: string) => `EXISTS (SELECT 1 FROM (SELECT d.source_id, d.old_slug, d.new_slug, min(d.at) AS at FROM ${RENAMES} d
    WHERE d.source_id = f.source_id AND d.old_slug = ${name} AND d.new_slug = p.slug GROUP BY d.source_id, d.old_slug, d.new_slug) r
  WHERE ${heldByEarlier('r.old_slug', 'r.new_slug', 'r.at', '>')} OR (r.at < f.created_at AND NOT ${record('e.old_slug = p.slug AND e.new_slug = p.slug')} AND ${HELD_BY_LATER}))`;
