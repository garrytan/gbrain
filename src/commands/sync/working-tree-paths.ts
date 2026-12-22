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
 * clone lost them (#2426). Nor does a file that Git still tracks at HEAD, or a page the database authored first (a
 * put_page whose file was never committed): neither absence is a discarded import.
 */
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { gitAsync } from '../../core/sync-git.ts';
import { massReconcileAllowed, MASS_RECONCILE_RATIO, readSyncDeleteCaps, syncDeleteTrip } from '../../core/sync-reconcile.ts';
import type { SyncManifest } from '../../core/sync.ts';
import { isConfirmedMissingError } from './uncheckable.ts';

const recordKey = (sourceId: string) => `sync.working_tree_paths.${sourceId}`;

export interface WorkingTreePaths {
  readonly sourceId: string;
  readonly gitRoot: string;
  /** Recorded paths (Git-root relative) back at their committed state: the file is there, or it is gone. */
  readonly present: readonly string[];
  readonly gone: readonly string[];
  /** Recorded paths this run forgets without a change: gone, but the page is not a discarded import's. */
  readonly kept: readonly string[];
  /** The selected paths with uncommitted changes now. */
  readonly uncommitted: readonly string[];
  readonly checkout: string;
  /** The stored record: checkout id to its paths. */
  record: Record<string, string[]>;
  /** Git-root path to the path the source's pages record. */
  readonly pagePath: (path: string) => string;
}

export const manifestPaths = (manifest: SyncManifest): string[] =>
  [...manifest.added, ...manifest.modified, ...manifest.deleted, ...manifest.renamed.flatMap(rename => [rename.from, rename.to])];

function parseRecord(raw: string | null): Record<string, string[]> {
  let parsed: unknown = null;
  try { parsed = raw === null ? null : JSON.parse(raw); } catch { /* an unreadable record is no record */ }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter(([, paths]) => Array.isArray(paths))
    .map(([id, paths]) => [id, (paths as unknown[]).filter((path): path is string => typeof path === 'string')]));
}

/** This checkout, by its `.git` (a linked worktree's is a file): a new clone at the same path is another checkout. */
function checkoutId(gitRoot: string): string {
  const entry = join(realpathSync(gitRoot), '.git');
  const { ino, birthtimeMs } = lstatSync(entry);
  return createHash('sha256').update(`${entry}\0${ino}\0${birthtimeMs}`).digest('hex').slice(0, 16);
}

/** `manifest` is the working tree against HEAD, null when it could not be read: then the record stays as it is. */
export async function openWorkingTreePaths(engine: BrainEngine, input: {
  sourceId: string; gitRoot: string; manifest: SyncManifest | null; selected: (path: string) => boolean; pagePath: (path: string) => string;
}): Promise<WorkingTreePaths> {
  const { sourceId, gitRoot, manifest, selected, pagePath } = input;
  const checkout = checkoutId(gitRoot);
  const record = parseRecord(await engine.getConfig(recordKey(sourceId)));
  const dirty = new Set(manifest ? manifestPaths(manifest) : []);
  const own = new Set(record[checkout] ?? []);
  const present: string[] = [], missing: string[] = [];
  for (const path of manifest ? new Set(Object.values(record).flat()) : []) {
    if (dirty.has(path) || !selected(path)) continue;
    try { lstatSync(join(gitRoot, path)); present.push(path); }
    catch (error) { if (isConfirmedMissingError(error) && own.has(path)) missing.push(path); }
  }
  const { gone, kept } = await discardedImports(engine, sourceId, gitRoot, missing, pagePath);
  return { sourceId, gitRoot, present, gone, kept, uncommitted: [...dirty].filter(selected), checkout, record, pagePath };
}

async function livePagesAt(engine: BrainEngine, sourceId: string, sourcePaths: string[]): Promise<Array<{ source_path: string; source_kind: string | null }>> {
  if (!sourcePaths.length) return [];
  return engine.executeRaw('SELECT source_path, source_kind FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path = ANY($2::text[])', [sourceId, sourcePaths]);
}

async function discardedImports(engine: BrainEngine, sourceId: string, gitRoot: string, missing: string[], pagePath: (path: string) => string): Promise<{ gone: string[]; kept: string[] }> {
  if (!missing.length) return { gone: [], kept: [] };
  // A file missing here that HEAD still tracks is outside a sparse checkout, not discarded: it waits.
  const tracked = new Set((await gitAsync(gitRoot, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], { raw: true })).split('\0'));
  const untracked = missing.filter(path => !tracked.has(path));
  const authored = new Set((await livePagesAt(engine, sourceId, untracked.map(pagePath))).filter(page => page.source_kind && page.source_kind !== 'code').map(page => page.source_path));
  return { gone: untracked.filter(path => !authored.has(pagePath(path))), kept: untracked.filter(path => authored.has(pagePath(path))) };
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

async function store(engine: BrainEngine, paths: WorkingTreePaths, own: Iterable<string>, others: (path: string) => boolean): Promise<void> {
  const next = Object.fromEntries(Object.entries({ ...paths.record, [paths.checkout]: [...new Set(own)].sort() })
    .map(([id, list]) => [id, id === paths.checkout ? list : list.filter(others)] as const).filter(([, list]) => list.length));
  if (JSON.stringify(next) === JSON.stringify(paths.record)) return;
  await engine.setConfig(recordKey(paths.sourceId), JSON.stringify(next));
  paths.record = next;
}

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

/** Before the run imports: `importing` are the paths it is about to leave at uncommitted state. */
export async function noteWorkingTreePaths(engine: BrainEngine, paths: WorkingTreePaths, importing: readonly string[]): Promise<void> {
  const own = paths.record[paths.checkout] ?? [], known = new Set(own);
  const added = importing.filter(path => !known.has(path));
  const filtered = await contentFiltered(paths.gitRoot, added);
  await store(engine, paths, [...own, ...added.filter(path => !filtered.has(path))], () => true);
}

/** With the bookmark: a restored path is forgotten once its file imported (not in `failed`, page paths) or its page is gone. */
export async function settleWorkingTreePaths(engine: BrainEngine, paths: WorkingTreePaths, failed: ReadonlySet<string>): Promise<void> {
  const live = new Set((await livePagesAt(engine, paths.sourceId, paths.gone.map(paths.pagePath))).map(page => page.source_path));
  const settled = new Set([...paths.present.filter(path => !failed.has(paths.pagePath(path))), ...paths.gone.filter(path => !live.has(paths.pagePath(path))), ...paths.kept]);
  await store(engine, paths, (paths.record[paths.checkout] ?? []).filter(path => !settled.has(path)), path => !settled.has(path));
}
