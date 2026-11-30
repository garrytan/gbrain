import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { SqlEngine } from './model.ts';
import { repairWedgedReservation, resolveCoordinationLock } from './coordination-lock.ts';
import { canonicalFilesystemPath } from './root-registry.ts';
import type { OperationError } from '../ops/contract.ts';
import { ownershipReservationMissingError } from './owner-marker.ts';
import { adoptTransferredRootStamp, assertNoPhysicalRootOverlap, assertPhysicalRoot, assertPhysicalRootStamp, describeMovedPhysicalRoot, lostReservationStamp, PHYSICAL_ROOT_MARKER, physicalRootDeviceChange, physicalRootError,
  physicalRootMovedError, physicalRootMovedRefusal, readPhysicalRootReservation, readPhysicalRootStamp, reservePhysicalRootRecord, restampPhysicalRootDevice, samePhysicalBirth, writePhysicalRootStamp,
  type MovedPhysicalRoot, type PhysicalRootReservation } from './physical-root-record.ts';
import type { WriterAdminStore } from '../engine-sql/writer-admin.ts';
import { inspectPhysicalRootRecovery, repairPhysicalRoot, type PhysicalRootRecovery } from './physical-root-recovery.ts';
import { hardenedGitSync } from '../hardened-git.ts';
import { readLivePassRows } from './sync-pass-row.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { existingLocalHostId, localHostIdentity, readMachineId } from './identity.ts';

export { assertPhysicalRoot, isPhysicalRootMetadata, readPhysicalRootReservation } from './physical-root-record.ts';
export interface PhysicalRootClaim { hostId: string; worktreeId?: string; coordinationPath?: string; }
/**
 * The database facts a root claim checks: the brain id, a worktree's owner and state, and its host binding. The
 * default reads them with SQL on `tx`; the unmanaged claim passes its claim store (engine-sql/worktree-claim.ts), so a
 * Rust brain answers them from its binding records.
 */
export interface PhysicalRootFacts {
  brainId(): Promise<string | null>;
  worktree(id: string): Promise<{ owner_host_id: string | null; state: string } | null>;
  hostBinding(worktreeId: string, hostId: string): Promise<{ local_path: string; coordination_path: string } | null>;
}
function sqlPhysicalRootFacts(tx: SqlEngine): PhysicalRootFacts {
  return {
    async brainId() {
      const [brain] = await tx.executeRaw<{ brain_id: string }>('SELECT brain_id FROM persistence_brain WHERE singleton=1');
      return brain?.brain_id ?? null;
    },
    async worktree(id) {
      const [row] = await tx.executeRaw<{ owner_host_id: string | null; state: string }>('SELECT owner_host_id,state FROM persistence_worktrees WHERE id=$1::uuid', [id]);
      return row ?? null;
    },
    async hostBinding(worktreeId, hostId) {
      const [row] = await tx.executeRaw<{ local_path: string; coordination_path: string }>(
        'SELECT local_path,coordination_path FROM persistence_host_bindings WHERE worktree_id=$1::uuid AND host_id=$2::uuid', [worktreeId, hostId]);
      return row ?? null;
    },
  };
}
async function brainIdentity(facts: Pick<PhysicalRootFacts, 'brainId'>): Promise<string> {
  const brainId = await facts.brainId();
  if (!brainId) throw physicalRootError();
  return brainId;
}
/**
 * Caller holds the brain/topology transaction guard. The private shared-path
 * reservation is a veto, never database ownership authority. It is deliberately
 * retained after a transaction rollback or process death.
 */
export async function reservePhysicalRoot(tx: SqlEngine, path: string, opts: PhysicalRootClaim,
  facts: PhysicalRootFacts = sqlPhysicalRootFacts(tx)): Promise<PhysicalRootReservation> {
  const root = canonicalFilesystemPath(path), brainId = await brainIdentity(facts);
  await repairWedgedReservation(facts, root, opts.hostId);
  const previous = readPhysicalRootReservation(root);
  const worktreeId = opts.worktreeId ?? previous?.worktreeId ?? randomUUID();
  const coordinationPath = opts.coordinationPath ?? resolveCoordinationLock(root, worktreeId, { reservation: previous?.coordinationPath }, opts.hostId).path;
  // A copied marker without its original sibling reservation is not a new root; a moved checkout is named, path-free (#8625).
  // #10260: a stamp that still identifies this exact directory lost only its reservation, which the plain self-transfer re-creates.
  if (!previous && existsSync(join(root, PHYSICAL_ROOT_MARKER))) throw await movedPhysicalRoot(tx, root, opts.hostId) ? physicalRootMovedError()
    : lostReservationStamp(root, { brainId }) ? ownershipReservationMissingError() : physicalRootError();
  const reservation = previous ?? reservePhysicalRootRecord(root, { brainId, worktreeId, hostId: opts.hostId, coordinationPath });
  if (reservation.brainId !== brainId || reservation.worktreeId !== worktreeId || reservation.coordinationPath !== coordinationPath) throw physicalRootError();
  const owner = await facts.worktree(worktreeId);
  if (owner ? owner.owner_host_id !== opts.hostId : reservation.hostId !== opts.hostId) throw physicalRootError('Another host owns or has prepared this physical checkout.');
  assertNoPhysicalRootOverlap(root);
  return reservation;
}
/**
 * #8625: the file evidence of a moved checkout at `path`, accepted only when this brain recorded it: the stamp's brain,
 * its worktree owned by `hostId`, and that worktree's host binding still at the recorded root. Read-only.
 */
export async function movedPhysicalRoot(tx: SqlEngine, path: string, hostId: string | null):
  Promise<(MovedPhysicalRoot & { members: Array<{ sourceId: string; relativePath: string }> }) | null> {
  const moved = describeMovedPhysicalRoot(canonicalFilesystemPath(path));
  if (!moved || !hostId) return null;
  const [row] = await tx.executeRaw<{ brain_id: string; owner_host_id: string | null; local_path: string | null }>(`SELECT brain_id::text AS brain_id,
    (SELECT owner_host_id::text FROM persistence_worktrees WHERE id=$1::uuid) AS owner_host_id,
    (SELECT local_path FROM persistence_host_bindings WHERE worktree_id=$1::uuid AND host_id=$2::uuid) AS local_path
    FROM persistence_brain WHERE singleton=1`, [moved.worktreeId, hostId]);
  if (row?.brain_id !== moved.brainId || row.owner_host_id !== hostId || row.local_path !== moved.recorded) return null;
  const members = await tx.executeRaw<{ source_id: string; relative_path: string }>(
    'SELECT source_id,relative_path FROM persistence_source_bindings WHERE worktree_id=$1::uuid ORDER BY source_id COLLATE "C"', [moved.worktreeId]);
  return { ...moved, members: members.map(member => ({ sourceId: member.source_id, relativePath: member.relative_path })) };
}
/** #8625: the full moved-checkout refusal for a trusted local caller (paths, worktree, exit); null when `root` is no moved checkout of this host, or not of `recorded`. */
export async function movedPhysicalRootRefusal(tx: SqlEngine, root: string, exit: { sourceId: string; operation: 'add' | 'claim' | 'rebind' }, hostId: string | null,
  recorded?: string): Promise<OperationError | null> {
  const moved = await movedPhysicalRoot(tx, root, hostId);
  if (!moved || recorded !== undefined && moved.recorded !== recorded) return null;
  return physicalRootMovedRefusal(moved, { ...exit, members: moved.members });
}
/** Existing bindings require their stamp; only a never-committed original claim may finish creating it. */
export async function claimPhysicalRoot(tx: SqlEngine, path: string, opts: PhysicalRootClaim,
  facts: PhysicalRootFacts = sqlPhysicalRootFacts(tx)): Promise<PhysicalRootReservation> {
  const reservation = await reservePhysicalRoot(tx, path, opts, facts);
  const owner = await facts.worktree(reservation.worktreeId);
  if (owner && owner.state !== 'active') throw physicalRootError('Finish the prepared transfer or recovery before claiming this root.');
  const bound = await facts.hostBinding(reservation.worktreeId, opts.hostId);
  if (bound) {
    if (bound.local_path !== reservation.root || bound.coordination_path !== reservation.coordinationPath) throw physicalRootError('This worktree was rebound to a different checkout.');
    assertPhysicalRoot(reservation.root, reservation);
  }
  else {
    const info = statSync(reservation.root, { bigint: true });
    if (reservation.initialDevice !== info.dev.toString() || reservation.initialInode !== info.ino.toString() || !samePhysicalBirth(reservation.initialBirth, info.birthtimeNs)) throw physicalRootError();
    writePhysicalRootStamp(reservation.root, reservation);
  }
  return reservation;
}
/**
 * Only durable directory-swap recovery may stamp a different inode. The caller
 * has verified the canonical manifest and holds the stable outside-root lock.
 * Moving this stage to target preserves the stamp and immutable reservation.
 */
export async function preparePhysicalRootReplacement(tx: SqlEngine, stage: string, target: string,
  opts: Required<PhysicalRootClaim>): Promise<void> {
  const reservation = await reservePhysicalRoot(tx, target, opts);
  const [owner] = await tx.executeRaw<{ owner_host_id: string; state: string }>('SELECT owner_host_id,state FROM persistence_worktrees WHERE id=$1::uuid', [opts.worktreeId]);
  if (owner?.owner_host_id !== opts.hostId || owner.state !== 'recovering') throw physicalRootError('A directory replacement requires durable source recovery.');
  if (existsSync(target)) assertPhysicalRoot(target, opts);
  writePhysicalRootStamp(stage, reservation);
  assertPhysicalRootStamp(stage, reservation);
}
/** Called only after the draining epoch and complete successor manifest were verified under SQL/native guards. */
/** A transfer accept's root claim, through the accept's writer-admin store (engine-sql/writer-admin.ts). */
export async function preparePhysicalRootTransfer(store: Pick<WriterAdminStore, 'brainId' | 'lockWorktree'>, path: string,
  opts: Required<PhysicalRootClaim> & { expectedEpoch: string }): Promise<void> {
  const owner = await store.lockWorktree(opts.worktreeId);
  if (owner?.state !== 'draining' || String(owner.owner_epoch) !== opts.expectedEpoch) throw physicalRootError();
  const root = canonicalFilesystemPath(path), brainId = await brainIdentity(store);
  const reservation = readPhysicalRootReservation(root) ?? reservePhysicalRootRecord(root,
    { brainId, worktreeId: opts.worktreeId, hostId: opts.hostId, coordinationPath: opts.coordinationPath });
  if (reservation.brainId !== brainId || reservation.worktreeId !== opts.worktreeId || reservation.coordinationPath !== opts.coordinationPath) throw physicalRootError();
  assertNoPhysicalRootOverlap(root);
  adoptTransferredRootStamp(root, reservation);
}

type DeviceChange = { from: string; to: string };
function restampRecovery(recovery: Record<string, any> | undefined, change: DeviceChange): boolean {
  let changed = false;
  for (const [record, field] of [[recovery?.before?.reservation, 'initialDevice'], [recovery?.before?.stamp, 'device'],
    [recovery?.reservation, 'initialDevice'], [recovery?.stamp, 'device']] as const) {
    if (record?.[field] === change.from) { record[field] = change.to; changed = true; }
  }
  return changed;
}
/**
 * #5604: re-stamp every persisted device copy (ownership stamp, reservation,
 * recorded self-transfer and retained topology staging identity) when only the
 * filesystem device id changed. The caller holds the outside-root native lock;
 * database ownership is verified in the same transaction that rewrites the
 * database copies, and the files are rewritten after it commits.
 */
export async function restampPhysicalRoot(engine: BrainEngine, binding: { worktree_id: string; local_path: string | null; coordination_path: string | null },
  hostId: string): Promise<DeviceChange | null> {
  const root = binding.local_path;
  if (!root || !binding.coordination_path || realpathSync(root) !== root || lstatSync(root).isSymbolicLink()) return null;
  const reservation = readPhysicalRootReservation(root), stamp = readPhysicalRootStamp(root);
  if (!reservation || !stamp || reservation.worktreeId !== binding.worktree_id || reservation.coordinationPath !== binding.coordination_path) return null;
  const change = physicalRootDeviceChange(stamp, reservation, statSync(root, { bigint: true }));
  if (!change) return null;
  const applied = await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('synchronous_commit','on',true)");
    const [owner] = await tx.executeRaw<{ owner_host_id: string | null; manifest: Record<string, any> | null }>(
      'SELECT owner_host_id,manifest FROM persistence_worktrees WHERE id=$1::uuid FOR UPDATE', [binding.worktree_id]);
    const [brain] = await tx.executeRaw<{ brain_id: string }>('SELECT brain_id FROM persistence_brain WHERE singleton=1');
    const [bound] = await tx.executeRaw<{ local_path: string; coordination_path: string }>(
      'SELECT local_path,coordination_path FROM persistence_host_bindings WHERE worktree_id=$1::uuid AND host_id=$2::uuid', [binding.worktree_id, hostId]);
    if (!owner || owner.owner_host_id !== hostId || brain?.brain_id !== stamp.brainId
      || bound?.local_path !== root || bound.coordination_path !== binding.coordination_path) return false;
    const manifest = owner.manifest;
    if (manifest && restampRecovery(manifest.self_transfer, change)) {
      await tx.executeRaw('UPDATE persistence_worktrees SET manifest=$2::text::jsonb WHERE id=$1::uuid', [binding.worktree_id, JSON.stringify(manifest)]);
    }
    const topology = await tx.executeRaw<{ id: string; recovery: Record<string, any> | null }>(
      "SELECT id,recovery FROM persistence_topology_changes WHERE state='recovering' AND $1::uuid=ANY(worktree_ids) FOR UPDATE", [binding.worktree_id]);
    for (const row of topology) {
      const identity = row.recovery?.stageIdentity, stage = row.recovery?.stage;
      if (identity?.device !== change.from || typeof stage !== 'string' || !existsSync(stage)) continue;
      const info = lstatSync(stage, { bigint: true });
      if (!info.isDirectory() || info.ino.toString() !== identity.inode || info.birthtimeNs.toString() !== identity.birthNs || info.dev.toString() !== change.to) continue;
      identity.device = change.to;
      await tx.executeRaw('UPDATE persistence_topology_changes SET recovery=$2::text::jsonb,updated_at=now() WHERE id=$1::uuid', [row.id, JSON.stringify(row.recovery)]);
    }
    return true;
  });
  if (!applied) return null;
  // Database copies commit first; each update is conditional on the old device, so
  // a crash before the files are rewritten leaves a device-only change that the next
  // locked acquisition re-stamps again.
  restampPhysicalRootDevice(root, reservation, stamp, change);
  process.stderr.write(`[persistence] physical root ${root} filesystem device id changed ${change.from} -> ${change.to}; inode, birth time and owner token matched, so every persisted copy was re-stamped.\n`);
  return change;
}

/** True when this process's file identity is `hostId` and was minted on this machine: a restore in place keeps both, a copy onto another machine or container does not. */
function hostIdentityMintedHere(hostId: string): boolean {
  if (existingLocalHostId() !== hostId) return false;
  const minted = localHostIdentity().minted_under, machineId = readMachineId();
  return !!minted && minted.hostname === hostname() && minted.machine_id === machineId;
}

/**
 * A checkout restored or recreated at its recorded path (a backup or snapshot restore, a container rebuilt from a
 * copy) keeps its ownership stamp and the reservation beside it, but the directory has a new inode and birth time
 * (on a new filesystem, a new device too). It is re-stamped here, under the caller's native lock, only when it is
 * provably the same checkout: the stamp and the outside-root reservation agree on token, brain, worktree, root and
 * host (the checks the relocated-root self-transfer makes); this host's identity file was minted on this machine (same
 * hostname, and same machine id where either side has one), so a brain copied into another container or machine keeps
 * the refusal; the directory is the top of a Git checkout whose HEAD contains every commit a source bound to the
 * worktree last synced (its last_commit and its managed-sync converged target); and, in one transaction, this host owns the active worktree
 * with no transfer or topology recovery under way, the brain is the stamp's and the host binding names this root.
 * Anything else (no Git history to check, as on a repo-less brain, a different repository, a missing reservation)
 * returns null and keeps the refusal with its deliberate self-transfer exit.
 */
export async function restampRestoredPhysicalRoot(engine: BrainEngine, binding: { worktree_id: string; local_path: string | null; coordination_path: string | null },
  hostId: string): Promise<{ commits: string[] } | null> {
  const root = binding.local_path, coordinationPath = binding.coordination_path;
  if (!root || !coordinationPath) return null;
  let recovery: PhysicalRootRecovery;
  try {
    const reservation = readPhysicalRootReservation(root);
    if (!reservation || reservation.hostId !== hostId || !readPhysicalRootStamp(root) || !hostIdentityMintedHere(hostId)) return null;
    recovery = inspectPhysicalRootRecovery(root, { brainId: reservation.brainId, worktreeId: binding.worktree_id, hostId, coordinationPath }, { relocated: true });
  } catch { return null; } // silent-read-ok: records that do not verify keep the caller's refusal
  const stamp = recovery.before.stamp!;
  const sources = await engine.executeRaw<{ source_id: string; last_commit: string | null }>(
    'SELECT s.id AS source_id, s.last_commit FROM persistence_source_bindings b JOIN sources s ON s.id=b.source_id WHERE b.worktree_id=$1::uuid', [binding.worktree_id]);
  const passes = sources.length ? await readLivePassRows(engine, sources.map(row => row.source_id)) : new Map();
  const commits = [...new Set(sources.flatMap(row => [row.last_commit, passes.get(row.source_id)?.value.obligations.converged?.target]).filter((c): c is string => !!c))];
  if (!commits.length || commits.some(commit => !/^[0-9a-f]{40,64}$/.test(commit))) return null;
  const git = (args: string[]) => hardenedGitSync(root, args, { timeoutMs: 10_000, maxBytes: 4096 });
  const top = git(['rev-parse', '--show-toplevel']);
  try { if (!top.ok || realpathSync(top.stdout.toString('utf8').trim()) !== root) return null; } catch { return null; } // silent-read-ok: an unresolvable top level is no proof; the refusal stands
  if (commits.some(commit => !git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]).ok || !git(['merge-base', '--is-ancestor', commit, 'HEAD']).ok)) return null;
  try {
    return await engine.transaction(async tx => {
      const [owner] = await tx.executeRaw<{ owner_host_id: string | null; state: string; manifest: Record<string, any> | null }>(
        'SELECT owner_host_id,state,manifest FROM persistence_worktrees WHERE id=$1::uuid FOR UPDATE', [binding.worktree_id]);
      const [brain] = await tx.executeRaw<{ brain_id: string }>('SELECT brain_id FROM persistence_brain WHERE singleton=1');
      const [bound] = await tx.executeRaw<{ local_path: string; coordination_path: string }>(
        'SELECT local_path,coordination_path FROM persistence_host_bindings WHERE worktree_id=$1::uuid AND host_id=$2::uuid', [binding.worktree_id, hostId]);
      const recovering = await tx.executeRaw("SELECT 1 FROM persistence_topology_changes WHERE state='recovering' AND $1::uuid=ANY(worktree_ids) LIMIT 1", [binding.worktree_id]);
      if (owner?.owner_host_id !== hostId || owner.state !== 'active' || owner.manifest?.self_transfer || recovering.length
        || brain?.brain_id !== stamp.brainId || bound?.local_path !== root || bound.coordination_path !== coordinationPath) return null;
      repairPhysicalRoot(root, recovery, { worktreeId: binding.worktree_id, hostId, coordinationPath });
      return { commits };
    });
  } catch (error) { // silent-read-ok: an ownership check or re-stamp that fails keeps the caller's refusal
    rethrowCapabilityRefusal(error);
    return null;
  }
}
