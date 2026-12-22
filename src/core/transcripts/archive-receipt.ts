import type { BrainEngine } from '../engine.ts';
import { isTerminalWriteState, type WriteRequestState } from '../persistence/types.ts';
import type { ArchiveLedgerEntry } from './archive.ts';

/**
 * Reads what became of the days the write coordinator accepted for later (`pending`), and makes `ledger` say what is
 * published: a committed day counts like a written one, and one still waiting keeps `pending`. One refused or cancelled
 * goes back to the row it was to replace. When there is none, or some of its pages were published, it keeps its message
 * ids without a hash, so it is written again only from a log that still holds them. Returns the keys settled as published.
 */
export async function settleAcceptedDays(engine: BrainEngine, ledger: Map<string, ArchiveLedgerEntry>): Promise<Set<string>> {
  const settled = new Set<string>();
  if (![...ledger.values()].some(row => row.pending)) return settled;
  const requests = (row?: ArchiveLedgerEntry): string[] => (row?.pending ? [...row.pending.requests, ...requests(row.pending.replaces)] : []);
  const ids = [...ledger.values()].flatMap(requests);
  const states = new Map((await engine.executeRaw<{ id: string; state: WriteRequestState }>('SELECT request_id::text AS id, state FROM persistence_requests WHERE request_id::text = ANY($1::text[])', [ids])).map(r => [r.id, r.state]));
  const settle = (row: ArchiveLedgerEntry): ArchiveLedgerEntry => {
    if (!row.pending) return row;
    const { pending, ...rest } = row;
    const found = pending.requests.map(id => states.get(id));
    if (found.every(state => state === 'committed')) return { ...rest, hash: pending.hash, complete: pending.complete };
    if (found.every(state => state && (state === 'committed' || !isTerminalWriteState(state)))) return row;
    return pending.replaces && !found.includes('committed') ? settle(pending.replaces) : rest;
  };
  for (const [key, row] of ledger) {
    const now = settle(row);
    if (now === row) continue;
    ledger.set(key, now);
    if (now.hash) settled.add(key);
  }
  return settled;
}
