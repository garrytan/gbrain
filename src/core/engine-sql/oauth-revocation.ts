import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
const OAUTH_REVOCATION_SQL={token_by_hash:'DELETE FROM oauth_tokens WHERE token_hash = $1 AND client_id = $2',client_tokens:'DELETE FROM oauth_tokens WHERE client_id = $1',client_codes:'DELETE FROM oauth_codes WHERE client_id = $1',soft_delete_client:'UPDATE oauth_clients SET deleted_at = now() WHERE client_id = $1',read_shared:'UPDATE oauth_clients SET read_shared_revision = $2 WHERE client_id = $1'};
export async function softDeleteOauthClient(tx: Raw, clientId: string): Promise<void> {
  await tx.executeRaw(OAUTH_REVOCATION_SQL.soft_delete_client, [clientId]);
}

export async function setOauthClientReadSharedRevision(tx: Raw, clientId: string, revision: number | null): Promise<void> {
  await tx.executeRaw(OAUTH_REVOCATION_SQL.read_shared, [clientId, revision]);
}

export async function deleteOauthTokenByHash(tx: Raw, hash: string, clientId: string): Promise<void> {
  await tx.executeRaw(OAUTH_REVOCATION_SQL.token_by_hash, [hash, clientId]);
}

export async function deleteOauthClientCodes(tx: Raw, clientId: string): Promise<void> {
  await tx.executeRaw(OAUTH_REVOCATION_SQL.client_codes, [clientId]);
}

export async function deleteOauthClientTokens(tx: Raw, clientId: string): Promise<void> {
  await tx.executeRaw(OAUTH_REVOCATION_SQL.client_tokens, [clientId]);
}
