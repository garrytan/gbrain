/**
 * The markdown tree as extraction reads it (GBRA-133 2b.1): the descent-pruned walk behind `walkMarkdownFiles`, the
 * yielding tree index the sync hooks share per run, and the endpoint page-type lookup they extract links through.
 * Full `gbrain extract` keeps its whole-tree page-type parse in extract.ts.
 */
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from 'fs';
import { join, relative, sep } from 'path';
import { parseMarkdown } from '../core/markdown.ts';
import type { LinkExtractionPack } from '../core/link-extraction.ts';
import { pathToSlug, pruneDir, isRetiredAtomPath, isSyncable, sanitizePathForDisplay, DEFAULT_METAFILE_PAGES_MODE, METAFILE_HEAD_BYTES, type MetafilePagesMode } from '../core/sync.ts';
import { metafilePagePredicate, type MetafileHeadReader } from '../core/sync-metafile-pages.ts';
import { errnoCodeOf, errorMessageOf, isConfirmedMissingError, type UncheckablePath } from './sync/uncheckable.ts';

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
}

/**
 * Fail-closed metafile head reader for `markdownWalk`: behaves like `diskMetafileHeads`
 * on readable files and mid-walk removals (ENOENT/ENOTDIR), and reports permission/IO
 * read errors on nested metafiles (e.g. chmod 000 `companies/index.md`) to `onUnreadable`
 * so typed metafile pages are never silently dropped from `allSlugs`.
 */
function strictDiskMetafileHeads(root: string, onUnreadable: (entry: UncheckablePath) => void): MetafileHeadReader {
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
      if (isRetiredAtomPath(relative(dir, full).split(sep).join('/'))) continue;
      yield* markdownWalkDir(dir, full, emit, metafilePages, metafilePage, onUnreadable);
    } else if (entry.endsWith('.md') && !entry.startsWith('_')) {
      const rel = relative(dir, full);
      if (!isSyncable(rel, { strategy: 'markdown', metafilePage })) continue;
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
  const resolvedMetafilePage = metafilePage ?? metafilePagePredicate(metafilePages, strictDiskMetafileHeads(dir, report));
  yield* markdownWalkDir(dir, d, emit, metafilePages, resolvedMetafilePage, report);
  if (collected && collected.length > 0) {
    throw new UnreadableMarkdownTreeError(dir, collected);
  }
}

/** A source tree as the sync hooks read it: `walkMarkdownFiles` entries with their slugs, and `buildSlugPathIndex` of them. */
export interface MarkdownTree { files: Array<{ path: string; relPath: string; slug: string }>; slugToPath: Map<string, string> }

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
  const { files, slugToPath } = tree;
  const lastWalked = slugToPath.size === files.length ? null : new Map(files.map(file => [file.slug, file.relPath]));
  const activePack = pack?.page_types ? { page_types: pack.page_types } : undefined;
  const types = new Map<string, string>();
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
