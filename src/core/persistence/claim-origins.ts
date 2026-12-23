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

/** Whether the first save into a folder claims it by itself; elsewhere every claim is someone's decision. */
export function savesClaimFolders(engine: Partial<Pick<BrainEngine, 'kind'>>): boolean { return engine.kind === 'pglite'; }

/**
 * The source incarnations whose folder a save claimed: a save claims the folder and admits its request in one process,
 * tens of milliseconds apart (0.17 s at most, measured from v0.51 to v0.60 with every core busy). A person's claim ends
 * its process first, so the soonest save after it needs a new one, which takes about a second to open the brain.
 * Requests are never deleted, only compacted. A source that joined a folder claimed earlier leaves no such trace.
 */
export const CLAIMED_BY_SAVE_SQL = `SELECT b.source_incarnation::text AS incarnation FROM persistence_source_bindings b JOIN persistence_worktrees w ON w.id=b.worktree_id
  WHERE EXISTS (SELECT 1 FROM persistence_requests r WHERE r.worktree_id=w.id AND r.source_incarnation=b.source_incarnation
    AND r.created_at>=w.created_at AND r.created_at<w.created_at+interval '500 milliseconds')`;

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
