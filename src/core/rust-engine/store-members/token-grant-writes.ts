import type {LegacyTokenGrantColumns,AccessTokenGrantWrite,AccessTokenPrivateAxis} from '../../engine-sql/access-credentials.ts';
import {uuidText} from '../store-codec.ts';
import {refusing} from './constraint-errors.ts';
import {storeCall,type StoreMember} from './common.ts';
export const convertLegacyAccessTokenGrant: StoreMember<[id: string, columns: LegacyTokenGrantColumns], Record<string, unknown> | null> =
  async (brain, id, columns) => {
    const raw = await storeCall({ member: 'convertLegacyAccessTokenGrant' }, () => brain.convertLegacyAccessTokenGrant(id, columns)) as Record<string, unknown> | null;
    return raw ? { ...raw, created_at: new Date(String(raw.created_at)) } : null;
  };

export const writeAccessTokenGrant: StoreMember<[id: string, write: AccessTokenGrantWrite], number | null> = async (brain, id, write) => {
  const uuid = uuidText(id);
  const revision = await refusing('writeAccessTokenGrant', () => brain.writeAccessTokenGrant(uuid, write.columns, write.scopes, write.permissions)) as number | null;
  return revision === null ? null : Number(revision);
};

export const writeAccessTokenPrivateGrant: StoreMember<[id: string, axis: AccessTokenPrivateAxis, value: string], void> = async (brain, id, axis, value) => {
  const uuid = uuidText(id);
  await refusing('writeAccessTokenPrivateGrant', () => brain.writeAccessTokenPrivateGrant(uuid, axis, value));
};
