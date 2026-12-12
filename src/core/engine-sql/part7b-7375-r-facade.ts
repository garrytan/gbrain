/** Part 7b (7.3 purge, 7.5 repair): the SQL facade of group r, merged into Part7b7375SqlMembers (part7b-7375-facade.ts). */
import type { BrainEngine } from '../engine.ts';
import { Part7b7375Base } from './part7b-7375-base.ts';
import * as r from './part7b-7375-r.ts';

export class Part7b7375RepairSqlMembers extends Part7b7375Base {
  readRepairCursor(fingerprint: string) { return r.readRepairCursor(this._part7bSql, fingerprint); }
  writeRepairCursor(fingerprint: string, record: unknown) { return r.writeRepairCursor(this._part7bSql, fingerprint, record); }
  deleteRepairCursor(fingerprint: string) { return r.deleteRepairCursor(this._part7bSql, fingerprint); }
  readJournalCounterTotals(keys: readonly string[]) { return r.readJournalCounterTotals(this._part7bSql, keys); }
  listRequestStates(principalKind: string, principalId: string, requestIds: readonly string[]) { return r.listRequestStates(this._part7bSql, principalKind, principalId, requestIds); }
}

export interface Part7b7375RepairSqlMembers extends Pick<BrainEngine, 'executeRaw'> {}
