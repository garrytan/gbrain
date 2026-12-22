import type { BrainEngine } from '../engine.ts';
import { isTerminalWriteState, type WriteRequestState } from '../persistence/types.ts';
import type { ArchiveLedgerEntry } from './archive.ts';

/**
 * Reads what became of the days the write coordinator accepted for later (`pending`), and makes `ledger` say what is
 * published: a committed day counts like a written one, and one of which any part still waits keeps `pending`. One that was
 * refused or cancelled, in whole or in part, keeps its message ids without a hash once nothing of it waits any more: what
 * is stored for that day may be any earlier version, or nothing. Returns the keys settled as published.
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
    } else if (found.every(state => !state || isTerminalWriteState(state))) ledger.set(key, row);
  }
  return settled;
}

const HELD_DAY = 'held:';

/**
 * The days whose list page (conversations/days/<day>) still has to be written, kept in a config row. A day a backfill
 * touched is stored a second time as `held:<day>` (an older gbrain skips that entry), so the run that writes the page
 * later still holds its embedding for approval.
 */
export function readIndexDays(value: string | null): { days: string[]; held: Set<string> } {
  let stored: unknown;
  try { stored = JSON.parse(value ?? '[]'); } catch { stored = []; }
  const entries = (Array.isArray(stored) ? stored : []).filter((d): d is string => typeof d === 'string');
  const daysOf = (prefix: string) => entries.filter(d => d.startsWith(prefix)).map(d => d.slice(prefix.length)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
  return { days: daysOf(''), held: new Set(daysOf(HELD_DAY)) };
}

export const storeIndexDays = (days: Iterable<string>, held: (day: string) => boolean): string =>
  JSON.stringify([...days].sort().flatMap(day => (held(day) ? [day, HELD_DAY + day] : [day])));
