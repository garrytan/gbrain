import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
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
import type { RawSqlEngine, SqlEngine, WriteRequest } from './model.ts';
import type { PublicationJournalStore, WorktreeOwnerRow } from '../engine-sql/publication-journal.ts';
import { tryAcquireNativeLock, type NativeLockHandle } from './native-lock.ts';
import { managedLeasesApply, managedLock } from './managed-lock.ts';
import { acquireShared, deferToLease, exclusiveAcquired, foreignWaiterAhead, joinLease, noteWaiting, yieldLease } from './worktree-lease.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots } from './filesystem-guard.ts';
import { assertPhysicalRoot, claimPhysicalRoot, preparePhysicalRootTransfer, readPhysicalRootReservation, restampPhysicalRoot } from './physical-root.ts';
import { assertPhysicalRootReservation, isNewDeviceDirectoryMessage, readPhysicalRootStamp, readWedgedPhysicalRootReservation, relocatedRootTransferFix } from './physical-root-record.ts';
import { checkoutGitMetadata, nativeFilesystemPath } from './root-registry.ts';
import { assertWriterAdminState } from './admin-intent.ts';
import { readGraduationRow } from './graduation-schema.ts';
import { checkoutGitMissingError, ownerMarkerMissingError, ownershipReservationMissingError } from './owner-marker.ts';
import { hardenedGitSync } from '../hardened-git.ts';
import { assertWriterAdminUnlocked } from './admin-lock.ts';
import { inspectPhysicalRootRecovery, repairPhysicalRoot, type PhysicalRootRecovery } from './physical-root-recovery.ts';
import type { ContentReceiptRebind } from '../shared-skills/receipt-root.ts';
import type { GitDurabilitySetting, WorktreeBinding } from '../engine-sql/write-misc.ts';
import { claimWorktreeBinding } from '../engine-sql/worktree-claim.ts';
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
/**
 * #10260: the unarchived sources bound to a worktree at their current incarnation, with the commit sync last imported
 * (sources never synced are left out), by source id. Read from the writer-admin state and the source records, which every
 * engine serves, so the check needs no store member of its own.
 */
async function syncedSources(tx: BrainEngine, worktreeId: string): Promise<Array<{ source: string; path: string; commit: string }>> {
  const state = JSON.parse(await tx.readWriterAdminState()) as { sources: unknown[][] | null; bindings: unknown[][] | null };
  // `sources` rows are [id, incarnation, archived, local_path, kind]; `bindings` rows [source_id, incarnation, worktree_id, relative_path, generation].
  const current = new Map((state.sources ?? []).filter(row => row[2] !== true).map(row => [String(row[0]), String(row[1])]));
  const bound = (state.bindings ?? []).filter(row => row[2] === worktreeId && current.get(String(row[0])) === String(row[1]))
    .map(row => ({ source: String(row[0]), path: String(row[3]) })).sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  const synced: Array<{ source: string; path: string; commit: string }> = [];
  for (const row of bound) {
    const [last] = await tx.listSourceLastCommits([row.source]);
    if (last?.last_commit) synced.push({ ...row, commit: last.last_commit });
  }
  return synced;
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
/** The source's binding as this host sees it (`BrainEngine.getWorktreeBinding`); null when the source has none. */
export async function getWorktreeBinding(engine: SqlEngine, sourceId: string, hostId: string | null = hostIdFor(engine)): Promise<WorktreeBinding | null> {
  return (engine as unknown as Pick<BrainEngine, 'getWorktreeBinding'>).getWorktreeBinding(sourceId, hostId);
}
/**
 * A shared-read memo's typed binding read (group-publish.ts `preparationReads`, page-mutations.ts `batchSharedReads`):
 * one read per source and host, keyed by the member and its arguments. An absent binding is never kept: a later write
 * of the same preparation may claim the worktree, and `claimWorktree` reads the binding it made through the same engine.
 */
export function sharedWorktreeBinding(reads: Map<string, Promise<unknown>>, once: <T>(id: string, read: () => Promise<T>) => Promise<T>,
  read: BrainEngine['getWorktreeBinding']): BrainEngine['getWorktreeBinding'] {
  return (sourceId, hostId) => {
    const memo = JSON.stringify(['getWorktreeBinding', sourceId, hostId]);
    return once(memo, () => read(sourceId, hostId)).then(binding => {
      if (!binding) reads.delete(memo);
      return binding;
    });
  };
}
/** `automatic` is only the ordinary first-write claim; the writer admin lock never blocks it. */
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
  await claimWorktreeBinding(engine, async (store, tx) => {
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
    await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
  });
  return (await getWorktreeBinding(engine, sourceId, hostId))!;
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
  /** `restamp: false`: the engine only selects the multi-user lease; a drifted filesystem device is refused, not re-stamped (callers that never had an engine before slice 3). */
  opts: { yieldLanes?: boolean; identity?: 'strict' | 'reservation'; restamp?: boolean } = {}): Promise<NativeLockHandle | null> {
  if (!binding.local_path || !binding.coordination_path) return null;
  // #5984 lanes: an exclusive writer drains this process's lane lease first; while lanes still hold it the worktree is busy.
  if (waitMs <= 0 && !opts.yieldLanes ? !deferToLease(binding.coordination_path) : !await yieldLease(binding.coordination_path, waitMs, signal)) return null;
  // GBRA-133: a no-wait take yields to another process's background writer that has waited its grace (worktree-lease.ts).
  if (waitMs <= 0 && foreignWaiterAhead(binding.coordination_path)) return null;
  const lock = await lockWorktree(binding, waitMs, signal, engine, opts.identity, opts.restamp !== false);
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
  // Parallel lanes are Postgres-only (sync-group.ts resolveBulkSettings), so this is unreachable on Rust; a multi-user Rust brain
  // refuses it anyway (busy) instead of sharing one double guard between lanes, which no distributed queue orders (lane LM slice 3).
  if (managedLeasesApply(engine)) return null;
  return acquireShared(binding.coordination_path, () => lockWorktree(binding, 0, undefined, engine));
}
/** #5984 Phase 4.5: joins this process's live lane lease (worktree-lease.ts `joinLease`), or null. */
export function joinWorktreeLease(binding: WorktreeBinding): NativeLockHandle | null {
  return binding.local_path && binding.coordination_path ? joinLease(binding.coordination_path) : null;
}
/**
 * `identity: 'reservation'` (#5914) is for a caller that publishes nothing (the
 * pre-activation release): the native lock plus the reservation's worktree id
 * and token, without the inode/birth comparison a recreated directory fails.
 */
async function lockWorktree(binding: WorktreeBinding, waitMs: number, signal: AbortSignal | undefined, engine: BrainEngine | undefined,
  identityCheck: 'strict' | 'reservation' = 'strict', restamp = true): Promise<NativeLockHandle | null> {
  if (!binding.coordination_path || !binding.local_path) return null;
  const verifier = restamp ? engine : undefined; // who may re-stamp a drifted device
  // Lane LM slice 3: on a multi-user Rust store the owner host's native lock sits beneath the worktree's I-5 lease (managed-lock.ts).
  const lock = await managedLock(engine, 'worktree', binding.worktree_id, { path: binding.coordination_path, waitMs, ...(signal ? { signal } : {}) });
  if (!lock) return null;
  const identity = { worktreeId: binding.worktree_id, coordinationPath: binding.coordination_path };
  if (identityCheck === 'reservation') {
    try { assertPhysicalRootReservation(binding.local_path, identity); return lock; }
    catch (error) { await lock.release(); throw error; }
  }
  try { assertPhysicalRoot(binding.local_path, identity); return lock; }
  catch (error) {
    try {
      if (error instanceof OperationError && error.code === 'owner_marker_missing') throw ownerMarkerMissingError(binding.source_id, { root: binding.local_path, epoch: String(binding.owner_epoch) });
      if (error instanceof OperationError && error.detail === 'ownership_reservation_missing') throw ownershipReservationMissingError(binding.source_id, { root: binding.local_path, epoch: String(binding.owner_epoch) });
      if (error instanceof OperationError && error.detail === 'physical_root_directory_changed') {
        // #6501: a directory recreated (or drifted beyond tolerance) at its recorded path; fill the #5914 exit for this source.
        error.suggestion = `The directory at ${binding.local_path} is not the one this owner stamped (${isNewDeviceDirectoryMessage(error.message)
          ? 'a new directory on another filesystem device; owner token, brain, worktree and root match'
          : 'inode or birth time changed; owner token, brain, worktree, root and device match'}). `
          + `If this checkout was restored or recreated at its recorded path, on the brain host run gbrain sources writer status ${binding.source_id} and note admin_state, `
          + `then gbrain sources writer transfer prepare ${binding.source_id} --self-transfer --confirm-relocated-root --admin-intent writer_transfer_prepare --expected-state <admin_state>, `
          + `then gbrain sources writer transfer accept ${binding.source_id} --path ${binding.local_path} --expected-epoch ${binding.owner_epoch} --manifest <manifest digest printed by prepare> `
          + `--self-transfer --confirm-relocated-root --admin-intent writer_transfer_accept --expected-state <admin_state from a fresh status>. Retry the original write with the same request_id afterwards; never remove the ownership markers.`;
        error.fix = relocatedRootTransferFix(binding.source_id, { root: binding.local_path, epoch: String(binding.owner_epoch) });
        throw error;
      }
      if (!(error instanceof OperationError) || error.detail !== 'physical_root_device_changed') throw error;
      if (verifier && await restampPhysicalRoot(verifier, binding, hostIdFor(verifier))) { assertPhysicalRoot(binding.local_path, identity); return lock; }
      const why = !verifier ? 'this caller cannot verify database ownership'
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
/**
 * The live owner binding of a bound request, checked under the worktree row's share lock. `journal` is the
 * transaction's publication journal store, opened by the caller before it starts sending: a caller that pipelines this
 * with its source locks (group-publish.ts) relies on the worktree lock going out synchronously, first, so worktrees
 * stay locked before sources (scripts/persistence/lock-order.ts `worktrees_before_sources`). Opening the store here
 * would yield before the lock and let the caller's source locks go out ahead of it.
 */
export async function guardOwnership(tx: SqlEngine, journal: PublicationJournalStore, row: WriteRequest, hostId: string): Promise<WorktreeBinding | null> {
  if (!row.worktree_id) return null;
  // The worktree lock and the binding read are sent together; the server takes the lock first.
  const [owner, binding] = await pipelined(tx, [
    () => journal.shareWorktreeOwner(row.worktree_id!),
    () => getWorktreeBinding(tx, row.source_id, hostId),
  ]) as [WorktreeOwnerRow | null, WorktreeBinding | null];
  if (!owner || !binding || binding.worktree_id !== row.worktree_id || binding.source_incarnation !== row.source_incarnation ||
    owner.owner_host_id !== hostId || owner.state !== 'active' || String(binding.topology_generation) !== String(row.topology_generation)) {
    throw opError('owner_unavailable', 'The accepted worktree ownership or source topology changed.',
      `Source ${row.source_id}'s owner, epoch or topology changed after request ${row.request_id} was accepted, so this host did not publish it. Inspect the owner and the request's receipt (on the channel that submitted it) before resubmitting anything.`,
      { fix: writerStatusFix(row.source_id) });
  }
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
  const lock = opts.selfTransfer ? await managedLock(engine, 'worktree', binding.worktree_id, { path: binding.coordination_path, waitMs: 5000 }) : await acquireWorktree(binding, 5000, undefined, engine, { restamp: false }); // an ordinary prepare never re-stamps a drifted device, as before slice 3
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
        if (!recovery.before.reservation) gitChecked = await syncedSources(tx, binding.worktree_id);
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
  const lock = await managedLock(engine, 'worktree', binding.worktree_id, { path: binding.coordination_path, waitMs: 5000 });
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
  const lock = await managedLock(engine, 'worktree', binding.worktree_id, { path: coordination, waitMs: 5000 });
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
    return await writerAdminTransaction(engine, async (store, tx) => {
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
      await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
      return { content_receipts: contentReceipts, ...(from === 'enabled' && probeFailure ? { durability_probe_failure: probeFailure } : {}) };
    });
  } finally { await lock.release(); }
}
