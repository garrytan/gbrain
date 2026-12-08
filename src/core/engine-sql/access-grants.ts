import {tokenGrantRowSelect,type TokenGrantRow} from '../grants/model.ts';
import type {LegacyUnscopedRead} from './brands.ts';
import {sqlFragment,trustedSql} from './fragment.ts';
export interface ReceiptClientGrant { scope: string; deleted_at: unknown; allowed_operations: string[] | null; source_id: string | null; bound_slug_prefixes: string[] | null }

const lockSuffix = (lock: boolean | undefined) => lock ? trustedSql(' FOR SHARE') : sqlFragment``;

export async function readOAuthClientReceiptGrant(exec: LegacyUnscopedRead, clientId: string, opts: { lock?: boolean } = {}): Promise<ReceiptClientGrant | undefined> {
  const { rows: [row] } = await exec.run<ReceiptClientGrant>(
    sqlFragment`SELECT scope,deleted_at,allowed_operations,source_id,bound_slug_prefixes FROM oauth_clients WHERE client_id=${clientId}${lockSuffix(opts.lock)}`);
  return row;
}

export type MemberTokenGrant = TokenGrantRow;
export async function readAccessTokenMemberGrant(exec: LegacyUnscopedRead, tokenId: string, opts: { lock?: boolean } = {}): Promise<MemberTokenGrant | undefined> {
  const columns = await tokenGrantRowSelect(exec);
  const { rows: [row] } = await exec.run<MemberTokenGrant>(
    sqlFragment`SELECT ${trustedSql(columns)} FROM access_tokens WHERE id=${tokenId} AND revoked_at IS NULL${lockSuffix(opts.lock !== false)}`);
  return row;
}

export async function readSharedSkillServingEpoch(exec: LegacyUnscopedRead): Promise<string | null> {
  const [state] = await exec.executeRaw<{ serving_epoch: string }>('SELECT serving_epoch FROM shared_skill_state WHERE singleton=1');
  return state ? state.serving_epoch : null;
}
