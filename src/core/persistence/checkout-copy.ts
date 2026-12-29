import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { VERSION } from '../../version.ts';
import { configDir } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { advanceDeletedRevisions, advanceRevisions, checkoutBrainId, checkoutMembers, checkoutPages, deletedCheckoutPages, lockOwnership, moveCheckoutBinding, newestCheckoutWrite, recordAdoption, type CheckoutPage, type CheckoutPageState } from '../engine-sql/checkout-copy.ts';
import { sqlContentReceiptStore } from '../engine-sql/writer-admin.ts';
import { hardenedGitStream, HISTORY_LOG_OPTIONS } from '../hardened-git.ts';
import { resolveRecordedSourceFilePath, sourceGitScope } from '../markdown.ts';
import { rebindContentReceipts } from '../shared-skills/receipt-root.ts';
import { scannerSlugRootMode } from '../write-through.ts';
import type { WriteAttribution } from './attribution.ts';
import { withCoordinatedWrite } from './context.ts';
import { gitBlobOid, sha256 } from './digest.ts';
import { liveFileDrift } from './drift-conflicts.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots } from './filesystem-guard.ts';
import { existingHostIdFor, hostIdentityPathsFor, readMachineId } from './identity.ts';
import { sourceMirrorReadOnly } from './mirror-read-only.ts';
import { acquireNativeLock } from './native-lock.ts';
import type { WorktreeBinding } from './ownership.ts';
import { assertNoPhysicalRootOverlap, assertPhysicalRoot, coordinationPathInsideRoot, describeForeignPhysicalRoot, describeMovedPhysicalRoot, readMovedPhysicalRootRecords, readRecordedPhysicalRootReservation, readPhysicalRootReservation, readPhysicalRootStamp, relocatePhysicalRoot, samePhysicalBirth, takenOverElsewhere,
  type PhysicalRootReservation, type PhysicalRootStamp } from './physical-root-record.ts';
import { applyLocalCheckoutRebind, inspectLivePhysicalRootForRebind, resolveContainedCheckoutDir, type LivePhysicalRootRebindSnapshot } from './physical-root-recovery.ts';
import { canonicalFilesystemPath } from './root-registry.ts';
import { readPathHistory } from './git-gap.ts';
import { heldReturnedFiles, holdReturnedFiles, releaseReturnedFiles } from './sync-delete-tombstones.ts';
import { recordSyncImportProvenances, SYNC_IMPORT_PROVENANCE_OP } from './sync-holds.ts';

/**
 * A brain whose folder was copied, restored, moved or cloned again. The ownership stamp names one directory, so the
 * next write finds another one and refuses: nothing is saved, and the refusal names one command.
 *
 * - `adoptCheckoutInPlace` takes the folder over by itself in one case only: a copy or a restore at the same path, on the
 *   computer that made this brain's identity, whose every page agrees with the database.
 * - `confirmCopiedCheckout` is that command, `gbrain sources set-path`: the owner says which folder it is. Where a page's
 *   file is not what the database holds, the database's text stays and sync holds the file for a person to choose.
 *
 * Every takeover leaves a new value in the folder's reservation and in the database, so a folder that held the checkout
 * before, on this computer or another one, is refused at its next write (`takenOverElsewhere`).
 */
export interface FolderCheck {
  /** The first sign that the folder is not what the database last wrote; null when every page agrees. */
  first: string | null;
  /** The pages whose file differs or is missing, where the database's text stays. */
  kept: CheckoutPageState[];
  /** Pages that could not be compared (a read-only mirror without a record); sync decides nothing for them either. */
  unread: CheckoutPageState[];
  /** Pages the folder holds newer text for: Git has the text GBrain imported last and later commits. */
  newer: number;
  /** Deleted pages whose file is in the folder. */
  returned: CheckoutPage[];
  /** Those of them whose file no commit after the last imported one put back: it came with an older folder. */
  older: Array<CheckoutPage & { head: string | null }>;
}
export interface CheckoutAdoption { from: string; to: string; check: FolderCheck; }

/** Refusals about records of the same directory, which keep their own exits. */
export const EXACT_DIRECTORY_REFUSALS: readonly string[] = ['ownership_record_not_private', 'ownership_reservation_missing', 'physical_root_device_changed'];
const CHECK_BUDGET_MS = 8_000;
const PAGE_BATCH = 2_000;

/**
 * Whether this is the computer whose brain this is, so a copy here cannot be another computer's. On a shared Postgres
 * that cannot be told: a cloned computer has the same machine id and host name. A computer without a machine id (many
 * containers, macOS) cannot show it either.
 */
function sameComputer(engine: BrainEngine): boolean {
  if (!engine.capabilities.has('single_owner')) return false;
  const machine = readMachineId(), minted = hostIdentityPathsFor(engine).minted_under;
  return !!machine && !!minted && minted.machine_id === machine && minted.hostname === hostname();
}

/** Whether `commit` is HEAD or one of its ancestors: nothing is reachable from it that HEAD does not reach. */
async function historyHas(directory: string, commit: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return false;
  const beyond = await hardenedGitStream(directory, ['rev-list', '-1', '--stdin'], { stdin: `${commit}\n^HEAD\n`, timeoutMs: 5_000, maxBytes: 4_096 });
  return beyond.ok && beyond.bytes === 0;
}

interface Layout { directory: string; mode: 'git-root' | 'source-root'; scope: string[] | null }
interface Place extends Layout { mirror: boolean; strict: boolean; imported: string | null; head: string | null }
const layoutOf = async (engine: BrainEngine, sourceId: string, directory: string): Promise<Layout> => ({ directory, mode: await scannerSlugRootMode(engine, sourceId, directory), scope: sourceGitScope(directory) });
type Verdict = 'agrees' | 'newer' | 'differs' | 'missing' | 'unread';

/** The file of `page` in the folder, or null. */
function fileOf(place: Layout, page: { slug: string }, path: string): string | null {
  if (existsSync(join(place.directory, path))) return join(place.directory, path);
  const placed = placeOf(place, page, path);
  return existsSync(placed) ? placed : null;
}
/** Where the page's file belongs in the folder; a recorded path may start at the Git checkout above it. */
const placeOf = (place: Layout, page: { slug: string }, path: string): string => resolveRecordedSourceFilePath(place.directory, path, page.slug, place.mode, place.scope) ?? join(place.directory, path);
/** The blob a commit (HEAD) holds for a file: null when it holds none, undefined when Git could not be read. */
async function committedBlob(place: Layout, file: string, commit = 'HEAD'): Promise<string | null | undefined> {
  const chunks: Buffer[] = [];
  const listed = await hardenedGitStream(place.directory, ['ls-tree', '-z', commit, '--', `:(literal)${relative(place.directory, file)}`], { timeoutMs: 5_000, maxBytes: 4_096, onChunk: chunk => { chunks.push(chunk); } });
  return listed.ok ? /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(Buffer.concat(chunks).toString('utf8'))?.[1] ?? (listed.bytes ? undefined : null) : undefined;
}
/** Whether the folder's file is exactly what its last commit holds, or absent from both. */
async function isCommitted(place: Layout, file: string): Promise<boolean> {
  const blob = await committedBlob(place, file);
  return existsSync(file) ? !!blob && blob === gitBlobOid(readFileSync(file), blob.length === 64 ? 'sha256' : 'sha1') : blob === null;
}

/** Whether a commit after `imported`, the last one GBrain read, put the file there. */
async function cameBack(place: Layout, file: string, imported: string | null): Promise<boolean> {
  return !!imported && await isCommitted(place, file) && await committedBlob(place, file, imported) === null;
}
/** Whether the last commit that wrote the file is newer than the page's deletion, which another folder may have brought. */
async function committedAfter(place: Layout, file: string, deletedAt: number | null): Promise<boolean> {
  const top = deletedAt === null || !await isCommitted(place, file) ? null : await gitLine(place.directory, ['rev-parse', '--show-toplevel']);
  if (top === null) return false;
  const path = relative(top, file), written = (await readPathHistory(top, 'HEAD', '', new Set([path])))?.get(path)?.[0];
  return !!written && written.at > deletedAt!;
}
/** What a Git command that prints one line says about the folder, or null. */
async function gitLine(directory: string, args: string[]): Promise<string | null> {
  const chunks: Buffer[] = [];
  const read = await hardenedGitStream(directory, args, { timeoutMs: 5_000, maxBytes: 8_192, onChunk: chunk => { chunks.push(chunk); } });
  return read.ok ? Buffer.concat(chunks).toString('utf8').replace(/\n$/, '') || null : null;
}
/** The files that commits after `head` added or removed, on any branch merged since. */
async function touchedSince(directory: string, head: string): Promise<Set<string>> {
  const chunks: Buffer[] = [], top = await gitLine(directory, ['rev-parse', '--show-toplevel']);
  const log = await hardenedGitStream(directory, ['log', ...HISTORY_LOG_OPTIONS, `${head}..HEAD`, '--'], { timeoutMs: 30_000, maxBytes: 64 * 1024 * 1024, onChunk: chunk => { chunks.push(chunk); } });
  if (!top || !log.ok) return new Set();
  return new Set([...Buffer.concat(chunks).toString('utf8').matchAll(/:\d{6} \d{6} [0-9a-f]+ [0-9a-f]+ [AD]\0([^\0]+)/g)].map(match => join(top, match[1]!)));
}
/**
 * Before a sync: a file an older folder brought back is held no longer once the folder has caught up with the page's
 * deletion, because it is gone there or a later commit removed it or put it back. From then on a file at its path is wanted.
 */
export async function releaseCaughtUpFiles(engine: BrainEngine, sourceId: string, directory: string): Promise<void> {
  const held = await heldReturnedFiles(engine, sourceId);
  if (!held.length) return;
  const place = await layoutOf(engine, sourceId, directory), released: typeof held = [], touched = new Map<string, Set<string>>();
  for (const page of held) {
    const file = fileOf(place, page, page.path) ?? placeOf(place, page, page.path);
    if (page.head && !touched.has(page.head)) touched.set(page.head, await touchedSince(directory, page.head));
    if (page.head && touched.get(page.head)!.has(file) || !existsSync(file) && await committedBlob(place, file) === null) released.push(page);
  }
  await releaseReturnedFiles(engine, released);
}

/**
 * How the folder's file of one page relates to the database. `newer`: the page is still what its last import wrote, and the
 * folder's history holds that import, so a file that differs is a later commit and sync brings it in as always.
 */
async function pageVerdict(engine: BrainEngine, page: CheckoutPageState, place: Place): Promise<Verdict> {
  const path = page.source_path ?? `${page.slug}.md`, file = fileOf(place, page, path);
  const newer = async () => {
    if (!place.imported || page.record?.revision !== page.revision || page.record.working !== false || !page.record.blob_oid) return false;
    return isCommitted(place, file ?? placeOf(place, page, path));
  };
  if (place.mirror) {
    const hash = file ? sha256(readFileSync(file)) : null;
    if (hash && (page.record?.raw_sha256 === hash || page.record?.disk_sha256 === hash)) return 'agrees';
    return await newer() ? 'newer' : !page.source_path && !file ? 'agrees' : !file ? 'missing' : page.record ? 'differs' : 'unread';
  }
  const drift = await liveFileDrift(engine, page.source_id, page.slug);
  if (drift.reason === 'agrees' || drift.reason === 'page_missing') return 'agrees';
  if (drift.reason === 'database_only' || drift.reason === 'db_only_slug_path') return file ? 'unread' : 'agrees';
  return await newer() ? 'newer' : file ? 'differs' : 'missing';
}

const SENTENCE: Record<Exclude<Verdict, 'agrees'>, string> = { newer: 'differs from its file', differs: 'differs from its file', missing: 'has no file in it', unread: 'could not be compared with its file' };

/**
 * Compares the folder with the newest state of the database: every page, every deleted page, and the commit GBrain imported
 * last. `deadline` is for a takeover nobody confirmed: it stops at the first difference, and running out of time is one.
 * The file of an `interrupted` write is not compared: its recovery knows both texts and finishes it (`recoverPublication`).
 */
async function checkFolder(engine: BrainEngine, worktreeId: string, root: string, opts: { deadline?: number; interrupted?: CheckoutPage[] } = {}): Promise<FolderCheck> {
  const { deadline } = opts, key = (page: CheckoutPage) => `${page.source_id}/${page.slug}`, interrupted = new Set(opts.interrupted?.map(key));
  const check: FolderCheck = { first: null, kept: [], unread: [], newer: 0, returned: [], older: [] };
  const alone = deadline !== undefined, places = new Map<string, Place>(), behind: string[] = [];
  for (const member of await checkoutMembers(engine, worktreeId)) {
    const directory = resolveContainedCheckoutDir(root, member.relative_path);
    if (!directory) { check.first ??= `the folder of source ${member.id} is missing`; if (alone) return check; continue; }
    const imported = member.last_commit && await historyHas(directory, member.last_commit) ? member.last_commit : null;
    places.set(member.id, { ...await layoutOf(engine, member.id, directory), mirror: await sourceMirrorReadOnly(engine, member.id), strict: member.canonical_git, imported, head: await gitLine(directory, ['rev-parse', '--verify', 'HEAD']) });
    if (member.last_commit && !imported) {
      check.first ??= `the Git history of source ${member.id} does not contain the commit GBrain imported last`;
      behind.push(member.id);
      if (alone) return check;
    }
  }
  const ids = [...places.keys()];
  let agreed = 0;
  for (let before: string | null = null;;) {
    const rows = await checkoutPages(engine, ids, before, PAGE_BATCH, SYNC_IMPORT_PROVENANCE_OP);
    for (const row of rows) {
      if (alone && Date.now() > deadline) return { ...check, first: 'it was too large to compare in time' };
      if (interrupted.has(key(row))) continue;
      const verdict = await pageVerdict(engine, row, places.get(row.source_id)!);
      if (verdict === 'agrees') { agreed++; continue; }
      check.first ??= `page ${row.slug} ${SENTENCE[verdict]}`;
      if (alone) return check;
      if (verdict === 'newer') check.newer++; else (verdict === 'unread' ? check.unread : check.kept).push(row);
    }
    if (rows.length < PAGE_BATCH) break;
    before = rows[rows.length - 1]!.id;
  }
  for (const page of await deletedCheckoutPages(engine, worktreeId, ids)) {
    const place = places.get(page.source_id)!, file = interrupted.has(key(page)) ? null : fileOf(place, page, page.path);
    if (!file) continue;
    check.returned.push(page);
    if (!(place.imported && await cameBack(place, file, place.imported)) && !await committedAfter(place, file, page.deleted_at)) check.older.push({ ...page, head: place.head });
  }
  if (check.returned.length) check.first ??= `the file of deleted page ${check.returned[0]!.slug} is back in it`;
  if (alone && !agreed) check.first ??= 'nothing in it could be compared with the database';
  const lost = [...check.kept, ...check.unread].find(page => places.get(page.source_id)!.strict)?.source_id ?? behind.find(id => places.get(id)!.strict);
  if (lost !== undefined) throw folderBehindGitError(lost, places.get(lost)!.directory, check.first!);
  return check;
}

/** A source whose text comes from Git alone: the next sync would put the folder's older text over the database, so the folder is brought up to date first. */
function folderBehindGitError(sourceId: string, directory: string, first: string): OperationError {
  return opError('recovery_required', `The folder ${directory} is older than what GBrain last saved for source ${sourceId} (${first}), and this source always takes its text from Git, so the next sync would put the older text back. Nothing was changed.`,
    `Bring the newest commits into the folder first (git -C ${directory} pull), then run gbrain sources set-path ${sourceId} again. If those commits are gone, run gbrain sources canonical ${sourceId} --to mixed first; GBrain then keeps its own text.`,
    { detail: 'physical_root_directory_changed', docs: 'docs/guides/write-refusals.md#physical_root_directory_changed' });
}

/**
 * Makes the database the newer side of every page whose file is not what it holds: a new revision, which no import, write
 * receipt or agreement names, and an import record that matches no file. Sync then holds the file (`file_drift`,
 * `delete_drift`) instead of importing or deleting over the page, until a person chooses.
 */
async function keepDatabaseText(tx: BrainEngine, worktreeId: string, check: FolderCheck, attribution: WriteAttribution): Promise<void> {
  for (const member of await checkoutMembers(tx, worktreeId)) await releaseReturnedFiles(tx, await heldReturnedFiles(tx, member.id));
  const pages = [...check.kept, ...check.unread];
  if (!pages.length && !check.returned.length) return;
  await withCoordinatedWrite(tx, [...new Set([...pages, ...check.returned].map(page => page.source_id))], async () => {
    await advanceRevisions(tx, pages.map(page => page.id));
    await advanceDeletedRevisions(tx, check.returned);
    await holdReturnedFiles(tx, check.older);
  }, attribution);
  await recordSyncImportProvenances(tx, pages.map(page => ({ source_id: page.source_id, incarnation: page.incarnation, page_id: Number(page.id), origin: page.source_path ?? `${page.slug}.md`,
    raw_sha256: '', disk_sha256: null, disk_blob_oid: null, gbrain_version: VERSION, revision: page.revision })));
}

/** The recorded directory when it is a new copy, restore or clone whose ownership records, as far as they exist, name this worktree. */
async function inspectCopiedCheckout(engine: BrainEngine, binding: WorktreeBinding, hostId: string): Promise<LivePhysicalRootRebindSnapshot | null> {
  if (!binding.local_path || !binding.coordination_path || binding.owner_host_id !== hostId || binding.state !== 'active') return null;
  try {
    return inspectLivePhysicalRootForRebind(binding.local_path, { brainId: await checkoutBrainId(engine), worktreeId: binding.worktree_id, hostId, coordinationPath: binding.coordination_path });
  } catch (error) { if (error instanceof OperationError) return null; throw error; }
}
const newAdoption = (binding: WorktreeBinding) => `${binding.owner_epoch}:${randomUUID()}`;
/** Takes the folder over in one transaction, after which `check` holds; then its records. Null while a refresh or a topology change owns the folder, or when `check` says no. */
async function restampCopiedCheckout(engine: BrainEngine, binding: WorktreeBinding, hostId: string, snapshot: LivePhysicalRootRebindSnapshot, check: (tx: BrainEngine, interrupted: CheckoutPage[]) => Promise<FolderCheck | null>, attribution?: WriteAttribution): Promise<FolderCheck | null> {
  const adoption = newAdoption(binding);
  const taken = await engine.transaction(async tx => {
    const interrupted = await lockOwnership(tx, binding, hostId), checked = interrupted && await check(tx, interrupted);
    if (!checked) return null;
    if (attribution) await keepDatabaseText(tx, binding.worktree_id, checked, attribution);
    await rebindContentReceipts(sqlContentReceiptStore(tx), [binding.worktree_id], hostId);
    await recordAdoption(tx, binding.worktree_id, adoption);
    return checked;
  });
  if (taken) applyLocalCheckoutRebind({ ...snapshot, target: { ...snapshot.target, adoption } });
  return taken;
}

/** A folder that failed the content check is not read again before this time, so a waiting background writer does not reread it on every try. */
const declinedUntil = new Map<string, number>();

/**
 * Re-stamps a copy or a restore at the recorded path by itself. The caller holds the outside-root native lock.
 * `not_a_copy`: the ownership records name something else, so the caller keeps its own refusal; `unproven`: only the owner
 * can say that it is the right one. Two computers may share one synced folder, so a stamp another one wrote is never
 * replaced here: the reservation still identifies this directory, or, when it was synced too, this directory is older than
 * the one the records name, which no copy or restore can be. A clone without a stamp is the owner's to confirm.
 */
export async function adoptCheckoutInPlace(engine: BrainEngine, binding: WorktreeBinding, hostId: string): Promise<'adopted' | 'unproven' | 'not_a_copy'> {
  const snapshot = await inspectCopiedCheckout(engine, binding, hostId);
  if (!snapshot) return 'not_a_copy';
  const { reservation, stamp } = snapshot.before, birth = BigInt(snapshot.live.birth);
  if (!stamp || !reservation || !sameComputer(engine)) return 'unproven';
  if (reservation.initialInode === snapshot.live.inode && samePhysicalBirth(reservation.initialBirth, birth)) return 'unproven';
  if (BigInt(stamp.birth) > birth && !samePhysicalBirth(stamp.birth, birth)) return 'unproven';
  const key = `${binding.worktree_id}:${snapshot.live.device}:${snapshot.live.inode}`, started = Date.now();
  if (started < (declinedUntil.get(key) ?? 0)) return 'unproven';
  const checkedAt = await newestCheckoutWrite(engine, binding.worktree_id);
  let check: FolderCheck | null = null;
  try { check = await checkFolder(engine, binding.worktree_id, snapshot.root, { deadline: started + CHECK_BUDGET_MS }); } catch { /* silent-read-ok: a folder that cannot be compared is not taken over, and the write stays refused */ }
  if (!check || check.first !== null) {
    declinedUntil.set(key, Date.now() + Math.min(30_000, Math.max(1_000, 4 * (Date.now() - started))));
    return 'unproven';
  }
  if (!await restampCopiedCheckout(engine, binding, hostId, snapshot, async (tx, interrupted) => !interrupted.length && await newestCheckoutWrite(tx, binding.worktree_id) === checkedAt ? check : null)) return 'unproven';
  process.stderr.write(`[persistence] ${snapshot.root} is a new copy of this brain's folder with the same pages; GBrain keeps using it.\n`);
  return 'adopted';
}

interface MovedCandidate { root: string; records: { reservation: PhysicalRootReservation; stamp: PhysicalRootStamp }; }
/** The directory at `path` when its ownership records name this worktree at the recorded root, or are a copy of the ones there. */
function movedCandidate(path: string, recorded: string, brainId: string, worktreeId: string): MovedCandidate | null {
  try {
    if (!existsSync(path)) return null;
    const root = realpathSync(path);
    if (root === recorded) return null;
    const ours = (record: { brainId: string; worktreeId: string } | null) => record?.brainId === brainId && record.worktreeId === worktreeId;
    const stamp = readPhysicalRootStamp(root), current = readRecordedPhysicalRootReservation(recorded);
    if (stamp && current && ours(stamp) && ours(current) && stamp.token === current.token) return { root, records: { reservation: current, stamp } };
    const moved = describeMovedPhysicalRoot(root), records = moved ? readMovedPhysicalRootRecords(moved) : null;
    if (moved && records) return moved.recorded === recorded && ours(moved) ? { root, records } : null;
    // A move whose records were already rewritten when its database transaction was lost.
    const reservation = readPhysicalRootReservation(root);
    return stamp && reservation && stamp.root === root && stamp.token === reservation.token && ours(stamp) && ours(reservation) ? { root, records: { reservation, stamp } } : null;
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

/** The interrupted write's recovery names its file at the old place, so it is finished there first. */
function interruptedMoveError(page: CheckoutPage, recorded: string, root: string): OperationError {
  return opError('recovery_required', `A save of page ${page.slug} was interrupted in the folder ${recorded} before it moved, and it can only be finished there. Nothing was changed.`,
    `Move the folder back (mv ${root} ${recorded}), save any page, then move it again and run gbrain sources set-path ${page.source_id} ${root}.`, { detail: 'source_checkout_missing' });
}
class DryRun extends Error { constructor(readonly check: FolderCheck) { super('Nothing was changed.'); } }
/** Moves the checkout to the folder the owner names: the database rows and the records together. Null when its records are not this worktree's. */
async function adoptMovedCheckout(engine: BrainEngine, binding: WorktreeBinding, hostId: string, requested: string, attribution: WriteAttribution, dryRun: boolean): Promise<CheckoutAdoption | null> {
  const recorded = binding.local_path!, coordinationPath = binding.coordination_path!;
  if (binding.owner_host_id !== hostId || binding.state !== 'active') return null;
  const brainId = await checkoutBrainId(engine), moved = movedCandidate(requested, recorded, brainId, binding.worktree_id);
  if (!moved) return null;
  const before = recordedConfigDir(coordinationPath);
  const lockPath = before && !existsSync(dirname(coordinationPath)) ? canonicalFilesystemPath(carried(coordinationPath, before, configDir())!) : coordinationPath;
  if (coordinationPathInsideRoot(moved.root, lockPath) || describeForeignPhysicalRoot(moved.root, brainId)) return null;
  assertNoPhysicalRootOverlap(moved.root);
  const lock = await acquireNativeLock(lockPath, { timeoutMs: 5_000 });
  if (!lock) throw opError('write_pending', `Another gbrain process is working in the folder of source ${binding.source_id}. Nothing was changed.`,
    `Run gbrain sources set-path ${binding.source_id} ${moved.root} again once it has finished.`);
  try {
    const adoption = await engine.transaction(async tx => {
      const interrupted = await lockOwnership(tx, binding, hostId);
      if (!interrupted) return null;
      if (interrupted.length) throw interruptedMoveError(interrupted[0]!, recorded, moved.root);
      const sources = (await checkoutMembers(tx, binding.worktree_id)).flatMap(({ id, local_path, relative_path }) => local_path ? [{ id, path: join(moved.root, relative_path) }] : []);
      await moveCheckoutBinding(tx, binding.worktree_id, hostId, moved.root, lockPath, sources);
      await rebindContentReceipts(sqlContentReceiptStore(tx), [binding.worktree_id], hostId);
      const check = await checkFolder(tx, binding.worktree_id, moved.root), value = newAdoption(binding);
      if (dryRun) throw new DryRun(check);
      await keepDatabaseText(tx, binding.worktree_id, check, attribution);
      await recordAdoption(tx, binding.worktree_id, value);
      relocatePhysicalRoot(recorded, moved.root, { ...moved.records, reservation: { ...moved.records.reservation, coordinationPath: lockPath, adoption: value } });
      return { from: recorded, to: moved.root, check };
    });
    if (adoption) await refreshManagedFilesystemRoots(engine, managedFilesystemDatastorePath(engine));
    return adoption;
  } catch (error) { if (error instanceof DryRun) return { from: recorded, to: moved.root, check: error.check }; throw error; } // capability-refusal-ok: only the dry run thrown above ends here; everything else is rethrown
  finally { await lock.release(); }
}

/**
 * `gbrain sources set-path <source> [<folder>]` after a copy or a move: the owner names the folder (without one, the
 * recorded folder), so it is taken over even when it is older; the database's text stays wherever the two differ.
 * Null when the folder is no copied or moved checkout of this source.
 */
export async function confirmCopiedCheckout(engine: BrainEngine, sourceId: string, folder: { worktree: string; source: string }, attribution: WriteAttribution, dryRun = false): Promise<CheckoutAdoption | null> {
  const path = folder.worktree;
  const hostId = existingHostIdFor(engine), binding = hostId ? await engine.getWorktreeBinding(sourceId, hostId) : null;
  if (!binding?.local_path || !binding.coordination_path || join(path, binding.relative_path) !== folder.source) return null;
  if (binding.local_path !== path) return adoptMovedCheckout(engine, binding, hostId!, path, attribution, dryRun);
  try {
    assertPhysicalRoot(path, { worktreeId: binding.worktree_id, coordinationPath: binding.coordination_path });
    if (!takenOverElsewhere(binding)) return null;
  } catch (error) { if (!(error instanceof OperationError) || error.code !== 'recovery_required' || EXACT_DIRECTORY_REFUSALS.includes(error.detail ?? '') && !takenOverElsewhere(binding)) return null; }
  const lock = await acquireNativeLock(binding.coordination_path, { timeoutMs: 5_000 });
  if (!lock) return null;
  try {
    const snapshot = await inspectCopiedCheckout(engine, binding, hostId!);
    if (!snapshot) return null;
    const check = dryRun ? await engine.transaction(async tx => { const interrupted = await lockOwnership(tx, binding, hostId!); return interrupted && checkFolder(tx, binding.worktree_id, path, { interrupted }); }) : await restampCopiedCheckout(engine, binding, hostId!, snapshot, (tx, interrupted) => checkFolder(tx, binding.worktree_id, path, { interrupted }), attribution);
    return check && { from: path, to: path, check };
  } finally { await lock.release(); }
}
