export interface AccessPolicyExec {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

export const ACCESS_STORE_SQL = `SELECT config->>'access_store' AS store FROM sources WHERE id = $1`;

export async function readAccessStoreConfig(exec: AccessPolicyExec, sourceId: string): Promise<{ store: string | null } | null> {
  const [row] = await exec.executeRaw<{ store: string | null }>(ACCESS_STORE_SQL, [sourceId]);
  return row ? { store: row.store ?? null } : null;
}
