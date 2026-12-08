import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
const OAUTH_REVOCATION_SQL={soft_delete_client:'UPDATE oauth_clients SET deleted_at = now() WHERE client_id = $1',read_shared:'UPDATE oauth_clients SET read_shared_revision = $2 WHERE client_id = $1'};
export async function softDeleteOauthClient(tx: Raw, clientId: string): Promise<void> {
  await tx.executeRaw(OAUTH_REVOCATION_SQL.soft_delete_client, [clientId]);
}

export async function setOauthClientReadSharedRevision(tx: Raw, clientId: string, revision: number | null): Promise<void> {
  await tx.executeRaw(OAUTH_REVOCATION_SQL.read_shared, [clientId, revision]);
}
