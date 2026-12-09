import { type SqlExecutor } from './executor.ts';

/**
 * Advances the source's sync anchor: stamps last_commit and last_sync_at (the database clock), and newest_content_at
 * too when `newestContentAt` is given (null clears it; undefined keeps it). An unknown source changes nothing.
 */
export async function advanceSourceCommit(exec: SqlExecutor, sourceId: string, commit: string, newestContentAt?: string | null): Promise<void> {
    if (newestContentAt !== undefined) {
        await exec.executeRaw(`UPDATE sources SET last_commit = $1, last_sync_at = now(), newest_content_at = $3 WHERE id = $2`, [commit, sourceId, newestContentAt]);
    }
    else {
        await exec.executeRaw(`UPDATE sources SET last_commit = $1, last_sync_at = now() WHERE id = $2`, [commit, sourceId]);
    }
}

/** Changes only the display name; unknown source IDs leave all sources unchanged. */
export async function renameSource(exec: SqlExecutor, sourceId: string, name: string): Promise<boolean> {
  const rows = await exec.executeRaw('UPDATE sources SET name = $1 WHERE id = $2 RETURNING id', [name, sourceId]);
  return rows.length > 0;
}
