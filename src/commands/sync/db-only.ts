/**
 * Classic (unmanaged) sync `storage.db_only` delete protection (#13034, parity
 * with managed sync's `retireDbOnlyDeletes` #7324 / #8007 / #8015).
 *
 * Pure scope/verdict evaluation lives in `src/core/persistence/source-storage.ts`
 * so sync, import, doctor, and restore share one source of truth without
 * core -> commands edges.
 */
import { join } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { rethrowCapabilityRefusal } from '../../core/engine-capability-refusal.ts';
import { DELETE_BATCH_SIZE } from '../../core/engine-constants.ts';
import { parseMarkdown } from '../../core/markdown.ts';
import { readSourceFileSync } from '../../core/minions/source-filesystem.ts';
import { isPathContained } from '../../core/path-confine.ts';
import {
  classicDbOnlyVerdict,
  hasClassicDbOnlyConfig,
  type ClassicDbOnlyScope,
  type ClassicDbOnlyVerdictOpts,
  type DbOnlyVerdict,
} from '../../core/persistence/source-storage.ts';
import { DEFAULT_SOURCE_ID, resolveSlugForPath, slugifyPath } from '../../core/sync.ts';

export {
  classicDbOnlyVerdict,
  hasClassicDbOnlyConfig,
  type ClassicDbOnlyScope,
  type ClassicDbOnlyVerdictOpts,
  type DbOnlyVerdict,
};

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

/**
 * Mirrors `importFromFile`'s slug resolution (normalization-equivalent explicit
 * frontmatter `slug:` restore and empty-path fallback) so preflight and held
 * rename guards agree with the importer on the target slug.
 */
export function destinationSlugOf(importRoot: string | undefined, relPath: string): string {
  const pathSlug = resolveSlugForPath(relPath);
  if (!importRoot || !relPath.toLowerCase().endsWith('.md')) return pathSlug;
  try {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- importRoot is the verified sync root and isPathContained confines relPath beneath it
    const fullPath = join(importRoot, relPath);
    if (isPathContained(fullPath, importRoot)) {
      const parsed = parseMarkdown(readSourceFileSync(fullPath, 'utf-8'), relPath);
      if (!pathSlug) return parsed.slug || pathSlug;
      if (parsed.slug && parsed.slug !== pathSlug && slugifyPath(parsed.slug) === pathSlug) return parsed.slug;
    }
  } catch { // silent-read-ok: missing or unreadable destination falls back to path-derived slug; import phase screens it
  }
  return pathSlug;
}

/**
 * True when both ends of a rename are durably declared `storage.db_only`
 * (`true`, never `'unknown'`) with distinct slugs, so moving the row in place
 * preserves its identity and DB-only privacy labels rather than creating an
 * unlabelled duplicate copy.
 */
export function isWithinDbOnlyMove(
  originVerdict: DbOnlyVerdict,
  originSlug: string,
  destScope: ClassicDbOnlyScope,
  destPath: string,
  importRoot?: string,
): boolean {
  if (originVerdict !== true) return false;
  const destSlug = destinationSlugOf(importRoot, destPath);
  if (destSlug === originSlug) return false;
  return classicDbOnlyVerdict(destScope, destSlug, { recordedPath: destPath }) === true;
}

export async function filterPreflightDbOnlyRenames<T extends { readonly from: string; readonly to: string }>(
  engine: BrainEngine,
  renames: readonly T[],
  sourceId: string | undefined,
  originScope: ClassicDbOnlyScope,
  destScope: ClassicDbOnlyScope = originScope,
  importRoot?: string,
): Promise<{ partition: ClassicDbOnlyPartition<T>; storedSlugs: Map<string, string> }> {
  if (renames.length === 0 || !hasClassicDbOnlyConfig(originScope)) {
    return { partition: { remaining: [...renames], dbOnlyKept: [], storageInvalidKept: [] }, storedSlugs: new Map() };
  }
  const storedSlugs = await resolveStoredSlugs(engine, renames.map(r => r.from), sourceId);
  const remaining: T[] = [];
  const dbOnlyKept: T[] = [];
  const storageInvalidKept: T[] = [];
  for (const r of renames) {
    const originSlug = storedSlugs.get(r.from) ?? resolveSlugForPath(r.from);
    const verdict = classicDbOnlyVerdict(originScope, originSlug, { recordedPath: r.from });
    if (verdict === true && isWithinDbOnlyMove(verdict, originSlug, destScope, r.to, importRoot)) {
      remaining.push(r);
    } else if (verdict === true) {
      dbOnlyKept.push(r);
    } else if (verdict === 'unknown') {
      storageInvalidKept.push(r);
    } else {
      remaining.push(r);
    }
  }
  emitClassicDbOnlyNotices(
    dbOnlyKept.map(r => r.from),
    storageInvalidKept.map(r => r.from),
  );
  return { partition: { remaining, dbOnlyKept, storageInvalidKept }, storedSlugs };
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
    const inScopeRes = await filterPreflightDbOnlyRenames(engine, inScopeRenames, sourceId, scope, scope, importRoot);
    const outScopeRes = scope.slugRootMode === 'git-root' && outOfScopeRenames.length > 0
      ? await filterPreflightDbOnlyRenames(
        engine,
        outOfScopeRenames,
        sourceId,
        { gitContextRoot: scope.gitContextRoot, syncScopeRoot: scope.gitContextRoot, slugRootMode: 'git-root' },
        scope,
        importRoot,
      )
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
