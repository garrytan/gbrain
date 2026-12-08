export interface AccessPolicyExec {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

export const ACCESS_STORE_SQL = `SELECT config->>'access_store' AS store FROM sources WHERE id = $1`;

export async function readAccessStoreConfig(exec: AccessPolicyExec, sourceId: string): Promise<{ store: string | null } | null> {
  const [row] = await exec.executeRaw<{ store: string | null }>(ACCESS_STORE_SQL, [sourceId]);
  return row ? { store: row.store ?? null } : null;
}

export const PREFIX_SLUGS_SQL = 'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND starts_with(slug, $2) ORDER BY slug COLLATE "C"';

export const PREFIXES_SLUGS_SQL = 'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS pfx WHERE starts_with(slug, pfx)) ORDER BY slug COLLATE "C"';

export async function listAccessPrefixSlugs(exec: AccessPolicyExec, sourceId: string, prefixes: string | readonly string[]): Promise<string[]> {
  const rows = typeof prefixes === 'string'
    ? await exec.executeRaw<{ slug: string }>(PREFIX_SLUGS_SQL, [sourceId, prefixes])
    : await exec.executeRaw<{ slug: string }>(PREFIXES_SLUGS_SQL, [sourceId, [...prefixes]]);
  return rows.map(r => r.slug);
}
