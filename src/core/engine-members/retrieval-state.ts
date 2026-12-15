import type { ReadLogRow } from '../access/read-log.ts';
export interface RetrievalStateMembers {
  insertAccessReadLogRows(rows: readonly ReadLogRow[]): Promise<void>;
  pruneAccessReadLogRows(days: number, maxRows: number): Promise<void>;
}
