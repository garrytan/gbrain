import { readSchemaVersion } from '../search/private-visibility.ts';
import { ledgerMarksSql } from './withdrawal-schema.ts';

/** The schema version (migration v361) that adds `marks` to the ledgers and creates gbrain_fact_marks; a literal so the CLI dispatcher never loads a migration module. */
export const LEDGER_MARKS_SINCE = 361;

/** `ledgerMarksSql` for a read, which can run on a brain before that migration (a mounted or a read-only one): every row there covers every spelling. */
export function readLedgerMarksSql(l: string, text: string): string {
  const schema = readSchemaVersion();
  return schema !== undefined && schema < LEDGER_MARKS_SINCE ? 'true' : ledgerMarksSql(l, text);
}
