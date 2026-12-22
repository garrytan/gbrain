/**
 * #6712 PR 4b (design v3.2 §2.5, §2.6): the deletion marker of a managed Git source's origin, and the source-level
 * record of a withheld mass delete. Both are `op_checkpoints` rows whose value carries `source_id` and `incarnation`,
 * so the checkpoint GC keeps them while the incarnation lives (`op-checkpoint.ts`).
 *
 * - `sync-origin-deleted`, fingerprint `<source>:<incarnation>:<origin>`: written by `writeOriginDeletedMarker` in
 *   the transaction of every page-row deletion of a managed Git source (`page-purge.ts`, the belief purge-mirror
 *   replay), only when it can matter: the origin is in the source's `last_commit` tree or a file backs it on disk.
 *   The classifier reads it (`sync-pass.ts` `readMarkers`: `kind`, `blob_oids`), so a purged page's file is never
 *   imported as a new page without the user: a changed one, or (LC-1) its unchanged bytes back in the checkout, is held
 *   for the file-drift preview; a removal not committed yet settles `deleted_same`. A full round retires it by
 *   compare-and-delete (`retireOriginDeletedMarker`) when the origin is independently absent from the pinned tree
 *   and the disk, or a live page claims the origin again.
 * - `sync-deletes-withheld`, fingerprint `<source>:<incarnation>`: a round's tripped mass-delete valve (#2828),
 *   refreshed each pass while the trip lasts and cleared when it clears.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { hardenedGitSync } from '../hardened-git.ts';
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { companyBrainProfile } from '../company-brain/policy.ts';
import { sha256 } from './digest.ts';
import { faultPoint } from './fault-points.ts';
import { getWorktreeBinding, managedPersistenceEnabled } from './ownership.ts';
import { readSyncFile } from './sync-discovery.ts';
import { gitHoldFingerprint, readSyncImportProvenance } from './sync-holds.ts';
import { syncOriginPath } from './sync-origin.ts';
import type { SyncDeleteCaps, SyncDeleteTrip } from '../sync-reconcile.ts';
import { SYNC_DELETES_WITHHELD_OP, SYNC_ORIGIN_DELETED_OP, passFingerprint } from './sync-pass-row.ts';
import { syncDeleteOrigin } from './sync-delete-tombstones.ts';
import { relativeEscapesRoot } from '../path-confine.ts';

type Exec = Pick<BrainEngine, 'executeRaw'>;
type OriginGitState = 'committed' | 'absent' | 'unreadable';

export interface OriginDeletedMarker {
  source_id: string;
  incarnation: string;
  kind: 'deleted';
  /** The blob ids the brain held for the origin (the import record's `blob_oid` and `disk_blob_oid`); empty without a record, so every level differs (fail closed). */
  blob_oids: string[];
  page_id: number;
  slug: string;
  at: string;
}

export const originMarkerFingerprint = (sourceId: string, incarnation: string, origin: string) => `${sourceId}:${incarnation}:${syncOriginPath(origin)}`;

/** Bounds of the `ls-tree` read that decides whether the purged origin is still committed. */
const TREE_READ_LIMITS = { timeoutMs: 10_000, maxBytes: 1024 * 1024 };

/**
 * Whether the marker can matter: the origin is in the `last_commit` tree, or a file backs it on disk. Every read that
 * cannot answer counts as present (fail closed), so an unreadable checkout or tree writes the marker.
 */
function originStillBacked(root: string | null, lastCommit: string | null, slugMode: string | null, sourcePath: string): boolean {
  const origin = originGitPaths(root, slugMode, sourcePath);
  if (!origin) return true;
  for (const gitPath of origin.candidates) {
    try { if (readSyncFile(root!, origin.scope ? gitPath.slice(origin.scope.length + 1) : gitPath) !== null) return true; } catch { return true; }
  }
  return originInTree(origin, lastCommit);
}

/** The Git paths `sourcePath` may have in `root`'s repository, or null when the checkout cannot be read. */
function originGitPaths(root: string | null, slugMode: string | null, sourcePath: string): { gitRoot: string; scope: string; candidates: Set<string> } | null {
  if (!root) return null;
  const toplevel = hardenedGitSync(root, ['rev-parse', '--show-toplevel'], { timeoutMs: 10_000, maxBytes: 4096 });
  if (!toplevel.ok) return null;
  const gitRoot = toplevel.stdout.toString('utf8').trim();
  let scope: string;
  try { scope = relative(realpathSync.native(gitRoot), realpathSync.native(root)).split(sep).join('/'); } catch { return null; }
  if (relativeEscapesRoot(scope)) return null;
  const candidates = new Set<string>();
  if (slugMode !== 'git-root') candidates.add(scope ? `${scope}/${sourcePath}` : sourcePath);
  if (slugMode !== 'source-root' && (!scope || sourcePath.startsWith(`${scope}/`))) candidates.add(sourcePath);
  return { gitRoot, scope, candidates };
}

/** Whether one of the origin's paths is in `commit`'s tree. */
function originTreeState(origin: { gitRoot: string; candidates: Set<string> }, commit: string | null): OriginGitState {
  if (!commit || origin.candidates.size === 0) return 'absent';
  const tree = hardenedGitSync(origin.gitRoot, ['ls-tree', '-z', '--full-tree', commit, '--', ...origin.candidates], TREE_READ_LIMITS);
  return !tree.ok ? 'unreadable' : tree.stdout.length > 0 ? 'committed' : 'absent';
}

/** `originTreeState` for a caller that keeps the file when the tree cannot be read. */
const originInTree = (origin: { gitRoot: string; candidates: Set<string> }, commit: string | null): boolean => originTreeState(origin, commit) !== 'absent';

/** Whether nothing is at `path`. Only a missing path counts: a path that cannot be read throws, so it is never taken for a deleted file. */
function pathGone(path: string): boolean {
  try { lstatSync(path); return false; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return true;
    throw error;
  }
}

/** Whether `root` is a readable folder outside any Git repository, so Git has nothing to say about its files. */
function outsideGit(root: string): boolean {
  try {
    if (pathGone(root)) return false;
    for (let dir = resolve(root); ; dir = dirname(dir)) {
      if (!pathGone(join(dir, '.git'))) return false;
      if (dirname(dir) === dir) return true;
    }
  } catch { return false; }
}

/**
 * GST-2201: whether a page's file is committed at its source's `last_commit` or at the checkout's HEAD (a commit sync has not
 * read yet), so a retention purge must not remove it. `absent` on an unmanaged brain, for a source with no worktree binding (a
 * repo-less brain), a company-brain source or a checkout with no commit yet; `committed` for a checkout outside Git (the file
 * stays). `unreadable` when the checkout or a tree cannot be read: the file stays, and one off disk stops the purge (#13019).
 */
async function originGitState(engine: BrainEngine, sourceId: string, sourcePath: string | null | undefined): Promise<OriginGitState> {
  if (!sourcePath || !await managedPersistenceEnabled(engine)) return 'absent';
  const [source] = await engine.executeRaw<{ last_commit: string | null; config: Record<string, unknown> | null }>('SELECT last_commit, config FROM sources WHERE id=$1', [sourceId]);
  if (!source || companyBrainProfile(source.config) !== null) return 'absent';
  const binding = await getWorktreeBinding(engine, sourceId);
  if (!binding) return 'absent';
  const root = binding.local_path ? resolve(binding.local_path, binding.relative_path) : null;
  const origin = originGitPaths(root, typeof source.config?.slug_root_mode === 'string' ? source.config.slug_root_mode : null, sourcePath);
  if (!origin) return root === null || outsideGit(root) ? 'committed' : 'unreadable';
  const synced = originTreeState(origin, source.last_commit);
  if (synced === 'committed') return synced;
  const head = hardenedGitSync(origin.gitRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], TREE_READ_LIMITS);
  const current = head.ok ? originTreeState(origin, head.stdout.toString('utf8').trim()) : head.reason === 'exit' && head.status === 1 ? 'absent' : 'unreadable';
  return current === 'absent' ? synced : current;
}

/** `originGitState` for a caller that keeps the file unless Git was read and does not have it. */
export async function originCommitted(engine: BrainEngine, sourceId: string, sourcePath: string | null | undefined): Promise<boolean> {
  return await originGitState(engine, sourceId, sourcePath) !== 'absent';
}

/**
 * Writes the deletion marker of `page`'s origin inside `tx`, the transaction that deletes the page row (call it before
 * the delete). Writes nothing on an unmanaged brain, for a page without an origin, while another live page records the
 * origin (a shared origin, #6517: the live page owns it), for a source without a worktree binding or a company-brain
 * source (its frozen manifest decides), or when the origin left both `last_commit` and the disk. Returns the marker
 * written, or null.
 */
export async function writeOriginDeletedMarker(tx: BrainEngine, input: { sourceId: string; page: { id: number; slug: string; source_path?: string | null } }):
  Promise<OriginDeletedMarker | null> {
  const { sourceId, page } = input;
  if (!page.source_path) return null;
  let origin: string;
  try { origin = syncOriginPath(page.source_path); } catch { return null; }
  if (!await managedPersistenceEnabled(tx)) return null;
  const [owned] = await tx.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND id<>$2 AND deleted_at IS NULL AND source_path = ANY($3::text[]) LIMIT 1',
    [sourceId, page.id, [...new Set([page.source_path, origin, `./${origin}`])]]);
  if (owned) return null;
  const [source] = await tx.executeRaw<{ incarnation: string; last_commit: string | null; config: Record<string, unknown> | null }>(
    'SELECT incarnation::text AS incarnation, last_commit, config FROM sources WHERE id=$1', [sourceId]);
  if (!source || companyBrainProfile(source.config) !== null) return null;
  const binding = await getWorktreeBinding(tx, sourceId);
  if (!binding) return null;
  const root = binding.local_path ? resolve(binding.local_path, binding.relative_path) : null;
  const slugMode = typeof source.config?.slug_root_mode === 'string' ? source.config.slug_root_mode : null;
  if (!originStillBacked(root, source.last_commit, slugMode, page.source_path)) return null;
  const record = await readSyncImportProvenance(tx, sourceId, source.incarnation, page.id);
  const marker: OriginDeletedMarker = {
    source_id: sourceId, incarnation: source.incarnation, kind: 'deleted',
    blob_oids: [...new Set([record?.blob_oid, record?.disk_blob_oid].filter((oid): oid is string => typeof oid === 'string' && oid.length > 0))],
    page_id: page.id, slug: page.slug, at: new Date().toISOString(),
  };
  await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES($1,$2,jsonb_build_array($3::text::jsonb),now())
    ON CONFLICT (op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys, updated_at=now()`,
  [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(sourceId, source.incarnation, origin), JSON.stringify(marker)]);
  await faultPoint('purge:marker_written', { sourceId, slug: page.slug, path: origin });
  return marker;
}

/** The deletion marker at one origin of an incarnation, or null. */
export async function readOriginDeletedMarker(exec: Exec, sourceId: string, incarnation: string, origin: string): Promise<OriginDeletedMarker | null> {
  const [row] = await exec.executeRaw<{ value: OriginDeletedMarker | null }>('SELECT completed_keys->0 AS value FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(sourceId, incarnation, origin)]);
  return row?.value ?? null;
}

/**
 * Retires a marker by compare-and-delete on the value the pass read: a marker rewritten since (another purge at the
 * same origin) stays. Returns whether it was deleted.
 */
export async function retireOriginDeletedMarker(tx: Exec, input: { sourceId: string; incarnation: string; origin: string; expected: unknown }): Promise<boolean> {
  const rows = await tx.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2 AND completed_keys->0 = $3::text::jsonb RETURNING 1',
    [SYNC_ORIGIN_DELETED_OP, originMarkerFingerprint(input.sourceId, input.incarnation, input.origin), JSON.stringify(input.expected)]);
  return rows.length > 0;
}

/** The sample paths a withheld record keeps. */
export const DELETES_WITHHELD_SAMPLES = 20;

export interface DeletesWithheld {
  source_id: string;
  incarnation: string;
  /** The pinned commit of the round that tripped the valve. */
  target: string;
  count: number;
  /** The valve's denominator: live file-backed pages whose origin is eligible. */
  reconcilable: number;
  ratio: number;
  /** `deleteSetHash` of the withheld paths: the record matches a later trip only while the set is the same. */
  set_hash: string;
  samples: string[];
  /** #7130: the limit the set went over (absent on a record written before the caps: the 50% valve). */
  trip?: SyncDeleteTrip;
  caps?: SyncDeleteCaps;
  at: string;
}

/** sha256 (hex) over the set of paths, sorted and joined with NUL. */
export function deleteSetHash(paths: Iterable<string>): string {
  return sha256([...new Set(paths)].sort().join('\0'));
}

/** Writes (or refreshes) the source's withheld mass-delete record inside `tx`; keeps the first `DELETES_WITHHELD_SAMPLES` samples. */
export async function writeDeletesWithheld(tx: Exec, input: { sourceId: string; incarnation: string; target: string; count: number; reconcilable: number; ratio: number;
  set_hash: string; samples: readonly string[]; trip?: SyncDeleteTrip; caps?: SyncDeleteCaps }): Promise<DeletesWithheld> {
  const value: DeletesWithheld = { source_id: input.sourceId, incarnation: input.incarnation, target: input.target, count: input.count, reconcilable: input.reconcilable,
    ratio: input.ratio, set_hash: input.set_hash, samples: input.samples.slice(0, DELETES_WITHHELD_SAMPLES), ...(input.trip ? { trip: input.trip } : {}), ...(input.caps ? { caps: input.caps } : {}), at: new Date().toISOString() };
  await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at) VALUES($1,$2,jsonb_build_array($3::text::jsonb),now())
    ON CONFLICT (op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys, updated_at=now()`,
  [SYNC_DELETES_WITHHELD_OP, passFingerprint(input.sourceId, input.incarnation), JSON.stringify(value)]);
  return value;
}

export async function readDeletesWithheld(exec: Exec, sourceId: string, incarnation: string): Promise<DeletesWithheld | null> {
  const [row] = await exec.executeRaw<{ value: DeletesWithheld | null }>('SELECT completed_keys->0 AS value FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [SYNC_DELETES_WITHHELD_OP, passFingerprint(sourceId, incarnation)]);
  return row?.value ?? null;
}

/** Deletes the source's withheld record (the trip cleared); returns whether one existed. */
export async function clearDeletesWithheld(tx: Exec, sourceId: string, incarnation: string): Promise<boolean> {
  return (await tx.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2 RETURNING 1',
    [SYNC_DELETES_WITHHELD_OP, passFingerprint(sourceId, incarnation)])).length > 0;
}

export type TombstoneDeleteWriteThrough = 'removed' | 'kept' | 'none';

export interface RetentionPurgeFileInput {
  sourceId: string;
  incarnation: string;
  slug: string;
  pageId: number;
  sourcePath: string | null | undefined;
  filePath?: string;
}

/** The primary keys a hold of the page's file can have: its recorded path as stored and normalized, with and without the source's folder in the repository. */
async function tombstoneHoldFingerprints(exec: BrainEngine, input: RetentionPurgeFileInput): Promise<string[]> {
  if (!input.sourcePath) return [];
  const scope = (await getWorktreeBinding(exec, input.sourceId))?.relative_path?.replaceAll('\\', '/').replace(/^(\.?\/)+|\/+$/g, '');
  const prefix = scope && scope !== '.' ? `${scope}/` : '';
  const stored = [input.sourcePath, input.sourcePath.replaceAll('\\', '/').replace(/^(\.\/+)+/, '')];
  const paths = prefix ? stored.flatMap(path => [path, `${prefix}${path}`, ...(path.startsWith(prefix) ? [path.slice(prefix.length)] : [])]) : stored;
  return [...new Set(paths)].map(path => gitHoldFingerprint(input.sourceId, input.incarnation, path));
}

/**
 * Reads the write-through status of the committed soft-delete that created a tombstone (ignoring no-op repeats,
 * retention/owner purges, and deletes later undone by a restore, put, revert, or sync import).
 * - `removed`: the newest soft-delete (`delete_page` or a maintenance `submit_job` such as `managed_maintenance_phantom_delete`)
 *   already wrote through the file deletion (`write_through.written = 'true'`).
 * - `kept`: the newest `delete_page` or `managed_maintenance_phantom_delete` left its file behind (`write_through.written = 'false'`)
 *   and the tombstone is not sync-made, so the retention purge still owes that file's removal.
 * - `none`: sync-made tombstone, pre-managed tombstone with no receipt, or a receipt superseded by a later restore.
 */
async function readTombstoneDeleteState(exec: BrainEngine, input: RetentionPurgeFileInput):
  Promise<{ writeThrough: TombstoneDeleteWriteThrough; sync: boolean; hasTombstoneHold: boolean }> {
  const { sourceId, slug, pageId } = input;
  const [found] = await exec.executeRaw<{
    written: string | null;
    operation: string | null;
    kind: string | null;
    has_recoverable_until: boolean;
    is_deleted_revert: boolean;
    sync: boolean;
    has_tombstone_hold: boolean;
  }>(`
    SELECT d.outcome->'write_through'->>'written' AS written,
           d.operation,
           d.intent->>'kind' AS kind,
           (d.outcome->>'recoverable_until' IS NOT NULL) AS has_recoverable_until,
           (d.outcome->>'deleted' = 'true') AS is_deleted_revert,
           ${syncDeleteOrigin('p')} AS sync,
           EXISTS (
             SELECT 1
             FROM op_checkpoints h
             WHERE h.op = 'sync-hold'
               AND h.fingerprint = ANY($4::text[])
               AND COALESCE(NULLIF(h.completed_keys->0->>'page_id', ''), p.id::text) = p.id::text
               AND h.completed_keys->0->>'code' = 'file_drift'
               AND h.completed_keys->0->'meta'->>'state' = 'tombstone_edited'
           ) AS has_tombstone_hold
    FROM pages p
    LEFT JOIN LATERAL (
      SELECT r.sequence, r.operation, r.intent, r.outcome
      FROM persistence_requests r
      WHERE r.source_id = $1
        AND r.slug = $2
        AND (r.page_id IS NULL OR r.page_id = $3)
        AND r.state = 'committed'
        AND r.outcome->>'noop' IS DISTINCT FROM 'true'
        AND r.outcome->>'status' IS DISTINCT FROM 'purged'
        AND r.outcome->>'retention' IS DISTINCT FROM 'true'
        AND (r.intent IS NULL OR r.intent->>'retention' IS DISTINCT FROM 'true')
        AND (r.operation = 'delete_page'
          OR (r.operation = 'revert_version' AND r.outcome->>'deleted' = 'true')
          OR (r.operation = 'submit_job' AND (r.outcome->>'status' IN ('soft_deleted', 'file_removed')
            OR (r.outcome->>'status' = 'reverted' AND r.outcome->>'deleted' = 'true'))))
      ORDER BY r.sequence DESC
      LIMIT 1
    ) d ON NOT EXISTS (
      SELECT 1
      FROM persistence_requests l
      WHERE l.source_id = $1
        AND l.slug = $2
        AND l.state = 'committed'
        AND l.sequence > d.sequence
        AND (l.page_id IS NULL OR l.page_id = $3)
        AND l.outcome->>'noop' IS DISTINCT FROM 'true'
        AND l.outcome->>'status' IS DISTINCT FROM 'duplicate'
        AND (
          l.operation IN ('restore_page', 'put_page', 'capture')
          OR (l.operation = 'revert_version' AND l.outcome->>'deleted' IS DISTINCT FROM 'true')
          OR (l.operation = 'submit_job' AND (l.outcome->>'status' IN ('restored', 'created_or_updated', 'created', 'updated', 'renamed')
            OR (l.outcome->>'status' = 'reverted' AND l.outcome->>'deleted' IS DISTINCT FROM 'true')))
        )
    )
    WHERE p.id = $3
    LIMIT 1`, [sourceId, slug, pageId, await tombstoneHoldFingerprints(exec, input)]);
  const sync = found?.sync === true;
  const hasTombstoneHold = found?.has_tombstone_hold === true;
  if (!found || !found.operation) return { writeThrough: 'none', sync, hasTombstoneHold };
  if (found.written === 'true') return { writeThrough: 'removed', sync, hasTombstoneHold };
  if (found.written === 'false' && !sync && (found.operation === 'delete_page' || found.operation === 'revert_version' || found.kind === 'managed_maintenance_phantom_delete' || found.has_recoverable_until || found.is_deleted_revert)) {
    return { writeThrough: 'kept', sync, hasTombstoneHold };
  }
  return { writeThrough: 'none', sync, hasTombstoneHold };
}

export interface RetentionPurgeFileDecision {
  committedFile: boolean;
  restoredFile: boolean;
  /** #13019: the file is in neither the checkout nor Git, so the purge publishes database-only. */
  absentFile: boolean;
  keepFile: boolean;
  keepOrigin: boolean;
  syncCommittedRefusal: boolean;
}

/** Whether the purge's file is on disk. A file that only looks missing, because the disk or Git cannot be read, stops the purge until a later run can read them. */
function retentionFileOnDisk(input: RetentionPurgeFileInput, git: OriginGitState): boolean {
  if (!input.filePath) return false;
  let unread: string | null = null;
  try {
    if (!pathGone(input.filePath)) return true;
    if (git === 'unreadable') unread = 'its Git repository';
  } catch { unread = 'its folder'; }
  if (unread === null) return false;
  throw opError('revision_conflict', 'The retention purge could not tell whether the page\'s file still exists, so it left the page and the file alone; the next run checks again.',
    `Page ${input.slug} of source ${input.sourceId} is not visible in its checkout and ${unread} could not be read. Check the checkout's permissions, disk and Git state.`,
    { fix: readFix(`Reads source ${input.sourceId}'s writer status, read-only.`, { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) });
}

/**
 * Decides whether a retention purge must keep the target file on disk and whether it should skip writing an
 * origin-deletion marker (GST-2201 committed files; #13019 uncommitted user-restored files after a prior soft-delete
 * already removed the file on disk or a sync-made tombstone, and files that are gone from disk and Git).
 */
export async function evaluateRetentionPurgeFile(engine: BrainEngine, input: RetentionPurgeFileInput): Promise<RetentionPurgeFileDecision> {
  const git = await originGitState(engine, input.sourceId, input.sourcePath);
  const originInGit = git !== 'absent';
  const filePresentOnDisk = retentionFileOnDisk(input, git);
  if (!originInGit && !filePresentOnDisk) {
    const absentFile = !!input.filePath;
    return { committedFile: false, restoredFile: false, absentFile, keepFile: false, keepOrigin: absentFile, syncCommittedRefusal: false };
  }
  const { writeThrough, sync, hasTombstoneHold } = await readTombstoneDeleteState(engine, input);
  const committedFile = originInGit && writeThrough !== 'kept';
  const restoredFile = !committedFile && filePresentOnDisk && (writeThrough === 'removed' || sync);
  const keepFile = committedFile || restoredFile;
  if (committedFile) return { committedFile, restoredFile: false, absentFile: false, keepFile, keepOrigin: sync, syncCommittedRefusal: sync && filePresentOnDisk };
  return { committedFile: false, restoredFile, absentFile: false, keepFile, keepOrigin: restoredFile && (sync || !hasTombstoneHold), syncCommittedRefusal: false };
}

/**
 * Re-checks commit, restore, and hold races inside publication validation before a retention purge commits. A purge of an
 * absent file publishes no file, so it passes the file publication seams (fault-points.ts) here: before and after the check.
 */
export async function detectRetentionPurgeFileRace(
  tx: BrainEngine,
  input: RetentionPurgeFileInput & { restoredFile: boolean; absentFile: boolean; keepOrigin: boolean },
): Promise<'committed' | 'restored' | 'hold' | null> {
  const seam = { sourceId: input.sourceId, slug: input.slug, operation: 'delete_page' };
  if (input.absentFile) await faultPoint('publication:prepared', seam);
  const git = await originGitState(tx, input.sourceId, input.sourcePath);
  const committed = git !== 'absent';
  const restoredNow = retentionFileOnDisk(input, git) && !input.restoredFile;
  if (input.absentFile) {
    if (committed || restoredNow) return committed ? 'committed' : 'restored';
    await faultPoint('publication:before_publication', seam);
    return null;
  }
  const checkHoldRace = input.restoredFile && input.keepOrigin;
  if (!committed && !restoredNow && !checkHoldRace) return null;
  const { writeThrough, sync, hasTombstoneHold } = await readTombstoneDeleteState(tx, input);
  if (committed && writeThrough !== 'kept') return 'committed';
  if (restoredNow && (writeThrough === 'removed' || sync)) return 'restored';
  if (checkHoldRace && !sync && hasTombstoneHold) return 'hold';
  return null;
}
