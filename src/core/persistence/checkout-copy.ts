import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { configDir } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { checkoutBrainId, checkoutMembers, lockIdleOwnership, moveCheckoutBinding, newestCheckoutPages, newestCheckoutWrite, newestDeletedPages, recordedPageFiles } from '../engine-sql/checkout-copy.ts';
import { sqlContentReceiptStore } from '../engine-sql/writer-admin.ts';
import { hardenedGitStream } from '../hardened-git.ts';
import { resolveRecordedSourceFilePath, sourceGitScope } from '../markdown.ts';
import { rebindContentReceipts } from '../shared-skills/receipt-root.ts';
import { scannerSlugRootMode } from '../write-through.ts';
import { consumerIdentity, listHostConsumers } from './consumer-heartbeat.ts';
import { liveFileDrift } from './drift-conflicts.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots } from './filesystem-guard.ts';
import { existingHostIdFor, hostIdentityPathsFor, persistenceHome, readMachineId } from './identity.ts';
import { acquireNativeLock } from './native-lock.ts';
import type { WorktreeBinding } from './ownership.ts';
import { assertNoPhysicalRootOverlap, assertPhysicalRoot, coordinationPathInsideRoot, describeForeignPhysicalRoot, describeMovedPhysicalRoot, readMovedPhysicalRootRecords, readPhysicalRootReservation, readPhysicalRootStamp, relocatePhysicalRoot, samePhysicalBirth,
  type PhysicalRootReservation, type PhysicalRootStamp } from './physical-root-record.ts';
import { applyLocalCheckoutRebind, inspectLivePhysicalRootForRebind, resolveContainedCheckoutDir, type LivePhysicalRootRebindSnapshot } from './physical-root-recovery.ts';
import { canonicalFilesystemPath } from './root-registry.ts';

/**
 * A brain whose folder was copied, restored, moved or cloned again. The ownership stamp names one directory, so the
 * next write finds another one. The stamp protects a folder from a second live writer and the brain from a folder that
 * is not its own; it does not have to refuse a brain that was simply copied. `adopt*` re-stamps the folder on its own
 * only when both are ruled out: this is the only computer that can be writing (`onlyThisComputer`) and the folder holds
 * what the database last wrote (`folderDisagreement`). `gbrain sources set-path` is the owner's word for every other case
 * (`confirmed`), and then only the ownership records are checked.
 */
export interface CheckoutAdoption { from: string; to: string; disagreement: string | null; }

/** Refusals about records of the same directory, which keep their own exits. */
export const EXACT_DIRECTORY_REFUSALS: readonly string[] = ['ownership_record_not_private', 'ownership_reservation_missing', 'physical_root_device_changed'];
const RECENT_PAGES = 100;
const RECENT_PAGES_MIN = 20;
const CHECK_BUDGET_MS = 8_000;
const PATH_BATCH = 5_000;
const SIBLING_LIMIT = 500;

/**
 * Whether no other computer can be publishing into this brain as this host. A PGLite database lies in one folder and has
 * one owner process, so a copy is a brain of its own. On a shared Postgres `host.json` travels with a copied home, so two
 * computers can answer to one host id: only the computer that made the identity may adopt, with no consumer of it alive
 * under another boot, in another container or from another home. A computer without a machine id (many containers,
 * macOS) cannot prove that.
 */
async function onlyThisComputer(engine: BrainEngine, hostId: string): Promise<boolean> {
  if (engine.capabilities.has('single_owner')) return true;
  const machine = readMachineId(), minted = hostIdentityPathsFor(engine).minted_under;
  if (!machine || !minted || minted.machine_id !== machine || minted.hostname !== hostname()) return false;
  const self = consumerIdentity(), home = persistenceHome();
  return (await listHostConsumers(engine, hostId)).every(row => row.self || row.liveness === 'lapsed'
    || !!self.boot_id && row.boot_id === self.boot_id && !!self.pid_ns && row.pid_ns === self.pid_ns && row.persistence_home === home);
}

/** Whether `commit` is HEAD or one of its ancestors: nothing is reachable from it that HEAD does not reach. */
async function historyHas(directory: string, commit: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return false;
  const beyond = await hardenedGitStream(directory, ['rev-list', '-1', '--stdin'], { stdin: `${commit}\n^HEAD\n`, timeoutMs: 5_000, maxBytes: 4_096 });
  return beyond.ok && beyond.bytes === 0;
}

/**
 * The first sign that the folder is not the one the database last wrote (an older backup, a clone without the uncommitted
 * pages, another folder), or null. Every recorded page file must exist, the last imported commit must be in the history,
 * and the pages changed last must read the same; pages deleted last must have no file. An older folder always fails on
 * the newest change it misses. Changed last means by the page's date and by the last committed writes: a date also moves
 * on work that touches no file. A page GBrain keeps only in the database proves nothing, and neither does a read-only
 * mirror's file: where pages have files, at least one page or commit must really agree. `unmarked`: an ownership record is
 * gone, so something in the folder has to agree in any case.
 */
async function folderDisagreement(engine: BrainEngine, worktreeId: string, root: string, unmarked = false): Promise<string | null> {
  try { return await firstDisagreement(engine, worktreeId, root, unmarked); }
  catch (error) { return `it could not be compared with the database (${error instanceof Error ? error.message : String(error)})`; }
}
async function firstDisagreement(engine: BrainEngine, worktreeId: string, root: string, unmarked: boolean): Promise<string | null> {
  let agreed = 0, recorded = false;
  const members = await checkoutMembers(engine, worktreeId), directories = new Map<string, string>();
  const places = new Map<string, { directory: string; mode: 'git-root' | 'source-root'; scope: string[] | null }>();
  for (const member of members) {
    const directory = resolveContainedCheckoutDir(root, member.relative_path);
    if (!directory) return `the folder of source ${member.id} is missing`;
    directories.set(member.id, directory);
    places.set(member.id, { directory, mode: await scannerSlugRootMode(engine, member.id, directory), scope: sourceGitScope(directory) });
    if (member.last_commit && !await historyHas(directory, member.last_commit))
      return `the Git history of source ${member.id} does not contain the commit GBrain imported last`;
    if (member.last_commit) agreed++;
  }
  const hasFile = (page: { source_id: string; slug: string }, path: string) => {
    const { directory, mode, scope } = places.get(page.source_id)!, resolved = resolveRecordedSourceFilePath(directory, path, page.slug, mode, scope);
    return existsSync(join(directory, path)) || resolved !== null && existsSync(resolved);
  };
  const ids = [...directories.keys()], started = Date.now();
  const missing: Array<{ source_id: string; slug: string }> = [];
  for (let after = '0';;) {
    const rows = await recordedPageFiles(engine, ids, after, PATH_BATCH);
    if (rows.length) recorded = true;
    for (const row of rows) if (!hasFile(row, row.source_path)) missing.push(row);
    if (missing.length > RECENT_PAGES) return `${missing.length} or more page files are missing from it`;
    if (rows.length < PATH_BATCH) break;
    after = rows[rows.length - 1]!.id;
  }
  const agrees = async (page: { source_id: string; slug: string }) => {
    const drift = await liveFileDrift(engine, page.source_id, page.slug);
    if (drift.reason === 'agrees') agreed++;
    return drift.reason === 'agrees' || drift.reason === 'page_missing' ? 'yes' : drift.still_present === false ? 'no_file' : 'no';
  };
  for (const page of missing) if (await agrees(page) !== 'yes') return `the file of page ${page.slug} is missing from it`;
  const { written, dated } = await newestCheckoutPages(engine, worktreeId, ids, RECENT_PAGES);
  const recent = new Map<string, { source_id: string; slug: string }>();
  for (let index = 0; index < Math.max(written.length, dated.length); index++) for (const page of [written[index], dated[index]]) if (page) recent.set(`${page.source_id}\n${page.slug}`, page);
  let read = 0;
  for (const page of recent.values()) {
    if (read++ >= RECENT_PAGES_MIN && Date.now() - started > CHECK_BUDGET_MS) break;
    if (await agrees(page) === 'no') return `page ${page.slug} differs from its file`;
  }
  for (const page of await newestDeletedPages(engine, worktreeId, ids, RECENT_PAGES)) if (hasFile(page, page.path)) return `the file of deleted page ${page.slug} is back in it`;
  return (unmarked || recorded) && !agreed ? 'nothing in it could be compared with the database' : null;
}


const notice = (adoption: CheckoutAdoption) => process.stderr.write(adoption.from === adoption.to
  ? `[persistence] ${adoption.to} is a new copy of this brain's folder; GBrain keeps using it.\n`
  : `[persistence] this brain's folder moved from ${adoption.from} to ${adoption.to}; GBrain uses the new place.\n`);

/** The recorded directory when it is a new copy, restore or clone whose ownership records, as far as they exist, name this worktree. */
async function inspectCopiedCheckout(engine: BrainEngine, binding: WorktreeBinding, hostId: string): Promise<LivePhysicalRootRebindSnapshot | null> {
  if (!binding.local_path || !binding.coordination_path || binding.owner_host_id !== hostId || binding.state !== 'active') return null;
  try {
    return inspectLivePhysicalRootForRebind(binding.local_path, { brainId: await checkoutBrainId(engine), worktreeId: binding.worktree_id, hostId, coordinationPath: binding.coordination_path });
  } catch (error) { if (error instanceof OperationError) return null; throw error; }
}
/** `checkedAt`: the newest write the folder was compared at; a later one, or another computer, ends an adoption nobody confirmed. */
async function restampCopiedCheckout(engine: BrainEngine, binding: WorktreeBinding, hostId: string, snapshot: LivePhysicalRootRebindSnapshot, checkedAt?: string): Promise<boolean> {
  const idle = await engine.transaction(async tx => {
    if (!await lockIdleOwnership(tx, binding, hostId)) return false;
    if (checkedAt !== undefined && (await newestCheckoutWrite(tx, binding.worktree_id) !== checkedAt || !await onlyThisComputer(tx, hostId))) return false;
    await rebindContentReceipts(sqlContentReceiptStore(tx), [binding.worktree_id], hostId);
    return true;
  });
  if (idle) applyLocalCheckoutRebind(snapshot);
  return idle;
}

/** A folder that failed the content check is not read again before this time, so a waiting background writer does not reread it on every try. */
const declinedUntil = new Map<string, number>();

/**
 * Re-stamps a new directory at the recorded path (a copy, a restore, a fresh clone). The caller holds the outside-root
 * native lock. `not_a_copy`: the ownership records name something else, so the caller keeps its own refusal; `unproven`:
 * it is a copy, but only the owner can say that it is the right one. Two computers may share one synced folder, so a stamp
 * another one wrote is never replaced silently: the reservation still identifies this directory, or, when it was synced
 * too, this directory is older than the one the records name, which no copy, restore or clone can be.
 */
export async function adoptCheckoutInPlace(engine: BrainEngine, binding: WorktreeBinding, hostId: string): Promise<'adopted' | 'unproven' | 'not_a_copy'> {
  const snapshot = await inspectCopiedCheckout(engine, binding, hostId);
  if (!snapshot) return 'not_a_copy';
  const { reservation, stamp } = snapshot.before;
  const birth = BigInt(snapshot.live.birth), named = stamp?.birth ?? reservation?.initialBirth;
  if (stamp && reservation?.initialInode === snapshot.live.inode && samePhysicalBirth(reservation.initialBirth, birth)) return 'unproven';
  if (named && BigInt(named) > birth && !samePhysicalBirth(named, birth)) return 'unproven';
  if (!await onlyThisComputer(engine, hostId)) return 'unproven';
  const key = `${binding.worktree_id}:${snapshot.live.device}:${snapshot.live.inode}`, started = Date.now();
  if (started < (declinedUntil.get(key) ?? 0)) return 'unproven';
  const checkedAt = await newestCheckoutWrite(engine, binding.worktree_id);
  if (await folderDisagreement(engine, binding.worktree_id, snapshot.root, !stamp || !reservation)) {
    declinedUntil.set(key, Date.now() + Math.min(30_000, Math.max(1_000, 4 * (Date.now() - started))));
    return 'unproven';
  }
  if (!await restampCopiedCheckout(engine, binding, hostId, snapshot, checkedAt)) return 'unproven';
  notice({ from: snapshot.root, to: snapshot.root, disagreement: null });
  return 'adopted';
}

interface MovedCandidate { root: string; records: { reservation: PhysicalRootReservation; stamp: PhysicalRootStamp }; }
/** The directory at `path` when its ownership records name this worktree at the recorded, now missing root. */
function movedCandidate(path: string, recorded: string, brainId: string, worktreeId: string): MovedCandidate | null {
  try {
    if (!existsSync(path)) return null;
    const root = realpathSync(path);
    if (root === recorded) return null;
    const moved = describeMovedPhysicalRoot(root);
    const records = moved ? readMovedPhysicalRootRecords(moved) : null;
    if (moved && records) return moved.recorded === recorded && moved.brainId === brainId && moved.worktreeId === worktreeId ? { root, records } : null;
    // A move whose records were already rewritten when its database transaction was lost.
    const stamp = readPhysicalRootStamp(root), reservation = readPhysicalRootReservation(root);
    return stamp && reservation && stamp.root === root && stamp.token === reservation.token && [stamp, reservation].every(record => record.brainId === brainId && record.worktreeId === worktreeId)
      ? { root, records: { reservation, stamp } } : null;
  } catch { return null; } // silent-read-ok: a folder whose records cannot be read is no candidate, and the write stays refused
}
/** `path` below `from`, carried to `to`; null when it lies elsewhere. */
function carried(path: string, from: string, to: string): string | null {
  const rel = relative(from, path);
  return isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) ? null : join(to, rel);
}
/** Where GBrain's own directory was when this binding was written: its lock lies in `<config dir>/persistence/locks`. */
function recordedConfigDir(coordinationPath: string): string | null {
  const locks = dirname(coordinationPath), persistence = dirname(locks);
  return locks === join(persistence, 'locks') && persistence === join(dirname(persistence), 'persistence') ? dirname(persistence) : null;
}
function findMovedCheckout(binding: WorktreeBinding, brainId: string, requested?: string): MovedCandidate | null {
  const recorded = binding.local_path!, before = recordedConfigDir(binding.coordination_path!), now = configDir();
  const paths = new Set<string>();
  if (requested) paths.add(requested);
  else {
    if (before && before !== now) for (const path of [carried(recorded, before, now), carried(recorded, dirname(before), dirname(now))]) if (path) paths.add(path);
    try {
      const siblings = readdirSync(dirname(recorded), { withFileTypes: true }).filter(entry => entry.isDirectory());
      if (siblings.length > SIBLING_LIMIT) return null; // too many to know that only one matches
      for (const entry of siblings) paths.add(join(dirname(recorded), entry.name));
    } catch { /* silent-read-ok: the parent moved too, so nothing lies beside the old place */ }
  }
  const found = new Map<string, MovedCandidate>();
  for (const path of paths) { const candidate = movedCandidate(path, recorded, brainId, binding.worktree_id); if (candidate) found.set(candidate.root, candidate); }
  return found.size === 1 ? [...found.values()][0]! : null;
}

class FolderDisagrees extends Error { constructor(readonly disagreement: string | null) { super('The folder was not taken over.'); } }
/**
 * Follows a checkout whose recorded directory is gone to the one directory that carries its ownership records: GBrain's
 * home at a new path, or the folder renamed beside its old place (`requested`: where the owner says it is). Moves the
 * database rows and the records together. Null when nothing, or more than one directory, matches, or as in `adoptCheckoutInPlace`.
 * `dryRun` compares the folder and changes nothing.
 */
export async function adoptMovedCheckout(engine: BrainEngine, binding: WorktreeBinding, hostId: string, requested?: string, dryRun = false): Promise<CheckoutAdoption | null> {
  const recorded = binding.local_path, coordinationPath = binding.coordination_path;
  if (!recorded || !coordinationPath || existsSync(recorded) || binding.owner_host_id !== hostId || binding.state !== 'active') return null;
  const brainId = await checkoutBrainId(engine), moved = findMovedCheckout(binding, brainId, requested);
  if (!moved || requested === undefined && !await onlyThisComputer(engine, hostId)) return null;
  const before = recordedConfigDir(coordinationPath);
  const lockPath = before && !existsSync(dirname(coordinationPath)) ? canonicalFilesystemPath(carried(coordinationPath, before, configDir())!) : coordinationPath;
  try {
    if (coordinationPathInsideRoot(moved.root, lockPath) || describeForeignPhysicalRoot(moved.root, brainId)) return null;
    assertNoPhysicalRootOverlap(moved.root);
  } catch (error) { if (requested === undefined && error instanceof OperationError) return null; throw error; }
  const lock = await acquireNativeLock(lockPath, { timeoutMs: 5_000 });
  if (!lock) return null;
  try {
    const adoption = await engine.transaction(async tx => {
      if (existsSync(recorded) || !await lockIdleOwnership(tx, binding, hostId) || requested === undefined && !await onlyThisComputer(tx, hostId)) return null;
      const sources = (await checkoutMembers(tx, binding.worktree_id)).flatMap(({ id, local_path, relative_path }) => local_path ? [{ id, path: join(moved.root, relative_path) }] : []);
      await moveCheckoutBinding(tx, binding.worktree_id, hostId, moved.root, lockPath, sources);
      await rebindContentReceipts(sqlContentReceiptStore(tx), [binding.worktree_id], hostId);
      const disagreement = await folderDisagreement(tx, binding.worktree_id, moved.root);
      if (dryRun || disagreement && requested === undefined) throw new FolderDisagrees(disagreement);
      relocatePhysicalRoot(recorded, moved.root, { ...moved.records, reservation: { ...moved.records.reservation, coordinationPath: lockPath } });
      return { from: recorded, to: moved.root, disagreement };
    });
    if (adoption) await refreshManagedFilesystemRoots(engine, managedFilesystemDatastorePath(engine));
    if (adoption && requested === undefined) notice(adoption);
    return adoption;
  } catch (error) { if (error instanceof FolderDisagrees) return dryRun ? { from: recorded, to: moved.root, disagreement: error.disagreement } : null; throw error; } // capability-refusal-ok: only the disagreement thrown above ends here; everything else is rethrown
  finally { await lock.release(); }
}

/** Follows a source whose recorded folder is gone to its new place; the caller then runs its failed step again. */
export async function followedMovedCheckout(engine: BrainEngine, sourceId: string): Promise<boolean> {
  const hostId = existingHostIdFor(engine), binding = hostId ? await engine.getWorktreeBinding(sourceId, hostId) : null;
  return !!binding?.local_path && !existsSync(binding.local_path) && await adoptMovedCheckout(engine, binding, hostId!) !== null;
}

/**
 * `gbrain sources set-path <source> [<folder>]` after a copy or a move: the owner names the folder (without one, the
 * recorded folder), so it is adopted without the machine and content checks; the first page that disagrees is reported.
 * Null when the folder is no copied or moved checkout of this source.
 */
export async function confirmCopiedCheckout(engine: BrainEngine, sourceId: string, folder: { worktree: string; source: string }, dryRun = false): Promise<CheckoutAdoption | null> {
  const path = folder.worktree;
  const hostId = existingHostIdFor(engine), binding = hostId ? await engine.getWorktreeBinding(sourceId, hostId) : null;
  if (!binding?.local_path || !binding.coordination_path || join(path, binding.relative_path) !== folder.source) return null;
  if (!existsSync(binding.local_path)) {
    return adoptMovedCheckout(engine, binding, hostId!, path, dryRun);
  }
  if (binding.local_path !== path) return null;
  try { assertPhysicalRoot(path, { worktreeId: binding.worktree_id, coordinationPath: binding.coordination_path }); return null; }
  catch (error) { if (!(error instanceof OperationError) || error.code !== 'recovery_required' || EXACT_DIRECTORY_REFUSALS.includes(error.detail ?? '')) return null; }
  const lock = await acquireNativeLock(binding.coordination_path, { timeoutMs: 5_000 });
  if (!lock) return null;
  try {
    const snapshot = await inspectCopiedCheckout(engine, binding, hostId!);
    if (!snapshot) return null;
    const adoption = { from: path, to: path, disagreement: await folderDisagreement(engine, binding.worktree_id, path) };
    return dryRun || await restampCopiedCheckout(engine, binding, hostId!, snapshot) ? adoption : null;
  } finally { await lock.release(); }
}
