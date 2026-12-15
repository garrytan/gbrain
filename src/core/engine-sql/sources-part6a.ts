import { type SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';

/** The chunker version the source's last full sync stamped, or null. Unscoped on master. */
export async function readSourceChunkerVersion(exec: LegacyUnscopedRead, sourceId: string): Promise<string | null> {
    const [row] = await exec.executeRaw<{
        chunker_version: string | null;
    }>('SELECT chunker_version FROM sources WHERE id = $1', [sourceId]);
    return row?.chunker_version ?? null;
}

/** Stamps the chunker version a full sync of the source used; an unknown source changes nothing. */
export async function setSourceChunkerVersion(exec: SqlExecutor, sourceId: string, version: string): Promise<void> {
    await exec.executeRaw('UPDATE sources SET chunker_version = $1 WHERE id = $2', [version, sourceId]);
}

/** What sync observed of the checkout's Git upstream (`observeUpstream` in sync-upstream.ts). */
export interface SourceUpstreamObservation {
    checkedAt: string;
    commit: string;
    behind: number | null;
}

/** The statement `recordUpstreamObservation` (src/core/sync-upstream.ts) sends, verbatim. */
export const SOURCE_UPSTREAM_OBSERVATION_SQL = `UPDATE sources SET upstream_checked_at = CASE WHEN upstream_commit = $3 AND upstream_checked_at > $2::timestamptz THEN upstream_checked_at ELSE $2::timestamptz END,
        upstream_commit=$3,upstream_behind=$4 WHERE id=$1`;

/**
 * The sync's upstream observation: sets `upstream_checked_at` (an ISO time), `upstream_commit` and `upstream_behind`
 * (null when the synced commit is unknown). A check time never moves back for the same upstream commit (#9933): a failed
 * fetch empties FETCH_HEAD and the reflog can be older than the no-change fetch already recorded. An unknown source
 * changes nothing.
 */
export async function writeSourceUpstreamObservation(exec: SqlExecutor, sourceId: string, observed: SourceUpstreamObservation): Promise<void> {
    await exec.executeRaw(SOURCE_UPSTREAM_OBSERVATION_SQL, [sourceId, observed.checkedAt, observed.commit, observed.behind]);
}

/** The only source's id, or null when the brain has none or more than one (corpus-source.ts, sweep, doctor memory_writeback). Unscoped on master. */
export async function readSoleSourceId(exec: LegacyUnscopedRead): Promise<string | null> {
    // The order never reaches output: an id is returned only when exactly one row exists, so no order changes the result.
    const rows = await exec.executeRaw<{
        id: string;
    }>('SELECT id FROM sources ORDER BY id LIMIT 2');
    return rows.length === 1 ? rows[0]!.id : null;
}

/**
 * Locks every source row (`FOR UPDATE`, or `FOR SHARE`) until the caller's transaction ends (persistence deactivation,
 * pre-activation release, skill activation).
 */
export async function lockAllSourceRows(exec: SqlExecutor, mode: 'update' | 'share'): Promise<void> {
    // Plain ORDER BY id on purpose, not COLLATE "C": the same lock order as topology-locks.ts and core-guard.ts, so no deadlock.
    await exec.executeRaw(mode === 'update' ? 'SELECT id FROM sources ORDER BY id FOR UPDATE' : 'SELECT id FROM sources ORDER BY id FOR SHARE');
}

/**
 * Ids of live sources whose last sync is more than seven days old by the database clock (`now()`), by id: the
 * advisor's stale-sync read. Unscoped on master. Throws on a schema without `last_sync_at` or `archived`.
 */
export async function listStaleSyncSourceIds(exec: LegacyUnscopedRead): Promise<string[]> {
    const rows = await exec.executeRaw<{
        id: string;
    }>(`SELECT id FROM sources WHERE last_sync_at IS NOT NULL AND last_sync_at < now() - interval '7 days' AND NOT archived ORDER BY id COLLATE "C"`);
    return rows.map(r => r.id);
}
