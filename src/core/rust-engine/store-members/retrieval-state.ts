/** Existing native read-log methods; no Rust format or journal changes. */
import { storeCall, type StoreMember } from './common.ts';
import type { ReadLogRow } from '../../access/read-log.ts';
export const insertAccessReadLogRows: StoreMember<[readonly ReadLogRow[]], void> = async (brain, rows) => {
  const result: unknown = await storeCall({ member: 'insertAccessReadLogRows' }, () => brain.insertAccessReadLogRows(rows));
  if (result !== null && result !== undefined) throw Object.assign(new Error('insertAccessReadLogRows expected a null or undefined native answer'), { code: 'store_corrupt' });
};
export const pruneAccessReadLogRows: StoreMember<[number, number], void> = async (brain, days, maxRows) => {
  const result: unknown = await storeCall({ member: 'pruneAccessReadLogRows' }, () => brain.pruneAccessReadLog(days, maxRows));
  if (result !== null && result !== undefined) throw Object.assign(new Error('pruneAccessReadLogRows expected a null or undefined native answer'), { code: 'store_corrupt' });
};
