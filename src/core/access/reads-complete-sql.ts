import { ownerOnlyReadsCompleteExpr } from '../schema-migrations/v328-owner-only-reads-complete.ts';

/** The predicate docs/reference/engines-internals.md gives a scoped login's policies (`pages_scope_filter`), as Postgres prints it. */
const SCOPE_FILTER = "((current_setting('app.scopes'::text, true) = '*'::text) OR (source_id = ANY (string_to_array(current_setting('app.scopes'::text, true), ','::text))))";

/** This login's scopes include source `source`, and a permissive policy with the documented predicate, narrowed by none, covers its reads of `rel`. */
const readsScopeExpr = (rel: string, source: string) => `pg_catalog.has_table_privilege(${rel}, 'SELECT')
    AND ('*' = pg_catalog.current_setting('app.scopes', true) OR ${source} = ANY (pg_catalog.string_to_array(pg_catalog.current_setting('app.scopes', true), ',')))
    AND (SELECT coalesce(pg_catalog.bool_or(p.polpermissive AND pg_catalog.pg_get_expr(p.polqual, p.polrelid) = '${SCOPE_FILTER.replaceAll("'", "''")}'), false) AND pg_catalog.bool_and(p.polpermissive)
      FROM pg_catalog.pg_policy p WHERE p.polrelid = ${rel} AND p.polcmd::text IN ('*', 'r')
        AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE r.id = 0::oid OR pg_catalog.pg_has_role(r.id, 'USAGE')))`;

/**
 * True when every table exists and this login reads each of its rows of source `source` (a text expression). An
 * expression, because a rename inside a migration before v328 cannot call the function.
 */
export const readsCompleteSql = (tables: readonly string[], source: string) => `NOT EXISTS (
  SELECT 1 FROM pg_catalog.unnest(ARRAY[${tables.map(t => `'public.${t}'`).join(',')}]::text[]) AS guard(rel)
   WHERE pg_catalog.to_regclass(guard.rel) IS NULL
      OR NOT coalesce((${ownerOnlyReadsCompleteExpr('pg_catalog.to_regclass(guard.rel)', "'r'")}) OR (${readsScopeExpr('pg_catalog.to_regclass(guard.rel)', source)}), false))`;
