import type { BrainEngine } from '../engine.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { activatePersistence, quiescence as managedQuiescence, type ActivationReport } from './activation.ts';
import { hostIdFor, existingHostIdFor } from './identity.ts';
import { acquireWorktree, getWorktreeBinding, type WorktreeBinding } from './ownership.ts';
import type { NativeLockHandle } from './native-lock.ts';
import { declarePersistenceProtocol } from './protocol.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots } from './filesystem-guard.ts';
import { assertWriterAdminState, WRITER_INSPECTION_HINT } from './admin-intent.ts';
import { assertWriterAdminLockValue, assertWriterAdminUnlocked, WRITER_ADMIN_LOCK_KEY } from './admin-lock.ts';
import { blockingEffectFrom, blockingEffectHint, blockingRequestHint, notQuiescedError } from './blocking-effects.ts';
import { isRustBrain, isRustClient, rustActivate } from '../shared-skills/rust-publication.ts';
import { NOT_PAGE_EMBEDDING_LEASE } from '../page-embedding-lease.ts';

const registrationRequired = () => opError('writer_registration_required', 'Shared publication requires a registered canonical source root.',
  'No active source has a registered canonical owner, so shared skill publication was not enabled. Check writer status; claiming a source root is a deliberate topology change the operator reviews.',
  { fix: { argv: ['gbrain', 'sources', 'writer', 'status', '--json'], consent: [], actor: 'agent', why: 'Shows each source\'s canonical owner and claim, read-only.', requires_exclusive: false } });

/**
 * A Rust brain is never managed and has no worktree owners: the store runs the same quiescence checks (a live source
 * with a registered root, no cycle lock but page-embedding leases, no queued or recovering request, no queued or
 * recovering effect) and sets the flag in one store write. A refusal carries the message the SQL path's step gives.
 *
 * A reviewed `expectedState` is checked again and the flag written inside one explicit transaction, so no other write
 * in this process (serve's MCP and admin requests included) lands between them. That holds because an explicit Rust
 * transaction holds the store's whole writer (internal/docs/designs/rust-engine/multi-user-server.md, "lock skips that rely on
 * one writer"). Only the owning process reaches the store, so a client is refused before anything runs.
 */
async function activateOnRust(engine: BrainEngine, options: { dryRun?: boolean; expectedState?: string }, quiescence: () => OperationError) {
  if (isRustClient(engine)) {
    throw opError('owner_unavailable', 'Shared publication is activated by the process that owns this brain.',
      'Another gbrain process (such as gbrain serve, a sync or an import) holds this Rust brain, so nothing was activated. Stop it, or run the activation when no other gbrain process holds the brain.',
      { fix: { argv: ['gbrain', 'sources', 'writer', 'status', '--json'], consent: [], actor: 'agent', why: 'Shows writer topology and the admin_state activation must name, read-only.', requires_exclusive: false } });
  }
  const expected = options.expectedState;
  const result = expected === undefined ? await rustActivate(engine, options.dryRun === true)
    : await engine.transaction(async tx => {
      // The reviewed state and the operator's writer-admin lock are both read inside the transaction that writes the flag.
      await assertWriterAdminState(tx, expected);
      assertWriterAdminLockValue(await tx.getConfig(WRITER_ADMIN_LOCK_KEY));
      return rustActivate(tx, options.dryRun === true);
    });
  if ('registration_required' in result) throw registrationRequired();
  if ('legacy_lock' in result) throw managedQuiescence();
  if ('blocked' in result) {
    const blocker = result.blocked;
    const message = blocker.phase === 'managed' ? managedQuiescence().message : quiescence().message;
    throw new OperationError('writer_not_quiesced', message, blocker.kind === 'request'
      ? blockingRequestHint({ ...blocker, operation: blocker.operation ?? '' }) : blockingEffectHint(blockingEffectFrom(blocker)));
  }
  return result;
}

export async function activateSharedSkillPersistence(engine: BrainEngine,
  options: { confirmQuiesced?: boolean; dryRun?: boolean; expectedState?: string } = {}): Promise<{ activated: boolean; protocol_version: 2; filesystem_sources: number; drift_audit?: ActivationReport['drift_audit'] }> {
  const quiescence = () => new OperationError('writer_not_quiesced',
    'Stop and exclude older canonical writers and direct-file skill servers before enabling shared skill publication.',
    'Run this activation on every canonical owner only after verifying process shutdown and canonical-root write access.');
  if (options.confirmQuiesced !== true) throw quiescence();
  if (isRustBrain(engine)) return activateOnRust(engine, options, quiescence);
  const hostId = options.dryRun || options.expectedState !== undefined ? existingHostIdFor(engine) : hostIdFor(engine);
  const loadBindings = async (tx: BrainEngine): Promise<WorktreeBinding[]> => {
    // The binding order never reaches output: it only picks the first row per worktree to lock, and the identity check compares two reads in this same order.
    const roots = await tx.executeRaw<{ source_id: string }>(`SELECT b.source_id FROM persistence_source_bindings b
      JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation WHERE NOT s.archived ORDER BY b.worktree_id,b.source_id`);
    const bindings: WorktreeBinding[] = [];
    for (const root of roots) {
      const binding = await getWorktreeBinding(tx, root.source_id, hostId);
      if (!binding || binding.owner_host_id !== hostId || binding.state !== 'active' || !binding.local_path) throw quiescence();
      bindings.push(binding);
    }
    if (!bindings.length) throw registrationRequired();
    return bindings;
  };
  const initial = await loadBindings(engine);
  const base = await activatePersistence(engine, { confirmQuiesced: true,
    dryRun: options.expectedState !== undefined || options.dryRun, expectedState: options.expectedState });
  if (options.expectedState !== undefined && !base.enabled) throw new OperationError('writer_registration_required',
    'Activate managed persistence first, then review fresh writer status before enabling shared skills.', WRITER_INSPECTION_HINT);
  const locks: NativeLockHandle[] = [];
  try {
    for (const binding of [...new Map(initial.map(row => [row.worktree_id, row])).values()]) {
      const lock = await acquireWorktree(binding, 0, undefined, engine, { yieldLanes: true, restamp: false });
      if (!lock) throw quiescence();
      locks.push(lock);
    }
    return await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('synchronous_commit','on',true),set_config('lock_timeout','1s',true)");
      await assertWriterAdminState(tx, options.expectedState);
      await tx.executeRaw('SELECT singleton FROM persistence_brain WHERE singleton=1 FOR UPDATE');
      await declarePersistenceProtocol(tx);
      await assertWriterAdminUnlocked(tx);
      await tx.executeRaw('SELECT id FROM persistence_worktrees ORDER BY id FOR UPDATE');
      await tx.lockAllSourceRows('share');
      await tx.executeRaw('LOCK TABLE gbrain_cycle_locks IN SHARE MODE');
      const current = await loadBindings(tx);
      const identity = (rows: WorktreeBinding[]) => JSON.stringify(rows.map(row => [row.source_id, row.source_incarnation, row.worktree_id,
        row.owner_host_id, String(row.owner_epoch), String(row.topology_generation), row.relative_path, row.local_path, row.coordination_path]));
      if (identity(current) !== identity(initial)
        || (await tx.executeRaw(`SELECT id FROM gbrain_cycle_locks WHERE ${NOT_PAGE_EMBEDDING_LEASE} LIMIT 1`)).length) throw quiescence();
      if ((await tx.executeRaw("SELECT id FROM persistence_requests WHERE state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL LIMIT 1")).length
        || (await tx.executeRaw("SELECT id FROM persistence_effects WHERE state IN ('queued','running') OR recovery IS NOT NULL LIMIT 1")).length) {
        throw await notQuiescedError(tx, quiescence().message, { queuedEffects: true });
      }
      if (options.dryRun) return { activated: false, protocol_version: 2, filesystem_sources: current.length,
        ...(base.drift_audit ? { drift_audit: base.drift_audit } : {}) };
      for (const binding of current) await tx.executeRaw(`INSERT INTO persistence_writer_protocols(worktree_id,host_id,owner_epoch,protocol_version)
        VALUES($1::uuid,$2::uuid,$3,2) ON CONFLICT(worktree_id,host_id) DO UPDATE SET
        owner_epoch=excluded.owner_epoch,protocol_version=2,registered_at=now()`, [binding.worktree_id, hostId, binding.owner_epoch]);
      await tx.executeRaw("SELECT set_config('gbrain.writer_quiesced','true',true)");
      await tx.executeRaw('UPDATE persistence_brain SET writer_protocol_floor=2,skill_bundles_enabled=true WHERE singleton=1');
      await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
      return { activated: true, protocol_version: 2, filesystem_sources: current.length };
    });
  } finally { for (const lock of locks.reverse()) await lock.release(); }
}
