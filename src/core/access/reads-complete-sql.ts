import { ownerOnlyReadsCompleteExpr } from '../schema-migrations/v328-owner-only-reads-complete.ts';

/** True when every table exists and this login reads each of its rows. An expression, because a rename inside a migration before v328 cannot call the function. */
export const readsCompleteSql = (tables: readonly string[]) => `NOT EXISTS (
  SELECT 1 FROM pg_catalog.unnest(ARRAY[${tables.map(t => `'public.${t}'`).join(',')}]::text[]) AS guard(rel)
   WHERE pg_catalog.to_regclass(guard.rel) IS NULL
      OR NOT (${ownerOnlyReadsCompleteExpr('pg_catalog.to_regclass(guard.rel)', "'r'")}))`;
