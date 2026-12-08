
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

export const readOpCheckpointDoc: StoreMember<[op: string, fingerprint: string], unknown> = async (brain, op, fingerprint) =>
  (await storeCall({ member: 'readOpCheckpointDoc' }, () => brain.readOpCheckpointDoc(op, fingerprint))) ?? null;

export const writeOpCheckpointDoc: StoreMember<[op: string, fingerprint: string, doc: unknown], void> = async (brain, op, fingerprint, doc) => {
  // The SQL binds `JSON.stringify([doc])`: the store keeps what that text parses back to.
  const [stored] = JSON.parse(JSON.stringify([doc])) as unknown[];
  await storeCall({ member: 'writeOpCheckpointDoc' }, () => brain.writeOpCheckpointDoc(op, fingerprint, stored ?? null));
};
