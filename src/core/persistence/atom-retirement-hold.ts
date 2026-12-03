/**
 * #7013: atoms a managed re-extraction retired that `gbrain repair atoms-restore` can bring back, as one SQL rule
 * shared by the repair (preview, apply recheck and coordinated preparer), the `atom_retirements_restorable` doctor
 * check and the purge hold. Static strings only, so `engine-sql/pages.ts` may import it.
 *
 * `atomRetirementsSql(scope)` returns one row per re-extraction retirement in scope: a soft-deleted, non-imported
 * atom stamped `retired_by: managed-reextract`, with its origin (`source_slug` page, else `source_path` transcript),
 * stripped source hash (a `pending:` prefix removed) and three verdicts:
 *   - `origin_live`: a page origin is a live page of the same source (a transcript cannot be checked in SQL);
 *   - `replaced`: a live, non-imported atom of the same source and origin carries a different hash, or an atom
 *     generation that retired this atom has a live successor of the same owner (`generation >= g.generation`) owning
 *     at least one settled (`NOT pending`), live, non-imported atom bound to the same origin;
 *   - `latest`: its hash is the hash of the origin's most recently retired `managed-reextract` atom, so an older
 *     generation that a later extraction replaced is never revived.
 * `restorable` is `origin_live AND NOT replaced AND latest`. GBRA-161 PR 1b / #10922: `ledger_generation` is the live
 * atom generation whose ledger records the retirement (null for a legacy stamp alone); both doctor
 * `atom_retirements_restorable` and `atoms-restore` count every restorable retirement, legacy and ledger-recorded.
 *
 * #10968: every table scan and lookup is join-free and set-based, with zero correlated subqueries, zero quadratic
 * nested loops, and zero runtime `= ANY(ARRAY(SELECT ...))` linear array scans, both before and after `ANALYZE`.
 * `retired` computes `latest_hash` in one window pass (using `COLLATE "C"` to match doctor and Rust byte order);
 * downstream scans short-circuit when `retired` or `retired_items` is empty and filter against single-row
 * materialized JSONB lookup maps (`jsonb ?` / `->` binary search) so execution stays O(N log N) up to PostgreSQL's
 * 256 MB single-jsonb value ceiling even when stale statistics or JSONB predicates estimate 1 row.
 *
 * The purge (engine bulk delete and preview, the belief-ledger expiry, the managed selection) holds a restorable
 * atom for `ATOM_RESTORE_HOLD_DAYS` after its `deleted_at` (`atomRetirementPurgeHold`); an explicit
 * `gbrain delete --purge` is not held.
 */

/** The stamp `prepareManagedAtomMutation` writes on a re-extraction retirement (`ATOM_RETIRED_BY_REEXTRACT`). */
export const ATOM_REEXTRACT_RETIRED_BY = 'managed-reextract';

/** Days after `deleted_at` that the purge keeps a restorable atom. */
export const ATOM_RESTORE_HOLD_DAYS = 30;

const strippedHash = (alias: string) => `regexp_replace(COALESCE(${alias}.frontmatter->>'source_hash',''),'^pending:','')`;
const originKey = (alias: string) => `CASE WHEN NULLIF(${alias}.frontmatter->>'source_slug','') IS NOT NULL THEN 'slug:'||(${alias}.frontmatter->>'source_slug')
      WHEN NULLIF(${alias}.frontmatter->>'source_path','') IS NOT NULL THEN 'path:'||(${alias}.frontmatter->>'source_path') END`;
const notImported = (alias: string) => `NULLIF(${alias}.frontmatter->>'imported_from','') IS NULL`;

/**
 * SQL: every re-extraction retirement whose page `p` satisfies `scope` (a predicate over the `pages` alias `p`; it
 * also narrows the live atoms the replacement check reads, so scope by source or by origin, never by atom), with
 * columns id, source_id, slug, origin_kind, origin, origin_page_id, hash, retired_at, origin_live, replaced, latest,
 * restorable and ledger_generation.
 */
export function atomRetirementsSql(scope = 'true'): string {
  return `WITH retired AS MATERIALIZED (
      SELECT p.id, p.source_id, p.slug, ${originKey('p')} AS okey, NULLIF(p.frontmatter->>'source_slug','') AS origin_slug,
             COALESCE(NULLIF(p.frontmatter->>'source_slug',''), p.frontmatter->>'source_path') AS origin,
             ${strippedHash('p')} AS hash, p.frontmatter->>'retired_at' AS retired_at,
             first_value(${strippedHash('p')}) OVER (
               PARTITION BY p.source_id, ${originKey('p')}
               ORDER BY p.frontmatter->>'retired_at' COLLATE "C" DESC NULLS LAST, p.id DESC
             ) AS latest_hash
        FROM pages p
       WHERE p.type='atom' AND p.deleted_at IS NOT NULL AND p.frontmatter->>'retired_by'='${ATOM_REEXTRACT_RETIRED_BY}' AND ${notImported('p')}
         AND (${scope})
    ), retired_origin_set AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, true), '{}'::jsonb) AS s
        FROM (SELECT DISTINCT jsonb_build_array(source_id, okey)::text AS k FROM retired WHERE source_id IS NOT NULL AND okey IS NOT NULL) x
       WHERE k IS NOT NULL
    ), origin_page_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, page_id), '{}'::jsonb) AS m
        FROM (
          SELECT jsonb_build_array(o.source_id, o.slug)::text AS k, o.id AS page_id
            FROM pages o
           WHERE EXISTS (SELECT 1 FROM retired WHERE origin_slug IS NOT NULL)
             AND o.deleted_at IS NULL
             AND (SELECT s FROM retired_origin_set) ? jsonb_build_array(o.source_id, 'slug:' || o.slug)::text
        ) x
       WHERE k IS NOT NULL
    ), live_atoms AS MATERIALIZED (
      SELECT p.source_id, p.slug, ${originKey('p')} AS okey, ${strippedHash('p')} AS hash
        FROM pages p
       WHERE p.type='atom' AND p.deleted_at IS NULL AND ${notImported('p')} AND (${scope})
         AND EXISTS (SELECT 1 FROM retired WHERE okey IS NOT NULL)
         AND (SELECT s FROM retired_origin_set) ? jsonb_build_array(p.source_id, ${originKey('p')})::text
    ), live_hash_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, bounds), '{}'::jsonb) AS m
        FROM (
          SELECT jsonb_build_array(source_id, okey)::text AS k, jsonb_build_array(min(hash), max(hash)) AS bounds
            FROM live_atoms
           WHERE source_id IS NOT NULL AND okey IS NOT NULL
           GROUP BY 1
        ) x
       WHERE k IS NOT NULL
    ), retired_slug_set AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(slug, true), '{}'::jsonb) AS s
        FROM (SELECT DISTINCT slug FROM retired WHERE slug IS NOT NULL) x
    ), retired_items AS MATERIALIZED (
      SELECT DISTINCT i.item_key, i.generation_id
        FROM derived_generation_items i
       WHERE EXISTS (SELECT 1 FROM retired)
         AND i.action='retired'
         AND (SELECT s FROM retired_slug_set) ? i.item_key
    ), live_slug_set AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(slug, true), '{}'::jsonb) AS s
        FROM (SELECT DISTINCT slug FROM live_atoms WHERE slug IS NOT NULL) x
    ), live_atom_slug_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, okey), '{}'::jsonb) AS m
        FROM (SELECT jsonb_build_array(source_id, slug)::text AS k, okey FROM live_atoms WHERE source_id IS NOT NULL AND slug IS NOT NULL) x
       WHERE k IS NOT NULL
    ), live_atom_items AS MATERIALIZED (
      SELECT DISTINCT a.item_key, a.generation_id
        FROM derived_generation_items a
       WHERE EXISTS (SELECT 1 FROM retired_items)
         AND EXISTS (SELECT 1 FROM live_atoms)
         AND a.action IN ('published','kept','adopted','revived') AND NOT a.pending
         AND (SELECT s FROM live_slug_set) ? a.item_key
    ), needed_gen_set AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(gid, true), '{}'::jsonb) AS s
        FROM (
          SELECT generation_id::text AS gid FROM live_atom_items WHERE generation_id IS NOT NULL
          UNION
          SELECT generation_id::text AS gid FROM retired_items WHERE generation_id IS NOT NULL
        ) x
       WHERE gid IS NOT NULL
    ), gen_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(g.id::text, jsonb_build_object('s', g.source_id, 'o', g.owner_key, 'g', g.generation, 'l', g.state='live')), '{}'::jsonb) AS m
        FROM derived_generations g
       WHERE EXISTS (SELECT 1 FROM retired_items)
         AND g.kind='atom' AND COALESCE(g.state,'') IN ('live','superseded')
         AND (SELECT s FROM needed_gen_set) ? g.id::text
    ), live_gen_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, gen), '{}'::jsonb) AS m
        FROM (
          SELECT jsonb_build_array(
                   ((SELECT m FROM gen_map) -> lai.generation_id::text) ->> 's',
                   ((SELECT m FROM gen_map) -> lai.generation_id::text) ->> 'o',
                   ((SELECT m FROM live_atom_slug_map) ->> jsonb_build_array(((SELECT m FROM gen_map) -> lai.generation_id::text) ->> 's', lai.item_key)::text)
                 )::text AS k,
                 max((((SELECT m FROM gen_map) -> lai.generation_id::text) ->> 'g')::int) AS gen
            FROM live_atom_items lai
           WHERE ((((SELECT m FROM gen_map) -> lai.generation_id::text) ->> 'l')::boolean) IS TRUE
             AND (SELECT m FROM live_atom_slug_map) ? jsonb_build_array(((SELECT m FROM gen_map) -> lai.generation_id::text) ->> 's', lai.item_key)::text
           GROUP BY 1
        ) x
       WHERE k IS NOT NULL
    ), retired_slug_okey_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, okey), '{}'::jsonb) AS m
        FROM (SELECT jsonb_build_array(source_id, slug)::text AS k, okey FROM retired WHERE source_id IS NOT NULL AND slug IS NOT NULL) x
       WHERE k IS NOT NULL
    ), retired_ledger_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, jsonb_build_object('r', ledger_replaced, 'g', ledger_generation)), '{}'::jsonb) AS m
        FROM (
          SELECT jsonb_build_array(((SELECT m FROM gen_map) -> ri.generation_id::text) ->> 's', ri.item_key)::text AS k,
                 COALESCE(bool_or(
                   ((SELECT m FROM live_gen_map) ->> jsonb_build_array(
                     ((SELECT m FROM gen_map) -> ri.generation_id::text) ->> 's',
                     ((SELECT m FROM gen_map) -> ri.generation_id::text) ->> 'o',
                     ((SELECT m FROM retired_slug_okey_map) ->> jsonb_build_array(((SELECT m FROM gen_map) -> ri.generation_id::text) ->> 's', ri.item_key)::text)
                   )::text)::int >= ((((SELECT m FROM gen_map) -> ri.generation_id::text) ->> 'g')::int)
                 ), false) AS ledger_replaced,
                 max(ri.generation_id) FILTER (WHERE ((((SELECT m FROM gen_map) -> ri.generation_id::text) ->> 'l')::boolean) IS TRUE) AS ledger_generation
            FROM retired_items ri
           WHERE (SELECT m FROM gen_map) ? ri.generation_id::text
             AND (SELECT m FROM retired_slug_okey_map) ? jsonb_build_array(((SELECT m FROM gen_map) -> ri.generation_id::text) ->> 's', ri.item_key)::text
           GROUP BY 1
        ) x
       WHERE k IS NOT NULL
    )
    SELECT r.id, r.source_id, r.slug, CASE WHEN r.origin_slug IS NOT NULL THEN 'page' ELSE 'transcript' END AS origin_kind, r.origin,
           (((SELECT m FROM origin_page_map) ->> jsonb_build_array(r.source_id, r.origin_slug)::text)::int) AS origin_page_id,
           r.hash, r.retired_at,
           (r.okey IS NOT NULL AND (r.origin_slug IS NULL OR ((SELECT m FROM origin_page_map) ? jsonb_build_array(r.source_id, r.origin_slug)::text))) AS origin_live,
           (COALESCE((((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 0) <> r.hash
              OR (((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 1) <> r.hash, false)
            OR COALESCE((((SELECT m FROM retired_ledger_map) -> jsonb_build_array(r.source_id, r.slug)::text) ->> 'r')::boolean, false)) AS replaced,
           (r.okey IS NOT NULL AND COALESCE(r.latest_hash = r.hash, false)) AS latest,
           (r.okey IS NOT NULL AND (r.origin_slug IS NULL OR ((SELECT m FROM origin_page_map) ? jsonb_build_array(r.source_id, r.origin_slug)::text))
             AND NOT (COALESCE((((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 0) <> r.hash
                OR (((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 1) <> r.hash, false)
              OR COALESCE((((SELECT m FROM retired_ledger_map) -> jsonb_build_array(r.source_id, r.slug)::text) ->> 'r')::boolean, false))
             AND COALESCE(r.latest_hash = r.hash, false)) AS restorable,
           ((((SELECT m FROM retired_ledger_map) -> jsonb_build_array(r.source_id, r.slug)::text) ->> 'g')::bigint) AS ledger_generation
      FROM retired r`;
}

/** SQL predicate over `pages` aliased `p`: the page shares its source and origin with the page whose id is `atomIdSql`. */
export function atomOriginScopeSql(atomIdSql: string): string {
  return `p.source_id=(SELECT x.source_id FROM pages x WHERE x.id=${atomIdSql}) AND p.frontmatter @> (SELECT CASE
      WHEN NULLIF(x.frontmatter->>'source_slug','') IS NOT NULL THEN jsonb_build_object('source_slug',x.frontmatter->'source_slug')
      ELSE jsonb_build_object('source_path',x.frontmatter->'source_path') END FROM pages x WHERE x.id=${atomIdSql})`;
}

/** SQL predicate for a purge scan over `pages` aliased `alias`: the page is not a restorable atom inside its hold. */
export function atomRetirementPurgeHold(alias: string): string {
  return `NOT (${alias}.type='atom' AND ${alias}.frontmatter->>'retired_by'='${ATOM_REEXTRACT_RETIRED_BY}'
    AND ${alias}.deleted_at > now() - interval '${ATOM_RESTORE_HOLD_DAYS} days'
    AND ${alias}.id IN (SELECT held.id FROM (${atomRetirementsSql()}) held WHERE held.restorable))`;
}
