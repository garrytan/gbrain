import { storeCall, type StoreMember } from './common.ts';

export const countBrainLivePages: StoreMember<[], number | null> = async brain =>
  storeCall({ member: 'countBrainLivePages' }, () => brain.countBrainLivePages());
