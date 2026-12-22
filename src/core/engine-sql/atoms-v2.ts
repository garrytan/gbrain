import { edgeTrimSql } from '../edge-whitespace.ts';
import type { RawQuery } from './executor.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

const TRIMMED_ATOM_ID_SQL = edgeTrimSql(`COALESCE(frontmatter->>'atom_id', '')`);
const TRIMMED_ID_SQL = edgeTrimSql(`COALESCE(frontmatter->>'id', '')`);

/**
 * Serializes concurrent publication checks claiming the same (sourceId, atomId) inside a transaction.
 * Acquired after per-page locks so lock ordering remains strictly page locks -> atom_id advisory lock.
 */
export async function lockAtomIdInTx(
  tx: RawQuery,
  sourceId: string,
  atomId: string,
): Promise<void> {
  const { text, params } = renderFragment(
    sqlFragment`SELECT pg_advisory_xact_lock(hashtext(${`gbrain:atom-id:${sourceId}:${atomId}`})::bigint)`,
  );
  await tx.executeRaw(text, params);
}

/**
 * Returns the slug of another live atom page in `sourceId` that already owns `atomId`,
 * or `null` when `atomId` is unused (ignoring soft-deleted tombstones and `currentSlug`).
 */
export async function findLiveAtomIdConflict(
  exec: RawQuery,
  sourceId: string,
  atomId: string,
  currentSlug: string,
  extraExcludeSlugs: readonly string[] = [],
): Promise<string | null> {
  const excluded = [...new Set([currentSlug, ...extraExcludeSlugs])];
  const canonicalId = atomId.trim();
  const { text, params } = renderFragment(sqlFragment`SELECT slug
     FROM pages
     WHERE source_id = ${sourceId}
       AND type = 'atom'
       AND deleted_at IS NULL
       AND NOT (slug = ANY(${excluded}::text[]))
       AND (
         NULLIF(${trustedSql(TRIMMED_ATOM_ID_SQL)}, '') = ${canonicalId}
         OR (
           COALESCE(frontmatter->>'schema', '') = 'atom/v2'
           AND NULLIF(${trustedSql(TRIMMED_ATOM_ID_SQL)}, '') IS NULL
           AND NULLIF(${trustedSql(TRIMMED_ID_SQL)}, '') = ${canonicalId}
         )
       )
     LIMIT 1`);
  const rows = await exec.executeRaw<{ slug: string }>(text, params);
  return rows[0]?.slug ?? null;
}
