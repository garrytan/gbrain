import type { RawQuery } from './executor.ts';

/**
 * Returns the slug of another live atom page in `sourceId` that already owns `atomId`,
 * or `null` when `atomId` is unused (ignoring soft-deleted tombstones and `currentSlug`).
 */
export async function findLiveAtomIdConflict(
  exec: RawQuery,
  sourceId: string,
  atomId: string,
  currentSlug: string,
): Promise<string | null> {
  const rows = await exec.executeRaw<{ slug: string }>(
    `SELECT slug
     FROM pages
     WHERE source_id = $1
       AND type = 'atom'
       AND deleted_at IS NULL
       AND slug <> $3
       AND COALESCE(NULLIF(frontmatter->>'atom_id', ''), NULLIF(frontmatter->>'id', '')) = $2
     LIMIT 1`,
    [sourceId, atomId, currentSlug],
  );
  return rows[0]?.slug ?? null;
}
