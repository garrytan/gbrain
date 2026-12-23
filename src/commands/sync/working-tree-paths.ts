/**
 * #12483: what a classic sync imported at uncommitted state, so a later sync undoes it once the user discards the change.
 *
 * A sync reads files from the checkout, uncommitted edits included, but its bookmark records commits only: an edit
 * discarded later is in neither the commit delta nor the working tree's changes. Each write of an uncommitted file leaves
 * a receipt, read in the write's own transaction: the page and the revision it left, whether it created the page, or the
 * tombstone it left for a removed file. Once the path is back at its committed state the next run undoes that write: it
 * imports the committed file again, or soft-deletes a page the write created.
 *
 * A receipt undoes its own write and nothing else. The undo re-checks page and revision in its transaction, so a page
 * anyone changed, deleted or replaced since stays as it is. Receipts are per checkout: another host has other files
 * (#2426), and a killed run leaves none. A staged rename moves a page with its history, which one receipt cannot undo, so it
 * leaves none. The page of a cleared `storage.db_only` file stays: the database holds its only copy.
 *
 * An untracked file that was moved is not a removed one. Its page goes to the new path with everything only the database
 * holds for it (versions, timeline entries, attachments), and waits when the run does not import that path.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { classifyPreservedSourcePath } from '../../core/classic-file-holds.ts';
import { relativeEscapesRoot } from '../../core/path-confine.ts';
import { buildLosslessWorkingTreeManifest } from '../../core/sync-delta.ts';
import { maintenanceBeliefTransaction } from '../../core/belief/writers.ts';
import { FrontmatterLanguageError } from '../../core/data-frontmatter.ts';
import { parseMarkdown } from '../../core/markdown.ts';
import { discoverGitRootAsync, gitAsync } from '../../core/sync-git.ts';
import { assertOriginUnclaimed } from '../../core/persistence/origin-guard.ts';
import { maintenanceTransaction } from '../../core/persistence/attribution.ts';
import { spliceLabelLines } from '../../core/persistence/label-edit.ts';
import { sourceDbOnlyVerdict } from '../../core/persistence/source-storage.ts';
import { massReconcileAllowed, MASS_RECONCILE_RATIO, readSyncDeleteCaps, syncDeleteTrip } from '../../core/sync-reconcile.ts';
import type { ImportResult, OnStored } from '../../core/import-file.ts';
import { importSizeLimit } from '../../core/import-screen.ts';
import { isMarkdownFilePath, resolveSlugForPath, type SyncManifest } from '../../core/sync.ts';
import { isConfirmedMissingError } from './uncheckable.ts';

const recordKey = (sourceId: string) => `sync.working_tree_paths.${sourceId}`;

/** What a sync's write of an uncommitted file left: a page at a revision, which it may have created, or its tombstone. `file`: the bytes of the untracked file. `stays`: that file is gone and its page stays, because where the file went is not clear or already has a page. */
interface Receipt { page: number; revision: string; created?: true; deleted?: true; file?: string; stays?: true }
type CheckoutRecord = Record<string, Receipt>;
type PathRecord = Record<string, CheckoutRecord>;
interface PageRow { id: number | string; slug: string; revision: string; deleted: boolean; source_path: string | null; source_kind: string | null; title: string; external_id: string | null }

export interface WorkingTreePaths {
  readonly sourceId: string;
  readonly gitRoot: string;
  /** Recorded paths (Git-root relative) to undo: the committed file is there to import, or the file is gone and its page goes. */
  readonly present: readonly string[];
  readonly gone: readonly string[];
  /** By page path of a file the source has no page for: the removed untracked file it was moved from, or, not `sure`, those that fit. */
  readonly moved: ReadonlyMap<string, MovedFile>;
  /** The removed files whose pages no run deletes or writes back: those in `moved`, and those that stay. */
  readonly waiting: readonly string[];
  /** Recorded paths to forget as they are: their page is not what the write left. */
  readonly kept: readonly string[];
  /** The selected paths with uncommitted changes now, and those that are part of a staged rename. */
  readonly uncommitted: readonly string[];
  readonly renamed: ReadonlySet<string>;
  readonly checkout: string;
  readonly dbOnly: (path: string) => boolean | 'unknown';
  record: PathRecord;
  /** Git-root path to the path the source's pages record. */
  readonly pagePath: (path: string) => string;
  /** By page path: the writes this run leaves receipts for, and the undos it re-checks. */
  readonly tracked: Map<string, { path: string; inHead: boolean }>;
  readonly undo: Map<string, { path: string; receipt: Receipt }>;
  /** This run's receipts by path (null: the write cannot be undone), and the page paths it wrote. */
  readonly receipts: Map<string, Receipt | null>;
  readonly written: Set<string>;
}

export const manifestPaths = (manifest: SyncManifest): string[] =>
  [...manifest.added, ...manifest.modified, ...manifest.deleted, ...manifest.renamed.flatMap(rename => [rename.from, rename.to])];

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isReceipt = (value: unknown): value is Receipt => isObject(value) && typeof value.page === 'number' && typeof value.revision === 'string';

async function readRecord(engine: BrainEngine, sourceId: string): Promise<PathRecord> {
  const raw = await engine.getConfig(recordKey(sourceId));
  let parsed: unknown = null;
  try { parsed = JSON.parse(raw ?? 'null'); } catch { /* an unreadable record is no record */ }
  if (!isObject(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).flatMap(([id, paths]) => isObject(paths)
    ? [[id, Object.fromEntries(Object.entries(paths).filter((entry): entry is [string, Receipt] => isReceipt(entry[1])))]] : []));
}

/** This checkout, by its `.git` (a linked worktree's is a file): a new clone at the same path is another checkout. */
function checkoutId(gitRoot: string): string {
  const root = realpathSync(gitRoot);
  let entry = join(root, '.git'), stat = lstatSync(entry, { throwIfNoEntry: false });
  if (!stat) stat = lstatSync(entry = root);
  return createHash('sha256').update(`${entry}\0${stat.ino}\0${stat.birthtimeMs}`).digest('hex').slice(0, 16);
}

const headPaths = async (gitRoot: string, commit = 'HEAD'): Promise<ReadonlySet<string>> =>
  new Set((await gitAsync(gitRoot, ['ls-tree', '-r', '-z', '--name-only', commit], { raw: true })).split('\0'));

/** Null: behind a symlink, or it cannot be read. */
function onDisk(gitRoot: string, path: string): boolean | null {
  try { lstatSync(join(gitRoot, path)); return true; }
  catch (error) { return isConfirmedMissingError(error) && !classifyPreservedSourcePath(gitRoot, path, { gitRoot, skipWorktree: null }) ? false : null; }
}

const pageRows = async (exec: Pick<BrainEngine, 'executeRaw'>, sourceId: string, where: { ids: readonly number[] } | { slug: string }): Promise<PageRow[]> =>
  exec.executeRaw<PageRow>(`SELECT id, slug, knowledge_revision::text AS revision, deleted_at IS NOT NULL AS deleted, source_path, source_kind, title, frontmatter->>'id' AS external_id FROM pages
    WHERE source_id=$1 AND (id = ANY($2::bigint[]) OR slug=$3)`, 'ids' in where ? [sourceId, [...where.ids], null] : [sourceId, [], where.slug]);

/** A soft delete, a restore and a rename all move the revision, so the page is what the write left while both match. */
const isLeft = (receipt: Receipt, page: Pick<PageRow, 'id' | 'revision'> | undefined | null): boolean => !!page && Number(page.id) === receipt.page && page.revision === receipt.revision;

/**
 * Whether a path is in a `storage.db_only` folder of the Git root's or the source's gbrain.yml, as a folder or as a slug under
 * that root, `unknown` when one of them cannot be read. Such a file is a local cache that Git ignores, and the database holds
 * the only copy of its page.
 */
function dbOnlyFile(roots: ReadonlySet<string>, gitRoot: string, path: string): boolean | 'unknown' {
  const verdicts = [...roots].flatMap(root => {
    const name = relative(root, join(gitRoot, path)).split(sep).join('/');
    return [name.toLowerCase(), resolveSlugForPath(name)].map(slug => sourceDbOnlyVerdict(root, slug));
  });
  return verdicts.includes(true) || (verdicts.includes('unknown') && 'unknown');
}

const fileDigest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** An `id:` as `frontmatter->>'id'` reads it back: a YAML number or date is text there. */
const idText = (id: unknown): string | undefined => typeof id === 'string' ? id : JSON.stringify(id)?.replace(/^"|"$/g, '');

type RemovedFile = { path: string; receipt: Receipt; page: PageRow };
interface MovedFile { from: readonly string[]; sure: boolean }
interface PagelessFile { path: string; digest: string; id?: string; title?: string; unread?: boolean }

/** From the surest sign to the weakest: the file's bytes under its own name, the page's `id:` with its file name or its title, the bytes alone. */
const MOVE_SIGNS: ReadonlyArray<(was: RemovedFile, now: PagelessFile) => boolean> = [
  (was, now) => was.receipt.file === now.digest && basename(was.path) === basename(now.path),
  (was, now) => !!was.page.external_id && was.page.external_id === now.id && basename(was.path) === basename(now.path),
  (was, now) => !!was.page.external_id && was.page.external_id === now.id && was.page.title === now.title,
  (was, now) => was.receipt.file === now.digest,
];
/**
 * A note without an `id:` that was moved and edited has only its file name or its title left, one whose new file cannot be
 * read only its file name: too little to give a file its page, enough not to delete the page.
 */
const mayBeMoved = (was: RemovedFile, now: PagelessFile): boolean => (!was.page.external_id || !!now.unread) && (basename(was.path) === basename(now.path) || was.page.title === now.title);

/**
 * Which of `gone` were moved to a file that has no page, by page path. An `id:` counts as an import counts it
 * (import-identity.ts). Only one removed file and one new file that fit each other are a move for `sure`;
 * of several new files with its `id:` the first gets the page, as in any import.
 */
async function movedFiles(engine: BrainEngine, at: { sourceId: string; gitRoot: string; pagePath: (path: string) => string },
  gone: readonly RemovedFile[], files: Iterable<string>): Promise<Map<string, MovedFile>> {
  const moved = new Map<string, MovedFile>();
  const paged = new Set((await engine.executeRaw<{ source_path: string }>('SELECT source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path IS NOT NULL', [at.sourceId])).map(row => row.source_path));
  const free: PagelessFile[] = [];
  for (const path of files) {
    if (paged.has(at.pagePath(path))) continue;
    let bytes: Buffer;
    try {
      const stat = lstatSync(join(at.gitRoot, path));
      if (!stat.isFile() || stat.size > importSizeLimit(path)) continue;
      bytes = readFileSync(join(at.gitRoot, path));
    } catch { continue; }
    const file: PagelessFile = { path, digest: fileDigest(bytes) };
    if (isMarkdownFilePath(path)) {
      try {
        const text = bytes.toString('utf8'), { frontmatter, title } = parseMarkdown(text, at.pagePath(path));
        // Frontmatter that does not parse still shows its id line: the import fails, and the page waits until the file is mended.
        Object.assign(file, { title, id: idText(frontmatter.id) ?? /^id:[ \t]*["']?(.+?)["']?[ \t]*\r?$/m.exec(spliceLabelLines(text, { set: {}, remove: [] })?.head ?? '')?.[1] });
      } catch (error) { // silent-read-ok: a first line such as `--- draft` names a frontmatter language gbrain doesn't read (#13849); the import holds that file
        if (!(error instanceof FrontmatterLanguageError)) throw error;
        file.unread = true;
      }
    }
    if (gone.some(was => [...MOVE_SIGNS, mayBeMoved].some(fits => fits(was, file)))) free.push(file);
  }
  const left = new Set(gone);
  for (const fits of [...MOVE_SIGNS, mayBeMoved]) {
    const found = free.filter(now => !moved.has(at.pagePath(now.path))).map(now => ({ now, from: [...left].filter(was => fits(was, now)) })).filter(({ from }) => from.length);
    for (const { now, from } of found) {
      moved.set(at.pagePath(now.path), { from: from.map(was => was.path), sure: fits !== mayBeMoved && from.length === 1 && (!!from[0]!.page.external_id || found.filter(other => other.from.includes(from[0]!)).length === 1) });
      for (const was of from) left.delete(was);
    }
  }
  return moved;
}

/** `manifest` is the working tree against HEAD, null when it could not be read: then nothing is undone and nothing is recorded. */
export async function openWorkingTreePaths(engine: BrainEngine, input: {
  sourceId: string; gitRoot: string; sourceRoot: string; manifest: SyncManifest | null; lastCommit: string | null; selected: (path: string) => boolean; pagePath: (path: string) => string;
}): Promise<WorkingTreePaths> {
  const { sourceId, gitRoot, sourceRoot, manifest, lastCommit, selected, pagePath } = input;
  const roots = new Set([gitRoot, sourceRoot]), dbOnly = (path: string) => dbOnlyFile(roots, gitRoot, path);
  const checkout = checkoutId(gitRoot), record = await readRecord(engine, sourceId);
  const dirty = new Set(manifest ? manifestPaths(manifest) : []);
  const present: string[] = [], kept: string[] = [], removed: RemovedFile[] = [], waiting: string[] = [];
  let moved: ReadonlyMap<string, MovedFile> = new Map();
  const settled = manifest ? Object.entries(record[checkout] ?? {}).filter(([path]) => !dirty.has(path) && selected(path)) : [];
  if (settled.length) {
    const inHead = await headPaths(gitRoot);
    const pages = new Map((await pageRows(engine, sourceId, { ids: settled.map(([, receipt]) => receipt.page) })).map(page => [Number(page.id), page]));
    for (const [path, receipt] of settled) {
      const page = pages.get(receipt.page), there = onDisk(gitRoot, path);
      if (there && inHead.has(path)) (isLeft(receipt, page) || (receipt.deleted && !page) ? present : kept).push(path);
      else if (there === false && !inHead.has(path)) {
        const ours = receipt.created && isLeft(receipt, page) && page!.source_path === pagePath(path) && (!page!.source_kind || page!.source_kind === 'code');
        const only = ours && dbOnly(path);
        if (ours && only === false && receipt.stays) waiting.push(path);
        else if (ours && only === false) removed.push({ path, receipt, page: page! });
        else if (only !== 'unknown') kept.push(path);
      }
    }
    if (removed.length) {
      // A committed file the last sync already had is not new, and one with a receipt has a page of its own to restore.
      const before = lastCommit ? await headPaths(gitRoot, lastCommit).catch(() => new Set<string>()) : new Set<string>();
      moved = await movedFiles(engine, { sourceId, gitRoot, pagePath }, removed,
        new Set([...dirty, ...inHead].filter(path => selected(path) && !record[checkout]?.[path] && !(inHead.has(path) && before.has(path)))));
    }
  }
  waiting.push(...new Set([...moved.values()].flatMap(({ from }) => from)));
  const gone = removed.map(({ path }) => path).filter(path => !waiting.includes(path));
  return { sourceId, gitRoot, present, gone, moved, waiting, kept, uncommitted: [...dirty].filter(selected), renamed: new Set(manifest?.renamed.flatMap(rename => [rename.from, rename.to])),
    checkout, record, dbOnly, pagePath, tracked: new Map(), undo: new Map(), receipts: new Map(), written: new Set() };
}

/** The run undoes these: their writes re-check that the page is still what the receipt names. */
export function undoPaths(paths: WorkingTreePaths, undone: readonly string[]): readonly string[] {
  for (const path of undone) paths.undo.set(paths.pagePath(path), { path, receipt: paths.record[paths.checkout]![path]! });
  return undone;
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

/**
 * The gone paths a commit-only or full run may delete: none when they are most of the source or pass its delete caps, as
 * the working-tree valve of a `--working-tree` run decides (preflight.ts). They stay recorded. A full run's reconcile
 * then counts them with every other page it would delete.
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

/** Before the run writes: `writing` are the paths it is about to leave at uncommitted state, `moved` those of the staged renames it applies. */
export async function trackWorkingTreePaths(paths: WorkingTreePaths, writing: readonly string[], moved: readonly string[] = []): Promise<void> {
  for (const path of moved) paths.receipts.set(path, null);
  if (!writing.length) return;
  const [filtered, inHead] = await Promise.all([contentFiltered(paths.gitRoot, writing), headPaths(paths.gitRoot)]);
  for (const path of writing) if (!filtered.has(path)) paths.tracked.set(paths.pagePath(path), { path, inHead: inHead.has(path) });
}

/** The page changed between the plan and its undo: the undo's transaction rolls back and the page stays. */
class PageChangedSinceImport extends Error {
  constructor(pagePath: string) { super(`The page of ${pagePath} changed since sync imported its uncommitted file, so it stays as it is.`); }
}

/** Before the import of a moved file: its page goes to the new path as it is, unless it changed since. When that is not clear or the slug has a page, the old page stays. */
async function carryMovedPage(engine: BrainEngine, paths: WorkingTreePaths, pagePath: string): Promise<void> {
  const { from: [from, ...others], sure } = paths.moved.get(pagePath)!, slug = resolveSlugForPath(pagePath), { sourceId } = paths;
  const stay = (files: readonly string[], why: string) => {
    const news = files.filter(path => !paths.receipts.has(path));
    if (news.length) serr(`  Kept the page of ${news.join(', ')}: ${why}. Delete it with gbrain delete if you no longer need it.`);
    for (const path of news) paths.receipts.set(path, { ...paths.record[paths.checkout]![path]!, stays: true });
  };
  if (!sure) return stay([from!, ...others], `the file is gone, and it is not clear if it was moved to ${pagePath}`);
  const receipt = paths.record[paths.checkout]?.[from!];
  const [page] = receipt ? await pageRows(engine, sourceId, { ids: [receipt.page] }) : [];
  if (!page || !isLeft(receipt!, page)) return;
  const slugs = [...new Set([page.slug, slug])].filter(Boolean).sort();
  const carried = await maintenanceBeliefTransaction(engine, { sourceId, slugs, op: 'import_move' }, async tx => {
    await tx.lockPageKeys(slugs.map(key => ({ sourceId, slug: key })));
    const [live] = await pageRows(tx, sourceId, { slug: page.slug });
    if (!isLeft(receipt!, live)) return null;
    if (page.slug !== slug && (!slug || (await pageRows(tx, sourceId, { slug })).length || await tx.updateSlug(page.slug, slug, { sourceId }) === 0)) return 'occupied';
    await assertOriginUnclaimed(tx, { sourceId, slug, sourcePath: pagePath });
    // origin-guard-ok: assertOriginUnclaimed above, in the same transaction
    await tx.refreshPageOrigin(slug, { sourceId, sourcePath: pagePath });
    return (await pageRows(tx, sourceId, { slug }))[0]!;
  });
  if (!carried) return;
  if (carried === 'occupied') return stay([from!], `it was moved to ${pagePath}, which already has a page or gives no page name`);
  if (page.slug !== slug) serr(`  ${from} was moved to ${pagePath} before its first commit: its page ${page.slug} is now ${slug}.`);
  paths.receipts.set(from!, null);
  const tracked = paths.tracked.get(pagePath);
  if (tracked && !tracked.inHead && paths.dbOnly(tracked.path) === false) paths.receipts.set(tracked.path, { ...receipt!, revision: carried.revision });
}

/**
 * Imports one file with its receipt or, for an undo, its check. An untracked file leaves a receipt only when this
 * checkout's writes made its page live: gbrain also writes files for pages the database already had (the `sync --full`
 * re-export, a saved idea), and losing such a file must not delete the page. Nor does one in a `storage.db_only` folder leave
 * any, so the page also stays when the folder is no longer declared.
 */
export async function importWithReceipt(engine: BrainEngine, paths: WorkingTreePaths | null | undefined, pagePath: string, run: (onStored?: OnStored) => Promise<ImportResult>): Promise<ImportResult> {
  if (!paths) return run();
  if (paths.moved.has(pagePath)) await carryMovedPage(engine, paths, pagePath);
  try {
    return await run(async (tx, slug, base) => {
      const before = base && { id: base.id, revision: base.knowledge_revision! };
      const undo = paths.undo.get(pagePath)?.receipt;
      if (undo && !isLeft(undo, before) && !(undo.deleted && !before)) throw new PageChangedSinceImport(pagePath);
      paths.written.add(pagePath);
      const tracked = paths.tracked.get(pagePath);
      const [page] = tracked ? await pageRows(tx, paths.sourceId, { slug }) : [];
      if (!tracked || !page || page.revision === before?.revision) return;
      const prior = paths.receipts.get(tracked.path) ?? paths.record[paths.checkout]?.[tracked.path];
      const created = (tracked.inHead || paths.dbOnly(tracked.path) === false) && (!base || !!base.deleted_at || (!!prior?.created && isLeft(prior, before)));
      paths.receipts.set(tracked.path, tracked.inHead || created ? { page: Number(page.id), revision: page.revision, ...(created ? { created: true as const } : {}), ...(tracked.inHead ? {} : { file: await readFile(join(paths.gitRoot, tracked.path)).then(fileDigest) }) } : null);
    });
  } catch (error) {
    if (!(error instanceof PageChangedSinceImport)) throw error;
    serr(`  ${error.message}`);
    return { slug: '', status: 'skipped', chunks: 0 };
  }
}

/** Soft-deletes the page of a removed file whose delete is an undo, or leaves a receipt for an uncommitted removal when the page came from that file. */
export async function softDeleteWorkingTreePage(engine: BrainEngine, paths: WorkingTreePaths, pagePath: string, slug: string): Promise<string[]> {
  const undo = paths.undo.get(pagePath), tracked = paths.tracked.get(pagePath);
  return maintenanceTransaction(engine, async tx => {
    await tx.lockPageKeys([{ sourceId: paths.sourceId, slug }]);
    const [page] = await pageRows(tx, paths.sourceId, { slug });
    if (!page || page.deleted || (undo && (!isLeft(undo.receipt, page) || onDisk(paths.gitRoot, undo.path) !== false))) return [];
    const deleted = await tx.softDeletePages([slug], { sourceId: paths.sourceId });
    if (deleted.length && tracked && page.source_path === pagePath) paths.receipts.set(tracked.path, { page: Number(page.id), revision: (await pageRows(tx, paths.sourceId, { slug }))[0]!.revision, deleted: true });
    return deleted;
  });
}

/** After the run's writes, however they ended: its receipts, and no other checkout's receipt for a page it wrote. */
export async function saveReceipts(engine: BrainEngine, paths: WorkingTreePaths): Promise<void> {
  const others = Object.entries(paths.record).filter(([id]) => id !== paths.checkout)
    .map(([id, list]) => [id, Object.fromEntries(Object.entries(list).filter(([path]) => !paths.written.has(paths.pagePath(path))))] as const);
  const own = { ...paths.record[paths.checkout] };
  for (const [path, receipt] of paths.receipts) if (receipt) own[path] = receipt; else delete own[path];
  await store(engine, paths, { ...Object.fromEntries(others), [paths.checkout]: own });
}

/** With the bookmark: an undone path is forgotten once its file imported (not in `failed`, page paths) or its page is gone. */
export async function settleWorkingTreePaths(engine: BrainEngine, paths: WorkingTreePaths, failed: ReadonlySet<string>): Promise<void> {
  const own = paths.record[paths.checkout] ?? {};
  const live = new Map((paths.gone.length ? await pageRows(engine, paths.sourceId, { ids: paths.gone.flatMap(path => own[path]?.page ?? []) }) : []).map(page => [Number(page.id), page]));
  const forget = new Set([...paths.present.filter(path => !failed.has(paths.pagePath(path))), ...paths.kept,
    ...paths.gone.filter(path => !own[path] || !isLeft(own[path]!, live.get(own[path]!.page)))]);
  await store(engine, paths, { ...paths.record, [paths.checkout]: Object.fromEntries(Object.entries(own).filter(([path]) => !forget.has(path))) });
}
