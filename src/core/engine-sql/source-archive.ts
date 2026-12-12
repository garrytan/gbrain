import type { RawQuery, SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { SOURCE_CONFIG_OBJECT_SQL } from '../source-config-sql.ts';
import { isMissingSchemaObject } from '../utils.ts';
import {renderFragment,sqlFragment,trustedSql} from './fragment.ts';
export interface ArchivedSourceRow { id: string; name: string; archived_at: Date | string; archive_expires_at: Date | string }

export interface ArchivedSourceListRow {
  id: string; name: string; archived_at: Date | string | null; archive_expires_at: Date | string | null; page_count: number;
}

export async function archiveSource(exec: SqlExecutor, sourceId: string, ttlHours: number): Promise<ArchivedSourceRow | null> {
  const { text, params } = renderFragment(sqlFragment`UPDATE sources
     SET archived = true,
         archived_at = now(),
         archive_expires_at = now() + (${String(Math.trunc(ttlHours))}::text || ' hours')::interval,
         config = ${trustedSql(SOURCE_CONFIG_OBJECT_SQL)} || '{"federated": false}'::jsonb
     WHERE id = ${sourceId} AND archived = false
     RETURNING id, name, archived_at, archive_expires_at`);
  const rows = await exec.executeRaw<ArchivedSourceRow>(text, params);
  return rows[0] ?? null;
}

export async function readSourceRowForShare(exec: RawQuery, sourceId: string): Promise<{ id: string; archived?: boolean } | null> {
  await exec.executeRaw('SAVEPOINT gbrain_read_source_share');
  try {
    const rows = await exec.executeRaw<{ id: string; archived?: boolean }>(
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at, archived FROM sources WHERE id = $1 FOR SHARE',
      [sourceId],
    );
    await exec.executeRaw('RELEASE SAVEPOINT gbrain_read_source_share');
    return rows[0] ?? null;
  } catch (error) {
    await exec.executeRaw('ROLLBACK TO SAVEPOINT gbrain_read_source_share');
    await exec.executeRaw('RELEASE SAVEPOINT gbrain_read_source_share');
    if (!isMissingSchemaObject(error, 'column', 'archived')) throw error;
    const rows = await exec.executeRaw<{ id: string }>('SELECT id FROM sources WHERE id = $1 FOR SHARE', [sourceId]);
    return rows[0] ? { id: rows[0].id, archived: false } : null;
  }
}

export async function listArchivedSourceRows(exec: LegacyUnscopedRead): Promise<ArchivedSourceListRow[]> {
  return exec.executeRaw<ArchivedSourceListRow>(
    `SELECT
        s.id, s.name, s.archived_at, s.archive_expires_at,
        COALESCE((SELECT COUNT(*)::int FROM pages p WHERE p.source_id = s.id), 0) AS page_count
     FROM sources s
     WHERE s.archived = true
     ORDER BY s.archived_at DESC, s.id COLLATE "C" DESC`,
  );
}
