import type {WakeWatchFilter,WakeWatchRow} from '../../engine-sql/jobs-wake.ts';
import {withDates} from '../store-codec.ts';
import {storeCall,type StoreMember} from './common.ts';
const call=<T>(member:string,run:()=>Promise<T>)=>storeCall({member},run);
export const listWakeWatches: StoreMember<[filter: WakeWatchFilter], WakeWatchRow[]> = async (brain, filter) =>
  (await call<WakeWatchRow[]>('listWakeWatches', () => brain.listWakeWatches(filter))).map(r => withDates(r, ['created_at', 'expires_at'] as const));

export const countPendingWakeForgets: StoreMember<[], number> = brain =>
  call('countPendingWakeForgets', () => brain.countPendingWakeForgets());
