/**
 * The per-source sync anchor statements (src/core/sync-anchor.ts): the anchor read (`readSyncAnchor`), the directory
 * read both anchor guards make (`ownsSourceSyncAnchor`, `sourceCommitAnchorAllowed`) and the directory anchor write
 * (`writeSyncAnchor` 'repo_path'): SQL once for both engines. The statements are the ones the callers sent through
 * `executeRaw` before they became members, byte for byte (test/sync-anchor-sql-pin.test.ts). They run on the engine
 * they are called on, so a write inside a company-brain sync stays on its transaction.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** Which sync anchor of a source: its directory (`local_path`) or the commit its last sync reached (`last_commit`). */
export type SourceSyncAnchor = 'repo_path' | 'last_commit';

export const SOURCE_ANCHOR_PATH_SQL = `SELECT local_path AS value FROM sources WHERE id = $1`;
export const SOURCE_ANCHOR_COMMIT_SQL = `SELECT last_commit AS value FROM sources WHERE id = $1`;
export const SOURCE_ANCHOR_DIR_SQL = `SELECT local_path FROM sources WHERE id = $1`;
export const SET_SOURCE_ANCHOR_PATH_SQL = `UPDATE sources SET local_path = $1 WHERE id = $2`;

/** The source's directory or last synced commit, archived or not; null when unset or there is no such source. */
export async function readSourceSyncAnchor(exec: Raw, sourceId: string, which: SourceSyncAnchor): Promise<string | null> {
  const rows = await exec.executeRaw<{ value: string | null }>(which === 'repo_path' ? SOURCE_ANCHOR_PATH_SQL : SOURCE_ANCHOR_COMMIT_SQL, [sourceId]);
  return rows[0]?.value ?? null;
}

/** The directory an anchor guard judges against: the source's `local_path` as stored ('' stays ''), null when unset or unknown. */
export async function readSourceAnchorPath(exec: Raw, sourceId: string): Promise<string | null> {
  const rows = await exec.executeRaw<{ local_path: string | null }>(SOURCE_ANCHOR_DIR_SQL, [sourceId]);
  return rows[0]?.local_path ?? null;
}

/** Points the source's directory anchor at `localPath`; an unknown source changes nothing. */
export async function setSourceAnchorPath(exec: Raw, sourceId: string, localPath: string): Promise<void> {
  await exec.executeRaw(SET_SOURCE_ANCHOR_PATH_SQL, [localPath, sourceId]);
}
