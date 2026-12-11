import type {OauthClientInsert,OauthClientPatch,OauthClientPatched,OauthClientPatchGuard} from '../../engine-sql/oauth-clients.ts';
import {OAUTH_CLIENT_PROBE_COLUMNS,type OauthClientProbe,type DeletedOAuthClient} from '../../engine-sql/access-credentials.ts';
import {refusing} from './constraint-errors.ts';
import type {OauthClientGrantPersist} from '../../engine-sql/client-grants.ts';
import type {ReceiptClientGrant} from '../../engine-sql/access-grants.ts';
import {normalizeOauthClientRow,type OauthClientRow} from '../../engine-sql/oauth-clients.ts';
import {storeCall,type StoreMember} from './common.ts';
export const listOauthClients: StoreMember<[], OauthClientRow[]> = async (brain) => {
  const raw = await storeCall({ member: 'listOauthClients' }, () => brain.listOauthClients()) as Record<string, unknown>[];
  return raw.map(normalizeOauthClientRow);
};

export const readOauthClientForUpdate:StoreMember<[clientId:string],OauthClientRow|null>=async(brain,clientId)=>{const row=await storeCall({member:'readOauthClientForUpdate'},()=>brain.readOauthClient(clientId)) as Record<string,unknown>|null;return row?normalizeOauthClientRow(row):null;};

export const softDeleteOauthClient: StoreMember<[clientId: string], void> = async (brain, clientId) => {
  await storeCall({ member: 'softDeleteOauthClient' }, () => brain.softDeleteOauthClient(clientId));
};

export const setOauthClientReadSharedRevision: StoreMember<[clientId: string, revision: number | null], void> = async (brain, clientId, revision) => {
  await storeCall({ member: 'setOauthClientReadSharedRevision' }, () => brain.setOauthClientReadSharedRevision(clientId, revision));
};

export const oauthClientHoldsAuthorization: StoreMember<[clientId: string], boolean> = async (brain, clientId) =>
  (await storeCall({ member: 'oauthClientHoldsAuthorization' }, () => brain.oauthClientHoldsAuthorization(clientId))) === true;

export const readOAuthClientReceiptGrant:StoreMember<[clientId:string,opts?:{lock?:boolean}],ReceiptClientGrant|undefined>=async(brain,clientId)=>{const raw=await storeCall({member:'readOAuthClientReceiptGrant'},()=>brain.readOauthClient(clientId)) as Record<string,unknown>|null;if(!raw)return undefined;const row=normalizeOauthClientRow(raw);return {scope:row.scope as string,deleted_at:row.deleted_at,allowed_operations:row.allowed_operations,source_id:row.source_id,bound_slug_prefixes:row.bound_slug_prefixes};};

export const deleteOauthTokenByHash: StoreMember<[hash: string, clientId: string], void> = async (brain, hash, clientId) => {
  await storeCall({ member: 'deleteOauthTokenByHash' }, () => brain.deleteOauthTokenByHash(hash, clientId));
};

export const deleteOauthClientTokens: StoreMember<[clientId: string], void> = async (brain, clientId) => {
  await storeCall({ member: 'deleteOauthClientTokens' }, () => brain.deleteOauthClientTokens(clientId));
};

export const deleteOauthClientCodes: StoreMember<[clientId: string], void> = async (brain, clientId) => {
  await storeCall({ member: 'deleteOauthClientCodes' }, () => brain.deleteOauthClientCodes(clientId));
};

const asDate = (v: unknown): Date | null => v == null ? null : new Date(String(v));

export const listAccessTokenRows: StoreMember<[], Record<string, unknown>[]> = async brain => {
  const raw = await storeCall({ member: 'listAccessTokenRows' }, () => brain.listAccessTokenRows()) as Record<string, unknown>[];
  return raw.map(r => ({ ...r, created_at: new Date(String(r.created_at)), last_used_at: asDate(r.last_used_at),
    revoked_at: asDate(r.revoked_at), reads_unscoped: asDate(r.reads_unscoped) }));
};

export const persistOauthClientGrant: StoreMember<[grant: OauthClientGrantPersist], boolean> = (brain, grant) => {
  const { budget_usd_per_day, ...rest } = grant;
  return refusing('persistOauthClientGrant', () => brain.persistOauthClientGrant({ ...rest, budget_usd_per_day: budget_usd_per_day === null ? null : Number(budget_usd_per_day) })) as Promise<boolean>;
};

export const readLatestCatalogProvenanceAudit: StoreMember<[clientId: string], unknown | null> = (brain, clientId) =>
  storeCall({ member: 'readLatestCatalogProvenanceAudit' }, () => brain.readLatestCatalogProvenanceAudit(clientId)) as Promise<unknown | null>;

export const oauthClientLive: StoreMember<[clientId: string], boolean> = (brain, clientId) =>
  storeCall({ member: 'oauthClientLive' }, () => brain.oauthClientLive(clientId)) as Promise<boolean>;

export const setOauthClientTokenTtl: StoreMember<[clientId: string, ttlSeconds: number], boolean> = (brain, clientId, ttlSeconds) =>
  refusing('setOauthClientTokenTtl', () => brain.setOauthClientTokenTtl(clientId, ttlSeconds)) as Promise<boolean>;

export const readLiveOauthClients: StoreMember<[], OauthClientRow[]> = async brain => {
  const raw = await storeCall({ member: 'readLiveOauthClients' }, () => brain.readLiveOauthClients()) as Record<string, unknown>[];
  return raw.map(normalizeOauthClientRow);
};

export const readSourceAttestState: StoreMember<[id: string], { archived: boolean; config: unknown } | null> = (brain, id) =>
  storeCall({ member: 'readSourceAttestState', sourceId: id }, () => brain.readSourceGrantState(id)) as Promise<{ archived: boolean; config: unknown } | null>;

export const lockOauthClientName: StoreMember<[lockKey: string], void> = async () => {};

export const insertOauthClient: StoreMember<[row: OauthClientInsert], void> = async (brain, row) => {
  const wire = { ...row, deleted_at: row.deleted_at?.toISOString() ?? null, created_at: row.created_at?.toISOString() ?? null, reads_unscoped: row.reads_unscoped?.toISOString() ?? null };
  await refusing('insertOauthClient', () => brain.insertOauthClient(wire));
};

export const patchOauthClient: StoreMember<[clientId: string, patch: OauthClientPatch, guard?: OauthClientPatchGuard], OauthClientPatched | null> = async (brain, clientId, patch, guard) => {
  const set = (Object.keys(patch) as Array<keyof OauthClientPatch>).filter(k => patch[k] !== undefined);
  const raw = await refusing('patchOauthClient', () => brain.patchOauthClient(clientId, { ...patch, set }, guard ?? {})) as { row: Record<string, unknown>; before: OauthClientPatched['before'] } | null;
  return raw ? { row: normalizeOauthClientRow(raw.row), before: raw.before } : null;
};

export const deleteOAuthClient: StoreMember<[clientId: string], DeletedOAuthClient | null> = (brain, clientId) =>
  refusing('deleteOAuthClient', () => brain.deleteOauthClient(clientId)) as Promise<DeletedOAuthClient | null>;

export const readOauthClientColumns: StoreMember<[probe: OauthClientProbe], string[]> = async (_brain, probe) => [...OAUTH_CLIENT_PROBE_COLUMNS[probe]];

/** The inspection columns the admin clients list reads (harness/client-setup.ts CLIENT_INSPECTION_COLUMNS). */
const ADMIN_CLIENT_COLUMNS = ['client_id', 'client_name', 'redirect_uris', 'grant_types', 'token_endpoint_auth_method', 'client_id_issued_at',
  'client_secret_expires_at', 'created_at', 'deleted_at', 'scope', 'source_id', 'federated_read', 'bound_slug_prefixes', 'allowed_operations',
  'bound_tools', 'bound_source_id', 'bound_brain_id', 'delegated_slug_prefixes', 'delegated_namespace', 'bound_max_concurrent',
  'budget_usd_per_day', 'surface', 'surface_set_by', 'token_ttl', 'grant_profile', 'grant_revision', 'grant_repair_reasons'] as const;

const byteCompare = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/**
 * Every client, deleted ones included, as its inspection columns: newest `created_at` first (the stored ISO text, so
 * microseconds order a tie inside one millisecond), then by byte order of client id.
 */
export const listAdminClientRows: StoreMember<[], Array<Record<string, unknown>>> = async (brain) => {
  const raw = await storeCall({ member: 'listAdminClientRows' }, () => brain.listOauthClients()) as Record<string, unknown>[];
  const sorted = [...raw].sort((a, b) => byteCompare(String(b.created_at), String(a.created_at)) || byteCompare(String(a.client_id), String(b.client_id)));
  return sorted.map(r => {
    const row = normalizeOauthClientRow(r) as unknown as Record<string, unknown>;
    return Object.fromEntries(ADMIN_CLIENT_COLUMNS.map(c => [c, row[c]]));
  });
};
