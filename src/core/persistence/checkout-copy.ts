import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { configDir } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { sqlContentReceiptStore } from '../engine-sql/writer-admin.ts';
import { hardenedGitStream } from '../hardened-git.ts';
import { rebindContentReceipts } from '../shared-skills/receipt-root.ts';
import { consumerIdentity, listHostConsumers } from './consumer-heartbeat.ts';
import { liveFileDrift } from './drift-conflicts.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots } from './filesystem-guard.ts';
import { existingHostIdFor, hostIdentityPathsFor, readMachineId } from './identity.ts';
import { acquireNativeLock } from './native-lock.ts';
import type { WorktreeBinding } from './ownership.ts';
import { assertPhysicalRoot, describeMovedPhysicalRoot, readMovedPhysicalRootRecords, readPhysicalRootReservation, readPhysicalRootStamp, relocatePhysicalRoot,
  type PhysicalRootReservation, type PhysicalRootStamp } from './physical-root-record.ts';
import { applyLocalCheckoutRebind, inspectLivePhysicalRootForRebind, resolveContainedCheckoutDir, type LivePhysicalRootRebindSnapshot } from './physical-root-recovery.ts';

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

/** The binding's source rows, live and archived, with their folder below the checkout root. */
async function checkoutMembers(engine: BrainEngine, worktreeId: string): Promise<Array<{ id: string; relative_path: string; last_commit: string | null }>> {
  return engine.executeRaw(`SELECT s.id,b.relative_path,s.last_commit FROM persistence_source_bindings b
    JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation WHERE b.worktree_id=$1::uuid ORDER BY s.id COLLATE "C"`, [worktreeId]);
}

/**
 * Whether no other computer can be publishing into this brain as this host. A PGLite database lies in one folder and has
 * one owner process, so a copy is a brain of its own. On a shared Postgres `host.json` travels with a copied home, so two
 * computers can answer to one host id: only the computer that made the identity, with no consumer of it alive under
 * another boot, may adopt. A computer without a machine id (a container, macOS) cannot prove that.
 */
async function onlyThisComputer(engine: BrainEngine, hostId: string): Promise<boolean> {
  if (engine.kind === 'pglite') return true;
  const machine = readMachineId(), minted = hostIdentityPathsFor(engine).minted_under;
  if (!machine || !minted || minted.machine_id !== machine || minted.hostname !== hostname()) return false;
  const boot = consumerIdentity().boot_id;
  return (await listHostConsumers(engine, hostId)).every(row => row.self || row.liveness === 'lapsed' || !!boot && row.boot_id === boot);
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
 * on work that touches no file. `unmarked`: an ownership record is gone, so something in the folder has to agree.
 */
async function folderDisagreement(engine: BrainEngine, worktreeId: string, root: string, unmarked = false): Promise<string | null> {
  try { return await firstDisagreement(engine, worktreeId, root, unmarked); }
  catch (error) { return `it could not be compared with the database (${error instanceof Error ? error.message : String(error)})`; }
}
async function firstDisagreement(engine: BrainEngine, worktreeId: string, root: string, unmarked: boolean): Promise<string | null> {
  let agreed = 0;
  const members = await checkoutMembers(engine, worktreeId), directories = new Map<string, string>();
  for (const member of members) {
    const directory = resolveContainedCheckoutDir(root, member.relative_path);
    if (!directory) return `the folder of source ${member.id} is missing`;
    directories.set(member.id, directory);
    if (member.last_commit && !await historyHas(directory, member.last_commit))
      return `the Git history of source ${member.id} does not contain the commit GBrain imported last`;
    if (member.last_commit) agreed++;
  }
  const ids = [...directories.keys()], started = Date.now();
  const missing: Array<{ source_id: string; slug: string }> = [];
  for (let after = '0';;) {
    const rows = await engine.executeRaw<{ id: string; source_id: string; slug: string; source_path: string }>(`SELECT id::text AS id,source_id,slug,source_path FROM pages
      WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL AND source_path IS NOT NULL AND id>$2::bigint ORDER BY id LIMIT ${PATH_BATCH}`, [ids, after]);
    for (const row of rows) if (!existsSync(join(directories.get(row.source_id)!, row.source_path))) missing.push(row);
    if (missing.length > RECENT_PAGES) return `${missing.length} or more page files are missing from it`;
    if (rows.length < PATH_BATCH) break;
    after = rows[rows.length - 1]!.id;
  }
  const agrees = async (page: { source_id: string; slug: string }) => {
    const drift = await liveFileDrift(engine, page.source_id, page.slug);
    if (drift.still_present === false) agreed++;
    return drift.still_present === false || drift.reason === 'db_only_slug_path' || drift.reason === 'page_missing';
  };
  for (const page of missing) if (!await agrees(page)) return `the file of page ${page.slug} is missing from it`;
  const written = await engine.executeRaw<{ source_id: string; slug: string }>(`SELECT p.source_id,p.slug FROM pages p JOIN (SELECT source_id,slug,sequence FROM persistence_requests
    WHERE worktree_id=$1::uuid AND state='committed' ORDER BY sequence DESC LIMIT ${RECENT_PAGES}) r ON r.source_id=p.source_id AND r.slug=p.slug
    WHERE p.source_id=ANY($2::text[]) AND p.deleted_at IS NULL GROUP BY p.source_id,p.slug ORDER BY max(r.sequence) DESC`, [worktreeId, ids]);
  const dated = await engine.executeRaw<{ source_id: string; slug: string }>(`SELECT source_id,slug FROM pages
    WHERE source_id=ANY($1::text[]) AND deleted_at IS NULL ORDER BY updated_at DESC,id DESC LIMIT ${RECENT_PAGES}`, [ids]);
  const recent = new Map<string, { source_id: string; slug: string }>();
  for (let index = 0; index < Math.max(written.length, dated.length); index++) for (const page of [written[index], dated[index]]) if (page) recent.set(`${page.source_id}\n${page.slug}`, page);
  let read = 0;
  for (const page of recent.values()) {
    if (read++ >= RECENT_PAGES_MIN && Date.now() - started > CHECK_BUDGET_MS) break;
    if (!await agrees(page)) return `page ${page.slug} differs from its file`;
  }
  const deleted = await engine.executeRaw<{ source_id: string; slug: string; path: string }>(`WITH gone AS (
      (SELECT source_id,slug,COALESCE(source_path,slug||'.md') AS path FROM pages WHERE source_id=ANY($2::text[]) AND deleted_at IS NOT NULL ORDER BY deleted_at DESC,id DESC LIMIT ${RECENT_PAGES})
      UNION (SELECT source_id,slug,slug||'.md' FROM persistence_requests WHERE worktree_id=$1::uuid AND state='committed' AND operation IN ('delete_page','purge_page') ORDER BY sequence DESC LIMIT ${RECENT_PAGES}))
    SELECT g.source_id,g.slug,g.path FROM gone g WHERE g.source_id=ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM pages l WHERE l.source_id=g.source_id AND l.deleted_at IS NULL
      AND COALESCE(l.source_path,l.slug||'.md')=g.path)`, [worktreeId, ids]);
  for (const page of deleted) if (existsSync(join(directories.get(page.source_id)!, page.path))) return `the file of deleted page ${page.slug} is back in it`;
  return unmarked && !agreed ? 'nothing in it could be compared with the database' : null;
}

/** Locks the worktree and its host binding, and refuses while a recovery or a refresh still owns the folder. */
async function lockIdleOwnership(tx: BrainEngine, binding: WorktreeBinding, hostId: string): Promise<boolean> {
  await tx.executeRaw("SELECT set_config('synchronous_commit','on',true)");
  const [row] = await tx.executeRaw<{ ok: boolean }>(`SELECT w.owner_host_id=$2::uuid AND w.state='active' AND h.local_path=$3 AND h.coordination_path=$4
      AND NOT EXISTS (SELECT 1 FROM persistence_worktree_refreshes WHERE worktree_id=w.id AND state IN ('draining','fenced','merged','syncing','recovery_required'))
      AND NOT EXISTS (SELECT 1 FROM persistence_topology_changes WHERE state='recovering' AND w.id=ANY(worktree_ids))
      AND NOT EXISTS (SELECT 1 FROM persistence_requests WHERE worktree_id=w.id AND recovery IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM persistence_effects WHERE worktree_id=w.id AND recovery IS NOT NULL) AS ok
    FROM persistence_worktrees w JOIN persistence_host_bindings h ON h.worktree_id=w.id AND h.host_id=$2::uuid WHERE w.id=$1::uuid FOR UPDATE OF w,h`,
  [binding.worktree_id, hostId, binding.local_path, binding.coordination_path]);
  return row?.ok === true;
}

async function brainIdOf(engine: BrainEngine): Promise<string> {
  const [brain] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id::text AS brain_id FROM persistence_brain WHERE singleton=1');
  return brain?.brain_id ?? '';
}
const notice = (adoption: CheckoutAdoption) => process.stderr.write(adoption.from === adoption.to
  ? `[persistence] ${adoption.to} is a new copy of this brain's folder; GBrain keeps using it.\n`
  : `[persistence] this brain's folder moved from ${adoption.from} to ${adoption.to}; GBrain uses the new place.\n`);

/** The recorded directory when it is a new copy, restore or clone whose ownership records, as far as they exist, name this worktree. */
async function inspectCopiedCheckout(engine: BrainEngine, binding: WorktreeBinding, hostId: string): Promise<LivePhysicalRootRebindSnapshot | null> {
  if (!binding.local_path || !binding.coordination_path || binding.owner_host_id !== hostId || binding.state !== 'active') return null;
  try {
    return inspectLivePhysicalRootForRebind(binding.local_path, { brainId: await brainIdOf(engine), worktreeId: binding.worktree_id, hostId, coordinationPath: binding.coordination_path });
  } catch (error) { if (error instanceof OperationError) return null; throw error; }
}
async function restampCopiedCheckout(engine: BrainEngine, binding: WorktreeBinding, hostId: string, snapshot: LivePhysicalRootRebindSnapshot): Promise<boolean> {
  return engine.transaction(async tx => {
    if (!await lockIdleOwnership(tx, binding, hostId)) return false;
    await rebindContentReceipts(sqlContentReceiptStore(tx), [binding.worktree_id], hostId);
    applyLocalCheckoutRebind(snapshot);
    return true;
  });
}

/** A folder that failed the content check is not read again before this time, so a waiting background writer does not reread it on every try. */
const declinedUntil = new Map<string, number>();

/**
 * Re-stamps a new directory at the recorded path (a copy, a restore, a fresh clone). The caller holds the outside-root
 * native lock. `not_a_copy`: the ownership records name something else, so the caller keeps its own refusal; `unproven`:
 * it is a copy, but only the owner can say that it is the right one. A reservation that still identifies this directory
 * under a changed stamp means another computer stamped a synced folder, so that is never adopted silently.
 */
export async function adoptCheckoutInPlace(engine: BrainEngine, binding: WorktreeBinding, hostId: string): Promise<'adopted' | 'unproven' | 'not_a_copy'> {
  const snapshot = await inspectCopiedCheckout(engine, binding, hostId);
  if (!snapshot) return 'not_a_copy';
  const { reservation, stamp } = snapshot.before;
  if (stamp && reservation?.initialInode === snapshot.live.inode && reservation.initialBirth === snapshot.live.birth) return 'unproven';
  if (!await onlyThisComputer(engine, hostId)) return 'unproven';
  const key = `${binding.worktree_id}:${snapshot.live.device}:${snapshot.live.inode}`, started = Date.now();
  if (started < (declinedUntil.get(key) ?? 0)) return 'unproven';
  if (await folderDisagreement(engine, binding.worktree_id, snapshot.root, !stamp || !reservation)) {
    declinedUntil.set(key, Date.now() + Math.min(30_000, Math.max(1_000, 4 * (Date.now() - started))));
    return 'unproven';
  }
  if (!await restampCopiedCheckout(engine, binding, hostId, snapshot)) return 'unproven';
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
  } catch { return null; }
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
      for (const entry of readdirSync(dirname(recorded), { withFileTypes: true }).filter(entry => entry.isDirectory()).slice(0, SIBLING_LIMIT)) paths.add(join(dirname(recorded), entry.name));
    } catch { /* the parent moved too */ }
  }
  const found = new Map<string, MovedCandidate>();
  for (const path of paths) { const candidate = movedCandidate(path, recorded, brainId, binding.worktree_id); if (candidate) found.set(candidate.root, candidate); }
  return found.size === 1 ? [...found.values()][0]! : null;
}

class FolderDisagrees extends Error {}
/**
 * Follows a checkout whose recorded directory is gone to the one directory that carries its ownership records: GBrain's
 * home at a new path, or the folder renamed beside its old place (`requested`: where the owner says it is). Moves the
 * database rows and the records together. Null when nothing, or more than one directory, matches, or as in `adoptCheckoutInPlace`.
 */
export async function adoptMovedCheckout(engine: BrainEngine, binding: WorktreeBinding, hostId: string, requested?: string): Promise<CheckoutAdoption | null> {
  const recorded = binding.local_path, coordinationPath = binding.coordination_path;
  if (!recorded || !coordinationPath || existsSync(recorded) || binding.owner_host_id !== hostId || binding.state !== 'active') return null;
  const brainId = await brainIdOf(engine), moved = findMovedCheckout(binding, brainId, requested);
  if (!moved || requested === undefined && !await onlyThisComputer(engine, hostId)) return null;
  const before = recordedConfigDir(coordinationPath);
  const lockPath = before && !existsSync(dirname(coordinationPath)) ? carried(coordinationPath, before, configDir())! : coordinationPath;
  const lock = await acquireNativeLock(lockPath, { timeoutMs: 5_000 });
  if (!lock) return null;
  try {
    const adoption = await engine.transaction(async tx => {
      if (existsSync(recorded) || !await lockIdleOwnership(tx, binding, hostId)) return null;
      await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
      await tx.executeRaw('UPDATE persistence_host_bindings SET local_path=$3,coordination_path=$4 WHERE worktree_id=$1::uuid AND host_id=$2::uuid',
        [binding.worktree_id, hostId, moved.root, lockPath]);
      for (const member of await tx.executeRaw<{ id: string; local_path: string | null }>(`SELECT s.id,s.local_path FROM persistence_source_bindings b
        JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation WHERE b.worktree_id=$1::uuid ORDER BY s.id COLLATE "C"`, [binding.worktree_id])) {
        const path = member.local_path && carried(member.local_path, recorded, moved.root);
        if (path) await tx.executeRaw('UPDATE sources SET local_path=$2 WHERE id=$1', [member.id, path]);
      }
      await rebindContentReceipts(sqlContentReceiptStore(tx), [binding.worktree_id], hostId);
      const disagreement = await folderDisagreement(tx, binding.worktree_id, moved.root);
      if (disagreement && requested === undefined) throw new FolderDisagrees();
      relocatePhysicalRoot(recorded, moved.root, { ...moved.records, reservation: { ...moved.records.reservation, coordinationPath: lockPath } });
      await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
      return { from: recorded, to: moved.root, disagreement };
    });
    if (adoption && requested === undefined) notice(adoption);
    return adoption;
  } catch (error) { if (error instanceof FolderDisagrees) return null; throw error; }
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
    if (!dryRun) return adoptMovedCheckout(engine, binding, hostId!, path);
    const moved = findMovedCheckout(binding, await brainIdOf(engine), path);
    return moved && { from: binding.local_path, to: moved.root, disagreement: null };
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
