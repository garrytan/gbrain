/** Existing native mention and read-log methods; no Rust format or journal changes. */
import { storeCall, type StoreMember } from './common.ts';
import type { MentionStatusRow, MentionRecount } from '../../engine-sql/retrieval-state.ts';
import type { ReadLogRow } from '../../access/read-log.ts';
export const readMentionIndexStatus: StoreMember<[string[]], MentionStatusRow[]> = (brain, sourceIds) =>
  storeCall({ member: 'readMentionIndexStatus' }, () => brain.readMentionIndexStatus({ sourceIds }));
export const recountMentionIndexStatus: StoreMember<[MentionRecount], void> = async (brain, q) => {
  // Native mention-pass writes reserve a five-second overlap. Coverage's SQL recount saves now(),
  // so compensate that native margin while preserving the clock's microseconds.
  const clock: string = await storeCall({ member: 'recountMentionIndexStatus' }, () => brain.readDatabaseClock());
  const fraction = /\.(\d{6})Z$/.exec(clock)?.[1] ?? '000000';
  const countedAt = new Date(Date.parse(clock) + 5_000).toISOString().replace(/\.\d{3}Z$/, `.${fraction}Z`);
  return storeCall({ member: 'recountMentionIndexStatus', sourceId: q.sourceId }, () => brain.recountMentionIndexStatus({ ...q, countedAt }));
};
export const countMentionDueSince: StoreMember<[string, string, number], number> = (brain, sourceId, since, mentionVersion) =>
  storeCall({ member: 'countMentionDueSince', sourceId }, () => brain.countMentionDueSince({ sourceId, since, mentionVersion }));
export const countIndexDuePagesTyped: StoreMember<[string, string[], number, number], number> = (brain, sourceId, types, mentionVersion, version) =>
  storeCall({ member: 'countIndexDuePagesTyped', sourceId }, () => brain.countPagesDueForMentions({ sourceId, mentionVersion, aliases: { types, version } }));
export const insertAccessReadLogRows: StoreMember<[readonly ReadLogRow[]], void> = async (brain, rows) => {
  const result: unknown = await storeCall({ member: 'insertAccessReadLogRows' }, () => brain.insertAccessReadLogRows(rows));
  if (result !== null && result !== undefined) throw Object.assign(new Error('insertAccessReadLogRows expected a null or undefined native answer'), { code: 'store_corrupt' });
};
export const pruneAccessReadLogRows: StoreMember<[number, number], void> = async (brain, days, maxRows) => {
  const result: unknown = await storeCall({ member: 'pruneAccessReadLogRows' }, () => brain.pruneAccessReadLog(days, maxRows));
  if (result !== null && result !== undefined) throw Object.assign(new Error('pruneAccessReadLogRows expected a null or undefined native answer'), { code: 'store_corrupt' });
};
