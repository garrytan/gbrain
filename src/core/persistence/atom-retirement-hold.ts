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
 * #10968: every lookup is set-based with zero correlated subqueries and zero per-origin nested scans of `pages`.
 * `retired` computes `latest_hash` in one window pass; `live_atoms` short-circuits when `retired` is empty and
 * otherwise scans live atoms once, filtered against `retired_origin_set`; `live_hash_map` and `live_gen_map`
 * materialize single-row JSONB lookup maps so PostgreSQL never falls back to quadratic nested loops when JSONB
 * frontmatter predicates underestimate `retired` as 1 row.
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
        FROM (SELECT DISTINCT jsonb_build_array(source_id, okey)::text AS k FROM retired WHERE okey IS NOT NULL) x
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
           GROUP BY 1
        ) x
    ), live_gen_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, gen), '{}'::jsonb) AS m
        FROM (
          SELECT jsonb_build_array(lg.source_id, lg.owner_key, la.okey)::text AS k, max(lg.generation) AS gen
            FROM live_atoms la
            JOIN derived_generation_items a ON a.item_key=la.slug
             AND a.action IN ('published','kept','adopted','revived') AND NOT a.pending
            JOIN derived_generations lg ON lg.id=a.generation_id
             AND lg.source_id=la.source_id AND lg.kind='atom' AND lg.state='live'
           GROUP BY 1
        ) x
    ), classified AS (
      SELECT r.id, r.source_id, r.slug, r.okey, r.origin_slug, r.origin, r.hash, r.retired_at, r.latest_hash,
             o.id AS origin_page_id,
             COALESCE((((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 0) <> r.hash
               OR (((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 1) <> r.hash, false) AS hash_replaced,
             COALESCE(bool_or(((SELECT m FROM live_gen_map) ->> jsonb_build_array(g.source_id, g.owner_key, r.okey)::text)::int >= g.generation), false) AS ledger_replaced,
             max(g.id) FILTER (WHERE g.state='live') AS ledger_generation
        FROM retired r
        LEFT JOIN pages o ON o.source_id=r.source_id AND o.slug=r.origin_slug AND o.deleted_at IS NULL
        LEFT JOIN (
          derived_generation_items i
          JOIN derived_generations g ON g.id=i.generation_id AND g.kind='atom' AND g.state IN ('live','superseded')
        ) ON i.item_key=r.slug AND i.action='retired' AND g.source_id=r.source_id
       GROUP BY r.id, r.source_id, r.slug, r.okey, r.origin_slug, r.origin, r.hash, r.retired_at, r.latest_hash, o.id
    )
    SELECT c.id, c.source_id, c.slug, CASE WHEN c.origin_slug IS NOT NULL THEN 'page' ELSE 'transcript' END AS origin_kind, c.origin,
           c.origin_page_id, c.hash, c.retired_at,
           (c.okey IS NOT NULL AND (c.origin_slug IS NULL OR c.origin_page_id IS NOT NULL)) AS origin_live,
           (c.hash_replaced OR c.ledger_replaced) AS replaced,
           (c.okey IS NOT NULL AND COALESCE(c.latest_hash = c.hash, false)) AS latest,
           (c.okey IS NOT NULL AND (c.origin_slug IS NULL OR c.origin_page_id IS NOT NULL)
             AND NOT COALESCE(c.hash_replaced OR c.ledger_replaced, false)
             AND COALESCE(c.latest_hash = c.hash, false)) AS restorable,
           c.ledger_generation
      FROM classified c`;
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
