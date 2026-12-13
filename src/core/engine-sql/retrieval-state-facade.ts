import type { BrainEngine } from '../engine.ts';
import * as state from './retrieval-state.ts';
import type { ReadLogRow } from '../access/read-log.ts';
/** Installed beside the existing SQL facades, preserving each original executor. */
export class RetrievalStateSqlMembers {
  readMentionIndexStatus(sourceIds: string[]) { return state.readMentionIndexStatus(this, sourceIds); }
  recountMentionIndexStatus(q: state.MentionRecount) { return state.recountMentionIndexStatus(this, q); }
  countMentionDueSince(sourceId: string, since: string, version: number) { return state.countMentionDueSince(this, sourceId, since, version); }
  countIndexDuePagesTyped(sourceId: string, types: string[], mentionVersion: number, aliasVersion: number) { return state.countIndexDuePagesTyped(this, sourceId, types, mentionVersion, aliasVersion); }
  insertAccessReadLogRows(rows: readonly ReadLogRow[]) { return state.insertAccessReadLogRows(this, rows); }
  pruneAccessReadLogRows(days: number, maxRows: number) { return state.pruneAccessReadLogRows(this, days, maxRows); }
}
export interface RetrievalStateSqlMembers extends BrainEngine {}
