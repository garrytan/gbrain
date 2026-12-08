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
