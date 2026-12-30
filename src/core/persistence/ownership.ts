import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipelined } from '../page-state/transactions.ts';
import type { BrainEngine } from '../engine.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { readManagedMode } from './managed-mode.ts';
import type { Action } from '../agent-output.ts';
import { discoverGitRoot } from '../sync-git.ts';
import { cliOptsToProgressOptions, getCliOptions } from '../cli-options.ts';
import type { ProgressOptions } from '../progress.ts';
import { detectManifestScope, storedManifestScope, worktreeManifest, type StoredWorktreeManifest, type WorktreeManifest } from './worktree-manifest.ts';
import { hostIdFor } from './identity.ts';
import { repairWedgedReservation, resolveCoordinationLock } from './coordination-lock.ts';
import type { SqlEngine, WriteRequest } from './model.ts';
import { acquireNativeLock, tryAcquireNativeLock, type NativeLockHandle } from './native-lock.ts';
import { acquireShared, deferToLease, exclusiveAcquired, foreignWaiterAhead, joinLease, noteWaiting, yieldLease } from './worktree-lease.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots, withFilesystemPublication } from './filesystem-guard.ts';
import { assertPhysicalRoot, claimPhysicalRoot, preparePhysicalRootTransfer, readPhysicalRootReservation, restampPhysicalRoot } from './physical-root.ts';
import { adoptTransferredRootStamp, assertPhysicalRootReservation, lostReservationStamp, physicalRootDirectoryChangedError, readPhysicalRootStamp, replacePhysicalRootReservation, takenOverElsewhere } from './physical-root-record.ts';
import { checkoutGitMetadata, nativeFilesystemPath } from './root-registry.ts';
import { assertWriterAdminState } from './admin-intent.ts';
import { readGraduationRow } from './graduation-schema.ts';
import { checkoutGitMissingError, ownerMarkerMissingError, ownershipReservationMissingError } from './owner-marker.ts';
import { hardenedGitSync } from '../hardened-git.ts';
import { assertWriterAdminUnlocked } from './admin-lock.ts';
import { recordClaimOrigin, savesClaimFolders } from './claim-origins.ts';
import { LockUnavailableError } from '../db-lock.ts';
import { applyLocalCheckoutRebind, inspectLivePhysicalRootForRebind, inspectPhysicalRootRecovery, repairPhysicalRoot, type PhysicalRootRecovery } from './physical-root-recovery.ts';
import type { ContentReceiptRebind } from '../shared-skills/receipt-root.ts';
import type { RawSqlEngine } from './model.ts';
import { readWedgedPhysicalRootReservation } from './physical-root-record.ts';
import { getWorktreeBindingRaw, type GitDurabilitySetting, type WorktreeBinding } from '../engine-sql/write-misc.ts';
import { claimWorktreeBinding } from '../engine-sql/worktree-claim.ts';
import { recordAdoption } from '../engine-sql/checkout-copy.ts';
import { writerAdminTransaction } from '../engine-sql/writer-admin.ts';

const writerStatusFix = (sourceId: string): Action => readFix(
  `Shows source ${sourceId}'s owner host, epoch, worktree state, admin_state and any publication still recovering, read-only.`,
  { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] });

/** The binding contract and its statement live in engine-sql/write-misc.ts; these re-exports keep the import sites. */
export { WORKTREE_BINDING_SQL, type GitDurabilitySetting, type WorktreeBinding } from '../engine-sql/write-misc.ts';
/**
 * #10260: whether the repository Git finds from a source folder (as sync does, so a top level above the root counts)
 * still holds the commit sync last imported. Only Git's clean answers are `missing`: no repository, or exit 1 with
 * nothing on stderr from `rev-parse --verify --quiet`; a timeout, a lock or any other failure is `unverified`.
 */
function sourceHistory(root: string, relativePath: string, commit: string): 'held' | 'missing' | 'unverified' {
  if (!/^[0-9a-f]{7,64}$/i.test(commit)) return 'missing';
  const top = hardenedGitSync(resolve(root, relativePath), ['rev-parse', '--show-toplevel'], { timeoutMs: 30_000, maxBytes: 64 * 1024, stderr: true });
  if (!top.ok) return top.reason === 'exit' && /not a git repository|cannot change to/i.test(top.stderr ?? '') ? 'missing' : 'unverified';
  const probe = hardenedGitSync(top.stdout.toString().trim(), ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], { timeoutMs: 30_000, maxBytes: 4096, stderr: true });
  if (probe.ok) return 'held';
  return probe.reason === 'exit' && probe.status === 1 && !(probe.stderr ?? '').trim() ? 'missing' : 'unverified';
}
function assertSourceHistory(sourceId: string, root: string, sources: Array<{ source: string; path: string; commit: string }> | undefined): void {
  for (const source of sources ?? []) {
    const state = sourceHistory(root, source.path, source.commit);
    if (state === 'held') continue;
    const folder = resolve(root, source.path);
    if (state === 'missing') throw checkoutGitMissingError(sourceId, { sourceId: source.source, folder, lastCommit: source.commit });
    throw opError('git_unavailable', 'Git could not be read to check the checkout\'s history, so ownership was not re-established.',
      `Checking that the repository for source ${source.source}'s folder ${folder} still holds commit ${source.commit} did not finish (a timeout, a lock, or Git could not run). Nothing was changed. Run the same command again in a moment; if it keeps failing, check that git -C ${folder} cat-file -e ${source.commit}^{commit} works on this host.`);
  }
}
export function containsPath(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}
export { MANAGED_MODE_SQL, managedModeFromRows, readManagedMode, readManagedModeTyped, readPersistenceBrain, unknownManagedModeRefusal,
  type ManagedModeReadOptions, type ManagedModeRefusalContext, type PersistenceBrainRow } from './managed-mode.ts';
export async function managedPersistenceEnabled(engine: RawSqlEngine): Promise<boolean> {
  return readManagedMode(engine);
}
/**
 * #6331: the verify-step doctor of an engine graduation runs on the fenced target before cutover sets
 * `persistence_brain.enabled`. It judges writer ownership from the source's flag, which the parent passes in
 * GBRAIN_GRADUATION_SOURCE_PERSISTENCE, honored only while the target's graduation row is this run's `verifying` target.
 */
export async function graduationVerifyInheritsPersistence(engine: BrainEngine): Promise<boolean> {
  const runId = process.env.GBRAIN_GRADUATION_RUN;
  if (process.env.GBRAIN_GRADUATION_SOURCE_PERSISTENCE !== 'enabled' || !runId) return false;
  const row = await readGraduationRow(engine);
  return row?.role === 'target' && row.state === 'verifying' && row.run_id === runId;
}
/** Whether health checks treat the brain as writer-owned: the brain's own flag, or a graduation verify inheriting the source's. */
export async function persistenceEnabledForHealth(engine: BrainEngine): Promise<boolean> {
  return await managedPersistenceEnabled(engine) || await graduationVerifyInheritsPersistence(engine);
}
/**
 * The source's binding as this host sees it (`BrainEngine.getWorktreeBinding`); null when the source has none. An
 * engine that carries the typed member answers it; an `executeRaw`-only handle runs the same statement.
 */
export async function getWorktreeBinding(engine: RawSqlEngine | (RawSqlEngine & Pick<BrainEngine, 'getWorktreeBinding'>), sourceId: string, hostId: string | null = hostIdFor(engine)): Promise<WorktreeBinding | null> {
  if ('getWorktreeBinding' in engine && typeof engine.getWorktreeBinding === 'function') return engine.getWorktreeBinding(sourceId, hostId);
  return getWorktreeBindingRaw(engine, sourceId, hostId);
}
/** `automatic` is only the ordinary first-write claim; the writer admin lock never blocks it, and classic sync runs under it (#13375). */
export async function claimWorktree(engine: BrainEngine, sourceId: string, path: string, hostId = hostIdFor(engine), expectedAdminState?: string,
  options: { automatic?: boolean } = {}): Promise<WorktreeBinding> {
  if(await managedPersistenceEnabled(engine)) {
    if(hostId!==hostIdFor(engine)) throw opError('permission_denied','A source can be claimed only by the local registered host.',
      `Source ${sourceId} can only be claimed from the host that will own its checkout; nothing was claimed. Run the claim in a terminal on that host after reviewing writer status there.`,
      { fix: writerStatusFix(sourceId) });
    const { runManagedSourceLifecycle }=await import('./source-lifecycle.ts');
    await runManagedSourceLifecycle(engine,{operation:'claim',sourceId,path,expectedAdminState,automaticClaim:options.automatic});
    return (await getWorktreeBinding(engine,sourceId,hostId))!;
  }
  let sourceRoot: string;
  try {
    sourceRoot = realpathSync(resolve(path));
    if (!statSync(sourceRoot).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new OperationError('storage_error', 'Configured canonical source root is unavailable or is not a directory.',
      'Restore access to the configured source directory before retrying.');
  }
  let root = checkoutGitMetadata(sourceRoot) ? (() => { try { return realpathSync(discoverGitRoot(sourceRoot)); } catch { return sourceRoot; } })() : sourceRoot;
  const existingBinding = await getWorktreeBinding(engine, sourceId, hostId);
  if (existingBinding?.local_path && containsPath(existingBinding.local_path, root)
    && nativeFilesystemPath(join(existingBinding.local_path, existingBinding.relative_path)) === nativeFilesystemPath(sourceRoot)) {
    root = existingBinding.local_path;
  }
  // Probe the native capability before recording ownership. Stable lock lives
  // outside any source directory, so reclone cannot produce a second inode.
  // A wedged reservation is repaired in one claim-store transaction, so every engine reads its brain and worktree facts.
  if (readWedgedPhysicalRootReservation(root)) await claimWorktreeBinding(engine, store => repairWedgedReservation(store, root, hostId));
  const existingPhysical = readPhysicalRootReservation(root);
  const candidateId = existingPhysical?.worktreeId ?? randomUUID();
  const lockPath = resolveCoordinationLock(root, candidateId, { reservation: existingPhysical?.coordinationPath }, hostId).path;
  const probe = await tryAcquireNativeLock(lockPath);
  if (!probe) throw opError('writer_lock_unavailable', 'Cannot acquire the new worktree coordination lock.',
    `Another gbrain process holds the coordination lock for this checkout, so source ${sourceId} was not claimed. Check writer status and run the claim again once that process has finished.`,
    { fix: writerStatusFix(sourceId) });
  await probe.release();
  const claim = () => claimWorktreeBinding(engine, async (store, tx) => {
    await store.assertAdminState(expectedAdminState);
    if (!options.automatic) await store.assertAdminUnlocked();
    const source = await store.lockSource(sourceId);
    if (!source || source.archived) throw opError('source_changed', 'Only an active registered source can claim a worktree.',
      `Source ${sourceId} is missing or archived, so it cannot own a checkout; nothing was claimed. Check the registered sources; restoring an archived source is the user's decision.`,
      { fix: readFix('Lists the registered sources with their archived state, read-only.', { argv: ['gbrain', 'sources', 'list', '--json'] }) });
    const current = await store.binding(sourceId, hostId);
    if (current) {
      const sameRoot = current.local_path === root || (!!current.local_path && containsPath(current.local_path, root)
        && nativeFilesystemPath(join(current.local_path, current.relative_path)) === nativeFilesystemPath(sourceRoot));
      if (current.source_incarnation !== source.incarnation || current.owner_host_id !== hostId || !sameRoot) {
        throw new OperationError('writer_transfer_required', 'This source already has an owner or a different binding.', 'Use a verified source writer transfer.');
      }
      assertPhysicalRoot(current.local_path ?? root, { worktreeId: current.worktree_id, coordinationPath: current.coordination_path });
      if (!options.automatic) await recordClaimOrigin(tx, source.incarnation, 'person');
      await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
      return;
    }
    const local = await store.hostWorktrees(hostId);
    const overlap = local.find(b => containsPath(b.local_path, root) || containsPath(root, b.local_path));
    let id: string = candidateId;
    if (overlap) {
      if (overlap.owner_host_id !== hostId || !containsPath(overlap.local_path, root)) throw new OperationError('topology_change_required', 'Adding this source would replace or overlap another owner root.', 'Drain affected worktrees and explicitly rebind their topology.');
      id = overlap.worktree_id; root = overlap.local_path;
      assertPhysicalRoot(root, { worktreeId: id, coordinationPath: overlap.coordination_path });
    } else {
      const physical = await claimPhysicalRoot(tx as unknown as SqlEngine, root, { hostId, worktreeId: candidateId, coordinationPath: lockPath }, store);
      id = physical.worktreeId;
      await store.insertWorktree({ id, ownerHostId: hostId, ownerEpoch: 1 });
      await store.insertHostBinding({ worktreeId: id, hostId, localPath: root, coordinationPath: physical.coordinationPath });
    }
    await store.insertSourceBinding({ sourceId, incarnation: source.incarnation, worktreeId: id,
      relativePath: relative(nativeFilesystemPath(root), nativeFilesystemPath(sourceRoot)).split(sep).join('/') });
    await recordClaimOrigin(tx, source.incarnation, options.automatic ? 'save' : 'person');
    await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
  });
  if (options.automatic && savesClaimFolders(engine) && !existingBinding) await withoutRunningSync(engine, sourceId, root, claim);
  else await claim();
  await refreshManagedFilesystemRoots(engine, managedFilesystemDatastorePath(engine)).catch(() => {});
  return (await getWorktreeBinding(engine, sourceId, hostId))!;
}
/** How long a first claim waits for a sync that is running in the folder. */
const FIRST_CLAIM_WAIT_MS = 10_000;
/**
 * #13375: a sync that started before the folder was claimed holds no writer lock on it, so a save right after the claim
 * would publish into the running sync. The first claim is therefore made under the filesystem lock such a sync holds.
 */
async function withoutRunningSync(engine: BrainEngine, sourceId: string, root: string, claim: () => Promise<void>): Promise<void> {
  const { withSourceFilesystemLock } = await import('../minions/source-filesystem.ts');
  let entered = false;
  try {
    await withFilesystemPublication([root], () => withSourceFilesystemLock(engine, root, () => { entered = true; return claim(); }, { waitMs: FIRST_CLAIM_WAIT_MS }));
  } catch (error) {
    if (entered || !(error instanceof LockUnavailableError)) throw error;
    throw opError('writer_lock_unavailable', 'A sync is running in this folder, so nothing was saved.',
      `Source ${sourceId} is being synced and this would be the first save into its folder. Send the same request again once the sync has finished; writer status shows the source.`,
      { fix: writerStatusFix(sourceId) });
  }
}
/**
 * With an engine, a device-only physical-root change (#5604) is re-stamped under
 * this native lock after database ownership is verified; otherwise it refuses
 * with the filled self-transfer commands.
 */
/**
 * `yieldLanes`: a request publication, recovery or topology change wounds this process's lane lease and waits for
 * it (worktree-lease.ts `yieldLease`). Without it a try-acquire (no wait) is a background writer (effects): it
 * reports busy while lanes hold the lease, and the lease drains for it after `DEFER_WAIT_MS`.
 */
export async function acquireWorktree(binding: WorktreeBinding, waitMs = 0, signal?: AbortSignal, engine?: BrainEngine,
  opts: { yieldLanes?: boolean; identity?: 'strict' | 'reservation' } = {}): Promise<NativeLockHandle | null> {
  if (!binding.local_path || !binding.coordination_path) return null;
  // #5984 lanes: an exclusive writer drains this process's lane lease first; while lanes still hold it the worktree is busy.
  if (waitMs <= 0 && !opts.yieldLanes ? !deferToLease(binding.coordination_path) : !await yieldLease(binding.coordination_path, waitMs, signal)) return null;
  // GBRA-133: a no-wait take yields to another process's background writer that has waited its grace (worktree-lease.ts).
  if (waitMs <= 0 && foreignWaiterAhead(binding.coordination_path)) return null;
  const lock = await lockWorktree(binding, waitMs, signal, engine, opts.identity);
  if (lock) exclusiveAcquired(binding.coordination_path);
  return lock;
}

/** GBRA-133: how often a waiting background writer retries the worktree lock. */
const WAITING_POLL_MS = 25;
/**
 * GBRA-133: a background writer's (the effect worker's) take of the worktree lock under cross-process contention. It
 * retries the no-wait take for up to `waitMs` and leaves a marker that other processes yield to once it has waited
 * (worktree-lease.ts `noteWaiting`). The marker stays after the take, so the writer's next take in the same turn goes
 * first again; the caller ends its turn with `clearWaiting`.
 */
export async function acquireWorktreeWaiting(binding: WorktreeBinding, engine: BrainEngine, waitMs: number, signal?: AbortSignal): Promise<NativeLockHandle | null> {
  if (!binding.local_path || !binding.coordination_path) return null;
  const deadline = Date.now() + waitMs;
  for (;;) {
    noteWaiting(binding.coordination_path);
    const lock = await acquireWorktree(binding, 0, signal, engine);
    if (lock || Date.now() >= deadline || signal?.aborted) return lock;
    await new Promise(resolve => setTimeout(resolve, WAITING_POLL_MS));
  }
}
/** #5984 lanes: database-only lane publications share one native lock in this process (worktree-lease.ts). */
export async function acquireWorktreeShared(binding: WorktreeBinding, engine: BrainEngine): Promise<NativeLockHandle | null> {
  if (!binding.local_path || !binding.coordination_path) return null;
  return acquireShared(binding.coordination_path, () => lockWorktree(binding, 0, undefined, engine));
}
/** #5984 Phase 4.5: joins this process's live lane lease (worktree-lease.ts `joinLease`), or null. */
export function joinWorktreeLease(binding: WorktreeBinding): NativeLockHandle | null {
  return binding.local_path && binding.coordination_path ? joinLease(binding.coordination_path) : null;
}
/** Another folder was taken over since. The binding may be older than a takeover this process made itself, so a mismatch is read again. */
async function assertNotReplaced(binding: WorktreeBinding, engine: BrainEngine | undefined): Promise<void> {
  if (takenOverElsewhere(binding) && (!engine || takenOverElsewhere(await getWorktreeBinding(engine, binding.source_id, hostIdFor(engine)) ?? binding))) throw physicalRootDirectoryChangedError(binding.source_id, binding.local_path!);
}
/**
 * Writes the reservation beside the checkout again when only it is gone: a container whose persistent disk is mounted at
 * the checkout itself loses the folder around it at every deploy. The caller holds the outside-root native lock. It takes
 * what the self-transfer asks for: the stamp names this brain, worktree and exact directory (inode and birth time), the
 * database says that this host owns it here, no transfer is prepared, and Git still holds what sync imported last and the
 * newest commit GBrain made itself: a disk set back to an older snapshot keeps its inode and birth time. The stamp's
 * `adoption` goes back with it, so a folder that another one replaced stays refused (`takenOverElsewhere`).
 */
async function restoreLostReservation(engine: BrainEngine, binding: WorktreeBinding, hostId: string): Promise<boolean> {
  const root = binding.local_path!, stamp = lostReservationStamp(root, { worktreeId: binding.worktree_id });
  if (!stamp || stamp.birth === '0') return false;
  const owned = await writerAdminTransaction(engine, async (store, tx) => {
    const owner = await store.lockWorktree(binding.worktree_id), bound = await getWorktreeBinding(tx, binding.source_id, hostId);
    if (owner?.owner_host_id !== hostId || owner.state === 'draining' || bound?.worktree_id !== binding.worktree_id
      || bound.local_path !== root || bound.coordination_path !== binding.coordination_path || await store.brainId() !== stamp.brainId) return null;
    return [...await store.syncedSources(binding.worktree_id), ...await store.newestOwnCommits(binding.worktree_id)];
  });
  if (!owned || owned.some(held => sourceHistory(root, held.path, held.commit) !== 'held')) return false;
  try { applyLocalCheckoutRebind(inspectLivePhysicalRootForRebind(root, { brainId: stamp.brainId, worktreeId: binding.worktree_id, hostId, coordinationPath: binding.coordination_path! })); }
  catch (error) { if (error instanceof OperationError) return false; throw error; }
  process.stderr.write(`[persistence] the ownership reservation beside ${root} was gone; the folder is the same one, so it was written again.\n`);
  return true;
}
/**
 * `identity: 'reservation'` (#5914) is for a caller that publishes nothing (the
 * pre-activation release): the native lock plus the reservation's worktree id
 * and token, without the inode/birth comparison a recreated directory fails.
 */
async function lockWorktree(binding: WorktreeBinding, waitMs: number, signal: AbortSignal | undefined, engine: BrainEngine | undefined,
  identityCheck: 'strict' | 'reservation' = 'strict'): Promise<NativeLockHandle | null> {
  if (!binding.coordination_path || !binding.local_path) return null;
  const lock = await (waitMs > 0 ? acquireNativeLock(binding.coordination_path, { timeoutMs: waitMs, signal })
    : tryAcquireNativeLock(binding.coordination_path));
  if (!lock) return null;
  const identity = { worktreeId: binding.worktree_id, coordinationPath: binding.coordination_path };
  if (identityCheck === 'reservation') {
    try { assertPhysicalRootReservation(binding.local_path, identity); return lock; }
    catch (error) { await lock.release(); throw error; }
  }
  try {
    try { assertPhysicalRoot(binding.local_path, identity); }
    catch (error) {
      if (!engine || !(error instanceof OperationError) || error.detail !== 'ownership_reservation_missing' || !await restoreLostReservation(engine, binding, hostIdFor(engine))) throw error;
    }
    await assertNotReplaced(binding, engine);
    return lock;
  } catch (error) {
    try {
      if (error instanceof OperationError && error.code === 'owner_marker_missing') throw ownerMarkerMissingError(binding.source_id, { root: binding.local_path, epoch: String(binding.owner_epoch) });
      if (error instanceof OperationError && error.detail === 'ownership_reservation_missing') throw ownershipReservationMissingError(binding.source_id, { root: binding.local_path, epoch: String(binding.owner_epoch) });
      if (error instanceof OperationError && error.code === 'recovery_required' && (error.detail === undefined || error.detail === 'physical_root_directory_changed') && existsSync(binding.local_path)) {
        const adoption = engine ? await (await import('./checkout-copy.ts')).adoptCheckoutInPlace(engine, binding, hostIdFor(engine)) : 'unproven';
        if (adoption === 'adopted') { assertPhysicalRoot(binding.local_path, identity); return lock; }
        if (error.detail === undefined && (adoption === 'not_a_copy' || !engine)) throw error;
        throw physicalRootDirectoryChangedError(binding.source_id, binding.local_path);
      }
      if (!(error instanceof OperationError) || error.detail !== 'physical_root_device_changed') throw error;
      if (engine && await restampPhysicalRoot(engine, binding, hostIdFor(engine))) { assertPhysicalRoot(binding.local_path, identity); await assertNotReplaced(binding, engine); return lock; }
      const why = !engine ? 'this caller cannot verify database ownership'
        : readPhysicalRootStamp(binding.local_path)?.birth === '0' ? 'this filesystem reports no birth time'
          : 'database ownership of this checkout did not verify';
      error.suggestion = `The automatic device re-stamp did not apply because ${why}. On the brain host, run gbrain sources writer status ${binding.source_id} and note admin_state, `
        + `then gbrain sources writer transfer prepare ${binding.source_id} --self-transfer --admin-intent writer_transfer_prepare --expected-state <admin_state>, `
        + `then gbrain sources writer transfer accept ${binding.source_id} --path ${binding.local_path} --expected-epoch ${binding.owner_epoch} --manifest <manifest digest printed by prepare> `
        + `--self-transfer --admin-intent writer_transfer_accept --expected-state <admin_state from a fresh status>. Retry the original write with the same request_id afterwards.`;
      throw error;
    } catch (failure) { await lock.release(); throw failure; }
  }
}
/**
 * How long a managed writer's preflight probe waits for the worktree lock.
 * This process's own persistence consumer holds it while it finishes
 * publishing the previous write, after that write's receipt already reads
 * committed, so a zero-wait probe refused on our own writer. A holder still
 * busy after the wait is a real conflict.
 */
export const MANAGED_WRITER_PROBE_WAIT_MS = 1000;

/**
 * Acquire-and-release probe of the worktree lock within `waitMs` (MANAGED_WRITER_PROBE_WAIT_MS by default);
 * false when it stayed busy. #7461: atom maintenance passes its longer publish wait, since the previous
 * batch's Git effects can hold the lock past the default.
 */
export async function probeWorktreeWriter(binding: WorktreeBinding, engine?: BrainEngine,
  waitMs = MANAGED_WRITER_PROBE_WAIT_MS, signal?: AbortSignal): Promise<boolean> {
  const lock = await acquireWorktree(binding, waitMs, signal, engine);
  if (!lock) return false;
  await lock.release();
  return true;
}
export async function guardOwnership(tx: SqlEngine, row: WriteRequest, hostId: string): Promise<WorktreeBinding | null> {
  if (!row.worktree_id) return null;
  // The worktree lock and the binding read are sent together; the server takes the lock first.
  const [[owner], binding] = await pipelined(tx, [
    () => tx.executeRaw<{ owner_host_id: string; owner_epoch: string | number; state: string }>(
      'SELECT owner_host_id,owner_epoch,state FROM persistence_worktrees WHERE id=$1::uuid FOR SHARE', [row.worktree_id]),
    () => getWorktreeBinding(tx, row.source_id, hostId),
  ]) as [Array<{ owner_host_id: string; owner_epoch: string | number; state: string }>, WorktreeBinding | null];
  if (!owner || !binding || binding.worktree_id !== row.worktree_id || binding.source_incarnation !== row.source_incarnation ||
    owner.owner_host_id !== hostId || owner.state !== 'active' || String(binding.topology_generation) !== String(row.topology_generation)) {
    throw opError('owner_unavailable', 'The accepted worktree ownership or source topology changed.',
      `Source ${row.source_id}'s owner, epoch or topology changed after request ${row.request_id} was accepted, so this host did not publish it. Inspect the owner and the request's receipt (on the channel that submitted it) before resubmitting anything.`,
      { fix: writerStatusFix(row.source_id) });
  }
  if (takenOverElsewhere(binding)) throw physicalRootDirectoryChangedError(row.source_id, binding.local_path!);
  return binding;
}
export async function activateManagedPersistence(engine: BrainEngine, opts: { confirmQuiesced?: boolean } = {}): Promise<void> {
  const { activatePersistence } = await import('./activation.ts');
  await activatePersistence(engine, opts);
}

export { MANIFEST_PROGRESS_MIN_FILES, compactStoredManifest, storedManifestScope, worktreeManifest,
  type StoredWorktreeManifest, type WorktreeManifest, type WorktreeManifestScope } from './worktree-manifest.ts';

/**
 * #6099: why a successor checkout does not verify, agent-first. A transfer an older release prepared in tree scope
 * (every file, ignored ones included) is re-prepared in Git scope rather than asking the user to copy ignored files.
 */
export function successorManifestMismatch(sourceId: string, root: string, expected: string, prepared: StoredWorktreeManifest | null,
  candidate: WorktreeManifest): OperationError {
  if (storedManifestScope(prepared) === 'tree' && detectManifestScope(root) === 'git') return opError('writer_manifest_rescope_required',
    'The transfer was prepared over every file of the old checkout, ignored files included; prepare it again so it covers tracked Git files only.',
    `Source ${sourceId}'s transfer manifest ${expected} was recorded by an older release over every file in the owner's checkout, including files Git ignores (such as .env files), so a clean clone at ${root} cannot match it and nothing was accepted. `
      + `Do not copy ignored files across. On the owner host, prepare the transfer again (it now records tracked Git files only), then accept with the new epoch and manifest it prints.`,
    { fix: { argv: ['gbrain', 'sources', 'writer', 'transfer', 'prepare', sourceId, '--admin-intent', 'writer_transfer_prepare', '--expected-state', '<admin_state>'],
      inputs: [{ name: 'admin_state', how: `admin_state from gbrain sources writer status ${sourceId} --json on the owner host` }],
      consent: [], actor: 'host_admin', requires_exclusive: false, docs: 'docs/architecture/topologies.md#transfer-manifest-scope',
      why: 'Re-records the transfer manifest over tracked Git files on the owner host; the successor then accepts with the printed epoch and manifest.' } });
  const untracked = candidate.scope === 'git' && candidate.untracked_count ? ` ${candidate.untracked_count} untracked file(s) here that Git does not ignore are not part of the manifest and do not cause this.` : '';
  return opError('writer_manifest_mismatch', 'Successor checkout differs from the recorded canonical manifest.',
    candidate.scope === 'git'
      ? `The tracked Git files at ${root} (${candidate.file_count} present) do not hash to manifest ${expected} that the owner recorded for source ${sourceId}; nothing was accepted. A tracked file differs, is missing or is extra.${untracked} `
        + `Make ${root} a clean clone of the owner's repository at the same commit (git clone <owner repository> ${root}, then git -C ${root} checkout <owner commit>), compare with git -C ${root} status, then accept again.`
      : `The checkout at ${root} does not hash to manifest ${expected} that the owner recorded for source ${sourceId}; nothing was accepted. Bring it to exactly the prepared content (same files, no extras or deletions), then accept again.`,
    { fix: writerStatusFix(sourceId) });
}

/** Human-mode progress for manifest hashing; JSON and quiet modes report nothing. */
export function humanManifestProgress(): ProgressOptions | undefined {
  const options = cliOptsToProgressOptions(getCliOptions());
  return options.mode === 'auto' ? options : undefined;
}

export interface WriterTransferOptions {
  selfTransfer?: boolean;
  dryRun?: boolean;
  /** #5914: `--confirm-relocated-root`, a self-transfer of a directory recreated at the same path (inode/birth waived; everything else must agree). */
  relocated?: boolean;
}
export async function prepareWriterTransfer(engine: BrainEngine, sourceId: string, hostId = hostIdFor(engine), expectedAdminState?: string,
  opts: WriterTransferOptions = {}): Promise<{ worktree_id: string; owner_epoch: string; manifest: StoredWorktreeManifest }> {
  const binding = await getWorktreeBinding(engine, sourceId, hostId);
  if (!binding || binding.owner_host_id !== hostId || !binding.local_path) throw opError('permission_denied', 'Only the current owner can prepare this transfer.',
    `This host does not own source ${sourceId}'s checkout, so nothing was prepared. Check which host owns it; transfer preparation runs in a terminal on that host.`,
    { fix: writerStatusFix(sourceId) });
  if (!binding.coordination_path) throw opError('recovery_required', 'The recorded coordination path is missing.',
    `Source ${sourceId}'s host binding has no coordination lock path, so no transfer was prepared. Inspect writer status and show it to the user; repairing the binding is a deliberate topology change (docs/architecture/topologies.md).`,
    { fix: writerStatusFix(sourceId) });
  const lock = opts.selfTransfer ? await acquireNativeLock(binding.coordination_path, { timeoutMs: 5000 }) : await acquireWorktree(binding, 5000);
  if (!lock) throw opError('write_pending', 'The worktree is busy; retry transfer preparation.',
    `A write still holds source ${sourceId}'s worktree lock, so nothing was prepared. Wait until writer status shows no write in flight, then run transfer prepare again.`,
    { fix: writerStatusFix(sourceId) });
  try {
    // The native lock already excludes writers, so hash before checking out a
    // connection. A hashing failure surfaces after the root checks below, as before.
    const hashed = (() => { try { return worktreeManifest(binding.local_path!, { progress: humanManifestProgress() }); } catch (error) { return error as Error; } })();
    return await writerAdminTransaction(engine, async (store, tx) => {
      await store.assertAdminState(expectedAdminState);
      await store.assertAdminUnlocked();
      const owner = await store.lockWorktree(binding.worktree_id);
      const current = await getWorktreeBinding(tx, sourceId, hostId);
      if (!owner || owner.owner_host_id !== hostId || JSON.stringify(current) !== JSON.stringify(binding)) throw opError('owner_unavailable', 'Ownership changed during transfer.',
        `Source ${sourceId}'s owner or binding changed while the transfer was being prepared, so nothing was recorded. Inspect writer status again before deciding on any transfer.`,
        { fix: writerStatusFix(sourceId) });
      if (owner.state !== 'active' && owner.state !== 'draining') throw opError('writer_transfer_conflict', 'Finish publication recovery before preparing a transfer.',
        `Source ${sourceId}'s worktree is in state ${owner.state}, not active, so no transfer was prepared. Let the owner finish publication recovery (writer status shows it), then prepare again.`,
        { fix: writerStatusFix(sourceId) });
      if (await store.publicationPending(binding.worktree_id)) throw opError('recovery_required', 'Resolve outstanding publication before transfer.',
        `Source ${sourceId}'s worktree still has a write or mirror effect publishing or recovering, so no transfer was prepared. Inspect writer status and wait for it to settle on the owner before preparing again.`,
        { fix: writerStatusFix(sourceId) });
      const brainId = opts.selfTransfer ? await store.brainId() : null;
      let recovery: PhysicalRootRecovery | undefined, gitChecked: Array<{ source: string; path: string; commit: string }> | undefined;
      if (opts.selfTransfer) {
        try {
          recovery = inspectPhysicalRootRecovery(binding.local_path!, { brainId: brainId!, worktreeId: binding.worktree_id, hostId, coordinationPath: binding.coordination_path! },
            { relocated: opts.relocated === true });
        } catch (error) {
          if (error instanceof OperationError && error.detail === 'ownership_reservation_missing') throw ownershipReservationMissingError(sourceId, { root: binding.local_path!, epoch: String(owner.owner_epoch) }, error.message);
          throw error;
        }
        // #10260: re-creating a lost reservation over a checkout whose Git repository is gone too would adopt whatever was left behind.
        if (!recovery.before.reservation) gitChecked = await store.syncedSources(binding.worktree_id);
        assertSourceHistory(sourceId, binding.local_path!, gitChecked);
      }
      if (!opts.selfTransfer) assertPhysicalRoot(binding.local_path!, { worktreeId: binding.worktree_id, coordinationPath: binding.coordination_path });
      if (hashed instanceof Error) throw hashed;
      const manifest: StoredWorktreeManifest = { ...hashed, ...(recovery ? { self_transfer: recovery } : {}), ...(gitChecked?.length ? { recovery_git: gitChecked } : {}) };
      if (!opts.dryRun) await store.markWorktreeDraining(binding.worktree_id, manifest);
      return { worktree_id: binding.worktree_id, owner_epoch: String(owner.owner_epoch), manifest };
    });
  } finally { await lock.release(); }
}
/**
 * C-5: on the owner host, return a prepared transfer nobody accepted to `active` and clear its prepared manifest,
 * under the native coordination lock and the worktree row's FOR UPDATE. The epoch is kept, so an accept bound to it
 * meets an active worktree and refuses `writer_transfer_conflict`; the owner may prepare again.
 */
export async function cancelWriterTransfer(engine: BrainEngine, sourceId: string, expectedEpoch: string, hostId = hostIdFor(engine), expectedAdminState?: string,
  opts: { dryRun?: boolean } = {}): Promise<{ worktree_id: string; owner_epoch: string; state: string; prepared_at: string | null; cancellable: boolean }> {
  const binding = await getWorktreeBinding(engine, sourceId, hostId);
  const notOwner = () => opError('permission_denied', 'Only the current owner can cancel this transfer.',
    `This host does not own source ${sourceId}'s checkout, so nothing was cancelled. Cancel runs in a terminal on the owner host that writer status names; a successor that has not accepted has nothing to cancel.`,
    { fix: writerStatusFix(sourceId) });
  if (!binding || binding.owner_host_id !== hostId) throw notOwner();
  const conflict = (state: string, epoch: string) => opError('writer_transfer_conflict', 'No transfer is prepared at that epoch.',
    `Source ${sourceId}'s worktree is ${state} at epoch ${epoch}, not draining at epoch ${expectedEpoch}, so nothing was cancelled. Read writer status and cancel with the epoch of the current preparation, if one is still prepared.`,
    { fix: writerStatusFix(sourceId) });
  if (opts.dryRun) {
    const cancellable = binding.state === 'draining' && String(binding.owner_epoch) === expectedEpoch;
    return { worktree_id: binding.worktree_id, owner_epoch: String(binding.owner_epoch), state: binding.state, prepared_at: binding.prepared_at ?? null, cancellable };
  }
  if (!binding.coordination_path) throw opError('recovery_required', 'The recorded coordination path is missing.',
    `Source ${sourceId}'s host binding has no coordination lock path, so the transfer was not cancelled. Inspect writer status and show it to the user; repairing the binding is a deliberate topology change (docs/architecture/topologies.md).`,
    { fix: writerStatusFix(sourceId) });
  const lock = await acquireNativeLock(binding.coordination_path, { timeoutMs: 5000 });
  if (!lock) throw opError('write_pending', 'The worktree is busy; retry the cancel.',
    `Another gbrain process holds source ${sourceId}'s coordination lock, so the transfer was not cancelled. Run the cancel again once that process has finished.`,
    { fix: writerStatusFix(sourceId) });
  try {
    return await writerAdminTransaction(engine, async store => {
      await store.assertAdminState(expectedAdminState);
      await store.assertAdminUnlocked();
      const owner = await store.lockWorktree(binding.worktree_id);
      if (!owner || owner.owner_host_id !== hostId) throw notOwner();
      if (owner.state !== 'draining' || String(owner.owner_epoch) !== expectedEpoch) throw conflict(owner.state, String(owner.owner_epoch));
      await store.reactivateWorktree(binding.worktree_id);
      return { worktree_id: binding.worktree_id, owner_epoch: String(owner.owner_epoch), state: 'active', prepared_at: binding.prepared_at ?? null, cancellable: true };
    });
  } finally { await lock.release(); }
}
export async function acceptWriterTransfer(engine: BrainEngine, sourceId: string, path: string, expectedEpoch: string, expectedManifest: string, hostId = hostIdFor(engine), expectedAdminState?: string,
  opts: WriterTransferOptions = {}): Promise<{ content_receipts: ContentReceiptRebind[]; durability_probe_failure?: string }> {
  const root = realpathSync(resolve(path));
  const binding = await getWorktreeBinding(engine, sourceId, hostId);
  if (!binding) throw opError('not_found', 'Source has no worktree owner.',
    `Source ${sourceId} has no canonical owner to transfer from, so nothing was accepted. Check writer status; a source without an owner is claimed, not transferred, and claiming is the user's decision.`,
    { fix: writerStatusFix(sourceId) });
  if (opts.selfTransfer && binding.owner_host_id !== hostId) throw opError('permission_denied', 'Self-transfer requires the current owner host.',
    `This host does not own source ${sourceId}, so a self-transfer cannot run here; nothing was accepted. Run it on the owner host, or accept an ordinary transfer prepared by the owner.`,
    { fix: writerStatusFix(sourceId) });
  if (opts.selfTransfer && root !== binding.local_path) throw opError('source_changed', 'Self-transfer must target the recorded canonical path.',
    `A self-transfer of source ${sourceId} only repairs its recorded checkout, so nothing was accepted. Pass --path ${binding.local_path ?? 'with the recorded canonical path from writer status'} instead.`,
    { fix: writerStatusFix(sourceId) });
  const coordination = opts.selfTransfer ? binding.coordination_path : resolveCoordinationLock(root, binding.worktree_id,
    { reservation: readPhysicalRootReservation(root)?.coordinationPath, binding: binding.coordination_path }, hostId).path;
  if (!coordination) throw opError('recovery_required', 'The recorded coordination path is missing.',
    `Source ${sourceId}'s host binding has no coordination lock path, so no transfer was accepted. Inspect writer status and show it to the user; repairing the binding is a deliberate topology change (docs/architecture/topologies.md).`,
    { fix: writerStatusFix(sourceId) });
  // #10123: a cross-host accept carries the owner's Git durability; `enabled` only when the --enable push probe passes here.
  const crossHost = binding.owner_host_id !== hostId;
  const ownerDurability = async (sql: SqlEngine): Promise<GitDurabilitySetting> => (await getWorktreeBinding(sql, sourceId, binding.owner_host_id))?.git_durability ?? null;
  let probed = false, probeFailure: string | undefined;
  // #7671: after a takeover (`set-path`) the new epoch names one folder too, or a copy on another computer that answers to this host could write again.
  const adoption = !opts.dryRun && binding.adoption ? `${BigInt(expectedEpoch) + 1n}:${randomUUID()}` : null;
  const lock = await acquireNativeLock(coordination, { timeoutMs: 5000 });
  if (!lock) throw opError('write_pending', 'Successor worktree is busy.',
    `Another gbrain process holds the successor checkout's coordination lock, so source ${sourceId}'s transfer was not accepted. Run transfer accept again once that process has finished.`,
    { fix: writerStatusFix(sourceId) });
  try {
    // #6099: verify in the scope the owner recorded (a manifest an older release prepared is in tree scope).
    const prepared = await engine.readWorktreeManifest(binding.worktree_id);
    const candidate = worktreeManifest(root, { progress: humanManifestProgress(), scope: storedManifestScope(prepared) });
    if (candidate.digest !== expectedManifest) throw successorManifestMismatch(sourceId, root, expectedManifest, prepared, candidate);
    if (crossHost && !opts.dryRun && await ownerDurability(engine) === 'enabled') {
      const { inspectDurabilityCheckout, probeDurabilityPush } = await import('./git-durability-administration.ts');
      try {
        const probe = await probeDurabilityPush(root, await inspectDurabilityCheckout(root), () => '', { noHooks: true });
        if (!probe.ok || probe.skipped) probeFailure = probe.ok ? probe.skipped : probe.reason;
      } catch { probeFailure = 'git_unavailable'; }
      probed = true;
    }
    const accepted = await writerAdminTransaction(engine, async (store, tx) => {
      await store.assertAdminState(expectedAdminState);
      await store.assertAdminUnlocked();
      const owner = await store.lockWorktree(binding.worktree_id);
      if (!owner || owner.state !== 'draining' || String(owner.owner_epoch) !== expectedEpoch || owner.manifest?.digest !== expectedManifest) throw opError('writer_transfer_conflict', 'Transfer preparation or epoch changed.',
        `Source ${sourceId} is no longer prepared at epoch ${expectedEpoch} with manifest ${expectedManifest}, so nothing was accepted. Read writer status and use the epoch and manifest of the current preparation, or have the owner prepare again.`,
        { fix: writerStatusFix(sourceId) });
      const manifest = owner.manifest;
      if (!!manifest.self_transfer !== !!opts.selfTransfer || JSON.stringify(await getWorktreeBinding(tx, sourceId, hostId)) !== JSON.stringify(binding)) throw opError('writer_transfer_conflict', 'The prepared transfer mode or binding changed.',
        `Source ${sourceId} was prepared ${manifest.self_transfer ? 'as' : 'without'} a self-transfer, or its binding changed since then, so nothing was accepted. Accept with the same --self-transfer choice used at prepare, after re-reading writer status.`,
        { fix: writerStatusFix(sourceId) });
      // #5914: the relocation waiver is persisted on the prepared record and must be repeated at accept, in both directions.
      if (opts.selfTransfer && (manifest.self_transfer?.relocated === true) !== (opts.relocated === true)) throw opError('writer_transfer_conflict', 'The prepared self-transfer differs on --confirm-relocated-root.',
        `Source ${sourceId} was prepared ${manifest.self_transfer?.relocated ? 'with' : 'without'} --confirm-relocated-root, so nothing was accepted. Accept with the same flag, or have the owner prepare again.`,
        { fix: writerStatusFix(sourceId) });
      if (await store.publicationPending(binding.worktree_id)) throw opError('recovery_required', 'Transfer state changed; prepare again.',
        `A write or mirror effect started publishing in source ${sourceId}'s worktree after preparation, so nothing was accepted. Wait for writer status to show it settled, then have the owner prepare the transfer again.`,
        { fix: writerStatusFix(sourceId) });
      // #10260: a Git repository checked at prepare must still hold its source's last imported commit when the reservation is re-created.
      if (opts.selfTransfer) assertSourceHistory(sourceId, root, manifest.recovery_git);
      if (opts.selfTransfer) repairPhysicalRoot(root, manifest.self_transfer!, { hostId, worktreeId: binding.worktree_id, coordinationPath: coordination }, opts.dryRun);
      else if (!opts.dryRun) await preparePhysicalRootTransfer(store, root, { hostId, worktreeId: binding.worktree_id, coordinationPath: coordination, expectedEpoch });
      if (opts.dryRun) return { content_receipts: [] };
      const from = crossHost ? await ownerDurability(tx) : null;
      const carried: GitDurabilitySetting = from === 'disabled' || (from === 'enabled' && probed && !probeFailure) ? from : null;
      await store.upsertHostBinding({ worktreeId: binding.worktree_id, hostId, localPath: root, coordinationPath: coordination, gitDurability: carried, carryDurability: crossHost });
      const contentReceipts = await (await import('../shared-skills/receipt-root.ts')).rebindContentReceipts(store, [binding.worktree_id], hostId);
      await store.acceptWorktreeOwner(binding.worktree_id, hostId);
      if (adoption) await recordAdoption(tx, binding.worktree_id, adoption);
      await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
      return { content_receipts: contentReceipts, ...(from === 'enabled' && probeFailure ? { durability_probe_failure: probeFailure } : {}) };
    });
    const reservation = adoption && readPhysicalRootReservation(root);
    if (reservation) {
      const next = { ...reservation, adoption };
      replacePhysicalRootReservation(root, reservation, next);
      adoptTransferredRootStamp(root, next); // the stamp names it too: a reservation that is lost is written again from it
    }
    if (!opts.dryRun) await refreshManagedFilesystemRoots(engine, managedFilesystemDatastorePath(engine)).catch(() => {});
    return accepted;
  } finally { await lock.release(); }
}
