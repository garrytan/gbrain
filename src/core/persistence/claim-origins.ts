/**
 * #13375: who claimed each source while managed writing is off, as a JSON object of source incarnation to `save` (the
 * claim a save makes by itself) or `person` (`gbrain sources writer claim`). Classic sync runs under a `save` claim
 * (claimed-sync.ts) and keeps refusing a `person` one. Claims made before this record existed have no entry; they are
 * judged by `CLAIMED_BY_SAVE_SQL`. A value that can't be read counts every claim as a person's, and is left as it is.
 * Deactivation, which releases every claim, clears the record.
 */
import type { BrainEngine } from '../engine.ts';

export const CLAIM_ORIGINS_KEY = 'persistence.claim_origins';
export type ClaimOrigin = 'save' | 'person';

/**
 * The worktrees a save claimed: it claims the folder and admits its request in the same call, so a request follows the
 * worktree's creation at once. Requests are never deleted, only compacted. A person's claim has no such request, unless
 * they saved within the minute.
 */
export const CLAIMED_BY_SAVE_SQL = `SELECT w.id::text AS id FROM persistence_worktrees w WHERE EXISTS (SELECT 1 FROM persistence_requests r
  WHERE r.worktree_id=w.id AND r.created_at>=w.created_at AND r.created_at<w.created_at+interval '1 minute')`;

/** Null when the stored value can't be read. */
export function parseClaimOrigins(value: string | null | undefined): Record<string, ClaimOrigin> | null {
  if (value == null) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return Object.values(parsed).every(origin => origin === 'save' || origin === 'person') ? parsed as Record<string, ClaimOrigin> : null;
  } catch { return null; }
}

export async function recordClaimOrigin(tx: Pick<BrainEngine, 'getConfig' | 'setConfig'>, incarnation: string, origin: ClaimOrigin): Promise<void> {
  const origins = parseClaimOrigins(await tx.getConfig(CLAIM_ORIGINS_KEY));
  if (origins && origins[incarnation] !== origin) await tx.setConfig(CLAIM_ORIGINS_KEY, JSON.stringify({ ...origins, [incarnation]: origin }));
}
