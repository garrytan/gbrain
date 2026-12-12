import {tokenGrantRowSelect,type TokenGrantRow} from '../grants/model.ts';
import type {LegacyUnscopedRead} from './brands.ts';
import {sqlFragment,trustedSql} from './fragment.ts';
import type {LocalGrant} from './persistence-state.ts';
export interface ReceiptClientGrant { scope: string; deleted_at: unknown; allowed_operations: string[] | null; source_id: string | null; bound_slug_prefixes: string[] | null }
/** The access token columns a receipt operation re-checks. */
export interface ReceiptTokenGrant { scopes: unknown; revoked_at: unknown }

const lockSuffix = (lock: boolean | undefined) => lock ? trustedSql(' FOR SHARE') : sqlFragment``;
function tokenGrantColumnsSql(columns: string): string { return columns; }

export async function readOAuthClientReceiptGrant(exec: LegacyUnscopedRead, clientId: string, opts: { lock?: boolean } = {}): Promise<ReceiptClientGrant | undefined> {
  const { rows: [row] } = await exec.run<ReceiptClientGrant>(
    sqlFragment`SELECT scope,deleted_at,allowed_operations,source_id,bound_slug_prefixes FROM oauth_clients WHERE client_id=${clientId}${lockSuffix(opts.lock)}`);
  return row;
}

/** The live OAuth client columns membership authority reads (a deleted client has no row). */
export interface MemberClientGrant { scope: string; source_id: string; federated_read: string[] | null; allowed_operations: string[] | null; grant_revision: number }
/** The local writer columns membership authority reads. */
export interface MemberLocalWriterGrant { grant_ceiling: LocalGrant; revoked_at: unknown }
export type MemberTokenGrant = TokenGrantRow;
/** An access token's receipt grant, revoked or not (the caller refuses a revoked one); `lock` reads it `FOR SHARE`. */
export async function readAccessTokenReceiptGrant(exec: LegacyUnscopedRead, tokenId: string, opts: { lock?: boolean } = {}): Promise<ReceiptTokenGrant | undefined> {
  const { rows: [row] } = await exec.run<ReceiptTokenGrant>(
    sqlFragment`SELECT scopes,revoked_at FROM access_tokens WHERE id=${tokenId}${lockSuffix(opts.lock)}`);
  return row;
}
/**
 * A live OAuth client's membership grant, `FOR SHARE` unless `lock` is false (a read-only catalog transaction, where
 * Postgres refuses a row lock); undefined for a missing or deleted client.
 */
export async function readOAuthClientMemberGrant(exec: LegacyUnscopedRead, clientId: string, opts: { lock?: boolean } = {}): Promise<MemberClientGrant | undefined> {
  const { rows: [row] } = await exec.run<MemberClientGrant>(
    sqlFragment`SELECT scope,source_id,federated_read,allowed_operations,grant_revision FROM oauth_clients WHERE client_id=${clientId} AND deleted_at IS NULL${lockSuffix(opts.lock !== false)}`);
  return row;
}
/** A local writer's membership grant, `FOR SHARE`, revoked or not (the caller refuses a revoked one). */
export async function readLocalWriterMemberGrant(exec: LegacyUnscopedRead, id: string): Promise<MemberLocalWriterGrant | undefined> {
  const [row] = await exec.executeRaw<MemberLocalWriterGrant>('SELECT grant_ceiling,revoked_at FROM persistence_local_writers WHERE id=$1::uuid FOR SHARE', [id]);
  return row;
}
export async function readAccessTokenMemberGrant(exec: LegacyUnscopedRead, tokenId: string, opts: { lock?: boolean } = {}): Promise<MemberTokenGrant | undefined> {
  const columns = await tokenGrantRowSelect(exec);
  const { rows: [row] } = await exec.run<MemberTokenGrant>(
    sqlFragment`SELECT ${trustedSql(tokenGrantColumnsSql(columns))} FROM access_tokens WHERE id=${tokenId} AND revoked_at IS NULL${lockSuffix(opts.lock !== false)}`);
  return row;
}

export async function readSharedSkillServingEpoch(exec: LegacyUnscopedRead): Promise<string | null> {
  const [state] = await exec.executeRaw<{ serving_epoch: string }>('SELECT serving_epoch FROM shared_skill_state WHERE singleton=1');
  return state ? state.serving_epoch : null;
}
