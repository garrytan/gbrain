import type {ActiveTokenGrantField} from '../../engine-sql/access-credentials.ts';
import {uuidText} from '../store-codec.ts';
import {refusing} from './constraint-errors.ts';
import {storeCall,type StoreMember} from './common.ts';
export const readActiveAccessTokenGrant: StoreMember<[id: string, field: ActiveTokenGrantField], { value: unknown } | null> = async (brain, id, field) => {
  const raw = await storeCall({ member: 'readActiveAccessTokenGrant' }, () => brain.readActiveAccessTokenGrant(uuidText(id))) as Record<string, unknown> | null;
  return raw ? { value: raw[field] } : null;
};

export const accessTokenLive: StoreMember<[id: string], boolean> = (brain, id) =>
  storeCall({ member: 'accessTokenLive' }, () => brain.accessTokenLive(id)) as Promise<boolean>;

export const setAccessTokenReadSharedRevision: StoreMember<[id: string, revision: number | null], void> = async (brain, id, revision) => {
  const uuid = uuidText(id);
  await refusing('setAccessTokenReadSharedRevision', () => brain.setAccessTokenReadSharedRevision(uuid, revision));
};
