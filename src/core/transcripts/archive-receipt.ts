import type { BrainEngine } from '../engine.ts';
import { isTerminalWriteState, type WriteRequestState } from '../persistence/types.ts';
import type { ArchiveLedgerEntry } from './archive.ts';

/**
 * Reads what became of the days the write coordinator accepted for later (`pending`), and makes `ledger` say what is
 * published: a committed day counts like a written one, and one still waiting keeps `pending`. One that was refused or
 * cancelled, in whole or in part, keeps its message ids without a hash: what is stored for that day may be any earlier
 * version, or nothing. Returns the keys settled as published.
 */
export async function settleAcceptedDays(engine: BrainEngine, ledger: Map<string, ArchiveLedgerEntry>): Promise<Set<string>> {
  const settled = new Set<string>();
  const waiting = [...ledger].filter(([, row]) => row.pending);
  if (!waiting.length) return settled;
  const states = new Map((await engine.executeRaw<{ id: string; state: WriteRequestState }>('SELECT request_id::text AS id, state FROM persistence_requests WHERE request_id::text = ANY($1::text[])',
    [waiting.flatMap(([, row]) => row.pending!.requests)])).map(r => [r.id, r.state]));
  for (const [key, { pending, ...row }] of waiting) {
    const found = pending!.requests.map(id => states.get(id));
    if (found.every(state => state === 'committed')) {
      ledger.set(key, { ...row, hash: pending!.hash, complete: pending!.complete });
      settled.add(key);
    } else if (found.some(state => !state || (state !== 'committed' && isTerminalWriteState(state)))) ledger.set(key, row);
  }
  return settled;
}
