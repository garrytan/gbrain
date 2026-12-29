/**
 * #6122: a source claimed on a brain whose managed persistence was never
 * activated. The claim (a source binding plus its worktree and host binding)
 * fences classic sync (`sync-authority.ts` refuses `writer_coordinator_required`)
 * but nothing publishes through it, so `gbrain sources writer deactivate` on
 * such a brain releases it: once nothing is queued, running or recovering
 * (the same blockers as a managed deactivation), one transaction marks the
 * claimed worktrees `retired` (rows kept, as deactivation does), deletes the
 * source and host bindings and records a committed `writer_deactivate`
 * topology change (`outcome.pre_activation: true`) naming the worktrees and
 * roots, so the retired-marker cleanup removes this host's claim markers.
 * The brain stays classic and its `mode_epoch` does not move. The topology change
 * needs the administering CLI registration, which a never-activated brain may lack;
 * it is created (idempotently, as activation would) for the trusted local caller.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { acquireWorktree, getWorktreeBinding, readPersistenceBrain, type WorktreeBinding } from './ownership.ts';
import { currentVerifiedLocalWriter, registerLocalWriter, existingHostIdFor } from './identity.ts';
import type { NativeLockHandle } from './native-lock.ts';
import { assertPhysicalRoot, REPAIRED_BY_WRITE } from './physical-root-record.ts';
import { assertWriterAdminState } from './admin-intent.ts';
import { assertWriterAdminUnlocked } from './admin-lock.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots } from './filesystem-guard.ts';
import { recordTopologyChange } from './topology-receipts.ts';
import { lockTopologyPrincipal, topologyPrincipal } from './topology-locks.ts';
import type { RawSqlEngine } from './model.ts';
import { CLAIM_ORIGINS_KEY, CLAIMED_BY_SAVE_SQL, parseClaimOrigins, savesClaimFolders } from './claim-origins.ts';

export interface PreActivationClaim { source_id: string; worktree_id: string; roots: string[] }

/** Every source binding of the brain with its worktree's roots. Read-only. */
export async function preActivationClaims(engine: RawSqlEngine): Promise<PreActivationClaim[]> {
  const rows = await engine.executeRaw<{ source_id: string; worktree_id: string; root: string | null }>(`SELECT b.source_id, b.worktree_id::text AS worktree_id, h.local_path AS root
    FROM persistence_source_bindings b LEFT JOIN persistence_host_bindings h ON h.worktree_id=b.worktree_id ORDER BY b.source_id, h.local_path`);
  const claims = new Map<string, PreActivationClaim>();
  for (const row of rows) {
    const claim = claims.get(row.source_id) ?? { source_id: row.source_id, worktree_id: row.worktree_id, roots: [] };
    if (row.root && !claim.roots.includes(row.root)) claim.roots.push(row.root);
    claims.set(row.source_id, claim);
  }
  return [...claims.values()];
}

export type ClaimRefusal = 'claimed_on_purpose' | 'claim_origin_unknown' | 'folder_replaced' | 'postgres' | 'other_host';
/** Why the claim refuses, as the sync refusal and doctor say it. */
export const CLAIM_REFUSAL_WHY: Record<ClaimRefusal, string> = {
  claimed_on_purpose: 'it was claimed for managed writing, which was never turned on',
  claim_origin_unknown: 'it was claimed before gbrain recorded who claims a folder, and nothing shows that a save claimed it',
  folder_replaced: 'a different folder stands there than the one gbrain claimed',
  postgres: 'it was claimed for managed writing, which was never turned on',
  other_host: 'another machine or gbrain home owns it',
};
/** `inferred`: no record says who made the claim (`CLAIMED_BY_SAVE_SQL`). */
export interface FolderClaim { sourceId: string; binding: WorktreeBinding | null; refusal: ClaimRefusal | null; inferred: boolean }

/** Every claimed source of a brain whose managed writing is off, with why classic sync still refuses it, if it does (#13375). */
export async function classicSyncClaims(engine: RawSqlEngine & Partial<Pick<BrainEngine, 'kind' | 'getConfig'>>): Promise<FolderClaim[]> {
  const claimed = await preActivationClaims(engine);
  if (!claimed.length) return [];
  const origins = parseClaimOrigins(await engine.getConfig?.(CLAIM_ORIGINS_KEY));
  const hostId = existingHostIdFor(engine as BrainEngine);
  const claims = await Promise.all(claimed.map(async ({ source_id, worktree_id }) =>
    ({ sourceId: source_id, worktreeId: worktree_id, binding: await getWorktreeBinding(engine, source_id, hostId) })));
  const byPerson = new Set(claims.filter(({ binding }) => binding && origins?.[binding.source_incarnation] === 'person').map(claim => claim.worktreeId));
  const bySave = new Set(Object.keys(origins ?? {}).filter(incarnation => origins![incarnation] === 'save'));
  if (origins && savesClaimFolders(engine) && claims.some(({ binding }) => binding && !origins[binding.source_incarnation])) {
    for (const { incarnation } of await engine.executeRaw<{ incarnation: string }>(CLAIMED_BY_SAVE_SQL)) bySave.add(incarnation);
  }
  return claims.map(({ sourceId, worktreeId, binding }) => ({ sourceId, binding, inferred: !binding || !origins?.[binding.source_incarnation],
    refusal: !savesClaimFolders(engine) ? 'postgres' : byPerson.has(worktreeId) ? 'claimed_on_purpose' : !binding?.local_path || !hostId || binding.owner_host_id !== hostId ? 'other_host'
      : !bySave.has(binding.source_incarnation) ? 'claim_origin_unknown' : replaced(binding, binding.local_path) ? 'folder_replaced' : null }));
}

/** A different directory now stands at the claimed path. A missing one is sync's own error, a new device number or a lost reservation is repaired by the lock. */
function replaced(binding: WorktreeBinding, path: string): boolean {
  if (!existsSync(path)) return false;
  try { assertPhysicalRoot(path, { worktreeId: binding.worktree_id, coordinationPath: binding.coordination_path }); return false; }
  catch (error) { return !(error instanceof OperationError) || !REPAIRED_BY_WRITE.includes(error.detail ?? ''); }
}

/**
 * Releases every pre-activation claim; the caller has checked that the brain is
 * disabled and that nothing blocks. `blockers` re-runs inside the transaction.
 */
export async function releasePreActivationClaims(engine: BrainEngine, opts: { expectedState?: string; requestId?: string;
  blocked: (tx: BrainEngine) => Promise<OperationError | null> }): Promise<PreActivationClaim[]> {
  // A never-activated brain may have no CLI writer registration yet (activation creates it); the trusted local
  // operator running deactivate gets the same one, so the topology change has its administering principal.
  if (!currentVerifiedLocalWriter()) await registerLocalWriter(engine, 'cli');
  const principal = await topologyPrincipal(engine);
  const requestId = opts.requestId ?? randomUUID();
  const hostId = existingHostIdFor(engine);
  const locks: NativeLockHandle[] = [];
  try {
    // Native worktree locks precede the transaction, as in activation and deactivation.
    const locked = new Set<string>();
    for (const claim of await preActivationClaims(engine)) {
      const binding = await getWorktreeBinding(engine, claim.source_id, hostId);
      if (!binding || binding.owner_host_id !== hostId || !binding.local_path || locked.has(binding.worktree_id)) continue;
      locked.add(binding.worktree_id);
      // #5914: the release publishes nothing, so it needs the native lock and the reservation's worktree id and token, not the inode of a recreated directory.
      const lock = await acquireWorktree(binding, 0, undefined, undefined, { yieldLanes: true, identity: 'reservation' });
      if (!lock) throw new OperationError('writer_lock_unavailable', `A local process holds the worktree lock of claimed source '${claim.source_id}'.`,
        'Stop the gbrain process on this host that holds it (gbrain serve or autopilot), then rerun deactivate.');
      locks.push(lock);
    }
    return await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('lock_timeout','5000ms',true),set_config('synchronous_commit','on',true)");
      const brain = await readPersistenceBrain(tx, { lock: 'update' });
      await assertWriterAdminState(tx, opts.expectedState);
      await assertWriterAdminUnlocked(tx);
      if (brain.enabled) throw opError('writer_admin_state_changed', 'Managed persistence was activated concurrently; no claim was released.',
        'Another process activated managed persistence while this release ran, so the claims now belong to the managed writer. Review the brain-wide deactivation preview before deciding anything else.',
        { fix: readFix('Previews the brain-wide deactivation and its blockers; changes nothing.', { argv: ['gbrain', 'sources', 'writer', 'deactivate', '--dry-run', '--json'] }) });
      await tx.executeRaw('SELECT id FROM persistence_worktrees ORDER BY id FOR UPDATE');
      await tx.executeRaw('SELECT id FROM sources ORDER BY id FOR UPDATE');
      const refused = await opts.blocked(tx);
      if (refused) throw refused;
      const claims = await preActivationClaims(tx);
      if (!claims.length) return [];
      const worktrees = [...new Set(claims.map(claim => claim.worktree_id))];
      await tx.executeRaw("UPDATE persistence_worktrees SET state='retired' WHERE id=ANY($1::uuid[]) AND state<>'retired'", [worktrees]);
      await tx.executeRaw('DELETE FROM persistence_source_bindings');
      await tx.unsetConfig(CLAIM_ORIGINS_KEY);
      await tx.executeRaw('DELETE FROM persistence_host_bindings WHERE worktree_id=ANY($1::uuid[])', [worktrees]);
      const retired = worktrees.map(id => ({ id, roots: [...new Set(claims.filter(claim => claim.worktree_id === id).flatMap(claim => claim.roots))] }));
      await lockTopologyPrincipal(tx, principal);
      await recordTopologyChange(tx, { principal, requestId, intent: { operation: 'writer_deactivate' }, operation: 'writer_deactivate', sourceId: '*',
        incarnation: null, worktrees }, { brain_id: brain.brain_id, pre_activation: true, mode_epoch: Number(brain.mode_epoch), worktrees: retired,
        source_roots: retired.flatMap(worktree => worktree.roots), sources: claims.map(claim => claim.source_id) });
      await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
      return claims;
    });
  } finally { for (const lock of locks.reverse()) await lock.release(); }
}
