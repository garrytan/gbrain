import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { openSegmentedBody, readBodyRange, type SegmentedBody } from '../page-body/read-range.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import type { Page } from '../types.ts';
import { dbOnlyVerdict, hasUnresolvedDbOnlyDeclaration, isDeclaredDbOnlySlug, loadStorageConfig, type StorageConfig } from '../storage-config.ts';
import { readSlugRootMode, type SlugRootMode } from '../sync-anchor.ts';
import { gitRelativePath } from '../sync-git.ts';
import { resolveSlugForPath, slugifyPath } from '../sync.ts';

export type DbOnlyVerdict = boolean | 'unknown';

export interface ClassicDbOnlyScope {
  readonly gitContextRoot: string;
  readonly syncScopeRoot: string;
  readonly slugRootMode: SlugRootMode;
  inheritedLabelsByPath?: ReadonlyMap<string, Record<string, unknown>>;
  vacatedOrigins?: ReadonlySet<string>;
}

export interface ClassicDbOnlyVerdictOpts {
  readonly recordedPath?: string | null;
}

type Loaded = { version: string; config: StorageConfig | null } | { version: string; cause: unknown };
// One parse per gbrain.yml version per source root: bulk scans and migrations
// ask once per page, and a rejected file is logged once rather than per page.
const loaded = new Map<string, Loaded>();

function load(root: string): StorageConfig | null {
  const path = join(root, 'gbrain.yml');
  let version: string;
  let statError: unknown;
  try {
    const stat = statSync(path);
    // On 1s-granularity filesystems a same-size rewrite within one second keeps this key.
    version = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      let danglingLink = false;
      try { lstatSync(path); danglingLink = true; } catch { /* absent */ }
      if (!danglingLink) { loaded.delete(root); return null; }
    }
    version = 'unreadable'; statError = error;
  }
  let entry = loaded.get(root);
  if (entry?.version !== version) {
    try {
      if (statError) throw statError;
      const config = loadStorageConfig(root);
      if (hasUnresolvedDbOnlyDeclaration(root, config)) throw new Error('storage.db_only is declared but no directory resolved from it');
      entry = { version, config };
    } catch (cause) {
      console.warn(`[persistence] Rejected ${path}: ${cause instanceof Error ? cause.message : String(cause)}`);
      entry = { version, cause };
    }
    loaded.set(root, entry);
  }
  // A fresh error per throw: callers may annotate the instance they receive.
  if ('cause' in entry) throw Object.assign(new OperationError('storage_error', 'The source storage configuration in gbrain.yml is invalid.',
    'Run `gbrain storage status` for the exact problem, then fix gbrain.yml at the source root before writing to this source.'), { cause: entry.cause });
  return entry.config;
}

/**
 * #8007: whether a page slug is database-only at this source root, or `unknown` when gbrain.yml cannot be read, its tiers
 * overlap, it declares db_only in syntax resolving nothing, or a deprecated `supabase_only` list was ignored next to canonical keys. A caller deciding whether a missing file deletes its page
 * holds the page on `unknown` instead of guessing.
 */
export function sourceDbOnlyVerdict(
  root: string,
  slug: string,
  expandDir?: (dir: string) => readonly string[],
): boolean | 'unknown' {
  try {
    const config = load(root);
    if (!config || !expandDir) return dbOnlyVerdict(slug, config);
    return dbOnlyVerdict(slug, {
      ...config,
      db_only: config.db_only.flatMap(expandDir),
      ...(config.ignored_db_only ? { ignored_db_only: config.ignored_db_only.flatMap(expandDir) } : {}),
    });
  } catch {
    return 'unknown';
  }
}

/**
 * #13034: evaluate `localSlug` (relative to a monorepo subfolder scope) against
 * `root/gbrain.yml` declarations rooted at one of `prefixes`. Matches scope
 * prefixes by exact NFC-lowercased folder spelling so `Notes Archive/meetings/`
 * never leaks to sibling `notes-archive`, while optionally expanding each
 * subfolder suffix below the scope (e.g. `Meeting Notes/` -> `meeting-notes/`).
 */
export function sourceDbOnlyVerdictInScope(
  root: string,
  localSlug: string,
  prefixes: readonly string[],
  options: {
    readonly allowExactScope: boolean;
    readonly allowAncestorScope?: boolean;
    readonly expandSubDir?: (dir: string) => readonly string[];
  },
): boolean | 'unknown' {
  const scopePrefixes = [...new Set(prefixes.filter(Boolean).map(p => `${p.normalize('NFC').replace(/^(?:\.\/|\/)+/, '').toLowerCase()}/`) )];
  if (scopePrefixes.length === 0) return false;
  const expand = options.expandSubDir ?? ((dir: string) => [dir]);
  const matchDirs = (dirs: readonly string[]): { exact: boolean; subDirs: string[] } => {
    let exact = false;
    const subDirs: string[] = [];
    for (const dir of dirs) {
      const cleaned = dir.normalize('NFC').replace(/^(?:\.\/|\/)+/, '');
      const lower = cleaned.toLowerCase();
      for (const sp of scopePrefixes) {
        if (lower === sp) {
          if (options.allowExactScope) exact = true;
          break;
        }
        if (options.allowAncestorScope && lower.length > 0 && sp.startsWith(lower)) {
          exact = true;
          break;
        }
        if (lower.startsWith(sp)) {
          const sub = lower.slice(sp.length);
          if (sub) subDirs.push(...expand(sub));
          break;
        }
      }
    }
    return { exact, subDirs };
  };
  try {
    const config = load(root);
    if (!config) return false;
    const db = matchDirs(config.db_only);
    if (db.exact && localSlug.length > 0) return true;
    const ignored = config.ignored_db_only ? matchDirs(config.ignored_db_only) : null;
    const subVerdict = dbOnlyVerdict(localSlug, {
      ...config,
      db_only: db.subDirs,
      ...(ignored ? { ignored_db_only: ignored.subDirs } : {}),
    });
    if (subVerdict === true) return true;
    if (ignored?.exact && localSlug.length > 0) return 'unknown';
    return subVerdict;
  } catch {
    return 'unknown';
  }
}

/** #7423: the declared `storage.db_only` dir this page slug falls under at this source root, or null; an invalid gbrain.yml refuses (`storage_error`). */
export function sourceDbOnlyDir(root: string, slug: string): string | null {
  const config = load(root);
  return config?.db_only.find(dir => isDeclaredDbOnlySlug(slug, { ...config, db_only: [dir] })) ?? null;
}

/**
 * Whether a page slug falls under a `storage.db_only` dir declared in the
 * gbrain.yml at this source root. A gbrain.yml that cannot be read, whose
 * tiers overlap, or that declares db_only in syntax resolving nothing is
 * logged once per version; `refuse` then throws `storage_error`, while
 * `not_db_only` answers false so the caller keeps its non-db_only behavior.
 */
export function isSourceDbOnlySlug(root: string, slug: string, onInvalid: 'refuse' | 'not_db_only'): boolean {
  try {
    return isDeclaredDbOnlySlug(slug, load(root));
  } catch (error) {
    if (onInvalid === 'refuse') throw error;
    return false;
  }
}

function mergeDbOnlyVerdict(a: DbOnlyVerdict, b: DbOnlyVerdict): DbOnlyVerdict {
  if (a === true || b === true) return true;
  if (a === 'unknown' || b === 'unknown') return 'unknown';
  return false;
}

function mayHaveGbrainYml(root: string): boolean {
  try {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- root is the verified realpath'd sync/git root and 'gbrain.yml' is a constant filename
    lstatSync(join(root, 'gbrain.yml'));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** True when any candidate `gbrain.yml` exists (including dangling symlinks or non-ENOENT). */
export function hasClassicDbOnlyConfig(scope: ClassicDbOnlyScope): boolean {
  if (mayHaveGbrainYml(scope.syncScopeRoot)) return true;
  return scope.syncScopeRoot !== scope.gitContextRoot && mayHaveGbrainYml(scope.gitContextRoot);
}

function stripLeadingSlash(value: string): string {
  return value.replace(/^(?:\.\/|\/)+/, '');
}

function expandNfcDir(dir: string): string[] {
  const nfc = stripLeadingSlash(dir).normalize('NFC');
  return nfc ? [nfc] : [];
}

function expandSlugDir(dir: string): string[] {
  const nfc = stripLeadingSlash(dir).normalize('NFC');
  const slugDir = slugifyPath(nfc);
  if (nfc && slugDir) return [...new Set([nfc, `${slugDir}/`])];
  return nfc ? [nfc] : slugDir ? [`${slugDir}/`] : [];
}

function normalizeRecordedPath(recordedPath?: string | null): string | null {
  const cleaned = recordedPath ? stripLeadingSlash(recordedPath.trim().replace(/\\/g, '/')) : '';
  return cleaned || null;
}

function isNonOverrideRecordedPath(slug: string, rawPath: string): boolean {
  return slug === resolveSlugForPath(rawPath) || !rawPath.toLowerCase().endsWith('.md');
}

function evalAtRoot(root: string, slug: string, rawPath: string | null): DbOnlyVerdict {
  const normSlug = slug.normalize('NFC').toLowerCase();
  if (!rawPath) return sourceDbOnlyVerdict(root, normSlug, expandSlugDir);
  const normPath = rawPath.normalize('NFC').toLowerCase();
  const pathVerdict = sourceDbOnlyVerdict(root, normPath, expandNfcDir);
  if (isNonOverrideRecordedPath(slug, rawPath)) {
    return mergeDbOnlyVerdict(pathVerdict, sourceDbOnlyVerdict(root, normSlug, expandNfcDir));
  }
  return mergeDbOnlyVerdict(pathVerdict, sourceDbOnlyVerdict(root, normSlug, expandSlugDir));
}

function stripPrefix(value: string, prefixes: readonly string[]): string | null {
  for (const p of prefixes) {
    if (p && value.startsWith(`${p}/`)) return value.slice(p.length + 1);
  }
  return null;
}

function evalScopedRoot(
  root: string,
  localSlug: string | null,
  localPath: string | null,
  isNonOverride: boolean,
  prefixes: readonly string[],
  allowExactScope: boolean,
  allowAncestorScope: boolean,
): DbOnlyVerdict {
  let verdict: DbOnlyVerdict = false;
  if (localPath) {
    verdict = mergeDbOnlyVerdict(
      verdict,
      sourceDbOnlyVerdictInScope(root, localPath, prefixes, {
        allowExactScope,
        allowAncestorScope,
        expandSubDir: expandNfcDir,
      }),
    );
  }
  if (localSlug !== null) {
    verdict = mergeDbOnlyVerdict(
      verdict,
      sourceDbOnlyVerdictInScope(root, localSlug, prefixes, {
        allowExactScope,
        allowAncestorScope,
        expandSubDir: isNonOverride ? expandNfcDir : expandSlugDir,
      }),
    );
  } else if (!localPath) {
    verdict = mergeDbOnlyVerdict(
      verdict,
      sourceDbOnlyVerdictInScope(root, '', prefixes, { allowExactScope: false, allowAncestorScope: false }),
    );
  }
  return verdict;
}

/**
 * Evaluate whether `slug` (and optional `recordedPath`) is protected by
 * `storage.db_only` (`true`), must be held fail-closed because `gbrain.yml` is
 * invalid/ambiguous (`'unknown'`), or may be deleted/overwritten normally (`false`).
 */
export function classicDbOnlyVerdict(
  scope: ClassicDbOnlyScope,
  slug: string,
  opts?: ClassicDbOnlyVerdictOpts,
): DbOnlyVerdict {
  const rawPath = normalizeRecordedPath(opts?.recordedPath);
  const rel = gitRelativePath(scope.gitContextRoot, scope.syncScopeRoot);
  if (!rel) return evalAtRoot(scope.syncScopeRoot, slug, rawPath);

  const rawRel = rel.toLowerCase();
  const rawRelNfc = stripLeadingSlash(rel).normalize('NFC').toLowerCase();
  const probe = resolveSlugForPath(`${rel}/x.md`);
  const slugifiedRel = probe.endsWith('/x') ? probe.slice(0, -'/x'.length) : '';
  const normSlug = slug.normalize('NFC').toLowerCase();
  const normPath = rawPath ? rawPath.normalize('NFC').toLowerCase() : null;
  const nonOverride = rawPath !== null && isNonOverrideRecordedPath(slug, rawPath);

  const localSlug = scope.slugRootMode === 'git-root'
    ? stripPrefix(normSlug, [slugifiedRel, rawRelNfc, rawRel])
    : normSlug;
  const localPath = scope.slugRootMode === 'git-root'
    ? (normPath ? stripPrefix(normPath, [rawRelNfc, rawRel]) : null)
    : normPath;

  let verdict = evalAtRoot(
    scope.syncScopeRoot,
    localSlug ?? slug,
    localPath ?? (scope.slugRootMode === 'source-root' ? rawPath : null),
  );
  if (scope.slugRootMode === 'git-root' && (localSlug !== null || localPath !== null)) {
    verdict = mergeDbOnlyVerdict(
      verdict,
      evalScopedRoot(
        scope.syncScopeRoot,
        localSlug,
        localPath,
        nonOverride,
        [rawRelNfc, ...(slugifiedRel ? [slugifiedRel] : [])],
        false,
        false,
      ),
    );
  }

  let repoVerdict = scope.slugRootMode === 'git-root' && localSlug === null && localPath === null
    ? evalAtRoot(scope.gitContextRoot, slug, rawPath)
    : evalScopedRoot(scope.gitContextRoot, localSlug, localPath, nonOverride, [rawRelNfc], true, true);
  if (scope.slugRootMode === 'git-root' && localSlug === null && localPath !== null) {
    // A genuinely overridden git-root slug (e.g. slug=private/a stored under notes/inbox/a.md)
    // lives outside the subpath prefix even when its recorded path is inside it.
    repoVerdict = mergeDbOnlyVerdict(repoVerdict, evalAtRoot(scope.gitContextRoot, slug, null));
  }
  return mergeDbOnlyVerdict(verdict, repoVerdict);
}

function findGitRootDir(startDir: string): string {
  let cursor = startDir;
  while (true) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- startDir is already resolved and '.git' is a constant probe
    if (existsSync(join(cursor, '.git'))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return startDir;
    cursor = parent;
  }
}

function realpathOrResolved(dir: string): string {
  try {
    return realpathSync(dir);
  } catch { // silent-read-ok: missing or unresolvable root falls back to normalized path
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- dir is a trusted local source root normalized for scope comparison
    return resolve(dir);
  }
}

/**
 * Resolve the authoritative `ClassicDbOnlyScope` for a source. Honors an
 * explicit verified sync scope first, else the source's configured checkout
 * root (keeping destination-root authority for standalone imports from external
 * or nested directories, #11182/#13034), falling back to `fallbackRoot` only
 * when no configured root exists.
 */
export async function resolveSourceDbOnlyScope(
  engine: Pick<BrainEngine, 'getSource' | 'getConfig'>,
  sourceId: string,
  fallbackRoot?: string,
  overrideScope?: ClassicDbOnlyScope,
): Promise<ClassicDbOnlyScope | null> {
  if (overrideScope) return overrideScope;
  const source = typeof engine.getSource === 'function' ? await engine.getSource(sourceId) : null;
  let configuredRoot = source?.local_path || null;
  if (!configuredRoot && sourceId === 'default' && typeof engine.getConfig === 'function') {
    configuredRoot = (await engine.getConfig('sync.repo_path')) || null;
  }
  const scopeRoot = configuredRoot || fallbackRoot || null;
  if (!scopeRoot || !existsSync(scopeRoot)) return null;
  const syncScopeRoot = realpathOrResolved(scopeRoot);
  const gitContextRoot = realpathOrResolved(findGitRootDir(syncScopeRoot));
  let slugRootMode: SlugRootMode = syncScopeRoot === gitContextRoot ? 'git-root' : 'source-root';
  if (syncScopeRoot !== gitContextRoot && typeof engine.getConfig === 'function') {
    const pinned = await readSlugRootMode(engine as BrainEngine, sourceId)
      ?? (sourceId === 'default' ? await readSlugRootMode(engine as BrainEngine, undefined) : null);
    if (pinned) slugRootMode = pinned;
  }
  return { gitContextRoot, syncScopeRoot, slugRootMode };
}

/**
 * #11182 / #13034: whether a file import targets a declared (or fail-closed
 * invalid-config) `storage.db_only` page. Fails closed on `'unknown'` so a
 * tracked edit omitting visibility or DB-managed fences never widens a private
 * page while `gbrain.yml` is broken.
 */
export async function isImportDbOnlySlug(
  engine: Pick<BrainEngine, 'getSource' | 'getConfig'>,
  sourceId: string,
  slug: string,
  sourceRoot?: string,
  sourcePath?: string,
  dbOnlyScope?: ClassicDbOnlyScope,
): Promise<boolean> {
  const scope = await resolveSourceDbOnlyScope(engine, sourceId, sourceRoot, dbOnlyScope);
  if (!scope || !hasClassicDbOnlyConfig(scope)) return false;
  return classicDbOnlyVerdict(scope, slug, { recordedPath: sourcePath }) !== false;
}

export interface ClassicDbOnlyImportOpts {
  readonly scope?: ClassicDbOnlyScope;
  readonly sourceRoot?: string;
}

const CLASSIC_DB_ONLY_IMPORT_OPTS = Symbol('gbrain.classicDbOnlyImportOpts');

/**
 * Internal carrier threading classic sync's verified `ClassicDbOnlyScope` (and
 * `sourceRoot` for code imports) across `importFile` / `importFromFile` /
 * `importFromContent` / `importCodeFile` via a non-enumerable symbol without
 * altering public package export signatures (same pattern as `tagImportOriginUri`).
 */
export function tagClassicDbOnlyImportOpts<T extends object>(
  opts: T,
  ctx: ClassicDbOnlyImportOpts | undefined,
): T {
  if (ctx?.scope || ctx?.sourceRoot) {
    Object.defineProperty(opts, CLASSIC_DB_ONLY_IMPORT_OPTS, { value: ctx, enumerable: false, configurable: true });
  }
  return opts;
}

export function getClassicDbOnlyImportOpts(opts: object | undefined): ClassicDbOnlyImportOpts | undefined {
  return opts ? (opts as Record<symbol, ClassicDbOnlyImportOpts | undefined>)[CLASSIC_DB_ONLY_IMPORT_OPTS] : undefined;
}

function decodeUtf8BytePrefix(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

async function readSegmentedRegionPrefix(
  engine: BrainEngine,
  body: SegmentedBody,
  region: 'truth' | 'timeline',
  start: number,
  maxBytes: number,
): Promise<string> {
  if (maxBytes <= 0) return '';
  const parts: Buffer[] = [];
  let got = 0;
  for await (const piece of readBodyRange(engine, {
    pageId: body.pageId,
    space: 'stored',
    start,
    end: start + maxBytes + 4,
    audience: 'trusted',
    region,
    body,
  })) {
    parts.push(piece.bytes);
    got += piece.bytes.length;
    if (got >= maxBytes + 4) break;
  }
  return decodeUtf8BytePrefix(Buffer.concat(parts), maxBytes);
}

/**
 * Read up to `maxBytes` UTF-8 bytes of a stored page's body (compiled truth
 * plus timeline) without touching throwing getters on segmented pages.
 */
export async function readBoundedPageBody(
  engine: BrainEngine,
  page: Pick<Page, 'id' | 'body_storage'>,
  maxBytes: number,
): Promise<string> {
  if (isSegmentedPage(page)) {
    const body = await openSegmentedBody(engine, { pageId: Number(page.id) });
    const truth = await readSegmentedRegionPrefix(engine, body, 'truth', 0, maxBytes);
    const truthBytes = Buffer.byteLength(truth, 'utf8');
    const remaining = maxBytes - truthBytes - (truth ? 1 : 0);
    const tl = remaining > 0
      ? await readSegmentedRegionPrefix(engine, body, 'timeline', body.truthBytes, remaining)
      : '';
    const joined = truth && tl ? `${truth}\n${tl}` : (truth || tl);
    return decodeUtf8BytePrefix(Buffer.from(joined, 'utf8'), maxBytes);
  }
  const { combined } = await inlineRegions(engine, Number(page.id), maxBytes);
  return decodeUtf8BytePrefix(Buffer.from(combined, 'utf8'), maxBytes);
}
