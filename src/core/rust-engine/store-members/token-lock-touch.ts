import type {ActiveTokenTarget} from '../../engine-sql/access-credentials.ts';
import {withDates,uuidText} from '../store-codec.ts';
import {refusing} from './constraint-errors.ts';
import {storeCall,type StoreMember} from './common.ts';
export const lockActiveAccessTokens: StoreMember<[target: ActiveTokenTarget], Record<string, unknown>[]> = async (brain, target) => {
  const [id, name] = 'id' in target ? [uuidText(target.id), null] : [null, target.name];
  const rows = await storeCall({ member: 'lockActiveAccessTokens' }, () => brain.lockActiveAccessTokens(id, name)) as Record<string, unknown>[];
  return rows.map(row => withDates(row, ['created_at', 'last_used_at', 'revoked_at', 'reads_unscoped']));
};

export const touchAccessTokenLastUsed: StoreMember<[id: string, unified: boolean], void> = async (brain, id, unified) => {
  await storeCall({ member: 'touchAccessTokenLastUsed' }, () => brain.touchAccessTokenLastUsed(uuidText(id), unified));
};

export const lockLegacyAccessTokens: StoreMember<[], Record<string, unknown>[]> = async (brain) => {
  const rows = await storeCall({ member: 'lockLegacyAccessTokens' }, () => brain.lockLegacyAccessTokens()) as Record<string, unknown>[];
  return rows.map(row => withDates(row, ['created_at', 'last_used_at', 'revoked_at', 'reads_unscoped']));
};
