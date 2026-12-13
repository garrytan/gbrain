/** Existing native mention and read-log methods; no Rust format or journal changes. */
import { storeCall, type StoreMember } from './common.ts';
import type { MentionStatusRow, MentionRecount } from '../../engine-sql/retrieval-state.ts';
import type { ReadLogRow } from '../../access/read-log.ts';
export const readMentionIndexStatus: StoreMember<[string[]], MentionStatusRow[]> = (brain, sourceIds) =>
  storeCall({ member: 'readMentionIndexStatus' }, () => brain.readMentionIndexStatus({ sourceIds }));
export const recountMentionIndexStatus: StoreMember<[MentionRecount], void> = (brain, q) =>
  storeCall({ member: 'recountMentionIndexStatus', sourceId: q.sourceId }, () => brain.recountMentionIndexStatus(q));
export const countMentionDueSince: StoreMember<[string, string, number], number> = (brain, sourceId, since, mentionVersion) =>
  storeCall({ member: 'countMentionDueSince', sourceId }, () => brain.countMentionDueSince({ sourceId, since, mentionVersion }));
export const countIndexDuePagesTyped: StoreMember<[string, string[], number, number], number> = (brain, sourceId, types, mentionVersion, version) =>
  storeCall({ member: 'countIndexDuePagesTyped', sourceId }, () => brain.countPagesDueForMentions({ sourceId, mentionVersion, aliases: { types, version } }));
export const insertAccessReadLogRows: StoreMember<[readonly ReadLogRow[]], void> = (brain, rows) =>
  storeCall({ member: 'insertAccessReadLogRows' }, () => brain.insertAccessReadLogRows(rows));
export const pruneAccessReadLogRows: StoreMember<[number, number], void> = (brain, days, maxRows) =>
  storeCall({ member: 'pruneAccessReadLogRows' }, () => brain.pruneAccessReadLog(days, maxRows));
