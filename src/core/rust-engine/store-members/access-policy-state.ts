import {storeCall,type StoreMember} from './common.ts';
export const writeAccessStoreConfig: StoreMember<[sourceId: string, store: string], void> = async (brain, sourceId, store) => {
  await storeCall({ member: 'writeAccessStoreConfig', sourceId }, () => brain.writeAccessStoreConfig(sourceId, store));
};

export const ensureAccessPolicyState: StoreMember<[sourceId: string], void> = async (brain, sourceId) => {
  await storeCall({ member: 'ensureAccessPolicyState', sourceId }, () => brain.ensureAccessPolicyState(sourceId));
};

export const lockAccessPolicy: StoreMember<[sourceId: string], void> = async (brain, sourceId) => {
  await storeCall({ member: 'lockAccessPolicy', sourceId }, () => brain.lockAccessPolicy(sourceId));
};
