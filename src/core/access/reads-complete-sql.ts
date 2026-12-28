/**
 * The test `gbrain_owner_only_reads_complete(rel, cmd)` runs, as an expression over `rel` (a regclass expression) and
 * `cmd` (a text expression: 'a' for an add, anything else a read). Schema migration v328 and a caller that cannot rely on
 * the function being at v328 (the seed asks it of every table it reads) use the same text.
 */
export const ownerOnlyReadsCompleteExpr = (rel: string, cmd: string): string => `pg_catalog.has_table_privilege(${rel}, CASE ${cmd} WHEN 'a' THEN 'INSERT' ELSE 'SELECT' END)
    AND (NOT pg_catalog.row_security_active(${rel}) OR (
      EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = ${rel} AND p.polpermissive AND p.polcmd::text IN ('*', ${cmd})
        AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE r.id = 0::oid OR pg_catalog.pg_has_role(r.id, 'USAGE'))
        AND pg_catalog.pg_get_expr(CASE ${cmd} WHEN 'a' THEN coalesce(p.polwithcheck, p.polqual) ELSE p.polqual END, p.polrelid) = 'true')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = ${rel} AND NOT p.polpermissive AND p.polcmd::text IN ('*', ${cmd})
        AND EXISTS (SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id) WHERE r.id = 0::oid OR pg_catalog.pg_has_role(r.id, 'USAGE')))))`;
