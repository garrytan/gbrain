import type { BrainEngine } from '../engine.ts';
import { isTerminalWriteState, type WriteRequestState } from '../persistence/types.ts';
import type { ArchiveLedgerEntry } from './archive.ts';

/**
 * A day the write coordinator accepted for later: its page counts as archived, so a shorter log never replaces it.
 * `row` is the ledger row once every request is published. Null when a request was refused or cancelled, or when the
 * row is not waiting for one: that day is written again.
 */
export async function acceptedDay(engine: BrainEngine, row: ArchiveLedgerEntry | undefined): Promise<{ hash: string; row?: ArchiveLedgerEntry } | null> {
  if (!row?.pending || row.hash) return null;
  const { pending, ...rest } = row;
  const states = (await engine.executeRaw<{ state: WriteRequestState }>('SELECT state FROM persistence_requests WHERE request_id::text = ANY($1::text[])', [pending.requests])).map(r => r.state);
  if (states.length !== pending.requests.length || states.some(s => s !== 'committed' && isTerminalWriteState(s))) return null;
  return { hash: pending.hash, ...(states.every(s => s === 'committed') ? { row: { ...rest, hash: pending.hash, complete: pending.complete } } : {}) };
}
