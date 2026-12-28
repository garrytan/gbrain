export interface AccessSetupExec {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

export const UNBOUND_TOKEN_NAMES_SQL = 'SELECT DISTINCT name COLLATE "C" AS name FROM access_tokens WHERE revoked_at IS NULL AND member_id IS NULL ORDER BY name';

export async function listUnboundTokenNames(exec: AccessSetupExec): Promise<string[]> {
  return (await exec.executeRaw<{ name: string }>(UNBOUND_TOKEN_NAMES_SQL)).map(r => r.name);
}

export interface PeopleFolderCount { source_id: string; folder: string; pages: number }

export const UNARCHIVED_SOURCE_IDS_SQL = 'SELECT id FROM sources WHERE id = ANY($1::text[]) AND archived IS NOT TRUE';

export const PEOPLE_FOLDER_PAGES_SQL = `SELECT source_id, split_part(slug, '/', 2) AS folder, count(*)::int AS pages FROM pages
      WHERE deleted_at IS NULL AND slug LIKE 'people/%/%' GROUP BY 1, 2 ORDER BY source_id COLLATE "C", split_part(slug, '/', 2) COLLATE "C"`;

export async function filterUnarchivedSourceIds(exec: AccessSetupExec, ids: readonly string[]): Promise<string[]> {
  return (await exec.executeRaw<{ id: string }>(UNARCHIVED_SOURCE_IDS_SQL, [ids])).map(r => r.id);
}

export async function countPeopleFolderPages(exec: AccessSetupExec): Promise<PeopleFolderCount[]> {
  return (await exec.executeRaw<{ source_id: string; folder: string; pages: number | string }>(PEOPLE_FOLDER_PAGES_SQL))
    .map(r => ({ source_id: r.source_id, folder: r.folder, pages: Number(r.pages) }));
}
