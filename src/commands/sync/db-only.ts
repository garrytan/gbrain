/**
 * Classic (unmanaged) sync `storage.db_only` delete protection (#13034, parity
 * with managed sync's `retireDbOnlyDeletes` #7324 / #8007 / #8015).
 *
 * Aligns `gbrain.yml` lookup with `manageGitignoreAtGitRoot` (`gitignore.ts`):
 * consults `syncScopeRoot/gbrain.yml` (source-local config) and, when scoped to
 * a monorepo subdirectory, also `gitContextRoot/gbrain.yml` with the slug mapped
 * into git-root coordinates so repo-root declarations (`notes/meetings/`) match
 * `source-root` slugs (`meetings/m1`) without leaking across sibling subtrees.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { rethrowCapabilityRefusal } from '../../core/engine-capability-refusal.ts';
import { DELETE_BATCH_SIZE } from '../../core/engine-constants.ts';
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

function mergeDbOnlyVerdict(a: DbOnlyVerdict, b: DbOnlyVerdict): DbOnlyVerdict {
  if (a === true || b === true) return true;
  if (a === 'unknown' || b === 'unknown') return 'unknown';
  return false;
}

function mayHaveGbrainYml(root: string): boolean {
  try {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- root is the verified realpath'd sync/git root and 'gbrain.yml' is a constant filename
    statSync(join(root, 'gbrain.yml'));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** True when any candidate `gbrain.yml` exists (or cannot be stat'd due to non-ENOENT). */
export function hasClassicDbOnlyConfig(scope: ClassicDbOnlyScope): boolean {
  if (mayHaveGbrainYml(scope.syncScopeRoot)) return true;
  return scope.syncScopeRoot !== scope.gitContextRoot && mayHaveGbrainYml(scope.gitContextRoot);
}

function expandSlugDir(dir: string): string[] {
  const slugDir = slugifyPath(dir);
  return slugDir ? [dir, `${slugDir}/`] : [dir];
}

/**
 * Evaluate whether `slug` is protected by `storage.db_only` (`true`), must be
 * held fail-closed because `gbrain.yml` is invalid/ambiguous (`'unknown'`), or
 * may be deleted normally (`false`).
 */
export function classicDbOnlyVerdict(scope: ClassicDbOnlyScope, slug: string): DbOnlyVerdict {
  const rel = gitRelativePath(scope.gitContextRoot, scope.syncScopeRoot);
  if (!rel) return sourceDbOnlyVerdict(scope.syncScopeRoot, slug, expandSlugDir);

  const rawRel = rel.toLowerCase();
  const rawRelNfc = rel.normalize('NFC').toLowerCase();
  const probe = resolveSlugForPath(`${rel}/x.md`);
  const slugifiedRel = probe.endsWith('/x') ? probe.slice(0, -'/x'.length) : '';

  let localSlug: string | null;
  if (scope.slugRootMode === 'git-root') {
    const matchedPrefix = (slugifiedRel && slug.startsWith(`${slugifiedRel}/`))
      ? slugifiedRel
      : slug.startsWith(`${rawRelNfc}/`) ? rawRelNfc
      : slug.startsWith(`${rawRel}/`) ? rawRel
      : '';
    localSlug = matchedPrefix ? slug.slice(matchedPrefix.length + 1) : null;
  } else {
    localSlug = slug;
  }

  // 1. Source-local gbrain.yml (at syncScopeRoot). In git-root mode, strip the
  // scope's leading prefix so a source-local bare rule matching the subpath name
  // (e.g. notes/gbrain.yml declaring "notes/") only matches notes/notes/*, while
  // still matching git-root-prefixed entries strictly deeper than "<prefix>/"
  // (e.g. "notes/Meeting Notes/") for parity with managed sync, doctor, and import.
  let verdict = sourceDbOnlyVerdict(scope.syncScopeRoot, localSlug ?? slug, expandSlugDir);
  if (scope.slugRootMode === 'git-root' && localSlug !== null) {
    verdict = mergeDbOnlyVerdict(
      verdict,
      sourceDbOnlyVerdictInScope(
        scope.syncScopeRoot,
        localSlug,
        [rawRelNfc, ...(slugifiedRel ? [slugifiedRel] : [])],
        { allowExactScope: false, expandSubDir: expandSlugDir },
      ),
    );
  }

  // 2. Repo-root gbrain.yml (at gitContextRoot, aligned with manageGitignoreAtGitRoot).
  // Match only declarations rooted at this source's exact directory spelling
  // (never a slugified alias of the scope prefix) so "Notes Archive/meetings/"
  // never leaks to sibling "notes-archive", while subfolders below the scope
  // expand with `expandSlugDir` so spaced/accented folders cover their slugs.
  const repoVerdict = sourceDbOnlyVerdictInScope(
    scope.gitContextRoot,
    localSlug ?? '',
    [rawRelNfc],
    { allowExactScope: localSlug !== null, expandSubDir: expandSlugDir },
  );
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
): ClassicDbOnlyPartition<T> {
  const remaining: T[] = [];
  const dbOnlyKept: T[] = [];
  const storageInvalidKept: T[] = [];
  if (items.length === 0 || !hasClassicDbOnlyConfig(scope)) {
    return { remaining: [...items], dbOnlyKept, storageInvalidKept };
  }
  for (const item of items) {
    const verdict = classicDbOnlyVerdict(scope, slugOf(item));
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

/**
 * Filter removed paths in preflight BEFORE the working-tree mass-delete valve.
 * Resolves stored DB slugs via `resolveSlugsByPaths` so frontmatter-overridden
 * slugs under `storage.db_only` are protected pre-valve too (falling back to
 * `resolveSlugForPath` when no stored row matches or lookup fails; `deletes.ts`
 * re-checks every resolved slug before `softDeleteSyncPages` as defense in depth).
 */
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
  const result = partitionClassicDbOnlyItems(paths, scope, p => storedSlugs.get(p) ?? resolveSlugForPath(p));
  emitClassicDbOnlyNotices(result.dbOnlyKept, result.storageInvalidKept);
  return result;
}

export async function filterPreflightDbOnlyRenames<T extends { readonly from: string; readonly to: string }>(
  engine: BrainEngine,
  renames: readonly T[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
): Promise<ClassicDbOnlyPartition<T>> {
  if (renames.length === 0 || !hasClassicDbOnlyConfig(scope)) {
    return { remaining: [...renames], dbOnlyKept: [], storageInvalidKept: [] };
  }
  const storedSlugs = await resolveStoredSlugs(engine, renames.map(r => r.from), sourceId);
  const result = partitionClassicDbOnlyItems(renames, scope, r => storedSlugs.get(r.from) ?? resolveSlugForPath(r.from));
  emitClassicDbOnlyNotices(
    result.dbOnlyKept.map(r => r.from),
    result.storageInvalidKept.map(r => r.from),
  );
  return result;
}

export async function applyPreflightDbOnlyProtection<R extends { readonly from: string; readonly to: string }>(
  engine: BrainEngine,
  filtered: { added: string[]; deleted: string[]; renamed: R[] },
  renameOriginInScope: readonly boolean[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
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
    const keptRenames = await filterPreflightDbOnlyRenames(engine, inScopeRenames, sourceId, scope);
    if (keptRenames.dbOnlyKept.length > 0 || keptRenames.storageInvalidKept.length > 0) {
      filtered.renamed = [...keptRenames.remaining, ...outOfScopeRenames];
      storageInvalidKeptCount += keptRenames.storageInvalidKept.length;
      const addedSet = new Set(filtered.added);
      for (const r of [...keptRenames.dbOnlyKept, ...keptRenames.storageInvalidKept]) {
        if (!addedSet.has(r.to)) {
          addedSet.add(r.to);
          filtered.added.push(r.to);
        }
      }
    }
  }
  return storageInvalidKeptCount;
}
