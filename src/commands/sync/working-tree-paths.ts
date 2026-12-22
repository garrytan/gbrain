/**
 * #12483: what a classic sync imported at uncommitted state, so a later sync undoes it once the user discards the change.
 *
 * A sync reads files from the checkout, uncommitted edits included, but its bookmark records commits only: an edit
 * discarded later is in neither the commit delta nor the working tree's changes. Each run records the paths it imports at
 * uncommitted state, and for each the page id and revision its import left. A recorded path that is back at its committed
 * state joins the next run's delta: a file that is there is imported again, and the page of a file that is gone is
 * soft-deleted.
 *
 * A sync undoes only its own import: the record is per checkout (another host has other files, #2426), and a page that is
 * no longer that id at that revision was written by someone else since, so it stays as it is. A path without a revision
 * (its import failed, was held or was killed) is never undone either.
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

/** What the last import of a path left: a page at a revision, or no page (`absent`, a removed file). Neither: not known. */
interface ImportedPath {
  page?: number;
  revision?: string;
  absent?: true;
  /** For a renamed path: the path and slug its page had. */
  from?: string;
  slug?: string;
}
type CheckoutRecord = Record<string, ImportedPath>;
type PathRecord = Record<string, CheckoutRecord>;
interface LivePage { id: number | string; slug: string; source_path: string | null; source_kind: string | null; revision: string }

export interface WorkingTreePaths {
  readonly sourceId: string;
  readonly gitRoot: string;
  /** Recorded paths (Git-root relative) to undo: the committed file is there to import, or it is gone and its page goes. */
  readonly present: readonly string[];
  readonly gone: readonly string[];
  /** Discarded renames to undo, in order: the page moves back to the slug and path it had. */
  readonly movedBack: readonly string[];
  /** Recorded paths to forget as they are: their page is not what the import left. */
  readonly kept: readonly string[];
  /** The selected paths with uncommitted changes now, and their renames (new path to old). */
  readonly uncommitted: readonly string[];
  readonly renames: ReadonlyMap<string, string>;
  readonly checkout: string;
  record: PathRecord;
  /** Git-root path to the path the source's pages record. */
  readonly pagePath: (path: string) => string;
  /** The paths this run imports at uncommitted state, by page path, and what their imports left so far. */
  readonly importing: Map<string, string>;
  readonly imported: Map<string, ImportedPath>;
}

export const manifestPaths = (manifest: SyncManifest): string[] =>
  [...manifest.added, ...manifest.modified, ...manifest.deleted, ...manifest.renamed.flatMap(rename => [rename.from, rename.to])];

async function readRecord(engine: BrainEngine, sourceId: string): Promise<PathRecord> {
  const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
  const raw = await engine.getConfig(recordKey(sourceId));
  let parsed: unknown = null;
  try { parsed = JSON.parse(raw ?? 'null'); } catch { /* an unreadable record is no record */ }
  if (!isObject(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).flatMap(([id, paths]) => isObject(paths)
    ? [[id, Object.fromEntries(Object.entries(paths).map(([path, entry]) => [path, isObject(entry) ? entry as ImportedPath : {}]))]] : []));
}

/** This checkout, by its `.git` (a linked worktree's is a file): a new clone at the same path is another checkout. */
function checkoutId(gitRoot: string): string {
  const root = realpathSync(gitRoot);
  let entry = join(root, '.git'), stat = lstatSync(entry, { throwIfNoEntry: false });
  if (!stat) stat = lstatSync(entry = root);
  return createHash('sha256').update(`${entry}\0${stat.ino}\0${stat.birthtimeMs}`).digest('hex').slice(0, 16);
}

const headPaths = async (gitRoot: string): Promise<ReadonlySet<string>> =>
  new Set((await gitAsync(gitRoot, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { raw: true })).split('\0'));

/** Null: behind a symlink, or it cannot be read. */
function onDisk(gitRoot: string, path: string): boolean | null {
  try { lstatSync(join(gitRoot, path)); return true; }
  catch (error) { return isConfirmedMissingError(error) && !classifyPreservedSourcePath(gitRoot, path, { gitRoot, skipWorktree: null }) ? false : null; }
}

/** The live pages at these paths, by the path they record and by slug (a page can hold a path's slug without its path). */
async function livePages(engine: BrainEngine, paths: Pick<WorkingTreePaths, 'sourceId' | 'pagePath'>, at: readonly string[], slugs: readonly string[] = []): Promise<{ byPath: Map<string, LivePage>; bySlug: Map<string, LivePage> }> {
  const rows = at.length ? await engine.executeRaw<LivePage>(`SELECT id, slug, source_path, source_kind, knowledge_revision::text AS revision FROM pages
    WHERE source_id=$1 AND deleted_at IS NULL AND (source_path = ANY($2::text[]) OR slug = ANY($3::text[]))`,
  [paths.sourceId, at.map(paths.pagePath), [...at.map(path => resolveSlugForPath(paths.pagePath(path))), ...slugs]]) : [];
  return { byPath: new Map(rows.flatMap(row => row.source_path === null ? [] : [[row.source_path, row]])), bySlug: new Map(rows.map(row => [row.slug, row])) };
}

const isImport = (entry: ImportedPath, page: LivePage | undefined): boolean => !!page && Number(page.id) === entry.page && page.revision === entry.revision;

/** `manifest` is the working tree against HEAD, null when it could not be read: then the record stays as it is. */
export async function openWorkingTreePaths(engine: BrainEngine, input: {
  sourceId: string; gitRoot: string; manifest: SyncManifest | null; selected: (path: string) => boolean; pagePath: (path: string) => string;
  /** The run imports uncommitted changes too. */
  importsUncommitted: boolean;
}): Promise<WorkingTreePaths> {
  const { sourceId, gitRoot, manifest, selected, pagePath, importsUncommitted } = input;
  const checkout = checkoutId(gitRoot);
  const record = await readRecord(engine, sourceId);
  const dirty = new Set(manifest ? manifestPaths(manifest) : []);
  const undo = manifest ? await discardedImports(engine, { sourceId, gitRoot, pagePath, own: record[checkout] ?? {}, dirty, selected, importsUncommitted })
    : { present: [], gone: [], movedBack: [], kept: [] };
  return { sourceId, gitRoot, ...undo, uncommitted: [...dirty].filter(selected), renames: new Map(manifest?.renamed.map(rename => [rename.to, rename.from])),
    checkout, record, pagePath, importing: new Map(), imported: new Map() };
}

async function discardedImports(engine: BrainEngine, input: {
  sourceId: string; gitRoot: string; pagePath: (path: string) => string; own: CheckoutRecord; dirty: ReadonlySet<string>; selected: (path: string) => boolean; importsUncommitted: boolean;
}): Promise<Pick<WorkingTreePaths, 'present' | 'gone' | 'movedBack' | 'kept'>> {
  const { gitRoot, pagePath, own, dirty, selected, importsUncommitted } = input;
  const present: string[] = [], gone: string[] = [], movedBack: string[] = [], kept: string[] = [];
  const settled = Object.keys(own).filter(path => !dirty.has(path) && selected(path));
  if (!settled.length) return { present, gone, movedBack, kept };
  const tracked = await headPaths(gitRoot);
  const pages = await livePages(engine, input, settled, settled.flatMap(path => own[path]!.slug ?? []));

  // A rename whose old path is in HEAD was discarded. Its page moves back once that path is free; until then (a swap, a
  // page saved at the old slug, an edited page) both paths wait, and the page stays where it is.
  let renamed = settled.filter(path => own[path]!.from !== undefined && tracked.has(own[path]!.from!) && pages.byPath.has(pagePath(path)));
  const freed = new Set<LivePage>();
  const isFree = (page: LivePage | undefined) => !page || freed.has(page);
  for (let moved = true; moved;) {
    moved = false;
    for (const path of renamed) {
      const { from, slug } = own[path]!, page = pages.byPath.get(pagePath(path))!;
      if (!isImport(own[path]!, page) || onDisk(gitRoot, from!) !== true || (dirty.has(from!) && !importsUncommitted)) continue;
      if (!isFree(pages.byPath.get(pagePath(from!))) || !isFree(pages.bySlug.get(slug!)) || movedBack.some(other => own[other]!.from === from)) continue;
      movedBack.push(path); freed.add(page); moved = true;
    }
    renamed = renamed.filter(path => !movedBack.includes(path));
  }
  const restored = new Set(movedBack.map(path => own[path]!.from!)), waiting = new Set(renamed.flatMap(path => [path, own[path]!.from!]));

  for (const path of settled) {
    if (waiting.has(path)) continue;
    const entry = own[path]!, page = pages.byPath.get(pagePath(path)), there = onDisk(gitRoot, path);
    const unchanged = restored.has(path) || isImport(entry, page) || (entry.absent === true && !page && !pages.bySlug.has(resolveSlugForPath(pagePath(path))));
    if (there && tracked.has(path)) (unchanged ? present : kept).push(path);
    else if (there === false && !tracked.has(path) && !movedBack.includes(path)) (page && unchanged && (!page.source_kind || page.source_kind === 'code') ? gone : kept).push(path);
  }
  return { present, gone, movedBack, kept };
}

/** The files the next sync may import again although no commit changed them, for its cost estimate (sync-cost-gate.ts). */
export async function restoredWorkingTreePaths(engine: BrainEngine, sourceId: string, localPath: string): Promise<string[]> {
  const record = await readRecord(engine, sourceId);
  if (!Object.keys(record).length) return [];
  let gitRoot: string, dirty: ReadonlySet<string>, tracked: ReadonlySet<string>;
  try {
    gitRoot = await discoverGitRootAsync(localPath);
    dirty = new Set(manifestPaths((await buildLosslessWorkingTreeManifest(gitRoot)).manifest));
    tracked = await headPaths(gitRoot);
  } catch { return []; }
  return Object.keys(record[checkoutId(gitRoot)] ?? {}).filter(path => !dirty.has(path) && tracked.has(path) && onDisk(gitRoot, path) === true)
    .map(path => relative(realpathSync(localPath), join(realpathSync(gitRoot), path))).filter(path => !relativeEscapesRoot(path));
}

/** Before a run deletes or imports: the page of each discarded rename takes its slug, path and history back; its old file's import restores the text. */
export async function moveBackDiscardedRenames(engine: BrainEngine, paths: WorkingTreePaths): Promise<void> {
  for (const path of paths.movedBack) {
    const { from, slug, page: id } = paths.record[paths.checkout]![path]!;
    const page = (await livePages(engine, paths, [path])).byPath.get(paths.pagePath(path));
    const outcome = page && Number(page.id) === id ? await renamePageOntoSlug(engine, { sourceId: paths.sourceId, oldSlug: page.slug, newSlug: slug!, to: paths.pagePath(from!) }) : 'noop';
    if (outcome !== 'renamed') throw new Error(`Page '${slug}' of source '${paths.sourceId}' changed while sync was undoing a discarded rename. Nothing was imported; run the sync again.`);
    const moved = (await livePages(engine, paths, [from!])).byPath.get(paths.pagePath(from!));
    const { [path]: _undone, ...own } = paths.record[paths.checkout]!;
    await store(engine, paths, { ...paths.record, [paths.checkout]: { ...own, [from!]: moved ? { page: Number(moved.id), revision: moved.revision } : {} } });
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

const without = <T>(list: Record<string, T>, forget: ReadonlySet<string>): Record<string, T> => Object.fromEntries(Object.entries(list).filter(([path]) => !forget.has(path)));

const ATTRIBUTE_BATCH = 500;

/** The paths under a Git content filter (git-crypt, LFS): their files differ from HEAD by conversion, so a difference is no proof of an edit. */
async function contentFiltered(gitRoot: string, paths: readonly string[]): Promise<ReadonlySet<string>> {
  const filtered = new Set<string>();
  for (let at = 0; at < paths.length; at += ATTRIBUTE_BATCH) {
    const batch = paths.slice(at, at + ATTRIBUTE_BATCH);
    try {
      const fields = (await gitAsync(gitRoot, ['check-attr', '--all', '-z', '--', ...batch], { raw: true })).split('\0');
      for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 1] === 'filter' && fields[i + 2] !== 'unset') filtered.add(fields[i]!);
    } catch { for (const path of batch) filtered.add(path); }
  }
  return filtered;
}

/**
 * Before the run imports: `importing` are the paths it is about to leave at uncommitted state. They leave every other
 * checkout's record. A never-committed file whose page is live and is not this checkout's own import is left out: gbrain
 * wrote that file for a page the database already had (the `sync --full` re-export, a saved idea).
 */
export async function noteWorkingTreePaths(engine: BrainEngine, paths: WorkingTreePaths, importing: readonly string[]): Promise<void> {
  if (!importing.length) return;
  const own = paths.record[paths.checkout] ?? {};
  const filtered = await contentFiltered(paths.gitRoot, importing);
  const noted = importing.filter(path => !filtered.has(path));
  const [pages, tracked] = [await livePages(engine, paths, [...noted, ...noted.flatMap(path => paths.renames.get(path) ?? [])]), await headPaths(paths.gitRoot)];
  const next: CheckoutRecord = {};
  for (const path of noted) {
    const page = pages.byPath.get(paths.pagePath(path)), occupied = !!page || pages.bySlug.has(resolveSlugForPath(paths.pagePath(path)));
    const entry = own[path];
    if (entry && (isImport(entry, page) || (entry.absent && !occupied))) next[path] = entry;
    else if (tracked.has(path) || !occupied) {
      const from = paths.renames.get(path), origin = from === undefined ? undefined : pages.byPath.get(paths.pagePath(from));
      next[path] = origin ? { from: from!, slug: origin.slug } : {};
    } else continue;
    paths.importing.set(paths.pagePath(path), path);
  }
  const forget = new Set(noted);
  await store(engine, paths, { ...Object.fromEntries(Object.entries(paths.record).map(([id, list]) => [id, without(list, forget)])),
    [paths.checkout]: { ...without(own, forget), ...next } });
}

/** Right after a file's import (or an import that found it unchanged): the page and revision it left. */
export async function noteImportedPath(engine: BrainEngine, paths: WorkingTreePaths | null | undefined, pagePath: string): Promise<void> {
  const path = paths?.importing.get(pagePath);
  if (!paths || path === undefined) return;
  const page = (await livePages(engine, paths, [path])).byPath.get(pagePath);
  if (page) paths.imported.set(path, { page: Number(page.id), revision: page.revision });
}

/** After the run's phases, however they ended: what each import left, and the removed files without a page. */
export async function recordImportedPaths(engine: BrainEngine, paths: WorkingTreePaths): Promise<void> {
  const own = paths.record[paths.checkout] ?? {};
  const removed = [...paths.importing.values()].filter(path => !paths.imported.has(path) && onDisk(paths.gitRoot, path) === false);
  const { byPath } = await livePages(engine, paths, removed);
  const next = { ...own };
  for (const [path, page] of paths.imported) if (own[path]) next[path] = { ...page, ...(own[path]!.from === undefined ? {} : { from: own[path]!.from, slug: own[path]!.slug }) };
  for (const path of removed) if (own[path] && !byPath.has(paths.pagePath(path))) next[path] = { absent: true };
  await store(engine, paths, { ...paths.record, [paths.checkout]: next });
}

/** With the bookmark: an undone path is forgotten once its file imported (not in `failed`, page paths) or its page is gone. */
export async function settleWorkingTreePaths(engine: BrainEngine, paths: WorkingTreePaths, failed: ReadonlySet<string>): Promise<void> {
  const { byPath } = await livePages(engine, paths, paths.gone);
  const forget = new Set([...paths.present.filter(path => !failed.has(paths.pagePath(path))), ...paths.gone.filter(path => !byPath.has(paths.pagePath(path))), ...paths.kept]);
  await store(engine, paths, { ...paths.record, [paths.checkout]: without(paths.record[paths.checkout] ?? {}, forget) });
}
