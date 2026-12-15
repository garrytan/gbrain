import type { BrainEngine } from '../engine.ts';
import * as state from './retrieval-state.ts';
import type { ReadLogRow } from '../access/read-log.ts';
/** Installed beside the existing SQL facades, preserving each original executor. */
export class RetrievalStateSqlMembers {
  insertAccessReadLogRows(rows: readonly ReadLogRow[]) { return state.insertAccessReadLogRows(this, rows); }
  pruneAccessReadLogRows(days: number, maxRows: number) { return state.pruneAccessReadLogRows(this, days, maxRows); }
}
export interface RetrievalStateSqlMembers extends BrainEngine {}
