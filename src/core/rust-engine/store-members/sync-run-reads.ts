import type { WriteRequest } from '../../persistence/model.ts';
import type { SyncAdmissionEffectsInput } from '../../engine-sql/sync-admission.ts';
import { requestRow } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';
export const readAdmittedWriteRequests: StoreMember<[principalKind: string, principalId: string, requestIds: readonly string[], committedOnly: boolean], WriteRequest[]> =
  async (brain, kind, id, requestIds, committedOnly) => {
    const rows = await storeCall({ member: 'readAdmittedWriteRequests' }, () => brain.readAdmittedWriteRequests({ kind, id }, [...requestIds], committedOnly)) as unknown[];
    return rows.map(row => requestRow<WriteRequest>(row)!);
  };

export const writeSyncAdmissionStamp: StoreMember<[op: string, fingerprint: string, value: string], string> = (brain, op, fingerprint, value) =>
  storeCall({ member: 'writeSyncAdmissionStamp' }, () => brain.writeSyncAdmissionStamp(op, fingerprint, value));

export const readSyncAdmissionEffects: StoreMember<[input: SyncAdmissionEffectsInput], { pinned: boolean; destructive: boolean }> = (brain, input) =>
  storeCall({ member: 'readSyncAdmissionEffects' }, () => brain.readSyncAdmissionEffects({ ...input, kinds: [...input.kinds] }));
