/**
 * #12483: the paths a classic sync left at uncommitted state, so a later sync takes the discarded text back.
 *
 * A sync reads files from the checkout, uncommitted edits included, but its bookmark records commits only: an edit
 * discarded later is in neither the commit delta nor the working tree's changes. Each run records, per source and
 * checkout, the paths it leaves at uncommitted state: before it imports them (a run that stops midway still remembers)
 * and, settled, with its bookmark. A recorded path that is back at its committed state joins the next run's delta: a
 * file that is there is imported again, and the page of a file that is gone is soft-deleted.
 *
 * Another checkout's record never deletes: a second host does not have the first one's untracked files, and a fresh
 * clone lost them (#2426). Nor does a file that Git still tracks at HEAD, or a page that was there before its
 * uncommitted file was imported (gbrain wrote that file from the database): neither absence is a discarded import.
 */
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { classifyPreservedSourcePath } from '../../core/classic-file-holds.ts';
import { relativeEscapesRoot } from '../../core/path-confine.ts';
import { buildLosslessWorkingTreeManifest } from '../../core/sync-delta.ts';
import { discoverGitRootAsync, gitAsync } from '../../core/sync-git.ts';
import { massReconcileAllowed, MASS_RECONCILE_RATIO, readSyncDeleteCaps, syncDeleteTrip } from '../../core/sync-reconcile.ts';
import { resolveSlugForPath, type SyncManifest } from '../../core/sync.ts';
import { renamePageOntoSlug } from './rename-collision.ts';
import { isConfirmedMissingError } from './uncheckable.ts';

const recordKey = (sourceId: string) => `sync.working_tree_paths.${sourceId}`;

/** For a renamed path, the page that moved to it: its id and the slug it had at `from`. */
interface MovedPage { from: string; page: number; slug: string }
/** Checkout id to its paths. A path is under the last checkout that imported it. */
type PathRecord = Record<string, Record<string, MovedPage | null>>;

export interface WorkingTreePaths {
  readonly sourceId: string;
  readonly gitRoot: string;
  /** Recorded paths (Git-root relative) back at their committed state: the file is there, or it is gone and its page is live. */
  readonly present: readonly string[];
  readonly gone: readonly string[];
  /** Gone paths of a discarded rename: the page moves back to the slug and file it had, which is in `present`. */
  readonly movedBack: ReadonlyArray<MovedPage & { path: string }>;
  /** Recorded paths this run forgets without a change: gone, but no live page is that import. */
  readonly kept: readonly string[];
  /** The selected paths with uncommitted changes now, and their renames (new path to old). */
  readonly uncommitted: readonly string[];
  readonly renames: ReadonlyMap<string, string>;
  readonly checkout: string;
  record: PathRecord;
  /** Git-root path to the path the source's pages record. */
  readonly pagePath: (path: string) => string;
}

export const manifestPaths = (manifest: SyncManifest): string[] =>
  [...manifest.added, ...manifest.modified, ...manifest.deleted, ...manifest.renamed.flatMap(rename => [rename.from, rename.to])];

async function readRecord(engine: BrainEngine, sourceId: string): Promise<PathRecord> {
  const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  const raw = await engine.getConfig(recordKey(sourceId));
  let parsed: unknown = null;
  try { parsed = JSON.parse(raw ?? 'null'); } catch { /* an unreadable record is no record */ }
  return isObject(parsed) ? Object.fromEntries(Object.entries(parsed).filter(([, paths]) => isObject(paths))) as PathRecord : {};
}

/** This checkout, by its `.git` (a linked worktree's is a file): a new clone at the same path is another checkout. */
function checkoutId(gitRoot: string): string {
  const entry = join(realpathSync(gitRoot), '.git');
  const { ino, birthtimeMs } = lstatSync(entry);
  return createHash('sha256').update(`${entry}\0${ino}\0${birthtimeMs}`).digest('hex').slice(0, 16);
}

const headPaths = async (gitRoot: string): Promise<ReadonlySet<string>> =>
  new Set((await gitAsync(gitRoot, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { raw: true })).split('\0'));

/**
 * The recorded paths without uncommitted changes, by what the checkout holds: `present` has HEAD's file, `missing` is
 * neither on disk nor in HEAD. Every other path waits in the record: an untracked file Git now ignores, a tracked file a
 * sparse checkout leaves out, a path behind a symlink or one that cannot be read.
 */
async function changedBack(gitRoot: string, record: PathRecord, dirty: ReadonlySet<string>, selected: (path: string) => boolean): Promise<{ present: string[]; missing: string[] }> {
  const candidates = [...new Set(Object.values(record).flatMap(Object.keys))].filter(path => !dirty.has(path) && selected(path));
  const present: string[] = [], missing: string[] = [];
  if (!candidates.length) return { present, missing };
  const tracked = await headPaths(gitRoot);
  for (const path of candidates) {
    try { lstatSync(join(gitRoot, path)); if (tracked.has(path)) present.push(path); }
    catch (error) {
      if (isConfirmedMissingError(error) && !tracked.has(path) && !classifyPreservedSourcePath(gitRoot, path, { gitRoot, skipWorktree: null })) missing.push(path);
    }
  }
  return { present, missing };
}

/** `manifest` is the working tree against HEAD, null when it could not be read: then the record stays as it is. */
export async function openWorkingTreePaths(engine: BrainEngine, input: {
  sourceId: string; gitRoot: string; manifest: SyncManifest | null; selected: (path: string) => boolean; pagePath: (path: string) => string;
}): Promise<WorkingTreePaths> {
  const { sourceId, gitRoot, manifest, selected, pagePath } = input;
  const checkout = checkoutId(gitRoot);
  const record = await readRecord(engine, sourceId);
  const dirty = new Set(manifest ? manifestPaths(manifest) : []);
  const { present, missing } = manifest ? await changedBack(gitRoot, record, dirty, selected) : { present: [], missing: [] };
  const own = record[checkout] ?? {};
  const pages = new Map((await livePagesAt(engine, sourceId, [...present, ...missing].map(pagePath))).map(page => [page.source_path, page]));
  const gone: string[] = [], kept: string[] = [], movedBack: Array<MovedPage & { path: string }> = [];
  for (const path of missing.filter(path => path in own)) {
    const page = pages.get(pagePath(path)), moved = own[path];
    if (!page || (page.source_kind && page.source_kind !== 'code')) kept.push(path);
    else if (moved && moved.page === Number(page.id) && present.includes(moved.from) && !pages.has(pagePath(moved.from))) movedBack.push({ ...moved, path });
    else gone.push(path);
  }
  return { sourceId, gitRoot, present, gone, kept, movedBack, uncommitted: [...dirty].filter(selected),
    renames: new Map(manifest?.renamed.map(rename => [rename.to, rename.from])), checkout, record, pagePath };
}

/** The files the next sync imports again although no commit changed them, for its cost estimate (sync-cost-gate.ts). */
export async function restoredWorkingTreePaths(engine: BrainEngine, sourceId: string, localPath: string): Promise<string[]> {
  const record = await readRecord(engine, sourceId);
  if (!Object.keys(record).length) return [];
  try {
    const gitRoot = await discoverGitRootAsync(localPath);
    const { manifest } = await buildLosslessWorkingTreeManifest(gitRoot);
    const { present } = await changedBack(gitRoot, record, new Set(manifestPaths(manifest)), () => true);
    return present.map(path => relative(realpathSync(localPath), join(realpathSync(gitRoot), path))).filter(path => !relativeEscapesRoot(path));
  } catch { return []; }
}

async function livePagesAt(engine: BrainEngine, sourceId: string, sourcePaths: string[]): Promise<Array<{ id: number; slug: string; source_path: string; source_kind: string | null }>> {
  if (!sourcePaths.length) return [];
  return engine.executeRaw('SELECT id, slug, source_path, source_kind FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path = ANY($2::text[])', [sourceId, sourcePaths]);
}

/** Before a run deletes or imports: the page of each discarded rename takes its slug, file and history back; its old file's import restores the text. */
export async function moveBackDiscardedRenames(engine: BrainEngine, paths: WorkingTreePaths): Promise<void> {
  const pages = await livePagesAt(engine, paths.sourceId, paths.movedBack.map(moved => paths.pagePath(moved.path)));
  for (const moved of paths.movedBack) {
    const page = pages.find(live => Number(live.id) === moved.page);
    if (page) await renamePageOntoSlug(engine, { sourceId: paths.sourceId, oldSlug: page.slug, newSlug: moved.slug, to: paths.pagePath(moved.from) });
  }
}

/**
 * The gone paths a commit-only run may delete: none when they are most of the source or pass its delete caps, as the
 * working-tree valve of a `--working-tree` run decides (preflight.ts). They stay recorded.
 */
export async function deletableGonePaths(engine: BrainEngine, paths: WorkingTreePaths): Promise<readonly string[]> {
  const { gone, sourceId } = paths;
  if (!gone.length || massReconcileAllowed()) return gone;
  const [[count], caps] = await Promise.all([
    engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM pages WHERE deleted_at IS NULL AND source_id=$1 AND source_path IS NOT NULL', [sourceId]),
    readSyncDeleteCaps(engine, sourceId),
  ]);
  const pages = Number(count?.count ?? 0);
  if (!syncDeleteTrip(gone.length, pages, caps) && !(gone.length >= 10 && gone.length > pages * MASS_RECONCILE_RATIO)) return gone;
  serr(`\n  WARNING: kept ${gone.length} page(s) of source '${sourceId}' whose uncommitted files are gone: that many at once is usually a checkout problem. ` +
    `If you removed the files, re-run with GBRAIN_ALLOW_MASS_RECONCILE=1 to delete their pages.\n`);
  return [];
}

async function store(engine: BrainEngine, paths: WorkingTreePaths, next: PathRecord): Promise<void> {
  const kept = Object.fromEntries(Object.entries(next).filter(([, list]) => Object.keys(list).length));
  if (JSON.stringify(kept) === JSON.stringify(paths.record)) return;
  await engine.setConfig(recordKey(paths.sourceId), JSON.stringify(kept));
  paths.record = kept;
}

const without = (record: PathRecord, forget: ReadonlySet<string>): PathRecord => Object.fromEntries(Object.entries(record)
  .map(([id, list]) => [id, Object.fromEntries(Object.entries(list).filter(([path]) => !forget.has(path)))]));

const ATTRIBUTE_BATCH = 500;

/** The paths under a Git content filter (git-crypt, LFS): their files differ from HEAD by conversion, so a difference is no proof of an edit. */
async function contentFiltered(gitRoot: string, paths: readonly string[]): Promise<ReadonlySet<string>> {
  const filtered = new Set<string>();
  for (let at = 0; at < paths.length; at += ATTRIBUTE_BATCH) {
    const batch = paths.slice(at, at + ATTRIBUTE_BATCH);
    try {
      const fields = (await gitAsync(gitRoot, ['check-attr', '--all', '-z', '--', ...batch], { raw: true })).split('\0');
      for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 1] === 'filter') filtered.add(fields[i]!);
    } catch { for (const path of batch) filtered.add(path); }
  }
  return filtered;
}

/**
 * The uncommitted files whose page is live before this run imports them. The page is not this import: gbrain wrote the
 * file for a page the database already had (the `sync --full` re-export, a saved idea), or an earlier sync read it.
 */
async function filesOfLivePages(engine: BrainEngine, paths: WorkingTreePaths, importing: readonly string[]): Promise<ReadonlySet<string>> {
  if (!importing.length) return new Set();
  const slugOf = (path: string) => resolveSlugForPath(paths.pagePath(path));
  const live = await engine.executeRaw<{ slug: string; source_path: string | null }>(
    'SELECT slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND (source_path = ANY($2::text[]) OR slug = ANY($3::text[]))',
    [paths.sourceId, importing.map(paths.pagePath), importing.map(slugOf)]);
  const files = new Set(live.map(page => page.source_path)), slugs = new Set(live.map(page => page.slug));
  const found = importing.filter(path => files.has(paths.pagePath(path)) || slugs.has(slugOf(path)));
  if (!found.length) return new Set();
  const tracked = await headPaths(paths.gitRoot);
  return new Set(found.filter(path => !tracked.has(path)));
}

/** Before the run imports: `importing` are the paths it is about to leave at uncommitted state. They leave every other checkout's record. */
export async function noteWorkingTreePaths(engine: BrainEngine, paths: WorkingTreePaths, importing: readonly string[]): Promise<void> {
  const own = paths.record[paths.checkout] ?? {};
  const filtered = await contentFiltered(paths.gitRoot, importing.filter(path => !(path in own)));
  const noted = importing.filter(path => !filtered.has(path));
  const unknown = noted.filter(path => !(path in own));
  const older = await filesOfLivePages(engine, paths, unknown);
  const added = unknown.filter(path => !older.has(path));
  const origins = new Map((await livePagesAt(engine, paths.sourceId, added.flatMap(path => paths.renames.has(path) ? [paths.pagePath(paths.renames.get(path)!)] : [])))
    .map(page => [page.source_path, page]));
  const entries = added.map((path): [string, MovedPage | null] => {
    const from = paths.renames.get(path), page = from === undefined ? undefined : origins.get(paths.pagePath(from));
    return [path, page ? { from: from!, page: Number(page.id), slug: page.slug } : null];
  });
  await store(engine, paths, { ...without(paths.record, new Set(noted)), [paths.checkout]: { ...own, ...Object.fromEntries(entries) } });
}

/** With the bookmark: a restored path is forgotten once its file imported (not in `failed`, page paths) or its page is gone. */
export async function settleWorkingTreePaths(engine: BrainEngine, paths: WorkingTreePaths, failed: ReadonlySet<string>): Promise<void> {
  const removed = [...paths.gone, ...paths.movedBack.map(moved => moved.path)];
  const live = new Set((await livePagesAt(engine, paths.sourceId, removed.map(paths.pagePath))).map(page => page.source_path));
  await store(engine, paths, without(paths.record, new Set([
    ...paths.present.filter(path => !failed.has(paths.pagePath(path))), ...removed.filter(path => !live.has(paths.pagePath(path))), ...paths.kept])));
}
