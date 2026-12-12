/**
 * The access token and OAuth credential members (engine-sql/access-tokens.ts, engine-sql/access-credentials.ts and
 * engine-sql/access-grants.ts), served by the store (rust/docs/store/access-tokens.md, oauth-tokens.md, oauth-clients.md).
 * A time crosses the binding as ISO text. The store refuses a write that breaks a constraint of the table with
 * `constraint_violation`; `refusing` gives it the SQLSTATE and constraint name PGLite and Postgres raise, so a caller
 * branches on one error shape. No store call here returns a token hash: the bearer read's row gets back the hash the
 * caller passed.
 */
import type { AccessTokenInsert, ActiveAccessTokenRow } from '../../engine-sql/access-tokens.ts';
import type { OauthClientGrantInsert, OauthTokenRung, TokenByHashCaller } from '../../engine-sql/access-credentials.ts';
import type { ReceiptTokenGrant } from '../../engine-sql/access-grants.ts';
import { uuidText, withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';
import { refusing } from './constraint-errors.ts';

export const insertAccessToken: StoreMember<[row: AccessTokenInsert], { id: string }> = (brain, row) =>
  refusing('insertAccessToken', () => brain.insertAccessToken({ ...row, revoked_at: row.revoked_at?.toISOString() ?? null, created_at: row.created_at?.toISOString() ?? null })) as Promise<{ id: string }>;

export const findActiveAccessTokens: StoreMember<[target: string], ActiveAccessTokenRow[]> = (brain, target) =>
  storeCall({ member: 'findActiveAccessTokens' }, () => brain.findActiveAccessTokens(target)) as Promise<ActiveAccessTokenRow[]>;

export const setAccessTokenMinTrust: StoreMember<[id: string, tier: string | null], void> = async (brain, id, tier) => {
  await refusing('setAccessTokenMinTrust', () => brain.setAccessTokenMinTrust(id, tier));
};

export const revokeAccessTokensNamed: StoreMember<[name: string], string[]> = (brain, name) =>
  refusing('revokeAccessTokensNamed', () => brain.revokeAccessTokensNamed(name)) as Promise<string[]>;

export const revokeAccessToken: StoreMember<[id: string], string | null> = (brain, id) =>
  refusing('revokeAccessToken', () => brain.revokeAccessToken(uuidText(id))) as Promise<string | null>;

/** The bearer check's OAuth token read: the store's `[row]` (the bearer projection at this rung) or `[]`; an expired token is returned, the caller refuses it. */
export const readOauthAccessTokenRows: StoreMember<[hash: string, rung: OauthTokenRung], Record<string, unknown>[]> = (brain, hash, rung) =>
  storeCall({ member: 'readOauthAccessTokenRows' }, () => brain.readOauthAccessTokenRows(hash, rung)) as Promise<Record<string, unknown>[]>;

/**
 * The bearer check's `SELECT *` row: the stored columns, the table defaults for the ones the store does not keep, and
 * `created_at` and `last_used_at` as Dates as PGLite and Postgres return them. The store's row leaves out the hash; the caller passed it.
 */
export const readActiveAccessTokenByHash: StoreMember<[hash: string, caller: TokenByHashCaller], Record<string, unknown> | null> = async (brain, hash) => {
  const raw = await storeCall({ member: 'readActiveAccessTokenByHash' }, () => brain.readActiveAccessTokenByHash(hash)) as Record<string, unknown> | null;
  return raw ? { ...withDates(raw, ['created_at', 'last_used_at', 'revoked_at', 'reads_unscoped']), token_hash: hash } : null;
};

/** The OAuth tokens and codes that expired before `now` are deleted; the count of both. */
export const deleteExpiredOauthCredentials: StoreMember<[nowEpochSeconds: number], number> = async (brain, now) =>
  Number(await storeCall({ member: 'deleteExpiredOauthCredentials' }, () => brain.deleteExpiredOauthCredentials(now)));

/** The PKCE challenge of an unexpired code of this client whose client is not soft-deleted, or null. */
export const readOauthCodeChallenge: StoreMember<[codeHash: string, clientId: string, nowEpochSeconds: number], string | null> = async (brain, codeHash, clientId, now) =>
  (await storeCall({ member: 'readOauthCodeChallenge' }, () => brain.readOauthCodeChallenge(codeHash, clientId, now)) as string | null) ?? null;

/** The client row and its register audit row, in one store write. */
export const insertOauthClientGrant: StoreMember<[row: OauthClientGrantInsert], void> = async (brain, row) => {
  const { audit, budget_usd_per_day, ...columns } = row;
  const wire = { ...columns, budget_usd_per_day: budget_usd_per_day === null ? null : Number(budget_usd_per_day), deleted_at: null, created_at: null, reads_unscoped: null };
  await refusing('insertOauthClientGrant', () => brain.insertOauthClientGrant(wire, audit));
};

/** An access token's receipt grant, revoked or not; `lock` changes nothing (one write transaction at a time). A token id that is not a UUID is refused as Postgres refuses it. */
export const readAccessTokenReceiptGrant: StoreMember<[tokenId: string, opts?: { lock?: boolean }], ReceiptTokenGrant | undefined> = async (brain, tokenId) => {
  const id = uuidText(tokenId);
  const row = await storeCall({ member: 'readAccessTokenReceiptGrant' }, () => brain.readAccessTokenWriteGrant(id)) as { scopes: unknown; revoked_at: unknown } | null;
  if (!row) return undefined;
  const dated = withDates(row, ['revoked_at']);
  return { scopes: dated.scopes, revoked_at: dated.revoked_at };
};
