import type { BrainEngine } from '../engine.ts';
import { resolvePendingDay, type ArchiveLedgerEntry, type ResolvedPendingDay } from './archive-pending.ts';

/**
 * Makes `ledger` say what is published before a run reads it: a day whose accepted write went through counts like a written
 * one. Returns those days as resolved; their rows are not stored yet (persistSettledLedger).
 */
export async function promotePublishedDays(engine: BrainEngine, sourceId: string, ledger: Map<string, ArchiveLedgerEntry>, pageExists: Parameters<typeof resolvePendingDay>[3]): Promise<Map<string, ResolvedPendingDay>> {
  const published = new Map<string, ResolvedPendingDay>();
  for (const [key, row] of [...ledger].filter(([, row]) => row.pending)) {
    const resolved = await resolvePendingDay(engine, sourceId, row, pageExists);
    if (resolved.pendingState !== 'committed') continue;
    ledger.set(key, resolved.effectiveBefore!);
    published.set(key, resolved);
  }
  return published;
}

const ORDINARY_DAY = 'run:';

/**
 * The days whose list page (conversations/days/<day>) still has to be written, kept in a config row. A day only an
 * ordinary run touched is stored a second time as `run:<day>` (an older gbrain skips that entry). Any other may come from
 * a backfill, also one of an older gbrain, so the run that writes its page later holds the embedding for approval.
 */
export function readIndexDays(value: string | null): { days: string[]; held: Set<string> } {
  let stored: unknown;
  try { stored = JSON.parse(value ?? '[]'); } catch { stored = []; }
  const entries = new Set(Array.isArray(stored) ? stored : []);
  const days = [...entries].filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
  return { days, held: new Set(days.filter(day => !entries.has(ORDINARY_DAY + day))) };
}

export const storeIndexDays = (days: Iterable<string>, held: (day: string) => boolean): string =>
  JSON.stringify([...days].sort().flatMap(day => (held(day) ? [day] : [day, ORDINARY_DAY + day])));
