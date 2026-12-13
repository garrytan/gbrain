import type {OauthTokenInsert} from '../../engine-sql/access-credentials.ts';
import {refuseMember} from './common.ts';
import {normalizeOauthTokenRow,type OauthTokenRow} from '../../engine-sql/access-credentials.ts';
import {normalizeOauthCodeRow,type OauthCodeInsert,type OauthCodeRow} from '../../engine-sql/access-credentials.ts';
import {storeCall,type StoreMember} from './common.ts';
import {refusing} from './constraint-errors.ts';
export const insertOauthCode: StoreMember<[row: OauthCodeInsert], void> = async (brain, row) => {
  await refusing('insertOauthCode', () => brain.insertOauthCode({ ...row, scopes: [...row.scopes] }));
};

export const readOauthCodeForUpdate: StoreMember<[codeHash: string, clientId: string], OauthCodeRow | null> = async (brain, codeHash, clientId) => {
  const raw = await storeCall({ member: 'readOauthCodeForUpdate' }, () => brain.readOauthCodeForUpdate(codeHash, clientId)) as Record<string, unknown> | null;
  return raw ? normalizeOauthCodeRow(raw) : null;
};

export const deleteOauthCode: StoreMember<[codeHash: string, clientId: string], void> = async (brain, codeHash, clientId) => {
  await storeCall({ member: 'deleteOauthCode' }, () => brain.deleteOauthCode(codeHash, clientId));
};

export const readOauthRefreshTokenForUpdate: StoreMember<[tokenHash: string, clientId: string], OauthTokenRow | null> = async (brain, tokenHash, clientId) => {
  const raw = await storeCall({ member: 'readOauthRefreshTokenForUpdate' }, () => brain.readOauthRefreshTokenForUpdate(tokenHash, clientId)) as Record<string, unknown> | null;
  // The SQL engines answer every refresh row with its v338 family_id (null for a token with no family); the native store keeps none, so the row says so.
  return raw ? { ...normalizeOauthTokenRow(raw), family_id: (raw.family_id as string | null | undefined) ?? null } : null;
};

export const deleteOauthRefreshToken: StoreMember<[tokenHash: string, clientId: string], void> = async (brain, tokenHash, clientId) => {
  await storeCall({ member: 'deleteOauthRefreshToken' }, () => brain.deleteOauthRefreshToken(tokenHash, clientId));
};

export const issueOauthTokens:StoreMember<[rows:readonly OauthTokenInsert[]],void>=async(brain,rows)=>{if(rows.some(r=>r.family_id!==undefined))refuseMember('issueOauthTokens','refresh family IDs not yet kept by the native store');await refusing('issueOauthTokens',()=>brain.issueOauthTokens(rows.map(row=>({...row,scopes:[...row.scopes]}))));};
