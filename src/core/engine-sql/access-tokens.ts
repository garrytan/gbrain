/**
 * The `access_tokens` insert the legacy-token mint runs, as a typed member (rust/docs/store/access-tokens.md): one
 * token row at grant revision 1. SQL once for both engines, so a store that is not SQL serves the same member.
 * The list, the revokes and the bearer reads are in engine-sql/access-credentials.ts.
 * A column a brain's migrations have not added raises Postgres's undefined-column error (42703) on the SQL engines.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

export interface AccessTokenInsert {
  name: string;
  token_hash: string;
  scopes: string[] | null;
  permissions: Record<string, unknown>;
  source_grant: string | null;
  source_id: string | null;
  federated_read: string[] | null;
  allowed_operations: string[] | null;
  takes_holders: string[] | null;
  /** GST-2898: born with the read-shared switch on (read_shared_revision = 1, the birth revision). */
  read_shared?: boolean;
  min_trust?: string | null;
  revoked_at?: Date | null;
  member_id?: string | null;
  may_act_for?: string[] | null;
  created_at?: Date | null;
}

export async function insertAccessToken(tx: Raw, row: AccessTokenInsert): Promise<{ id: string }> {
  const base = [row.name, row.token_hash, row.scopes, row.permissions, row.source_grant, row.source_id, row.federated_read, row.allowed_operations, row.takes_holders];
  const withBinding = row.member_id !== undefined || row.may_act_for !== undefined || row.created_at !== undefined;
  const withFloor = row.min_trust !== undefined || row.revoked_at !== undefined;
  const rows = row.read_shared && withBinding
    ? await tx.executeRaw<{ id: string }>(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions, source_grant, source_id, federated_read, allowed_operations, takes_holders, grant_revision, read_shared_revision, min_trust, revoked_at, member_id, may_act_for, created_at)
       VALUES ($1, $2, $3::text[], $4::jsonb, $5, $6, $7::text[], $8::text[], $9::text[], 1, 1, $10, $11::timestamptz, $12, $13::text[], COALESCE($14::timestamptz, now()))
       RETURNING id::text AS id`,
      [...base, row.min_trust ?? null, row.revoked_at ?? null, row.member_id ?? null, row.may_act_for ?? null, row.created_at ?? null])
    : row.read_shared
    ? await tx.executeRaw<{ id: string }>(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions, source_grant, source_id, federated_read, allowed_operations, takes_holders, grant_revision, read_shared_revision, min_trust, revoked_at)
       VALUES ($1, $2, $3::text[], $4::jsonb, $5, $6, $7::text[], $8::text[], $9::text[], 1, 1, $10, $11::timestamptz)
       RETURNING id::text AS id`,
      [...base, row.min_trust ?? null, row.revoked_at ?? null])
    : withBinding
    ? await tx.executeRaw<{ id: string }>(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions, source_grant, source_id, federated_read, allowed_operations, takes_holders, grant_revision, min_trust, revoked_at, member_id, may_act_for, created_at)
       VALUES ($1, $2, $3::text[], $4::jsonb, $5, $6, $7::text[], $8::text[], $9::text[], 1, $10, $11::timestamptz, $12, $13::text[], COALESCE($14::timestamptz, now()))
       RETURNING id::text AS id`,
      [...base, row.min_trust ?? null, row.revoked_at ?? null, row.member_id ?? null, row.may_act_for ?? null, row.created_at ?? null])
    : withFloor
    ? await tx.executeRaw<{ id: string }>(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions, source_grant, source_id, federated_read, allowed_operations, takes_holders, grant_revision, min_trust, revoked_at)
       VALUES ($1, $2, $3::text[], $4::jsonb, $5, $6, $7::text[], $8::text[], $9::text[], 1, $10, $11::timestamptz)
       RETURNING id::text AS id`,
      [...base, row.min_trust ?? null, row.revoked_at ?? null])
    : await tx.executeRaw<{ id: string }>(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions, source_grant, source_id, federated_read, allowed_operations, takes_holders, grant_revision)
       VALUES ($1, $2, $3::text[], $4::jsonb, $5, $6, $7::text[], $8::text[], $9::text[], 1)
       RETURNING id::text AS id`,
      base);
  const id = rows[0]?.id;
  if (!id) throw new Error('token insert returned no id');
  return { id };
}

/** An active token a target names: the id, the name, and the read floor before a change. */
export interface ActiveAccessTokenRow {
  id: string;
  name: string;
  min_trust: string | null;
}

/** The tokens not yet revoked whose id or name is `target`, by id (names are not unique, so there may be several). */
export async function findActiveAccessTokens(tx: Raw, target: string): Promise<ActiveAccessTokenRow[]> {
  return tx.executeRaw<ActiveAccessTokenRow>(
    `SELECT id::text AS id, name, min_trust FROM access_tokens
      WHERE revoked_at IS NULL AND (id::text = $1 OR name = $1)
      ORDER BY id::text`, [target]);
}

/** Set (or clear, with null) one token's read floor by row id. A tier outside the six is 23514 (`access_tokens_min_trust_check`). */
export async function setAccessTokenMinTrust(tx: Raw, id: string, tier: string | null): Promise<void> {
  await tx.executeRaw('UPDATE access_tokens SET min_trust = $1 WHERE id = $2::uuid', [tier, id]);
}
