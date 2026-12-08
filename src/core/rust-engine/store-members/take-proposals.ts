
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

export const readOpCheckpointDoc: StoreMember<[op: string, fingerprint: string], unknown> = async (brain, op, fingerprint) =>
  (await storeCall({ member: 'readOpCheckpointDoc' }, () => brain.readOpCheckpointDoc(op, fingerprint))) ?? null;
