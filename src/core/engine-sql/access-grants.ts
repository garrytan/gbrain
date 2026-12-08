import type {LegacyUnscopedRead} from './brands.ts';
import {sqlFragment,trustedSql} from './fragment.ts';
export interface ReceiptClientGrant { scope: string; deleted_at: unknown; allowed_operations: string[] | null; source_id: string | null; bound_slug_prefixes: string[] | null }

const lockSuffix = (lock: boolean | undefined) => lock ? trustedSql(' FOR SHARE') : sqlFragment``;

export async function readOAuthClientReceiptGrant(exec: LegacyUnscopedRead, clientId: string, opts: { lock?: boolean } = {}): Promise<ReceiptClientGrant | undefined> {
  const { rows: [row] } = await exec.run<ReceiptClientGrant>(
    sqlFragment`SELECT scope,deleted_at,allowed_operations,source_id,bound_slug_prefixes FROM oauth_clients WHERE client_id=${clientId}${lockSuffix(opts.lock)}`);
  return row;
}
