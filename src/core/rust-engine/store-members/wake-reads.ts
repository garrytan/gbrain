import type {WakeForgetClaim,WakeForgetSettle} from '../../engine-sql/jobs-wake.ts';
import type {WakeWatchFilter,WakeWatchRow} from '../../engine-sql/jobs-wake.ts';
import {withDates} from '../store-codec.ts';
import {storeCall,type StoreMember} from './common.ts';
const call=<T>(member:string,run:()=>Promise<T>)=>storeCall({member},run);
export const listWakeWatches: StoreMember<[filter: WakeWatchFilter], WakeWatchRow[]> = async (brain, filter) =>
  (await call<WakeWatchRow[]>('listWakeWatches', () => brain.listWakeWatches(filter))).map(r => withDates(r, ['created_at', 'expires_at'] as const));

export const countPendingWakeForgets: StoreMember<[], number> = brain =>
  call('countPendingWakeForgets', () => brain.countPendingWakeForgets());

export const queueWakeForget: StoreMember<[wakeUser: string, memberId: string | null], void> = async (brain, wakeUser, memberId) => {
  await call('queueWakeForget', () => brain.queueWakeForget(wakeUser, memberId));
};

export const claimWakeForgets: StoreMember<[spec: { leaseSeconds: number; limit: number }], WakeForgetClaim[]> = (brain, spec) =>
  call('claimWakeForgets', () => brain.claimWakeForgets(spec));

export const settleWakeForget: StoreMember<[settle: WakeForgetSettle], boolean> = (brain, settle) =>
  call('settleWakeForget', () => brain.settleWakeForget(settle));
