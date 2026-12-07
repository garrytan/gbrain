import type { DigestPlan } from '../core/persistence/graduation-digest.ts';
import { sortKey } from './follow-digest.ts';
import type { SeedProgressIntent } from './seed-progress.ts';

/** The store's sort-key range `[lo, hi)` of an import call's interval `(cursor_before, last_key]`. */
export function intervalBounds(intent: SeedProgressIntent, key: DigestPlan['key'] | undefined): { lo: string | null; hi: string | null } {
  if (!key) return { lo: null, hi: null };
  return {
    lo: intent.cursor_before ? `${sortKey(key, intent.cursor_before).toString('hex')}00` : null,
    hi: `${sortKey(key, intent.last_key).toString('hex')}00`,
  };
}
