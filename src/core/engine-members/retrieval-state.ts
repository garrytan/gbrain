import type { MentionStatusRow, MentionRecount } from '../engine-sql/retrieval-state.ts';
import type { ReadLogRow } from '../access/read-log.ts';
export interface RetrievalStateMembers {
  readMentionIndexStatus(sourceIds: string[]): Promise<MentionStatusRow[]>;
  recountMentionIndexStatus(q: MentionRecount): Promise<void>;
  countMentionDueSince(sourceId: string, since: string, version: number): Promise<number>;
  countIndexDuePagesTyped(sourceId: string, types: string[], mentionVersion: number, aliasVersion: number): Promise<number>;
  insertAccessReadLogRows(rows: readonly ReadLogRow[]): Promise<void>;
  pruneAccessReadLogRows(days: number, maxRows: number): Promise<void>;
}
