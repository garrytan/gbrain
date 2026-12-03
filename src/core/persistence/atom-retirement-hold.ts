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
 * #10968: every table scan and lookup avoids correlated `SubPlan`s, quadratic pre-`ANALYZE` joins, and runtime
 * `= ANY(ARRAY(SELECT ...))` linear array scans. `retired` computes `latest_hash` in one window pass (using
 * `COLLATE "C"` to match doctor and Rust byte order) and `live_hash_map` checks hash replacement in one scoped pass.
 * Final classification splits via a fenced `One-Time Filter` (`OFFSET 0` keeps the gate above any parallel `Gather`
 * so the inactive branch launches zero workers and is `(never executed)`):
 *   - `1..64` retired rows (single-atom apply rechecks and small sets): direct B-tree/PK/unique index probes
 *     (`pages_source_slug_key`, `derived_generation_items_key`, `derived_generations_pkey`,
 *     `derived_generations_one_live`, `derived_generation_items_pkey`) in sub-millisecond time even with 250k+
 *     unrelated rows;
 *   - `> 64` retired rows (large multi-source doctor/preview/purge scans): join-free single-row materialized JSONB
 *     lookup maps (`jsonb ?` / `->` binary search) staying O(N log N) up to PostgreSQL's 256 MB single-jsonb value
 *     ceiling both before and after `ANALYZE`.
 * In both regimes, ledger replacement pages resolve by `(source_id, slug)` without applying `scope`, keeping preview
 * and single-atom apply recheck identical even when JSONB `@>` and `->>` differ on non-string `source_slug`/`source_path`.
 *
 * The purge (engine bulk delete and preview, the belief-ledger expiry, the managed selection) holds a restorable
 * atom for `ATOM_RESTORE_HOLD_DAYS` after its `deleted_at` (`atomRetirementPurgeHold`); an explicit
 * `gbrain delete --purge` is not held.
 */

/** The stamp `prepareManagedAtomMutation` writes on a re-extraction retirement (`ATOM_RETIRED_BY_REEXTRACT`). */
export const ATOM_REEXTRACT_RETIRED_BY = 'managed-reextract';

/** Days after `deleted_at` that the purge keeps a restorable atom. */
export const ATOM_RESTORE_HOLD_DAYS = 30;

/** Retired-row threshold below which lookups use direct B-tree/PK index probes instead of bulk JSONB `?` scans. */
const INDEX_PROBE_LIMIT = 64;

const strippedHash = (alias: string) => `regexp_replace(COALESCE(${alias}.frontmatter->>'source_hash',''),'^pending:','')`;
const originKey = (alias: string) => `CASE WHEN NULLIF(${alias}.frontmatter->>'source_slug','') IS NOT NULL THEN 'slug:'||(${alias}.frontmatter->>'source_slug')
      WHEN NULLIF(${alias}.frontmatter->>'source_path','') IS NOT NULL THEN 'path:'||(${alias}.frontmatter->>'source_path') END`;
const notImported = (alias: string) => `NULLIF(${alias}.frontmatter->>'imported_from','') IS NULL`;

/**
 * SQL: every re-extraction retirement whose page `p` satisfies `scope` (a predicate over the `pages` alias `p`; it
 * also narrows the live atoms the hash-replacement check reads, so scope by source or by origin, never by atom), with
 * columns id, source_id, slug, origin_kind, origin, origin_page_id, hash, retired_at, origin_live, replaced, latest,
 * restorable and ledger_generation.
 */
export function atomRetirementsSql(scope = 'true'): string {
  const L = INDEX_PROBE_LIMIT;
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
    ), live_hash_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, bounds), '{}'::jsonb) AS m
        FROM (
          SELECT jsonb_build_array(p.source_id, ${originKey('p')})::text AS k,
                 jsonb_build_array(min(${strippedHash('p')}), max(${strippedHash('p')})) AS bounds
            FROM pages p
           WHERE p.type='atom' AND p.deleted_at IS NULL AND ${notImported('p')} AND (${scope})
             AND EXISTS (SELECT 1 FROM retired WHERE okey IS NOT NULL)
             AND (SELECT s FROM retired_origin_set) ? jsonb_build_array(p.source_id, ${originKey('p')})::text
           GROUP BY 1
        ) x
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
    ), retired_slug_set AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(slug, true), '{}'::jsonb) AS s
        FROM (SELECT DISTINCT slug FROM retired WHERE slug IS NOT NULL) x
    ), retired_items AS MATERIALIZED (
      SELECT DISTINCT i.item_key, i.generation_id
        FROM derived_generation_items i
       WHERE EXISTS (SELECT 1 FROM retired)
         AND i.action='retired'
         AND (SELECT s FROM retired_slug_set) ? i.item_key
    ), retired_gen_id_set AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(gid, true), '{}'::jsonb) AS s
        FROM (SELECT DISTINCT generation_id::text AS gid FROM retired_items WHERE generation_id IS NOT NULL) x
       WHERE gid IS NOT NULL
    ), retired_gen_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(g.id::text, jsonb_build_object('s', g.source_id, 'o', g.owner_key, 'g', g.generation, 'l', g.state='live')), '{}'::jsonb) AS m
        FROM derived_generations g
       WHERE EXISTS (SELECT 1 FROM retired_items)
         AND g.kind='atom' AND COALESCE(g.state,'') IN ('live','superseded')
         AND (SELECT s FROM retired_gen_id_set) ? g.id::text
    ), retired_slug_okey_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, okey), '{}'::jsonb) AS m
        FROM (SELECT jsonb_build_array(source_id, slug)::text AS k, okey FROM retired WHERE source_id IS NOT NULL AND slug IS NOT NULL) x
       WHERE k IS NOT NULL
    ), retired_matched_items AS MATERIALIZED (
      SELECT ri.item_key, ri.generation_id,
             ((SELECT m FROM retired_gen_map) -> ri.generation_id::text) ->> 's' AS source_id,
             ((SELECT m FROM retired_gen_map) -> ri.generation_id::text) ->> 'o' AS owner_key,
             ((((SELECT m FROM retired_gen_map) -> ri.generation_id::text) ->> 'g')::int) AS generation,
             ((((SELECT m FROM retired_gen_map) -> ri.generation_id::text) ->> 'l')::boolean) AS is_live,
             ((SELECT m FROM retired_slug_okey_map) ->> jsonb_build_array(((SELECT m FROM retired_gen_map) -> ri.generation_id::text) ->> 's', ri.item_key)::text) AS okey
        FROM retired_items ri
       WHERE (SELECT m FROM retired_gen_map) ? ri.generation_id::text
         AND (SELECT m FROM retired_slug_okey_map) ? jsonb_build_array(((SELECT m FROM retired_gen_map) -> ri.generation_id::text) ->> 's', ri.item_key)::text
    ), retired_owner_set AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, true), '{}'::jsonb) AS s
        FROM (SELECT DISTINCT jsonb_build_array(source_id, owner_key)::text AS k FROM retired_matched_items WHERE source_id IS NOT NULL AND owner_key IS NOT NULL AND okey IS NOT NULL) x
       WHERE k IS NOT NULL
    ), live_gen_id_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(lg.id::text, jsonb_build_object('s', lg.source_id, 'o', lg.owner_key, 'g', lg.generation)), '{}'::jsonb) AS m
        FROM derived_generations lg
       WHERE EXISTS (SELECT 1 FROM retired_matched_items WHERE okey IS NOT NULL)
         AND lg.kind='atom' AND lg.state='live'
         AND (SELECT s FROM retired_owner_set) ? jsonb_build_array(lg.source_id, lg.owner_key)::text
    ), live_gen_items AS MATERIALIZED (
      SELECT DISTINCT a.item_key, a.generation_id
        FROM derived_generation_items a
       WHERE (SELECT m FROM live_gen_id_map) <> '{}'::jsonb
         AND a.action IN ('published','kept','adopted','revived') AND NOT a.pending
         AND (SELECT m FROM live_gen_id_map) ? a.generation_id::text
    ), live_gen_slug_set AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, true), '{}'::jsonb) AS s
        FROM (
          SELECT DISTINCT jsonb_build_array(((SELECT m FROM live_gen_id_map) -> lgi.generation_id::text) ->> 's', lgi.item_key)::text AS k
            FROM live_gen_items lgi
           WHERE (SELECT m FROM live_gen_id_map) ? lgi.generation_id::text AND lgi.item_key IS NOT NULL
        ) x
       WHERE k IS NOT NULL
    ), live_gen_page_okey_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, okey), '{}'::jsonb) AS m
        FROM (
          SELECT jsonb_build_array(ap.source_id, ap.slug)::text AS k, ${originKey('ap')} AS okey
            FROM pages ap
           WHERE EXISTS (SELECT 1 FROM live_gen_items)
             AND ap.type='atom' AND ap.deleted_at IS NULL AND ${notImported('ap')}
             AND (SELECT s FROM live_gen_slug_set) ? jsonb_build_array(ap.source_id, ap.slug)::text
        ) x
       WHERE k IS NOT NULL AND okey IS NOT NULL
    ), live_gen_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, gen), '{}'::jsonb) AS m
        FROM (
          SELECT jsonb_build_array(
                   ((SELECT m FROM live_gen_id_map) -> lgi.generation_id::text) ->> 's',
                   ((SELECT m FROM live_gen_id_map) -> lgi.generation_id::text) ->> 'o',
                   ((SELECT m FROM live_gen_page_okey_map) ->> jsonb_build_array(((SELECT m FROM live_gen_id_map) -> lgi.generation_id::text) ->> 's', lgi.item_key)::text)
                 )::text AS k,
                 max((((SELECT m FROM live_gen_id_map) -> lgi.generation_id::text) ->> 'g')::int) AS gen
            FROM live_gen_items lgi
           WHERE (SELECT m FROM live_gen_id_map) ? lgi.generation_id::text
             AND (SELECT m FROM live_gen_page_okey_map) ? jsonb_build_array(((SELECT m FROM live_gen_id_map) -> lgi.generation_id::text) ->> 's', lgi.item_key)::text
           GROUP BY 1
        ) x
       WHERE k IS NOT NULL
    ), retired_ledger_map AS MATERIALIZED (
      SELECT COALESCE(jsonb_object_agg(k, jsonb_build_object('r', ledger_replaced, 'g', ledger_generation)), '{}'::jsonb) AS m
        FROM (
          SELECT jsonb_build_array(rmi.source_id, rmi.item_key)::text AS k,
                 COALESCE(bool_or(
                   rmi.okey IS NOT NULL
                   AND ((SELECT m FROM live_gen_map) ->> jsonb_build_array(rmi.source_id, rmi.owner_key, rmi.okey)::text)::int >= rmi.generation
                 ), false) AS ledger_replaced,
                 max(rmi.generation_id) FILTER (WHERE rmi.is_live IS TRUE) AS ledger_generation
            FROM retired_matched_items rmi
           WHERE rmi.source_id IS NOT NULL AND rmi.item_key IS NOT NULL
           GROUP BY 1
        ) x
       WHERE k IS NOT NULL
    )
    SELECT * FROM (
      SELECT r.id, r.source_id, r.slug, CASE WHEN r.origin_slug IS NOT NULL THEN 'page' ELSE 'transcript' END AS origin_kind, r.origin,
             o.id AS origin_page_id, r.hash, r.retired_at,
             (r.okey IS NOT NULL AND (r.origin_slug IS NULL OR o.id IS NOT NULL)) AS origin_live,
             (COALESCE((((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 0) <> r.hash
                OR (((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 1) <> r.hash, false)
              OR COALESCE(lrep.ledger_replaced, false)) AS replaced,
             (r.okey IS NOT NULL AND COALESCE(r.latest_hash = r.hash, false)) AS latest,
             (r.okey IS NOT NULL AND (r.origin_slug IS NULL OR o.id IS NOT NULL)
               AND NOT (COALESCE((((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 0) <> r.hash
                  OR (((SELECT m FROM live_hash_map) -> jsonb_build_array(r.source_id, r.okey)::text) ->> 1) <> r.hash, false)
                OR COALESCE(lrep.ledger_replaced, false))
               AND COALESCE(r.latest_hash = r.hash, false)) AS restorable,
             lgen.ledger_generation::bigint AS ledger_generation
        FROM (SELECT * FROM retired LIMIT ${L}) r
        LEFT JOIN pages o ON r.origin_slug IS NOT NULL AND o.source_id=r.source_id AND o.slug=r.origin_slug AND o.deleted_at IS NULL
        LEFT JOIN LATERAL (
          SELECT true AS ledger_replaced
            FROM derived_generation_items i
            JOIN derived_generations g ON g.id=i.generation_id
            JOIN derived_generations lg ON lg.source_id=g.source_id AND lg.kind=g.kind AND lg.owner_key=g.owner_key
             AND lg.state='live' AND lg.generation>=g.generation
            JOIN derived_generation_items a ON a.generation_id=lg.id
            JOIN pages ap ON ap.source_id=lg.source_id AND ap.slug=a.item_key
           WHERE r.okey IS NOT NULL
             AND i.item_key=r.slug AND i.action='retired'
             AND g.source_id=r.source_id AND g.kind='atom' AND COALESCE(g.state,'') IN ('live','superseded')
             AND a.action IN ('published','kept','adopted','revived') AND NOT a.pending
             AND ap.type='atom' AND ap.deleted_at IS NULL AND ${notImported('ap')} AND (${originKey('ap')})=r.okey
           LIMIT 1
        ) lrep ON true
        LEFT JOIN LATERAL (
          SELECT max(g.id) AS ledger_generation
            FROM derived_generation_items i
            JOIN derived_generations g ON g.id=i.generation_id
           WHERE i.item_key=r.slug AND i.action='retired'
             AND g.source_id=r.source_id AND g.kind='atom' AND g.state='live'
        ) lgen ON true
      OFFSET 0
    ) small WHERE (SELECT count(*) FROM retired) BETWEEN 1 AND ${L}
    UNION ALL
    SELECT * FROM (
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
        FROM retired r
      OFFSET 0
    ) bulk WHERE (SELECT count(*) FROM retired) > ${L}`;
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
