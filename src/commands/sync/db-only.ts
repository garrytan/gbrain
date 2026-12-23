/**
 * Classic (unmanaged) sync `storage.db_only` delete protection (#13034, parity
 * with managed sync's `retireDbOnlyDeletes` #7324 / #8007 / #8015).
 *
 * Aligns `gbrain.yml` lookup with `manageGitignoreAtGitRoot` (`gitignore.ts`):
 * consults `syncScopeRoot/gbrain.yml` (source-local config) and, when scoped to
 * a monorepo subdirectory, also `gitContextRoot/gbrain.yml` with exact raw
 * NFC-lowercased scope prefix matching (including ancestor repo rules) so
 * repo-root declarations (`notes/meetings/`, `Team Notes/`) match nested
 * sources without leaking across sibling subtrees.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { rethrowCapabilityRefusal } from '../../core/engine-capability-refusal.ts';
import { DELETE_BATCH_SIZE } from '../../core/engine-constants.ts';
import { parseMarkdown } from '../../core/markdown.ts';
import { readSourceFileSync } from '../../core/minions/source-filesystem.ts';
import { isPathContained } from '../../core/path-confine.ts';
import { sourceDbOnlyVerdict, sourceDbOnlyVerdictInScope } from '../../core/persistence/source-storage.ts';
import type { SlugRootMode } from '../../core/sync-anchor.ts';
import { gitRelativePath } from '../../core/sync-git.ts';
import { DEFAULT_SOURCE_ID, resolveSlugForPath, slugifyPath } from '../../core/sync.ts';

export type DbOnlyVerdict = boolean | 'unknown';

export interface ClassicDbOnlyScope {
  readonly gitContextRoot: string;
  readonly syncScopeRoot: string;
  readonly slugRootMode: SlugRootMode;
}

export interface ClassicDbOnlyVerdictOpts {
  readonly recordedPath?: string | null;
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
    // Still probe root config when neither localSlug nor localPath matched so an invalid gbrain.yml fails closed.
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
 * invalid/ambiguous (`'unknown'`), or may be deleted normally (`false`).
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

  // 1. Source-local gbrain.yml (at syncScopeRoot). In git-root mode, strip the
  // scope's leading prefix so a source-local bare rule matching the subpath name
  // only matches nested duplicates, while git-root-prefixed rules strictly deeper
  // than "<prefix>/" match via allowExactScope: false, allowAncestorScope: false.
  let verdict = evalAtRoot(scope.syncScopeRoot, localSlug ?? slug, localPath ?? (scope.slugRootMode === 'source-root' ? rawPath : null));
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

  // 2. Repo-root gbrain.yml (at gitContextRoot, aligned with manageGitignoreAtGitRoot).
  // Match declarations rooted at this source's exact directory spelling or any exact
  // ancestor directory (allowAncestorScope: true) without slugifying sibling names.
  // For git-root identities outside syncScopeRoot (entering renames or unprefixed
  // frontmatter slugs), evaluate repo-root gbrain.yml directly.
  const repoVerdict = scope.slugRootMode === 'git-root' && localSlug === null && localPath === null
    ? evalAtRoot(scope.gitContextRoot, slug, rawPath)
    : evalScopedRoot(scope.gitContextRoot, localSlug, localPath, nonOverride, [rawRelNfc], true, true);
  return mergeDbOnlyVerdict(verdict, repoVerdict);
}

export interface ClassicDbOnlyPartition<T> {
  readonly remaining: T[];
  readonly dbOnlyKept: T[];
  readonly storageInvalidKept: T[];
}

export function partitionClassicDbOnlyItems<T>(
  items: readonly T[],
  scope: ClassicDbOnlyScope,
  slugOf: (item: T) => string,
  pathOf?: (item: T) => string | null | undefined,
): ClassicDbOnlyPartition<T> {
  const remaining: T[] = [];
  const dbOnlyKept: T[] = [];
  const storageInvalidKept: T[] = [];
  if (items.length === 0 || !hasClassicDbOnlyConfig(scope)) {
    return { remaining: [...items], dbOnlyKept, storageInvalidKept };
  }
  for (const item of items) {
    const verdict = classicDbOnlyVerdict(scope, slugOf(item), { recordedPath: pathOf?.(item) });
    if (verdict === true) dbOnlyKept.push(item);
    else if (verdict === 'unknown') storageInvalidKept.push(item);
    else remaining.push(item);
  }
  return { remaining, dbOnlyKept, storageInvalidKept };
}

function formatSample(items: readonly string[]): string {
  const head = items.slice(0, 3).join(', ');
  return items.length > 3 ? `${head}, ...` : head;
}

/** Emit distinct stderr notices for declared `storage.db_only` keeps vs `#8007` invalid-config keeps. */
export function emitClassicDbOnlyNotices(dbOnlyKept: readonly string[], storageInvalidKept: readonly string[]): void {
  if (dbOnlyKept.length > 0) {
    serr(
      `\n  Kept ${dbOnlyKept.length} page(s) under a storage.db_only folder that gbrain.yml declares: ` +
      `the database copy is canonical (${formatSample(dbOnlyKept)}).`,
    );
  }
  if (storageInvalidKept.length > 0) {
    serr(
      `\n  WARNING: kept ${storageInvalidKept.length} page(s) whose file left Git or disk, not deleted: ` +
      `gbrain.yml's storage section is invalid or ambiguous about db_only (it does not load, declares db_only ` +
      `in a form that resolved no directory, or lists a deprecated supabase_only next to canonical keys), ` +
      `so sync cannot tell which are database-only (${formatSample(storageInvalidKept)}). ` +
      `Run \`gbrain storage status\`, fix gbrain.yml, then sync again (use \`gbrain sync --full\` to reconcile previously held deletions).`,
    );
  }
}

async function resolveStoredSlugs(
  engine: BrainEngine,
  paths: readonly string[],
  sourceId: string | undefined,
): Promise<Map<string, string>> {
  const storedSlugs = new Map<string, string>();
  if (typeof engine.resolveSlugsByPaths !== 'function') return storedSlugs;
  const sid = sourceId ?? DEFAULT_SOURCE_ID;
  for (let i = 0; i < paths.length; i += DELETE_BATCH_SIZE) {
    try {
      const chunk = paths.slice(i, i + DELETE_BATCH_SIZE);
      const resolved = await engine.resolveSlugsByPaths(chunk, { sourceId: sid });
      for (const [p, slug] of resolved) storedSlugs.set(p, slug);
    } catch (err) {
      rethrowCapabilityRefusal(err);
      serr(`[sync] db_only preflight slug lookup failed (${err instanceof Error ? err.message : String(err)}); falling back to path slugs for this batch.`);
    }
  }
  return storedSlugs;
}

export async function filterPreflightDbOnlyDeletes(
  engine: BrainEngine,
  paths: readonly string[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
): Promise<ClassicDbOnlyPartition<string>> {
  if (paths.length === 0 || !hasClassicDbOnlyConfig(scope)) {
    return { remaining: [...paths], dbOnlyKept: [], storageInvalidKept: [] };
  }
  const storedSlugs = await resolveStoredSlugs(engine, paths, sourceId);
  const result = partitionClassicDbOnlyItems(paths, scope, p => storedSlugs.get(p) ?? resolveSlugForPath(p), p => p);
  emitClassicDbOnlyNotices(result.dbOnlyKept, result.storageInvalidKept);
  return result;
}

export async function filterPreflightDbOnlyRenames<T extends { readonly from: string; readonly to: string }>(
  engine: BrainEngine,
  renames: readonly T[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
): Promise<{ partition: ClassicDbOnlyPartition<T>; storedSlugs: Map<string, string> }> {
  if (renames.length === 0 || !hasClassicDbOnlyConfig(scope)) {
    return { partition: { remaining: [...renames], dbOnlyKept: [], storageInvalidKept: [] }, storedSlugs: new Map() };
  }
  const storedSlugs = await resolveStoredSlugs(engine, renames.map(r => r.from), sourceId);
  const partition = partitionClassicDbOnlyItems(
    renames,
    scope,
    r => storedSlugs.get(r.from) ?? resolveSlugForPath(r.from),
    r => r.from,
  );
  emitClassicDbOnlyNotices(
    partition.dbOnlyKept.map(r => r.from),
    partition.storageInvalidKept.map(r => r.from),
  );
  return { partition, storedSlugs };
}

export function destinationSlugOf(importRoot: string | undefined, relPath: string): string {
  const pathSlug = resolveSlugForPath(relPath);
  if (!importRoot || !relPath.toLowerCase().endsWith('.md')) return pathSlug;
  try {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- importRoot is the verified sync root and isPathContained confines relPath beneath it
    const fullPath = join(importRoot, relPath);
    if (isPathContained(fullPath, importRoot)) {
      const parsed = parseMarkdown(readSourceFileSync(fullPath, 'utf-8'), relPath);
      const explicit = typeof parsed.frontmatter.slug === 'string' ? slugifyPath(parsed.frontmatter.slug) : '';
      if (explicit) return explicit;
    }
  } catch { // silent-read-ok: missing or unreadable destination falls back to path-derived slug; import phase screens it
  }
  return pathSlug;
}

export async function applyPreflightDbOnlyProtection<R extends { readonly from: string; readonly to: string }>(
  engine: BrainEngine,
  filtered: { added: string[]; deleted: string[]; renamed: R[] },
  renameOriginInScope: readonly boolean[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
  importRoot?: string,
): Promise<number> {
  let storageInvalidKeptCount = 0;
  if (filtered.deleted.length > 0) {
    const keptDeletes = await filterPreflightDbOnlyDeletes(engine, filtered.deleted, sourceId, scope);
    filtered.deleted = keptDeletes.remaining;
    storageInvalidKeptCount += keptDeletes.storageInvalidKept.length;
  }
  if (filtered.renamed.length > 0) {
    const inScopeRenames = filtered.renamed.filter((_, i) => renameOriginInScope[i]);
    const outOfScopeRenames = filtered.renamed.filter((_, i) => !renameOriginInScope[i]);
    const inScopeRes = await filterPreflightDbOnlyRenames(engine, inScopeRenames, sourceId, scope);
    const outScopeRes = scope.slugRootMode === 'git-root' && outOfScopeRenames.length > 0
      ? await filterPreflightDbOnlyRenames(engine, outOfScopeRenames, sourceId, {
        gitContextRoot: scope.gitContextRoot,
        syncScopeRoot: scope.gitContextRoot,
        slugRootMode: 'git-root',
      })
      : { partition: { remaining: outOfScopeRenames, dbOnlyKept: [], storageInvalidKept: [] }, storedSlugs: new Map<string, string>() };
    const protectedRenames = [
      ...inScopeRes.partition.dbOnlyKept.map(r => ({ r, slug: inScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from) })),
      ...inScopeRes.partition.storageInvalidKept.map(r => ({ r, slug: inScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from) })),
      ...outScopeRes.partition.dbOnlyKept.map(r => ({ r, slug: outScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from) })),
      ...outScopeRes.partition.storageInvalidKept.map(r => ({ r, slug: outScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from) })),
    ];
    if (protectedRenames.length > 0) {
      filtered.renamed = [...inScopeRes.partition.remaining, ...outScopeRes.partition.remaining];
      storageInvalidKeptCount += inScopeRes.partition.storageInvalidKept.length + outScopeRes.partition.storageInvalidKept.length;
      const addedSet = new Set(filtered.added);
      for (const { r, slug } of protectedRenames) {
        if (destinationSlugOf(importRoot, r.to) === slug) {
          serr(`\n  WARNING: skipped importing ${r.to} because it resolves to the same protected storage.db_only slug (${slug}) as untracked ${r.from}; keeping the canonical database page and labels intact.`);
          continue;
        }
        if (!addedSet.has(r.to)) {
          addedSet.add(r.to);
          filtered.added.push(r.to);
        }
      }
    }
  }
  return storageInvalidKeptCount;
}
