import {executeRawJsonb} from '../sql-query.ts';
import {pgArray} from '../grants/encoding.ts';
/**
 * Credentials over `access_tokens` and `oauth_clients`: the token list, the revokes, the client delete, the active-token
 * grant reads, the liveness checks the wake drain runs, the client column probes, the scoped-client insert, its
 * lifetime write and the lifetime-clamp audit read. SQL once for both engines. Each text is its caller's statement byte
 * for byte (auth.ts and token-mint.ts, grants/service.ts insertClientGrant, oauth-provider.ts
 * registerClientManual, wakeshift/drain.ts principalLive); a template statement became the positional text the
 * scalar-only SqlQuery sent. The Rust store keeps access tokens and OAuth clients (rust/docs/store/access-tokens.md,
 * oauth-clients.md) but no grant audit, so it reads no lifetime clamp and writes no register audit row. The
 * scope-source read (access/attest-sources.ts markedScopeSources) reads `sources` for the grant checks. The bearer
 * reads (BEARER_SQL) authenticate a request's token. No member returns a token hash, except the bearer read's
 * `SELECT *` row on PGLite and Postgres, which holds the hash the caller passed.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** The other credential statements, each its caller's text byte for byte. */
export const CREDENTIAL_SQL = {
  token_list: `
      SELECT * FROM access_tokens
      ORDER BY created_at DESC
    `,
  token_private_pages: 'SELECT private_pages FROM access_tokens WHERE id = $1::uuid AND revoked_at IS NULL',
  token_permissions: 'SELECT permissions FROM access_tokens WHERE id = $1::uuid AND revoked_at IS NULL',
  token_live: 'SELECT 1 FROM access_tokens WHERE id::text = $1 AND revoked_at IS NULL',
  client_live: 'SELECT 1 FROM oauth_clients WHERE client_id = $1 AND deleted_at IS NULL',
  client_columns_preflight: `
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'oauth_clients'
      AND table_schema = current_schema()
      AND column_name IN ('token_ttl', 'surface', 'federated_read', 'source_id', 'deleted_at')
  `,
  client_columns_grant: `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'oauth_clients'
        AND column_name IN ('grant_revision', 'allowed_operations', 'delegated_slug_prefixes', 'delegated_namespace', 'grant_profile', 'grant_repair_reasons', 'surface', 'surface_set_by', 'token_ttl', 'source_id', 'federated_read', 'bound_slug_prefixes', 'bound_tools', 'bound_source_id', 'bound_brain_id', 'bound_max_concurrent', 'budget_usd_per_day')`,
  client_token_ttl: `
        UPDATE oauth_clients SET token_ttl = $1
        WHERE client_id = $2
        RETURNING client_id
      `,
  client_grant_insert: `
    WITH created AS (
      INSERT INTO oauth_clients (client_id, client_name, client_secret_hash, redirect_uris, grant_types,
        token_endpoint_auth_method, client_id_issued_at, scope, source_id, federated_read,
        bound_slug_prefixes, allowed_operations, bound_tools, bound_source_id, bound_brain_id,
        delegated_slug_prefixes, delegated_namespace, bound_max_concurrent, budget_usd_per_day,
        surface, surface_set_by, token_ttl, grant_profile, grant_revision, grant_repair_reasons)
      VALUES ($1, $2, $3,
        ARRAY(SELECT jsonb_array_elements_text($4::text::jsonb)),
        ARRAY(SELECT jsonb_array_elements_text($5::text::jsonb)),
        $6, $7, $8, $9,
        ARRAY(SELECT jsonb_array_elements_text($10::text::jsonb)),
        CASE WHEN $11 THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text($12::text::jsonb)) END,
        CASE WHEN $13 THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text($14::text::jsonb)) END,
        CASE WHEN $15 THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text($16::text::jsonb)) END,
        $17, $18,
        CASE WHEN $19 THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text($20::text::jsonb)) END,
        $21, $22, $23, $24, $25,
        $26, $27, $28,
        ARRAY(SELECT jsonb_array_elements_text($29::text::jsonb)))
      RETURNING client_id
    ) INSERT INTO oauth_grant_audit (client_id, actor, action, revision, before_grant, after_grant)
      SELECT client_id, $30, 'register', $31, NULL, $32::text::jsonb FROM created
  `,
  clamped_clients: `SELECT DISTINCT client_id FROM oauth_grant_audit WHERE actor = 'migration' AND action IN ('clamp_token_ttl', 'shorten_access_tokens')`,
  // The order never reaches output: it fixes the lock order, plain id like lockAllSourceRows, so every locker of these rows takes them the same way.
  scope_sources_update: 'SELECT id, config FROM sources WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb)) ORDER BY id FOR UPDATE',
  // The order never reaches output: it fixes the lock order (plain id, as in scope_sources_update), not a listing.
  scope_sources_share: 'SELECT id, config FROM sources WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb)) ORDER BY id FOR SHARE',
  scope_sources: 'SELECT id, config FROM sources WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb))',
} as const;

/**
 * One listed access token, without its hash. `private_pages` and `private_facts` are the stored text (undefined on a
 * brain that predates the column); `member_id` is null for a token bound to no member.
 */
export type AccessTokenListRow = {
  id: string;
  name: string;
  scopes: unknown;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
  private_pages?: unknown;
  private_facts?: unknown;
  member_id: string | null;
  /** GST-2898: the write source grant and read-shared switch, present when the column exists (`gbrain auth list` shows a switched key). */
  source_grant?: unknown;
  source_id?: unknown;
  federated_read?: unknown;
  grant_revision?: unknown;
  read_shared_revision?: unknown;
};

const dateOrNull = (v: unknown): Date | null => (v == null ? null : v instanceof Date ? v : new Date(String(v)));

/** Normalize one access_tokens row (Postgres, PGLite or the store) to the listed shape. The hash never crosses. */
export function normalizeAccessTokenListRow(r: Record<string, unknown>): AccessTokenListRow {
  return {
    id: String(r.id), name: String(r.name), scopes: r.scopes, created_at: dateOrNull(r.created_at) as Date,
    last_used_at: dateOrNull(r.last_used_at), revoked_at: dateOrNull(r.revoked_at),
    ...('private_pages' in r ? { private_pages: r.private_pages } : {}),
    ...('private_facts' in r ? { private_facts: r.private_facts } : {}),
    ...Object.fromEntries(['source_grant', 'source_id', 'federated_read', 'grant_revision', 'read_shared_revision'].filter(key => key in r).map(key => [key, r[key]])),
    member_id: r.member_id == null ? null : String(r.member_id),
  };
}

/** Every access token, newest first (`SELECT *` reads every schema generation). */
export async function listAccessTokens(tx: Raw): Promise<AccessTokenListRow[]> {
  const rows = await tx.executeRaw<Record<string, unknown>>(CREDENTIAL_SQL.token_list);
  return rows.map(normalizeAccessTokenListRow);
}

/** How `readScopeSourceConfigs` locks the rows it reads: FOR SHARE, FOR UPDATE, or no lock. */
export type ScopeSourceLock = 'share' | 'update';

/**
 * The id and config of each source among `ids` (a JSON list of distinct ids), for the scope-source check
 * (access/attest-sources.ts markedScopeSources). A lock takes the rows in id order inside the caller's transaction.
 */
export function readScopeSourceConfigs(tx: Raw, ids: readonly string[], lock?: ScopeSourceLock): Promise<{ id: string; config: unknown }[]> {
  const text = lock === 'update' ? CREDENTIAL_SQL.scope_sources_update : lock === 'share' ? CREDENTIAL_SQL.scope_sources_share : CREDENTIAL_SQL.scope_sources;
  return tx.executeRaw<{ id: string; config: unknown }>(text, [JSON.stringify([...new Set(ids)])]);
}

const OAUTH_TOKEN_COUNT_SQL = {
  between: "SELECT count(*)::int as count FROM oauth_tokens WHERE token_type = 'access' AND expires_at BETWEEN $1 AND $2",
  after: "SELECT count(*)::int as count FROM oauth_tokens WHERE token_type = 'access' AND expires_at > $1",
} as const;

export async function countOauthAccessTokens(tx: Raw, from: number, to: number | null): Promise<number> {
  const rows = await tx.executeRaw<{ count: number | string }>(to === null ? OAUTH_TOKEN_COUNT_SQL.after : OAUTH_TOKEN_COUNT_SQL.between, to === null ? [from] : [from, to]);
  return Number(rows[0]?.count ?? 0);
}

export function oauthPgArray(values: readonly string[]): string {
  return `{${values.map(s => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}

export const OAUTH_CODE_SQL = {
  insert: `
          INSERT INTO oauth_codes (code_hash, client_id, scopes, code_challenge,
            code_challenge_method, redirect_uri, state, resource, expires_at)
          VALUES ($1, $2, $3,
            $4, $5, $6,
            $7, $8, $9)
        `,
  for_update: 'SELECT * FROM oauth_codes WHERE code_hash = $1 AND client_id = $2 FOR UPDATE',
  delete: 'DELETE FROM oauth_codes WHERE code_hash = $1 AND client_id = $2',
  challenge: `
      SELECT code_challenge FROM oauth_codes
      JOIN oauth_clients ON oauth_clients.client_id = oauth_codes.client_id
      WHERE (to_jsonb(oauth_clients)->>'deleted_at') IS NULL
        AND code_hash = $1
        AND oauth_codes.client_id = $2
        AND oauth_codes.expires_at > $3
    `,
} as const;

export interface OauthCodeInsert {
  code_hash: string;
  client_id: string;
  scopes: readonly string[];
  code_challenge: string;
  code_challenge_method: 'S256';
  redirect_uri: string;
  state: string | null;
  resource: string | null;
  expires_at: number;
}

export interface OauthCodeRow {
  code_hash: string;
  client_id: string;
  scopes: string[] | null;
  code_challenge: string;
  code_challenge_method: string;
  redirect_uri: string;
  state: string | null;
  resource: string | null;
  expires_at: number;
  created_at: Date;
}

export function normalizeOauthCodeRow(raw: Record<string, unknown>): OauthCodeRow {
  const row = { ...raw };
  if (row.created_at != null && !(row.created_at instanceof Date)) row.created_at = new Date(String(row.created_at));
  if (row.expires_at != null) row.expires_at = Number(row.expires_at);
  return row as unknown as OauthCodeRow;
}

export async function insertOauthCode(tx: Raw, row: OauthCodeInsert): Promise<void> {
  await tx.executeRaw(OAUTH_CODE_SQL.insert, [row.code_hash, row.client_id, oauthPgArray(row.scopes), row.code_challenge,
    row.code_challenge_method, row.redirect_uri, row.state, row.resource, row.expires_at]);
}

export async function readOauthCodeForUpdate(tx: Raw, codeHash: string, clientId: string): Promise<OauthCodeRow | null> {
  const [row] = await tx.executeRaw<Record<string, unknown>>(OAUTH_CODE_SQL.for_update, [codeHash, clientId]);
  return row ? normalizeOauthCodeRow(row) : null;
}

export async function deleteOauthCode(tx: Raw, codeHash: string, clientId: string): Promise<void> {
  await tx.executeRaw(OAUTH_CODE_SQL.delete, [codeHash, clientId]);
}

export const OAUTH_REFRESH_SQL = {
  for_update: "SELECT * FROM oauth_tokens WHERE token_hash = $1 AND token_type = 'refresh' AND client_id = $2 FOR UPDATE",
  delete: "DELETE FROM oauth_tokens WHERE token_hash = $1 AND token_type = 'refresh' AND client_id = $2",
} as const;

export interface OauthTokenRow {
  token_hash: string;
  token_type: string;
  client_id: string;
  scopes: string[] | null;
  expires_at: number | null;
  resource: string | null;
  created_at: Date;
  grant_type?: string | null;
  /** v338: the sign-in family; absent on a schema without it. */
  family_id?: string | null;
}

export function normalizeOauthTokenRow(raw: Record<string, unknown>): OauthTokenRow {
  const row = { ...raw };
  if (row.created_at != null && !(row.created_at instanceof Date)) row.created_at = new Date(String(row.created_at));
  if (row.expires_at != null) row.expires_at = Number(row.expires_at);
  return row as unknown as OauthTokenRow;
}

export async function readOauthRefreshTokenForUpdate(tx: Raw, tokenHash: string, clientId: string): Promise<OauthTokenRow | null> {
  const [row] = await tx.executeRaw<Record<string, unknown>>(OAUTH_REFRESH_SQL.for_update, [tokenHash, clientId]);
  return row ? normalizeOauthTokenRow(row) : null;
}

export async function deleteOauthRefreshToken(tx: Raw, tokenHash: string, clientId: string): Promise<void> {
  await tx.executeRaw(OAUTH_REFRESH_SQL.delete, [tokenHash, clientId]);
}

export const OAUTH_TOKEN_SQL = {
  insert_grant: `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at, resource, created_at, grant_type)
          VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7), $8)`,
  insert_plain: `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at, resource, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7))`,
  // v338: a token of a refresh family (OAuthGrants.issue, #9364) carries the family id the replay of a rotated token revokes by.
  insert_family: `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at, resource, created_at, grant_type, family_id)
          VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7), $8, $9)`,
} as const;

export interface OauthTokenInsert {
  token_hash: string;
  token_type: 'access' | 'refresh';
  client_id: string;
  scopes: readonly string[];
  /** Epoch seconds. */
  expires_at: number;
  resource: string | null;
  /** Epoch seconds (the issue time, `to_timestamp`). */
  created_at: number;
  grant_type?: 'authorization_code' | 'refresh_token' | 'client_credentials';
  /** The sign-in family (v338 `oauth_tokens.family_id`); set only with `grant_type`, and only on a brain with raw SQL (the Rust store keeps no families). */
  family_id?: string;
}

export async function insertOauthToken(tx: Raw, row: OauthTokenInsert): Promise<void> {
  const common = [row.token_hash, row.token_type, row.client_id, oauthPgArray(row.scopes), row.expires_at, row.resource, row.created_at];
  if (row.family_id !== undefined) await tx.executeRaw(OAUTH_TOKEN_SQL.insert_family, [...common, row.grant_type ?? null, row.family_id]);
  else if (row.grant_type === undefined) await tx.executeRaw(OAUTH_TOKEN_SQL.insert_plain, common);
  else await tx.executeRaw(OAUTH_TOKEN_SQL.insert_grant, [...common, row.grant_type]);
}

export async function issueOauthTokens(tx: Raw, rows: readonly OauthTokenInsert[]): Promise<void> {
  for (const row of rows) await insertOauthToken(tx, row);
}

export async function oauthClientLive(tx: Raw, clientId: string): Promise<boolean> {
  return (await tx.executeRaw(CREDENTIAL_SQL.client_live, [clientId])).length > 0;
}

export async function setOauthClientTokenTtl(tx: Raw, clientId: string, ttlSeconds: number): Promise<boolean> {
  return (await tx.executeRaw(CREDENTIAL_SQL.client_token_ttl, [ttlSeconds, clientId])).length > 0;
}

export async function readTokenLifetimeClampedClients(tx: Raw): Promise<string[]> {
  const rows = await tx.executeRaw<{ client_id: string }>(CREDENTIAL_SQL.clamped_clients);
  return rows.map(r => r.client_id);
}

export type ActiveTokenGrantField = 'private_pages' | 'permissions';

export async function readActiveAccessTokenGrant(tx: Raw, id: string, field: ActiveTokenGrantField): Promise<{ value: unknown } | null> {
  const [row] = await tx.executeRaw<Record<string, unknown>>(field === 'private_pages' ? CREDENTIAL_SQL.token_private_pages : CREDENTIAL_SQL.token_permissions, [id]);
  return row ? { value: row[field] } : null;
}

export async function accessTokenLive(tx: Raw, id: string): Promise<boolean> {
  return (await tx.executeRaw(CREDENTIAL_SQL.token_live, [id])).length > 0;
}

export async function setAccessTokenReadSharedRevision(tx: Raw, id: string, revision: number | null): Promise<void> {
  await tx.executeRaw('UPDATE access_tokens SET read_shared_revision = $2 WHERE id = $1::uuid', [id, revision]);
}

export const ACTIVE_TOKEN_LOCK_SQL = {
  by_id: 'SELECT * FROM access_tokens WHERE id = $1::uuid AND revoked_at IS NULL FOR UPDATE',
  by_name: 'SELECT * FROM access_tokens WHERE name = $1 AND revoked_at IS NULL FOR UPDATE',
} as const;

export type ActiveTokenTarget = { id: string } | { name: string };

export function lockActiveAccessTokens(tx: Raw, target: ActiveTokenTarget): Promise<Record<string, unknown>[]> {
  return 'id' in target
    ? tx.executeRaw<Record<string, unknown>>(ACTIVE_TOKEN_LOCK_SQL.by_id, [target.id])
    : tx.executeRaw<Record<string, unknown>>(ACTIVE_TOKEN_LOCK_SQL.by_name, [target.name]);
}

export async function touchAccessTokenLastUsed(tx: Raw, id: string, unified: boolean): Promise<void> {
  await tx.executeRaw(unified ? TOKEN_TOUCH_SQL.touch_unified : TOKEN_TOUCH_SQL.touch_legacy, [id]);
}

export function lockLegacyAccessTokens(tx: Raw): Promise<Record<string, unknown>[]> {
  return tx.executeRaw<Record<string, unknown>>('SELECT * FROM access_tokens WHERE revoked_at IS NULL AND source_grant IS NULL ORDER BY created_at, id FOR UPDATE');
}

const TOKEN_TOUCH_SQL = {
  touch_unified: `UPDATE access_tokens SET last_used_at = now()
        WHERE id IN (SELECT id FROM access_tokens WHERE id = $1::uuid AND source_grant IS NOT NULL
          AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds') FOR UPDATE SKIP LOCKED)`,
  touch_legacy: `UPDATE access_tokens SET last_used_at = now()
        WHERE id IN (SELECT id FROM access_tokens WHERE id = $1::uuid
          AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds') FOR UPDATE SKIP LOCKED)`,
} as const;

export const LEGACY_TOKEN_CONVERT_SQL = `
      UPDATE access_tokens SET source_grant = $1, source_id = $2, federated_read = $3::text[],
        allowed_operations = $4::text[], takes_holders = $5::text[], grant_revision = grant_revision + 1,
        last_used_at = now()
      WHERE id IN (SELECT id FROM access_tokens WHERE id = $6::uuid AND source_grant IS NULL FOR UPDATE SKIP LOCKED)
      RETURNING *
    `;

export interface LegacyTokenGrantColumns {
  source_grant: string;
  source_id: string | null;
  federated_read: string[] | null;
  allowed_operations: string[] | null;
  takes_holders: string[] | null;
}

export async function convertLegacyAccessTokenGrant(tx: Raw, id: string, columns: LegacyTokenGrantColumns): Promise<Record<string, unknown> | null> {
  const lit = (v: string[] | null) => (v === null ? null : pgArray(v));
  const [row] = await tx.executeRaw<Record<string, unknown>>(LEGACY_TOKEN_CONVERT_SQL,
    [columns.source_grant, columns.source_id, lit(columns.federated_read), lit(columns.allowed_operations), lit(columns.takes_holders), id]);
  return row ?? null;
}

export const TOKEN_GRANT_WRITE_SQL = {
  grant: `UPDATE access_tokens SET source_grant = $2, source_id = $3, federated_read = $4::text[], allowed_operations = $5::text[],
       takes_holders = $6::text[], scopes = COALESCE($7::text[], scopes), grant_revision = grant_revision + 1, permissions = $8::jsonb
     WHERE id = $1::uuid RETURNING grant_revision`,
  private_pages: 'UPDATE access_tokens SET private_pages = $2 WHERE id = $1::uuid',
  private_facts: 'UPDATE access_tokens SET private_facts = $2 WHERE id = $1::uuid',
  read_shared: 'UPDATE access_tokens SET read_shared_revision = $2 WHERE id = $1::uuid',
  lock_legacy: 'SELECT * FROM access_tokens WHERE revoked_at IS NULL AND source_grant IS NULL ORDER BY created_at, id FOR UPDATE',
} as const;

export interface AccessTokenGrantWrite {
  columns: LegacyTokenGrantColumns;
  scopes: string[] | null;
  permissions: Record<string, unknown>;
}

export type AccessTokenPrivateAxis = 'private_pages' | 'private_facts';

export async function writeAccessTokenGrant(tx: Raw, id: string, write: AccessTokenGrantWrite): Promise<number | null> {
  const lit = (v: string[] | null) => (v === null ? null : pgArray(v));
  const c = write.columns;
  const [row] = await executeRawJsonb<{ grant_revision: number }>(tx, TOKEN_GRANT_WRITE_SQL.grant,
    [id, c.source_grant, c.source_id, lit(c.federated_read), lit(c.allowed_operations), lit(c.takes_holders), write.scopes === null ? null : pgArray(write.scopes)],
    [write.permissions]);
  return row ? Number(row.grant_revision) : null;
}

export async function writeAccessTokenPrivateGrant(tx: Raw, id: string, axis: AccessTokenPrivateAxis, value: string): Promise<void> {
  await tx.executeRaw(axis === 'private_pages' ? TOKEN_GRANT_WRITE_SQL.private_pages : TOKEN_GRANT_WRITE_SQL.private_facts, [id, value]);
}

export interface DeletedOAuthClient { client_id: string; client_name: string }

export async function deleteOAuthClient(tx: Raw, clientId: string): Promise<DeletedOAuthClient | null> {
  const [row] = await tx.executeRaw<DeletedOAuthClient>(`DELETE FROM oauth_clients WHERE client_id=$1 RETURNING client_id,client_name`, [clientId]);
  return row ? { client_id: String(row.client_id), client_name: String(row.client_name) } : null;
}

export const OAUTH_CLIENT_PROBE_COLUMNS = {
  preflight: ['token_ttl', 'surface', 'federated_read', 'source_id', 'deleted_at'],
  grant: ['grant_revision', 'allowed_operations', 'delegated_slug_prefixes', 'delegated_namespace', 'grant_profile', 'grant_repair_reasons', 'surface', 'surface_set_by', 'token_ttl', 'source_id', 'federated_read', 'bound_slug_prefixes', 'bound_tools', 'bound_source_id', 'bound_brain_id', 'bound_max_concurrent', 'budget_usd_per_day'],
} as const;

export type OauthClientProbe = keyof typeof OAUTH_CLIENT_PROBE_COLUMNS;

export async function readOauthClientColumns(tx: Raw, probe: OauthClientProbe): Promise<string[]> {
  const rows = await tx.executeRaw<{ column_name: string }>(probe === 'preflight' ? CREDENTIAL_SQL.client_columns_preflight : CREDENTIAL_SQL.client_columns_grant);
  return rows.map(r => String(r.column_name));
}

export const CREDENTIAL_REVOKE_SQL = {
  tokens_by_name: `
      UPDATE access_tokens SET revoked_at = now()
      WHERE name = $1 AND revoked_at IS NULL
      RETURNING id
    `,
  token_by_id: `
      UPDATE access_tokens SET revoked_at = now()
      WHERE id = $1::uuid AND revoked_at IS NULL
      RETURNING name
    `,
} as const;

export async function revokeAccessTokensNamed(tx: Raw, name: string): Promise<string[]> {
  const rows = await tx.executeRaw<{ id: string }>(CREDENTIAL_REVOKE_SQL.tokens_by_name, [name]);
  return rows.map(r => String(r.id));
}

export async function revokeAccessToken(tx: Raw, id: string): Promise<string | null> {
  const [row] = await tx.executeRaw<{ name: string }>(CREDENTIAL_REVOKE_SQL.token_by_id, [id]);
  return row ? String(row.name) : null;
}

export interface OauthClientGrantInsert {
  client_id: string;
  client_name: string;
  client_secret_hash: string | null;
  redirect_uris: string[];
  grant_types: string[];
  token_endpoint_auth_method: string;
  client_id_issued_at: number;
  scope: string;
  source_id: string | null;
  federated_read: string[];
  bound_slug_prefixes: string[] | null;
  allowed_operations: string[] | null;
  bound_tools: string[] | null;
  bound_source_id: string | null;
  bound_brain_id: string | null;
  delegated_slug_prefixes: string[] | null;
  delegated_namespace: string;
  bound_max_concurrent: number;
  budget_usd_per_day: string | null;
  surface: string | null;
  surface_set_by: string | null;
  token_ttl: number | null;
  grant_profile: string | null;
  grant_revision: number;
  grant_repair_reasons: string[];
  audit: { actor: string; after_grant: string };
}

export async function insertOauthClientGrant(tx: Raw, row: OauthClientGrantInsert): Promise<void> {
  const list = (v: string[] | null) => [v === null, JSON.stringify(v ?? [])] as const;
  await tx.executeRaw(CREDENTIAL_SQL.client_grant_insert, [
    row.client_id, row.client_name, row.client_secret_hash,
    JSON.stringify(row.redirect_uris), JSON.stringify(row.grant_types),
    row.token_endpoint_auth_method, row.client_id_issued_at, row.scope, row.source_id,
    JSON.stringify(row.federated_read),
    ...list(row.bound_slug_prefixes), ...list(row.allowed_operations), ...list(row.bound_tools),
    row.bound_source_id, row.bound_brain_id,
    ...list(row.delegated_slug_prefixes),
    row.delegated_namespace, row.bound_max_concurrent, row.budget_usd_per_day, row.surface, row.surface_set_by,
    row.token_ttl, row.grant_profile, row.grant_revision,
    JSON.stringify(row.grant_repair_reasons),
    row.audit.actor, row.grant_revision, row.audit.after_grant,
  ]);
}

export const BEARER_SQL = {
  oauth_rungs: [
    `
        SELECT t.client_id, t.scopes, t.expires_at, t.resource, c.client_name, c.scope AS current_scopes, to_jsonb(t)->>'grant_type' AS token_grant,
               (to_jsonb(c) - 'client_secret_hash') AS current_grant,
               EXISTS(SELECT 1 FROM sources s WHERE s.id = to_jsonb(c)->>'source_id'
                 AND NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)) AS source_active,
               ARRAY(SELECT s.id FROM sources s WHERE NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)
                 AND s.id IN (SELECT jsonb_array_elements_text(COALESCE(NULLIF(to_jsonb(c)->'federated_read', 'null'::jsonb), jsonb_build_array(to_jsonb(c)->>'source_id'))))) AS active_read_sources,
               c.source_id, c.federated_read, c.bound_slug_prefixes,
               c.surface, c.surface_set_by
        FROM oauth_tokens t
        LEFT JOIN oauth_clients c ON c.client_id = t.client_id
        WHERE t.token_hash = $1 AND t.token_type = 'access'
          AND c.client_id IS NOT NULL AND (to_jsonb(c)->>'deleted_at') IS NULL
      `,
    `
          SELECT t.client_id, t.scopes, t.expires_at, t.resource, c.client_name, c.scope AS current_scopes,
               (to_jsonb(c) - 'client_secret_hash') AS current_grant,
               EXISTS(SELECT 1 FROM sources s WHERE s.id = to_jsonb(c)->>'source_id'
                 AND NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)) AS source_active,
               ARRAY(SELECT s.id FROM sources s WHERE NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)
                 AND s.id IN (SELECT jsonb_array_elements_text(COALESCE(NULLIF(to_jsonb(c)->'federated_read', 'null'::jsonb), jsonb_build_array(to_jsonb(c)->>'source_id'))))) AS active_read_sources,
                 c.source_id, c.federated_read, c.bound_slug_prefixes
          FROM oauth_tokens t
          LEFT JOIN oauth_clients c ON c.client_id = t.client_id
          WHERE t.token_hash = $1 AND t.token_type = 'access'
          AND c.client_id IS NOT NULL AND (to_jsonb(c)->>'deleted_at') IS NULL
        `,
    `
            SELECT t.client_id, t.scopes, t.expires_at, t.resource, c.client_name, c.scope AS current_scopes,
               (to_jsonb(c) - 'client_secret_hash') AS current_grant,
               EXISTS(SELECT 1 FROM sources s WHERE s.id = to_jsonb(c)->>'source_id'
                 AND NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)) AS source_active,
               ARRAY(SELECT s.id FROM sources s WHERE NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)
                 AND s.id IN (SELECT jsonb_array_elements_text(COALESCE(NULLIF(to_jsonb(c)->'federated_read', 'null'::jsonb), jsonb_build_array(to_jsonb(c)->>'source_id'))))) AS active_read_sources,
                   c.source_id, c.federated_read
            FROM oauth_tokens t
            LEFT JOIN oauth_clients c ON c.client_id = t.client_id
            WHERE t.token_hash = $1 AND t.token_type = 'access'
          AND c.client_id IS NOT NULL AND (to_jsonb(c)->>'deleted_at') IS NULL
          `,
    `
              SELECT t.client_id, t.scopes, t.expires_at, t.resource, c.client_name, c.scope AS current_scopes,
               (to_jsonb(c) - 'client_secret_hash') AS current_grant,
               EXISTS(SELECT 1 FROM sources s WHERE s.id = to_jsonb(c)->>'source_id'
                 AND NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)) AS source_active,
               ARRAY(SELECT s.id FROM sources s WHERE NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)
                 AND s.id IN (SELECT jsonb_array_elements_text(COALESCE(NULLIF(to_jsonb(c)->'federated_read', 'null'::jsonb), jsonb_build_array(to_jsonb(c)->>'source_id'))))) AS active_read_sources, c.source_id
              FROM oauth_tokens t
              LEFT JOIN oauth_clients c ON c.client_id = t.client_id
              WHERE t.token_hash = $1 AND t.token_type = 'access'
          AND c.client_id IS NOT NULL AND (to_jsonb(c)->>'deleted_at') IS NULL
            `,
    `
              SELECT t.client_id, t.scopes, t.expires_at, t.resource, c.client_name, c.scope AS current_scopes,
               (to_jsonb(c) - 'client_secret_hash') AS current_grant,
               EXISTS(SELECT 1 FROM sources s WHERE s.id = to_jsonb(c)->>'source_id'
                 AND NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)) AS source_active,
               ARRAY(SELECT s.id FROM sources s WHERE NOT COALESCE((to_jsonb(s)->>'archived')::boolean, false)
                 AND s.id IN (SELECT jsonb_array_elements_text(COALESCE(NULLIF(to_jsonb(c)->'federated_read', 'null'::jsonb), jsonb_build_array(to_jsonb(c)->>'source_id'))))) AS active_read_sources
              FROM oauth_tokens t
              LEFT JOIN oauth_clients c ON c.client_id = t.client_id
              WHERE t.token_hash = $1 AND t.token_type = 'access'
          AND c.client_id IS NOT NULL AND (to_jsonb(c)->>'deleted_at') IS NULL
            `
  ],
  token_by_hash_provider: `
      SELECT * FROM access_tokens
      WHERE token_hash = $1 AND revoked_at IS NULL
    `,
  token_by_hash_transport: `
        SELECT * FROM access_tokens
        WHERE token_hash = $1 AND revoked_at IS NULL
      `,
} as const;

export type OauthTokenRung = 0 | 1 | 2 | 3 | 4;

export type TokenByHashCaller = 'provider' | 'transport';

export async function readOauthAccessTokenRows(tx: Raw, hash: string, rung: OauthTokenRung): Promise<Record<string, unknown>[]> {
  return (await tx.executeRaw<Record<string, unknown>>(BEARER_SQL.oauth_rungs[rung], [hash])).map(utcCurrentGrant);
}

const GRANT_TIME_KEYS = ['created_at', 'deleted_at', 'reads_unscoped'] as const;

const JSONB_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?([+-])(\d{2})(?::(\d{2}))?(?::(\d{2}))?$/;

export function utcJsonbTime(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const m = JSONB_TIME.exec(value);
  if (!m) return value;
  const offset = (Number(m[9]) * 3600 + Number(m[10] ?? 0) * 60 + Number(m[11] ?? 0)) * (m[8] === '-' ? -1 : 1);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) - offset * 1000;
  const utc = new Date(ms).toISOString();
  return /^\d{4}-/.test(utc) ? `${utc.slice(0, 19)}${m[7] ?? ''}+00:00` : value;
}

export function utcCurrentGrant(row: Record<string, unknown>): Record<string, unknown> {
  const grant = row.current_grant;
  if (grant == null || typeof grant !== 'object' || Array.isArray(grant)) return row;
  const g = grant as Record<string, unknown>;
  if (!GRANT_TIME_KEYS.some((k) => typeof g[k] === 'string')) return row;
  const next: Record<string, unknown> = { ...g };
  for (const k of GRANT_TIME_KEYS) if (k in next) next[k] = utcJsonbTime(next[k]);
  return { ...row, current_grant: next };
}

export async function readActiveAccessTokenByHash(tx: Raw, hash: string, caller: TokenByHashCaller): Promise<Record<string, unknown> | null> {
  const [row] = await tx.executeRaw<Record<string, unknown>>(caller === 'transport' ? BEARER_SQL.token_by_hash_transport : BEARER_SQL.token_by_hash_provider, [hash]);
  return row ?? null;
}

export const OAUTH_SWEEP_SQL = {
  tokens: `
      DELETE FROM oauth_tokens WHERE expires_at < $1 RETURNING 1
    `,
  codes: `
      DELETE FROM oauth_codes WHERE expires_at < $1 RETURNING 1
    `,
} as const;

export async function deleteExpiredOauthCredentials(tx: Raw, nowEpochSeconds: number): Promise<number> {
  const tokens = await tx.executeRaw(OAUTH_SWEEP_SQL.tokens, [nowEpochSeconds]);
  const codes = await tx.executeRaw(OAUTH_SWEEP_SQL.codes, [nowEpochSeconds]);
  return tokens.length + codes.length;
}

export async function readOauthCodeChallenge(tx: Raw, codeHash: string, clientId: string, nowEpochSeconds: number): Promise<string | null> {
  const [row] = await tx.executeRaw<{ code_challenge: string }>(OAUTH_CODE_SQL.challenge, [codeHash, clientId, nowEpochSeconds]);
  return row ? row.code_challenge : null;
}

/**
 * The member binding a write's credential names now (persistence/authority.ts `assertStoredMemberLive`). The column is
 * read through the row's JSON, so a credential table older than its `member_id` column reads as unbound and the
 * result is always one named text column (a prepared `SELECT *` cached before a migration fails 0A000, GST-2314).
 * No lock of its own: under a publication lock the caller's grant read already holds the row `FOR SHARE`.
 */
export const WRITE_CREDENTIAL_MEMBER_SQL = {
  legacy_token: "SELECT to_jsonb(t)->>'member_id' AS member_id FROM access_tokens t WHERE id=$1",
  oauth_client: "SELECT to_jsonb(c)->>'member_id' AS member_id FROM oauth_clients c WHERE client_id=$1",
} as const;

/** `readWriteCredentialMember(kind, id)`: the member the credential is bound to, or null when it is unbound or gone. */
export async function readWriteCredentialMember(tx: Raw, kind: 'oauth_client' | 'legacy_token', id: string): Promise<string | null> {
  const [row] = await tx.executeRaw<{ member_id: unknown }>(WRITE_CREDENTIAL_MEMBER_SQL[kind], [id]);
  return typeof row?.member_id === 'string' ? row.member_id : null;
}

/** The take-holders grant of the OAuth client that owns a write (persistence/authority.ts `authorizeTakeHolder`). */
export type OAuthClientTakeHolders = { deleted_at: unknown; takes_holders?: unknown };
/**
 * `deleted_at` is a named column and `takes_holders` comes through the row's JSON, so the result is always the same
 * three columns (a prepared `SELECT *` cached before a migration added an `oauth_clients` column fails 0A000, GST-2314),
 * and a table older than its `takes_holders` column still answers: the row then has no `takes_holders` key, and the
 * caller's `requireOauthClientColumns` refuses it as `readOauthClient` did.
 */
export const OAUTH_CLIENT_TAKE_HOLDERS_SQL =
  "SELECT deleted_at, to_jsonb(c)->'takes_holders' AS takes_holders, to_jsonb(c) ? 'takes_holders' AS has_takes_holders FROM oauth_clients c WHERE client_id=$1";

/** `readOAuthClientTakeHolders(clientId)`: the client's `deleted_at` and `takes_holders` (absent on an older table), or null for no such client. */
export async function readOAuthClientTakeHolders(tx: Raw, clientId: string): Promise<OAuthClientTakeHolders | null> {
  const [row] = await tx.executeRaw<{ deleted_at: unknown; takes_holders: unknown; has_takes_holders: unknown }>(OAUTH_CLIENT_TAKE_HOLDERS_SQL, [clientId]);
  if (!row) return null;
  return row.has_takes_holders === true ? { deleted_at: row.deleted_at, takes_holders: row.takes_holders } : { deleted_at: row.deleted_at };
}
