/**
 * The markdown tree as extraction reads it (GBRA-133 2b.1): the descent-pruned walk behind `walkMarkdownFiles`, the
 * yielding tree index the sync hooks share per run, and the endpoint page-type lookup they extract links through.
 * Full `gbrain extract` keeps its whole-tree page-type parse in extract.ts.
 */
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { parseMarkdown, resolveSourceLocalFilePath, sourceGitScope } from '../core/markdown.ts';
import type { LinkExtractionPack } from '../core/link-extraction.ts';
import type { BrainEngine } from '../core/engine.ts';
import { DEFAULT_SOURCE_ID, pathToSlug, pruneDir, isRetiredAtomPath, isSyncable, matchesAnyGlob, readMetafilePagesMode, sanitizePathForDisplay, DEFAULT_METAFILE_PAGES_MODE, METAFILE_HEAD_BYTES, type MetafilePagesMode } from '../core/sync.ts';
import { metafilePagePredicate, type MetafileHeadReader } from '../core/sync-metafile-pages.ts';
import { classifyPreservedSourcePath } from '../core/classic-file-holds.ts';
import { listSkipWorktreePaths } from '../core/sync-reconcile.ts';
import { readGitSourceHolds } from '../core/persistence/sync-holds.ts';
import { readSlugRootMode } from '../core/sync-anchor.ts';
import { discoverGitRoot } from '../core/sync-git.ts';
import { resolveSourceId, SourceTargetError } from '../core/source-resolver.ts';
import { ALL_SOURCES } from '../core/source-id.ts';
import { otherSourceOwning } from '../core/write-through.ts';
import { managedPersistenceEnabled } from '../core/persistence/ownership.ts';
import { isHostAbsolutePath, msysToNativePath, relativeEscapesRoot } from '../core/path-confine.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { errnoCodeOf, errorMessageOf, isConfirmedMissingError, isPrunedUnreadableDir, isSubtreeExcludedDir, type UncheckablePath } from './sync/uncheckable.ts';

/**
 * Thrown when `markdownWalk` encounters an unreadable directory or entry
 * (EACCES, EPERM, EIO, etc.) so callers abort before replacing or pruning
 * saved links against an incomplete slug index (#12922).
 */
export class UnreadableMarkdownTreeError extends Error {
  readonly code = 'unreadable_paths';
  readonly rootDir: string;
  readonly unreadable: ReadonlyArray<UncheckablePath>;

  constructor(rootDir: string, unreadable: ReadonlyArray<UncheckablePath>) {
    const sample = unreadable
      .slice(0, 20)
      .map(u => `${sanitizePathForDisplay(u.path || '.')} (${u.code})`)
      .join(', ');
    const more = unreadable.length > 20 ? `, ... (+${unreadable.length - 20} more)` : '';
    super(
      `Cannot read ${sample}${more} under ${sanitizePathForDisplay(rootDir)}: ` +
      `aborted before link extraction so saved links into unreadable folders are preserved. ` +
      `Restore directory/file permissions and re-run.`,
    );
    this.name = 'UnreadableMarkdownTreeError';
    this.rootDir = rootDir;
    this.unreadable = unreadable;
  }
}

export interface MarkdownWalkFilter {
  /** Return true to ignore an unreadable entry (e.g. excluded via `--exclude` or outside a subpath scope). */
  shouldIgnoreUnreadable?: (entry: UncheckablePath) => boolean;
  /** Translate a root-relative path to source-root-relative for metafile depth and retired-atom checks. */
  rootRelative?: (relPath: string) => string;
  /** Hidden/retired-atom glob waivers (from `--include-hidden` / `sync.include_hidden`). */
  includeHidden?: readonly string[];
}

/**
 * Build a fail-closed `MarkdownWalkFilter` from persisted `sync.exclude` and
 * `sync.include_hidden` config so `gbrain extract --source fs`, `gbrain cycle`,
 * and `extractTakesFromFs` honor the same operator exclusions as `gbrain sync`.
 */
export async function buildConfigMarkdownWalkFilter(
  engine: Pick<BrainEngine, 'getConfig'>,
  extraExclude: readonly string[] = [],
): Promise<MarkdownWalkFilter> {
  const excludePatterns = [
    ...extraExclude,
    ...(await engine.getConfig('sync.exclude') ?? '').split(/[\n,]/).map(v => v.trim()).filter(Boolean),
  ].map(v => (v.endsWith('/') ? `${v}**` : v));
  const includeHidden = [...new Set(
    (await engine.getConfig('sync.include_hidden') ?? '').split(/[\n,]/).map(v => v.trim()).filter(Boolean)
      .map(v => (v.endsWith('/') ? `${v}**` : v)),
  )];
  const excluded = (p: string): boolean => excludePatterns.length > 0 && matchesAnyGlob(p, excludePatterns);
  return {
    includeHidden,
    shouldIgnoreUnreadable: (entry) => {
      const p = entry.path;
      if (entry.isDir !== false) {
        if (p === '.' || p === '') return false;
        if (isSubtreeExcludedDir(p, excluded)) return true;
        if (isPrunedUnreadableDir(p, includeHidden)) return true;
        return false;
      }
      return excluded(p);
    },
  };
}

/**
 * Fail-closed metafile head reader for `markdownWalk`: behaves like `diskMetafileHeads`
 * on readable files and mid-walk removals (ENOENT/ENOTDIR), and reports permission/IO
 * read errors on nested metafiles (e.g. chmod 000 `companies/index.md`) to `onUnreadable`
 * so typed metafile pages are never silently dropped from `allSlugs`.
 */
export function strictDiskMetafileHeads(root: string, onUnreadable: (entry: UncheckablePath) => void): MetafileHeadReader {
  return relPath => {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath comes from relative(dir, full) inside markdownWalkDir under root, never caller input
    const absolute = join(root, relPath);
    try {
      if (!lstatSync(absolute).isFile()) return undefined;
      const fd = openSync(absolute, 'r');
      try {
        const buffer = Buffer.alloc(METAFILE_HEAD_BYTES);
        return buffer.subarray(0, readSync(fd, buffer, 0, METAFILE_HEAD_BYTES, 0)).toString('utf8');
      } finally { closeSync(fd); }
    } catch (err) {
      if (!isConfirmedMissingError(err)) {
        onUnreadable({
          path: relPath.split(sep).join('/'),
          code: errnoCodeOf(err),
          message: errorMessageOf(err),
          isDir: false,
        });
      }
      return undefined;
    }
  };
}

function* markdownWalkDir(
  dir: string,
  d: string,
  emit: (file: { path: string; relPath: string }) => void,
  metafilePages: MetafilePagesMode,
  metafilePage: (path: string) => boolean,
  onUnreadable: (entry: UncheckablePath) => void,
  rootRelative?: (relPath: string) => string,
  includeHidden?: string[],
): Generator<void> {
  let entries: string[];
  try {
    entries = readdirSync(d);
  } catch (err) {
    if (isConfirmedMissingError(err)) {
      if (d === dir) throw err;
      return;
    }
    onUnreadable({
      path: relative(dir, d).split(sep).join('/') || '.',
      code: errnoCodeOf(err),
      message: errorMessageOf(err),
      isDir: true,
    });
    return;
  }
  for (const entry of entries) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- d is the walk's own directory (the brain root or one of its subdirectories, never a symlink: lstat below) and entry is a directory entry read from it; moved unchanged from extract.ts walkMarkdownFiles
    const full = join(d, entry);
    let st;
    try {
      st = lstatSync(full);
    } catch (err) {
      if (!isConfirmedMissingError(err)) {
        onUnreadable({
          path: relative(dir, full).split(sep).join('/'),
          code: errnoCodeOf(err),
          message: errorMessageOf(err),
        });
      }
      continue;
    }
    if (st.isDirectory()) {
      // v0.37.7.0 #1169: pass parentDir so pruneDir can detect git
      // submodule pointers (`.git` as a file inside the candidate).
      if (!pruneDir(entry, d)) continue;
      const relDir = relative(dir, full).split(sep).join('/');
      if (!(includeHidden && includeHidden.length > 0) && isRetiredAtomPath(rootRelative ? rootRelative(relDir) : relDir)) continue;
      yield* markdownWalkDir(dir, full, emit, metafilePages, metafilePage, onUnreadable, rootRelative, includeHidden);
    } else if (st.isFile() && entry.endsWith('.md') && !entry.startsWith('_')) {
      const rel = relative(dir, full);
      if (!isSyncable(rel, { strategy: 'markdown', metafilePage, includeHidden, scopeRel: rootRelative })) continue;
      emit({ path: full, relPath: rel });
    }
  }
  yield;
}

/**
 * The walk behind `walkMarkdownFiles`, in its order; yields after each directory
 * it finishes. Only confirmed mid-walk removals (ENOENT/ENOTDIR) are skipped;
 * any other read error (EACCES, EPERM, EIO, etc.) is reported to `onUnreadable`
 * or, by default, throws `UnreadableMarkdownTreeError` once the walk finishes.
 */
export function* markdownWalk(dir: string, d: string, emit: (file: { path: string; relPath: string }) => void,
  metafilePages: MetafilePagesMode = DEFAULT_METAFILE_PAGES_MODE,
  metafilePage?: (path: string) => boolean,
  onUnreadable?: (entry: UncheckablePath) => void,
  filter?: MarkdownWalkFilter): Generator<void> {
  const collected: UncheckablePath[] | null = onUnreadable ? null : [];
  const report = (entry: UncheckablePath) => {
    if (filter?.shouldIgnoreUnreadable?.(entry)) return;
    if (onUnreadable) onUnreadable(entry);
    else collected!.push(entry);
  };
  const includeHidden = filter?.includeHidden && filter.includeHidden.length > 0 ? [...filter.includeHidden] : undefined;
  const resolvedMetafilePage = metafilePage ?? metafilePagePredicate(metafilePages, strictDiskMetafileHeads(dir, report), filter?.rootRelative);
  yield* markdownWalkDir(dir, d, emit, metafilePages, resolvedMetafilePage, report, filter?.rootRelative, includeHidden);
  if (collected && collected.length > 0) {
    throw new UnreadableMarkdownTreeError(dir, collected);
  }
}

/**
 * A source tree as the sync hooks read it: readable regular `walkMarkdownFiles`
 * entries with their slugs, `buildSlugPathIndex` of those readable on-disk files,
 * and optional `preservedTargets` (`slug -> pages.type`) for live DB pages kept
 * off disk by Git `skip-worktree` or held symlinks (#13032).
 */
export interface MarkdownTree {
  files: Array<{ path: string; relPath: string; slug: string }>;
  slugToPath: Map<string, string>;
  preservedTargets?: Map<string, string>;
}

/**
 * True iff `relPath` under `root` is a regular file with no symlinked ancestor
 * directories. Used by `resolveSlugRelPath`'s legacy fallback so off-disk sparse
 * files and held symlinks are never read or followed.
 */
export function isRegularNoSymlinkPath(root: string, relPath: string): boolean {
  if (!relPath || isAbsolute(relPath) || relativeEscapesRoot(relPath) || relPath.includes('/../') || relPath.endsWith('/..')) {
    return false;
  }
  const ancestors: string[] = [];
  let cur = dirname(relPath);
  while (cur && cur !== '.' && cur !== '/' && cur !== dirname(cur)) {
    ancestors.push(cur);
    cur = dirname(cur);
  }
  for (let i = ancestors.length - 1; i >= 0; i--) {
    try {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- non-escaping ancestor prefix verified above; lstat never follows symlinks
      if (!lstatSync(join(root, ancestors[i]!)).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  try {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- non-escaping relPath verified above; lstat never follows symlinks
    return lstatSync(join(root, relPath)).isFile();
  } catch {
    return false;
  }
}

/** Full link-resolution target slug universe: on-disk regular files plus preserved off-disk/held live DB pages. */
export function linkTargetSlugs(tree: MarkdownTree): Set<string> {
  const slugs = new Set(tree.slugToPath.keys());
  if (tree.preservedTargets) for (const slug of tree.preservedTargets.keys()) slugs.add(slug);
  return slugs;
}

/** Seed a mutable page-type map with non-empty DB types from `preservedTargets`. */
export function seedPageTypes(extraTypes?: ReadonlyMap<string, string>): Map<string, string> {
  const types = new Map<string, string>();
  if (extraTypes) for (const [slug, dbType] of extraTypes) if (dbType) types.set(slug, dbType);
  return types;
}

export interface PreservedLinkTargetsOpts {
  sourceId?: string;
  gitRoot?: string | null;
  /** Join root for DB `source_path` rows (defaults to `dir`; differs under `--source-root` scoped syncs). */
  rowRoot?: string;
}

/**
 * #13032: load live file-backed DB pages for `sourceId` that are absent from
 * `walkedSlugs` because their source file is committed off-disk via Git
 * `skip-worktree` (sparse checkout), a leaf symlink or inside a symlinked
 * ancestor directory, a non-regular file, or unreadable.
 *
 * Returns `Map<slug, dbPageType>` without adding those paths to readable
 * `slugToPath`. Fails closed with `UnreadableMarkdownTreeError` when inside
 * a Git checkout and Git cannot list index flags.
 */
async function loadPreservedLinkTargets(
  engine: Pick<BrainEngine, 'executeRaw'>,
  dir: string,
  rows: readonly FilePage[],
  walkedSlugs: ReadonlySet<string>,
  opts: PreservedLinkTargetsOpts = {},
): Promise<Map<string, string>> {
  const sourceId = opts.sourceId ?? DEFAULT_SOURCE_ID;
  const missing = rows.filter(row => !walkedSlugs.has(row.slug));
  if (missing.length === 0) return new Map();
  const resolveRoot = opts.rowRoot ?? dir;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- resolveRoot is the configured sync/extract root directory (opts.rowRoot ?? dir), normalized to an absolute path so resolveSourceLocalFilePath and relativeEscapesRoot enforce containment under it
  const absResolveRoot = resolve(resolveRoot);
  const gitScope = sourceGitScope(absResolveRoot);
  let gitRoot: string | null;
  if (opts.gitRoot !== undefined) {
    gitRoot = opts.gitRoot;
  } else {
    try { gitRoot = discoverGitRoot(resolveRoot); } catch { gitRoot = null; }
  }
  const expectGit = opts.gitRoot !== undefined ? Boolean(opts.gitRoot) : gitScope !== null;
  const skipWorktree = gitRoot ? listSkipWorktreePaths(resolveRoot) : null;
  if (expectGit && (!gitRoot || skipWorktree === null)) {
    throw new UnreadableMarkdownTreeError(resolveRoot, [{
      path: '.',
      code: 'GIT_INDEX_UNREADABLE',
      message: 'Git could not list index flags (skip-worktree) to verify off-disk pages',
      isDir: true,
    }]);
  }
  let heldOrigins = new Set<string>();
  try {
    const listed = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
    heldOrigins = new Set((listed[0]?.holds ?? []).flatMap(record => record.meta.rename_from ? [record.meta.rename_from.sourcePath] : []));
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (!isMissingSchemaObject(err, 'table', ['op_checkpoints', 'sources'])) throw err;
  }
  const preserved = new Map<string, string>();
  for (const row of missing) {
    if (heldOrigins.has(row.source_path)) {
      preserved.set(row.slug, row.type?.trim() ?? '');
      continue;
    }
    const resolvedAbs = resolveSourceLocalFilePath(absResolveRoot, row.source_path, row.slug, undefined, gitScope);
    if (!resolvedAbs) continue;
    const rel = relative(absResolveRoot, resolvedAbs);
    if (!rel || isAbsolute(rel) || relativeEscapesRoot(rel)) continue;
    if (heldOrigins.has(rel) || classifyPreservedSourcePath(resolveRoot, rel, { gitRoot: gitRoot ?? resolveRoot, skipWorktree })) {
      preserved.set(row.slug, row.type?.trim() ?? '');
    }
  }
  return preserved;
}

/** Attach `preservedTargets` to `tree` once (no-op if already computed on this tree). */
export async function withPreservedLinkTargets(
  engine: Pick<BrainEngine, 'executeRaw'>,
  dir: string,
  tree: MarkdownTree,
  opts: PreservedLinkTargetsOpts = {},
): Promise<MarkdownTree> {
  if (tree.preservedTargets !== undefined) return tree;
  const rows = await loadFilePages(engine, opts.sourceId), named = await nameFilesByPage(engine, dir, tree, rows, opts);
  const preservedTargets = await loadPreservedLinkTargets(engine, dir, rows, new Set(named.slugToPath.keys()), opts);
  return { ...named, preservedTargets };
}

interface FilePage { slug: string; source_path: string; type: string | null }

/** The source's live pages that have a file. */
async function loadFilePages(engine: Partial<Pick<BrainEngine, 'executeRaw'>>, sourceId: string = DEFAULT_SOURCE_ID): Promise<FilePage[]> {
  if (typeof engine.executeRaw !== 'function') return [];
  try {
    return await engine.executeRaw<FilePage>(
      `SELECT slug, source_path, type FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND NULLIF(btrim(source_path), '') IS NOT NULL`,
      [sourceId],
    );
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', 'pages')) return [];
    throw err;
  }
}

/** Whether the source's `source_path` values start at `dir`. A source inside a Git checkout records them from the Git root, unless it is pinned `source-root`. */
async function recordsPathsFrom(engine: Partial<Pick<BrainEngine, 'executeRaw' | 'getConfig'>>, dir: string, opts: PreservedLinkTargetsOpts): Promise<boolean> {
  if (opts.rowRoot !== undefined) return relative(opts.rowRoot, dir) === '';
  if (!sourceGitScope(dir)?.length) return true;
  const sourceId = opts.sourceId ?? DEFAULT_SOURCE_ID;
  const mode = await readSlugRootMode(engine as BrainEngine, sourceId) ?? (sourceId === DEFAULT_SOURCE_ID ? await readSlugRootMode(engine as BrainEngine, undefined) : null);
  return mode === 'source-root';
}

/**
 * #12517: a page can keep a slug its file's path does not give (`notes/café`, `notes/a--b`), through the `slug:` line import
 * reads. Named by its path, such a file is a page that does not exist, and extraction dropped the links to and from the page
 * and its timeline. So it gets its page's slug here, unless two pages share the file, another file already has that slug, or
 * the source records its paths from another folder than `dir`.
 */
async function nameFilesByPage(engine: Partial<Pick<BrainEngine, 'executeRaw' | 'getConfig'>>, dir: string, tree: MarkdownTree,
  rows: readonly FilePage[], opts: PreservedLinkTargetsOpts = {}): Promise<MarkdownTree> {
  const key = (path: string) => path.split(sep).join('/').normalize('NFC');
  const owners = new Map<string, string | null>();
  for (const row of rows) {
    const path = key(row.source_path);
    owners.set(path, owners.has(path) ? null : row.slug);
  }
  let renamed = false;
  const files = tree.files.map(file => {
    const slug = owners.get(key(file.relPath));
    if (!slug || slug === file.slug || tree.slugToPath.has(slug)) return file;
    renamed = true;
    return { ...file, slug };
  });
  if (!renamed || !await recordsPathsFrom(engine, dir, opts)) return tree;
  const slugToPath = new Map<string, string>();
  for (const file of files) indexSlugPath(slugToPath, file.slug, file.relPath);
  return { ...tree, files, slugToPath };
}

/**
 * GBRA-133 2b.1/2b.3: `walkMarkdownFiles` plus `buildSlugPathIndex` for a sync, the same entries in the same order,
 * yielding to the event loop after each directory, so a resident's commit-triggered sync never holds its event loop
 * for the whole walk (about 0.75 s at 100k files). The sync hooks share one tree per run.
 */
export async function indexMarkdownTree(
  dir: string,
  metafilePages: MetafilePagesMode = DEFAULT_METAFILE_PAGES_MODE,
  filter?: MarkdownWalkFilter,
): Promise<MarkdownTree> {
  const tree: MarkdownTree = { files: [], slugToPath: new Map() };
  const emit = (file: { path: string; relPath: string }) => {
    const slug = pathToSlug(file.relPath);
    tree.files.push({ ...file, slug });
    indexSlugPath(tree.slugToPath, slug, file.relPath);
  };
  for (const _ of markdownWalk(dir, dir, emit, metafilePages, undefined, undefined, filter)) await new Promise<void>(resolve => setImmediate(resolve));
  return tree;
}

/** Walk `dir` honoring persisted `sync.exclude` / `sync.include_hidden` and `sync.metafile_pages`. */
export async function walkEngineMarkdownFiles(
  engine: Pick<BrainEngine, 'getConfig'>,
  dir: string,
): Promise<{ path: string; relPath: string }[]> {
  const [metafilePages, filter] = await Promise.all([readMetafilePagesMode(engine), buildConfigMarkdownWalkFilter(engine)]);
  const files: { path: string; relPath: string }[] = [];
  for (const _ of markdownWalk(dir, dir, file => files.push(file), metafilePages, undefined, undefined, filter)) { /* one directory done */ }
  return files;
}

/** Index `dir` honoring persisted `sync.exclude` / `sync.include_hidden`, `sync.metafile_pages`, and (for link extraction) preserved off-disk/held live DB targets. */
export async function indexEngineMarkdownTree(
  engine: Pick<BrainEngine, 'getConfig'> & Partial<Pick<BrainEngine, 'executeRaw'>>,
  dir: string,
  opts?: PreservedLinkTargetsOpts & { includePreserved?: boolean },
): Promise<MarkdownTree> {
  const [metafilePages, filter] = await Promise.all([readMetafilePagesMode(engine), buildConfigMarkdownWalkFilter(engine)]);
  const tree = await indexMarkdownTree(dir, metafilePages, filter);
  if (opts?.includePreserved !== false && opts?.sourceId !== undefined && typeof engine.executeRaw === 'function') {
    return withPreservedLinkTargets(engine as Pick<BrainEngine, 'executeRaw'>, dir, tree, opts);
  }
  return nameFilesByPage(engine, dir, tree, await loadFilePages(engine, opts?.sourceId), opts);
}

export function indexSlugPath(index: Map<string, string>, slug: string, relPath: string): void {
  if (!index.has(slug) || relPath === `${slug}.md`) index.set(slug, relPath);
}

/** What link extraction reads a page type through: a whole-tree map (full `gbrain extract`) or the sync hook's endpoint lookup. */
export type PageTypeLookup = Pick<ReadonlyMap<string, string>, 'get'>;

/**
 * GBRA-133 2b.1: the sync hook's page types, parsed from the files of the link endpoints its pages actually look up
 * instead of from every file in the tree (`loadFsPageTypes`, which full `gbrain extract` keeps). `pass` runs the
 * extraction against the lookup; a walked slug it asks for and has no type yet is recorded, its file parsed, and the
 * pass repeated until one asks for nothing new (an answer can make extraction ask for more, e.g. a person target
 * prompts the attendance candidates). Each answer is what `loadFsPageTypes` gives that slug: the parse under the
 * active pack, `unknown` when the file cannot be read, and the last walked file on a slug collision. So the links
 * match the whole-tree parse, held and never-imported targets included, and a pack page-type change applies at once.
 */
export async function withEndpointPageTypes<T>(repoPath: string, tree: MarkdownTree, pack: LinkExtractionPack | null,
  pass: (pageTypes: PageTypeLookup) => Promise<T>): Promise<T> {
  const { files, slugToPath, preservedTargets } = tree;
  const lastWalked = slugToPath.size === files.length ? null : new Map(files.map(file => [file.slug, file.relPath]));
  const activePack = pack?.page_types ? { page_types: pack.page_types } : undefined;
  const types = new Map<string, string>();
  if (preservedTargets) {
    for (const [slug, dbType] of preservedTargets) {
      if (!slugToPath.has(slug) && dbType) types.set(slug, dbType);
    }
  }
  for (;;) {
    const missing = new Set<string>();
    const result = await pass({ get: (slug) => {
      const type = types.get(slug);
      if (type === undefined && slugToPath.has(slug)) missing.add(slug);
      return type;
    } });
    if (!missing.size) return result;
    for (const slug of missing) {
      const relPath = lastWalked?.get(slug) ?? slugToPath.get(slug)!;
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath is an entry of the walkMarkdownFiles(repoPath) walk the caller indexed, never caller input
      try { types.set(slug, parseMarkdown(readFileSync(join(repoPath, relPath), 'utf-8'), relPath, { activePack }).type); }
      catch { types.set(slug, 'unknown'); }
    }
  }
}

/**
 * #13503: the source an extraction without --dir works on, and the folder of that same source. The two used to be looked up
 * apart, so the files of one source could replace the links of another. `sync.repo_path` is the folder of `default` only, and
 * not even that when it lies in another source's folder. A managed brain reads the pages of `all` and `timeline` from the
 * database, so a source named there needs no folder.
 */
export async function extractRoot(engine: BrainEngine, opts: { sourceId?: string; mode: string; dryRun: boolean }): Promise<{ dir: string; sourceId: string } | { refusal: string }> {
  let sourceId: string;
  try { sourceId = await resolveSourceId(engine, opts.sourceId); }
  catch (error) { if (error instanceof SourceTargetError) return { refusal: error.message }; throw error; }
  if (sourceId === ALL_SOURCES) return { refusal: `gbrain extract ${opts.mode} reads the folder of one source. Name it with --source-id <id>, or read the synced pages of every source with --source db.` };
  const own = (await engine.readSourceRow(sourceId))?.local_path?.trim();
  const legacy = own || sourceId !== 'default' ? undefined : (await engine.getConfig('sync.repo_path'))?.trim();
  const dir = msysToNativePath(own || legacy || '');
  const owner = legacy ? await otherSourceOwning(engine, sourceId, dir, false) : null;
  if (dir && isHostAbsolutePath(dir) && !owner) return { dir, sourceId };
  if (!dir && opts.sourceId !== undefined && opts.mode !== 'links' && !opts.dryRun && await managedPersistenceEnabled(engine)) return { dir: '.', sourceId };
  const why = owner ? `Source "${sourceId}" has no folder of its own: sync.repo_path is in the folder of source "${owner}".`
    : dir ? `The folder saved for source "${sourceId}" (${dir}) isn't an absolute path, so it could be any folder.`
    : `No brain directory configured: source "${sourceId}" has no folder.`;
  return { refusal: `${why} Read its synced pages with gbrain extract ${opts.mode} --source db --source-id ${sourceId}, or pass --dir <path>.` };
}
