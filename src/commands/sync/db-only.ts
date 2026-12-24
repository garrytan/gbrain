/**
 * Classic (unmanaged) sync `storage.db_only` delete protection (#13034, parity
 * with managed sync's `retireDbOnlyDeletes` #7324 / #8007 / #8015).
 *
 * Pure scope/verdict evaluation lives in `src/core/persistence/source-storage.ts`,
 * and pure Git-diff / chain-similarity / label-inheritance helpers live in
 * `src/commands/sync/db-only-chain.ts`. Zero raw SQL in either file.
 */
import { lstatSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { classifyClassicFile, classifyPreservedSourcePath } from '../../core/classic-file-holds.ts';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { rethrowCapabilityRefusal } from '../../core/engine-capability-refusal.ts';
import { DELETE_BATCH_SIZE } from '../../core/engine-constants.ts';
import { hasInheritedDbOnlyAccess, isRestrictedFrontmatter, mergeStrictestAccessLabels } from '../../core/import-identity.ts';
import { listSkipWorktreePaths } from '../../core/sync-reconcile.ts';
import { parseMarkdown } from '../../core/markdown.ts';
import { readSourceFileSync } from '../../core/minions/source-filesystem.ts';
import { loadOpCheckpoint, recordCompleted, type OpCheckpointKey } from '../../core/op-checkpoint.ts';
import { isPathContained, relativeEscapesRoot, resolvedPrefixContained } from '../../core/path-confine.ts';
import {
  classicDbOnlyVerdict,
  hasClassicDbOnlyConfig,
  readBoundedPageBody,
  type ClassicDbOnlyScope,
  type ClassicDbOnlyVerdictOpts,
  type DbOnlyVerdict,
} from '../../core/persistence/source-storage.ts';
import type { SyncRename } from '../../core/persistence/sync-discovery.ts';
import { readSyncAnchor, type SlugRootMode } from '../../core/sync-anchor.ts';
import {
  gitAsync,
  gitRelativePath,
  isPathSafe,
  refusedRemovedPathMessage,
  resolveSlugsForRemovedPaths,
} from '../../core/sync-git.ts';
import { DEFAULT_SOURCE_ID, isMarkdownFilePath, matchesAnyGlob, resolveSlugForPath, slugifyPath } from '../../core/sync.ts';
import { normalizeSlug } from '../../core/utils.ts';
import {
  bagSimilarityScore,
  collectGitDiffBatches,
  composeScopedRenameBatches,
  computeDbOnlyInheritedLabels,
  denyBagSimilarityScore,
  denyOriginContainmentScore,
  detectConfirmedGitRenames,
  ensurePreparedTexts,
  originContainmentScore,
  prepareChainText,
  CHAIN_HEAD_BYTES,
  truncateUtf8Bytes,
  type PreparedChainText,
} from './db-only-chain.ts';
import { createAbsentOrdinaryMatcher } from './full-renames.ts';
import {
  allHoldOrigins,
  extendRenameOrigins,
  heldRenameOriginsMap,
  holdStorageInvalidRename,
  isHeldRenameCurrent,
  owedRename,
  storageInvalidRenameFailure,
  type HeldOriginInfo,
  type LegacyHolds,
} from './holds.ts';
import { renamePageOntoSlug } from './rename-collision.ts';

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
  deletedPaths: readonly string[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
): Promise<ClassicDbOnlyPartition<string>> {
  if (deletedPaths.length === 0 || !hasClassicDbOnlyConfig(scope)) {
    return { remaining: [...deletedPaths], dbOnlyKept: [], storageInvalidKept: [] };
  }
  const storedSlugs = await resolveStoredSlugs(engine, deletedPaths, sourceId);
  const partition = partitionClassicDbOnlyItems(
    deletedPaths,
    scope,
    p => storedSlugs.get(p) ?? resolveSlugForPath(p),
    p => p,
  );
  emitClassicDbOnlyNotices(partition.dbOnlyKept, partition.storageInvalidKept);
  return partition;
}

/**
 * Resolves the canonical destination slug of a renamed file the same way
 * `importFromFile` / `parseMarkdown` does.
 */
export function destinationSlugOf(importRoot: string | undefined, relPath: string): string {
  const pathSlug = resolveSlugForPath(relPath);
  if (!importRoot) return normalizeSlug(pathSlug);
  try {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath is a sync-manifest path confined under importRoot via isPathContained before readSourceFileSync
    const fullPath = join(importRoot, relPath);
    if (isPathContained(fullPath, importRoot)) {
      const parsed = parseMarkdown(readSourceFileSync(fullPath, 'utf-8'), relPath);
      if (!pathSlug) return normalizeSlug(parsed.slug || pathSlug);
      if (parsed.slug && parsed.slug !== pathSlug && slugifyPath(parsed.slug) === pathSlug) {
        return normalizeSlug(parsed.slug);
      }
    }
  } catch { // silent-read-ok: missing or unreadable destination falls back to path-derived slug; import phase screens it
  }
  return normalizeSlug(pathSlug);
}

/** True only when the origin path is genuinely absent from disk (ENOENT/ENOTDIR). */
export function isOriginAbsentOnDisk(originRoot: string | undefined, originPath: string | undefined): boolean {
  if (!originRoot || !originPath) return false;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- originRoot is the verified sync/git root and resolvedPrefixContained confines fullPath beneath root before lstatSync
  const root = resolve(originRoot);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- originRoot is the verified sync/git root and resolvedPrefixContained confines fullPath beneath root before lstatSync
  const fullPath = resolve(root, originPath);
  if (fullPath === root || !resolvedPrefixContained(fullPath, root, sep)) return false;
  try {
    lstatSync(fullPath);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

export function isWithinDbOnlyMove(
  originVerdict: DbOnlyVerdict,
  originSlug: string,
  destScope: ClassicDbOnlyScope,
  destPath: string,
  importRoot?: string,
  originPath?: string,
  originRoot: string | undefined = importRoot,
  originVacatedByChain = false,
): boolean {
  if (originVerdict !== true) return false;
  if (originPath !== undefined && !originVacatedByChain && !destScope.vacatedOrigins?.has(originPath) && !isOriginAbsentOnDisk(originRoot, originPath)) return false;
  const destSlug = destinationSlugOf(importRoot, destPath);
  if (destSlug === normalizeSlug(originSlug)) return false;
  return classicDbOnlyVerdict(destScope, destSlug, { recordedPath: destPath }) === true;
}

/**
 * Paths in a rename batch whose origin is vacated because another rename in the
 * same batch moves into it AND the chain's root origin is genuinely absent on disk
 * (or forms a true permutation swap cycle `a <-> b`, never an untracked copy).
 */
export function chainVacatedOrigins(
  renames: readonly { readonly from: string; readonly to: string }[],
  originRoot: string | undefined,
): Set<string> {
  const byTo = new Map<string, string>();
  for (const r of renames) byTo.set(r.to, r.from);
  const vacated = new Set<string>();
  for (const r of renames) {
    if (!byTo.has(r.from)) continue;
    const seen = new Set<string>([r.from]);
    let cur = byTo.get(r.from)!;
    while (byTo.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = byTo.get(cur)!;
    }
    if (cur === r.from || (!seen.has(cur) && isOriginAbsentOnDisk(originRoot, cur))) vacated.add(r.from);
  }
  return vacated;
}

export function orderChainedRenames<T extends { readonly from: string; readonly to: string }>(
  renames: readonly T[],
): T[] {
  if (renames.length <= 1) return [...renames];
  const byFrom = new Map<string, number>();
  const byFromSlug = new Map<string, number>();
  renames.forEach((r, idx) => {
    byFrom.set(r.from, idx);
    const s = normalizeSlug(resolveSlugForPath(r.from));
    if (s) byFromSlug.set(s, idx);
  });
  const state = new Uint8Array(renames.length);
  const ordered: T[] = [];
  const visit = (idx: number): void => {
    if (state[idx] !== 0) return;
    state[idx] = 1;
    const r = renames[idx]!;
    const dep = byFrom.get(r.to) ?? byFromSlug.get(normalizeSlug(resolveSlugForPath(r.to)));
    if (dep !== undefined && dep !== idx && state[dep] === 0) visit(dep);
    state[idx] = 2;
    ordered.push(r);
  };
  for (let i = 0; i < renames.length; i++) visit(i);
  return ordered;
}

export interface ResolvedRenameOrigin {
  readonly oldSlug: string;
  readonly recordedPath: string;
  readonly heldOrigin: SyncRename | null;
  readonly originUnknown: boolean;
  readonly heldKey?: string;
  readonly allOrigins?: SyncRename[];
}

export function resolveRenameOrigin(
  resolvedSlugs: ReadonlyMap<string, string>,
  holds: LegacyHolds | null | undefined,
  fromPath: string,
): ResolvedRenameOrigin | null {
  const held = holds ? owedRename(holds, fromPath) : undefined;
  if (held) {
    const rec = holds?.existing.get(fromPath);
    const originUnknown = rec?.meta.reason === 'origin_unknown';
    return {
      oldSlug: held.slug,
      recordedPath: held.sourcePath,
      heldOrigin: held,
      originUnknown,
      ...(rec?.meta.key ? { heldKey: rec.meta.key } : {}),
      ...(rec ? { allOrigins: allHoldOrigins(rec) } : {}),
    };
  }
  const slug = resolvedSlugs.get(fromPath);
  return slug ? { oldSlug: slug, recordedPath: fromPath, heldOrigin: null, originUnknown: false } : null;
}

export async function filterPreflightDbOnlyRenames<T extends { readonly from: string; readonly to: string }>(
  engine: BrainEngine,
  renames: readonly T[],
  sourceId: string | undefined,
  originScope: ClassicDbOnlyScope,
  destScope: ClassicDbOnlyScope = originScope,
  importRoot?: string,
  holds?: LegacyHolds | null,
): Promise<{ partition: ClassicDbOnlyPartition<T>; storedSlugs: Map<string, string>; vacated: ReadonlySet<string> }> {
  if (renames.length === 0 || !hasClassicDbOnlyConfig(originScope)) {
    return { partition: { remaining: [...renames], dbOnlyKept: [], storageInvalidKept: [] }, storedSlugs: new Map(), vacated: new Set() };
  }
  const resolved = await resolveSlugsForRemovedPaths(engine, renames.map(r => r.from), sourceId ?? DEFAULT_SOURCE_ID);
  const storedSlugs = new Map(resolved.slugs);
  const originRoot = originScope.slugRootMode === 'source-root' ? originScope.syncScopeRoot : originScope.gitContextRoot;
  const vacated = chainVacatedOrigins(renames, originRoot);
  const remaining: T[] = [];
  const dbOnlyKept: T[] = [];
  const storageInvalidKept: T[] = [];
  for (const r of renames) {
    const origin = resolveRenameOrigin(storedSlugs, holds, r.from);
    if (!origin) { remaining.push(r); continue; }
    if (origin.heldOrigin) storedSlugs.set(r.from, origin.oldSlug);
    if (origin.originUnknown) { remaining.push(r); continue; }
    const verdict = classicDbOnlyVerdict(originScope, origin.oldSlug, { recordedPath: origin.recordedPath });
    if (verdict === true && isWithinDbOnlyMove(verdict, origin.oldSlug, destScope, r.to, importRoot, r.from, originRoot, vacated.has(r.from))) {
      remaining.push(r);
    } else if (verdict === true) {
      dbOnlyKept.push(r);
    } else if (verdict === 'unknown') {
      storageInvalidKept.push(r);
    } else {
      remaining.push(r);
    }
  }
  emitClassicDbOnlyNotices(dbOnlyKept.map(r => r.from), storageInvalidKept.map(r => r.from));
  return { partition: { remaining, dbOnlyKept, storageInvalidKept }, storedSlugs, vacated };
}

export interface StorageInvalidRename {
  readonly from: string;
  readonly to: string;
  readonly oldSlug: string;
  readonly reason?: 'storage_invalid' | 'origin_unknown' | 'ignored';
  readonly key?: string;
  readonly renameFromOverride?: SyncRename;
  readonly renameOrigins?: ReadonlyArray<SyncRename>;
  readonly copyOf?: SyncRename;
}

export interface PreflightDbOnlyOutcome {
  readonly storageInvalidKeptCount: number;
  readonly storageInvalidRenames: StorageInvalidRename[];
}

/** Matches `--exclude` globs against the scope-relative path (aligned with import.ts and preflight.ts under --src-subpath). */
export function isExcludedInScope(path: string, scope: ClassicDbOnlyScope, exclude?: string[]): boolean {
  if (!exclude?.length) return false;
  if (scope.slugRootMode === 'git-root' && scope.syncScopeRoot !== scope.gitContextRoot) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- git-root path confined to syncScopeRoot via relativeEscapesRoot
    const rel = gitRelativePath(scope.syncScopeRoot, join(scope.gitContextRoot, path));
    if (!relativeEscapesRoot(rel)) return matchesAnyGlob(rel, exclude);
  }
  return matchesAnyGlob(path, exclude);
}

function mapGitPathToMode(
  gitPath: string,
  gitContextRoot: string,
  syncScopeRoot: string,
  sourceRootMode: boolean,
): string | null {
  if (!sourceRootMode) {
    if (syncScopeRoot !== gitContextRoot) {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- git diff path joined under verified gitContextRoot and confined via relativeEscapesRoot
      const rel = gitRelativePath(syncScopeRoot, join(gitContextRoot, gitPath));
      if (relativeEscapesRoot(rel)) return null;
    }
    return gitPath;
  }
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- git diff path joined under verified gitContextRoot and confined via relativeEscapesRoot
  const rel = gitRelativePath(syncScopeRoot, join(gitContextRoot, gitPath));
  return relativeEscapesRoot(rel) ? null : rel;
}

interface PromotedChainResult {
  readonly invalidHeld: StorageInvalidRename[];
  readonly runningOrigins: Map<string, HeldOriginInfo>;
  readonly batchAdded: string[];
  readonly batchModified: Array<{ path: string; gitPath: string; baseCommit: string | null }>;
  readonly batchDisappeared: Array<{ path: string; gitPath: string; baseCommit: string | null }>;
  readonly batchCopies: Array<{ from: string; to: string }>;
}

async function promoteChainedDbOnlyRenames(
  engine: BrainEngine,
  filtered: { added: string[]; modified: string[]; deleted: string[]; renamed: Array<{ from: string; to: string }> },
  renameOriginInScope: boolean[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
  importRoot: string | undefined,
  gitRange: { lastCommit: string; pin: string; includeWorkingTree?: boolean; includeGitignored?: boolean },
  holds?: LegacyHolds | null,
  excludedRenames?: ReadonlyArray<{ from: string; to: string }>,
  excludedFn?: (modePath: string) => boolean,
  hasExcludedAdded = false,
): Promise<PromotedChainResult> {
  const empty: PromotedChainResult = { invalidHeld: [], runningOrigins: heldRenameOriginsMap(holds), batchAdded: [], batchModified: [], batchDisappeared: [], batchCopies: [] };
  if (!filtered.deleted.length && !filtered.added.length && !filtered.renamed.length && filtered.modified.length < 2 && !(excludedRenames?.length) && !hasExcludedAdded) return empty;
  if (!hasClassicDbOnlyConfig(scope)) return empty;
  const { batches: rawBatches } = await collectGitDiffBatches(scope.gitContextRoot, gitRange.lastCommit, gitRange.pin, gitRange.includeWorkingTree === true, gitRange.includeGitignored === true);
  if (rawBatches.length === 0) return empty;

  const sourceRootMode = scope.slugRootMode === 'source-root';
  const sid = sourceId ?? DEFAULT_SOURCE_ID;
  const toMode = (gp: string) => mapGitPathToMode(gp, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode) ?? gp;
  const mapPair = (from: string, to: string) => {
    const mf = mapGitPathToMode(from, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
    const mt = mapGitPathToMode(to, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
    return mf && mt && mf !== mt ? { from: mf, to: mt } : null;
  };
  let runningOrigins = heldRenameOriginsMap(holds);
  const scopedBatches: Array<{ confirmed: Array<{ from: string; to: string }>; ambiguous: Array<{ from: string; to: string }>; ambiguousVacated: Set<string> }> = [];
  const replacedSet = new Set<string>();
  const batchAdded: string[] = [];
  const batchModified: Array<{ path: string; gitPath: string; baseCommit: string | null }> = [];
  const batchDisappeared: Array<{ path: string; gitPath: string; baseCommit: string | null }> = [];
  for (const batch of rawBatches) {
    const detected = await detectConfirmedGitRenames(engine, {
      gitRoot: scope.gitContextRoot,
      baseCommit: batch.base,
      targetCommit: batch.target,
      rawDiff: batch.raw,
      untrackedAdded: batch.untrackedAdded,
      sourceId: sid,
      sourcePathOf: toMode,
      heldRenameOrigins: runningOrigins,
    });
    for (const rep of detected.replacedRenames) {
      const m = mapPair(rep.from, rep.to);
      if (m) replacedSet.add(`${m.from}\0${m.to}`);
    }
    const mappedAmbVacated = new Set<string>();
    for (const v of detected.ambiguousVacated) {
      const mv = mapGitPathToMode(v, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
      if (mv) mappedAmbVacated.add(mv);
    }
    scopedBatches.push({
      confirmed: detected.renames.flatMap(r => { const m = mapPair(r.from, r.to); return m ? [m] : []; }),
      ambiguous: detected.ambiguous.flatMap(r => { const m = mapPair(r.from, r.to); return m ? [m] : []; }),
      ambiguousVacated: mappedAmbVacated,
    });
    for (const a of detected.added) {
      const mp = mapGitPathToMode(a, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
      if (mp) batchAdded.push(mp);
    }
    for (const m of detected.modified) {
      const mp = mapGitPathToMode(m, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
      if (mp) batchModified.push({ path: mp, gitPath: m, baseCommit: batch.base });
    }
    for (const d of detected.deleted) {
      const mp = mapGitPathToMode(d, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
      if (mp) batchDisappeared.push({ path: mp, gitPath: d, baseCommit: batch.base });
    }
    for (const r of detected.renames) {
      const mt = mapGitPathToMode(r.to, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
      if (mt) batchModified.push({ path: mt, gitPath: r.to, baseCommit: null });
    }
    runningOrigins = extendRenameOrigins(runningOrigins, detected.renames, toMode);
  }
  const originRoot = sourceRootMode ? scope.syncScopeRoot : scope.gitContextRoot;
  const composed = composeScopedRenameBatches(scopedBatches, originRoot);
  const allConfirmed = composed.scoped;
  const allAmbiguous = composed.scopedAmbiguous;
  if (allConfirmed.length === 0 && allAmbiguous.length === 0) {
    return { invalidHeld: [], runningOrigins, batchAdded, batchModified, batchDisappeared, batchCopies: composed.scopedCopies };
  }

  const existingRenamedKeys = new Set(filtered.renamed.map(r => `${r.from}\0${r.to}`));
  const renamedToSet = new Set(filtered.renamed.map(r => r.to));
  const delSet = new Set(filtered.deleted);
  const modSet = new Set(filtered.modified);
  const addSet = new Set(filtered.added);
  const inFilteredDest = (p: string) => modSet.has(p) || addSet.has(p) || renamedToSet.has(p);
  const excludedFromChain = excludedFn
    ? [...allConfirmed, ...allAmbiguous].filter(r => excludedFn(r.to))
    : [];
  const candidates = allConfirmed.filter(r => inFilteredDest(r.to) && !existingRenamedKeys.has(`${r.from}\0${r.to}`));
  const ambiguous = allAmbiguous.filter(r => inFilteredDest(r.to));
  if (candidates.length === 0 && ambiguous.length === 0 && excludedFromChain.length === 0) {
    return { invalidHeld: [], runningOrigins, batchAdded, batchModified, batchDisappeared, batchCopies: composed.scopedCopies };
  }

  const chainVacated = chainVacatedOrigins([...allConfirmed, ...filtered.renamed], originRoot);
  if (chainVacated.size > 0) scope.vacatedOrigins = chainVacated;
  const resolved = await resolveSlugsForRemovedPaths(engine, [...new Set([...candidates, ...ambiguous, ...excludedFromChain].map(c => c.from))], sid);
  const promoted: Array<{ from: string; to: string }> = [];
  const invalidHeld: StorageInvalidRename[] = [];
  const ambSet = new Set(allAmbiguous);
  for (const r of excludedFromChain) {
    const origin = resolveRenameOrigin(resolved.slugs, holds, r.from);
    if (!origin) continue;
    const verdict = classicDbOnlyVerdict(scope, origin.oldSlug, { recordedPath: origin.recordedPath });
    if (verdict === false && !origin.heldOrigin) continue;
    const isAmb = ambSet.has(r);
    invalidHeld.push({
      from: r.from, to: r.to, oldSlug: origin.oldSlug,
      reason: origin.originUnknown || isAmb ? 'origin_unknown' : verdict === 'unknown' ? 'storage_invalid' : 'ignored',
      key: origin.originUnknown ? origin.heldKey : isAmb || verdict === 'unknown' ? undefined : 'excluded_rename',
      ...(origin.heldOrigin ? { renameFromOverride: origin.heldOrigin, renameOrigins: origin.allOrigins } : {}),
    });
  }
  for (const r of candidates) {
    const origin = resolveRenameOrigin(resolved.slugs, holds, r.from);
    if (!origin) continue;
    if (origin.originUnknown) {
      invalidHeld.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug, reason: 'origin_unknown', key: origin.heldKey, renameFromOverride: origin.heldOrigin ?? undefined, renameOrigins: origin.allOrigins });
      continue;
    }
    const verdict = classicDbOnlyVerdict(scope, origin.oldSlug, { recordedPath: origin.recordedPath });
    const vacated = chainVacated.has(r.from);
    if (verdict === true && isWithinDbOnlyMove(verdict, origin.oldSlug, scope, r.to, importRoot, r.from, originRoot, vacated)) {
      promoted.push({ from: r.from, to: r.to });
    } else if (verdict === 'unknown' && (vacated || isOriginAbsentOnDisk(originRoot, r.from))) {
      invalidHeld.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug });
    }
  }
  for (const r of ambiguous) {
    const origin = resolveRenameOrigin(resolved.slugs, holds, r.from);
    if (!origin) continue;
    if (!(chainVacated.has(r.from) || composed.ambiguousVacated.has(r.from) || isOriginAbsentOnDisk(originRoot, r.from))) continue;
    const verdict = classicDbOnlyVerdict(scope, origin.oldSlug, { recordedPath: origin.recordedPath });
    if (verdict !== false) {
      invalidHeld.push({
        from: r.from,
        to: r.to,
        oldSlug: origin.oldSlug,
        reason: verdict === 'unknown' ? 'storage_invalid' : 'origin_unknown',
        ...(origin.heldOrigin ? { renameFromOverride: origin.heldOrigin, renameOrigins: origin.allOrigins } : {}),
      });
    }
  }
  const handledFrom = new Set([...promoted.map(r => r.from), ...invalidHeld.map(r => r.from)]);
  const handledTo = new Set([...promoted.map(r => r.to), ...invalidHeld.map(r => r.to)]);
  if (handledFrom.size === 0) {
    return { invalidHeld: [], runningOrigins, batchAdded, batchModified, batchDisappeared, batchCopies: composed.scopedCopies };
  }
  if (replacedSet.size > 0) {
    for (let i = filtered.renamed.length - 1; i >= 0; i--) {
      const r = filtered.renamed[i]!;
      if (!replacedSet.has(`${r.from}\0${r.to}`)) continue;
      const fromDone = handledFrom.has(r.from);
      const toDone = handledTo.has(r.to);
      if (!fromDone && !toDone) continue;
      filtered.renamed.splice(i, 1);
      renameOriginInScope.splice(i, 1);
      if (!fromDone && !delSet.has(r.from)) { filtered.deleted.push(r.from); delSet.add(r.from); }
      if (!toDone && !addSet.has(r.to) && !modSet.has(r.to)) { filtered.added.push(r.to); addSet.add(r.to); }
    }
  }
  filtered.deleted = filtered.deleted.filter(p => !handledFrom.has(p) && !(delSet.has(p) && handledFrom.has(p)));
  filtered.added = filtered.added.filter(p => !handledTo.has(p));
  filtered.modified = filtered.modified.filter(p => !handledTo.has(p));
  for (const r of promoted) {
    filtered.renamed.push(r);
    renameOriginInScope.push(true);
  }
  return { invalidHeld, runningOrigins, batchAdded, batchModified, batchDisappeared, batchCopies: composed.scopedCopies };
}

function mergeInheritedMap(scope: ClassicDbOnlyScope, next: ReadonlyMap<string, Record<string, unknown>>): void {
  if (next.size === 0) return;
  const merged = scope.inheritedLabelsByPath ? new Map(scope.inheritedLabelsByPath) : new Map<string, Record<string, unknown>>();
  for (const [p, fm] of next) {
    const cur = { ...(merged.get(p) ?? {}) };
    if (mergeStrictestAccessLabels(cur, fm)) merged.set(p, cur);
  }
  if (merged.size > 0) scope.inheritedLabelsByPath = merged;
}

export async function applyPreflightDbOnlyProtection<R extends { readonly from: string; readonly to: string }>(
  engine: BrainEngine,
  filtered: { added: string[]; modified?: string[]; deleted: string[]; renamed: R[] },
  renameOriginInScope: boolean[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
  importRoot?: string,
  gitRange?: { lastCommit: string; pin: string; includeWorkingTree?: boolean; includeGitignored?: boolean },
  holds?: LegacyHolds | null,
  downgradedRenames?: ReadonlyArray<{ readonly from: string; readonly to: string; readonly reason?: string }>,
  excludedRenames?: ReadonlyArray<{ readonly from: string; readonly to: string }>,
  excludedFn?: (modePath: string) => boolean,
  excludedAdded?: ReadonlyArray<string>,
): Promise<PreflightDbOnlyOutcome> {
  const storageInvalidRenames: StorageInvalidRename[] = [];
  let storageInvalidKeptCount = 0;
  const sourceRootMode = scope.slugRootMode === 'source-root';
  const originRoot = sourceRootMode ? scope.syncScopeRoot : scope.gitContextRoot;
  const sid = sourceId ?? DEFAULT_SOURCE_ID;
  const toGit = (p: string) => {
    if (!sourceRootMode) return p;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- mode path under syncScopeRoot mapped back to gitContextRoot-relative path
    const rel = gitRelativePath(scope.gitContextRoot, join(scope.syncScopeRoot, p));
    return relativeEscapesRoot(rel) ? p : rel;
  };
  const fallbackBase = gitRange ? (gitRange.lastCommit !== gitRange.pin ? gitRange.lastCommit : 'HEAD') : null;
  const disappearedOrigins: Array<{ path: string; gitPath: string; baseCommit: string | null }> = [];
  const confirmedCopies: Array<{ from: string; to: string }> = [];
  const mappedDowngraded: Array<{ from: string; to: string }> = [];
  let runningOrigins = heldRenameOriginsMap(holds);
  let batchAdded: string[] = [];
  let batchModified: Array<{ path: string; gitPath: string; baseCommit: string | null }> = [];

  if (gitRange && filtered.modified) {
    const chain = await promoteChainedDbOnlyRenames(
      engine,
      filtered as { added: string[]; modified: string[]; deleted: string[]; renamed: Array<{ from: string; to: string }> },
      renameOriginInScope,
      sourceId,
      scope,
      importRoot,
      gitRange,
      holds,
      excludedRenames,
      excludedFn,
      (excludedAdded?.length ?? 0) > 0,
    );
    runningOrigins = chain.runningOrigins;
    batchAdded = chain.batchAdded;
    batchModified = chain.batchModified;
    for (const d of chain.batchDisappeared) disappearedOrigins.push(d);
    for (const c of chain.batchCopies) confirmedCopies.push(c);
    if (chain.invalidHeld.length > 0) {
      const invalidConfigOnly = chain.invalidHeld.filter(r => r.reason !== 'origin_unknown' && r.reason !== 'ignored');
      if (invalidConfigOnly.length > 0) emitClassicDbOnlyNotices([], invalidConfigOnly.map(r => r.from));
      storageInvalidRenames.push(...chain.invalidHeld);
      storageInvalidKeptCount += invalidConfigOnly.length;
    }
  }
  if (downgradedRenames?.length) {
    for (const d of downgradedRenames) {
      const mf = mapGitPathToMode(d.from, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
      const mt = mapGitPathToMode(d.to, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
      if (mf && mt && mf !== mt) {
        const held = holds ? owedRename(holds, mf) : undefined;
        mappedDowngraded.push({ from: held ? held.sourcePath : mf, to: mt });
      }
    }
  }
  if (filtered.deleted.length > 0) {
    const delPart = await filterPreflightDbOnlyDeletes(engine, filtered.deleted, sourceId, scope);
    filtered.deleted = delPart.remaining;
    storageInvalidKeptCount += delPart.storageInvalidKept.length;
    for (const p of [...delPart.dbOnlyKept, ...delPart.storageInvalidKept]) {
      if (!disappearedOrigins.some(d => d.path === p)) disappearedOrigins.push({ path: p, gitPath: toGit(p), baseCommit: fallbackBase });
    }
  }
  if (filtered.renamed.length > 0) {
    const originScope: ClassicDbOnlyScope = { ...scope, slugRootMode: 'git-root' };
    const inScopeRenames: R[] = [];
    const outScopeRenames: R[] = [];
    for (let i = 0; i < filtered.renamed.length; i++) {
      if (renameOriginInScope[i]) inScopeRenames.push(filtered.renamed[i]!);
      else outScopeRenames.push(filtered.renamed[i]!);
    }
    const { partition: inPart, storedSlugs: inSlugs, vacated: inVacated } = await filterPreflightDbOnlyRenames(engine, inScopeRenames, sourceId, scope, scope, importRoot, holds);
    const { partition: outPart, storedSlugs: outSlugs, vacated: outVacated } = await filterPreflightDbOnlyRenames(engine, outScopeRenames, sourceId, originScope, scope, importRoot, holds);
    const keptIn = new Set(inPart.remaining);
    const keptOut = new Set(outPart.remaining);
    const nextRenamed: R[] = [];
    const nextFlags: boolean[] = [];
    for (let i = 0; i < filtered.renamed.length; i++) {
      const r = filtered.renamed[i]!;
      if (renameOriginInScope[i] ? keptIn.has(r) : keptOut.has(r)) {
        nextRenamed.push(r);
        nextFlags.push(renameOriginInScope[i]!);
      }
    }
    filtered.renamed = nextRenamed;
    renameOriginInScope.length = 0;
    renameOriginInScope.push(...nextFlags);
    storageInvalidKeptCount += inPart.storageInvalidKept.length + outPart.storageInvalidKept.length;
    const addedSet = new Set(filtered.added);
    const modSet = new Set(filtered.modified ?? []);
    const sameSlugMove = (r: R, slugs: Map<string, string>) => {
      const oldSlug = slugs.get(r.from) ?? resolveSlugForPath(r.from);
      return destinationSlugOf(importRoot, r.to) === normalizeSlug(oldSlug);
    };
    for (const [list, slugs, vacated] of [[inPart.storageInvalidKept, inSlugs, inVacated], [outPart.storageInvalidKept, outSlugs, outVacated]] as const) {
      for (const r of list) {
        if (vacated.has(r.from) || isOriginAbsentOnDisk(originRoot, r.from)) {
          storageInvalidRenames.push({ from: r.from, to: r.to, oldSlug: slugs.get(r.from) ?? resolveSlugForPath(r.from) });
        } else if (!addedSet.has(r.to) && !modSet.has(r.to)) {
          addedSet.add(r.to);
          filtered.added.push(r.to);
          confirmedCopies.push({ from: r.from, to: r.to });
        }
      }
    }
    for (const [list, slugs] of [[inPart.dbOnlyKept, inSlugs], [outPart.dbOnlyKept, outSlugs]] as const) {
      for (const r of list) {
        if (sameSlugMove(r, slugs)) {
          storageInvalidRenames.push({ from: r.from, to: r.to, oldSlug: slugs.get(r.from) ?? resolveSlugForPath(r.from), reason: 'origin_unknown', key: 'live_destination' });
          continue;
        }
        confirmedCopies.push({ from: r.from, to: r.to });
        if (!addedSet.has(r.to) && !modSet.has(r.to)) {
          addedSet.add(r.to);
          filtered.added.push(r.to);
        }
      }
    }
  }
  // Durably hold excluded renames whose origin is db_only, unknown, or already held.
  if (excludedRenames?.length && (hasClassicDbOnlyConfig(scope) || (holds && holds.existing.size > 0))) {
    const resolvedExc = await resolveSlugsForRemovedPaths(engine, [...new Set(excludedRenames.map(r => r.from))], sid);
    for (const r of excludedRenames) {
      const excCopyOrigin = holds?.existing.get(r.from)?.meta.copy_of;
      if (excCopyOrigin && !owedRename(holds!, r.from)) { storageInvalidRenames.push({ from: excCopyOrigin.sourcePath, to: r.to, oldSlug: excCopyOrigin.slug, reason: 'ignored', key: 'excluded_copy', copyOf: excCopyOrigin }); continue; }
      const origin = resolveRenameOrigin(resolvedExc.slugs, holds, r.from);
      if (!origin) continue;
      const verdict = hasClassicDbOnlyConfig(scope) ? classicDbOnlyVerdict(scope, origin.oldSlug, { recordedPath: origin.recordedPath }) : false;
      if (verdict === false && !origin.heldOrigin) continue;
      storageInvalidRenames.push({
        from: r.from,
        to: r.to,
        oldSlug: origin.oldSlug,
        reason: origin.originUnknown ? 'origin_unknown' : verdict === 'unknown' ? 'storage_invalid' : 'ignored',
        key: origin.originUnknown ? origin.heldKey : verdict === 'unknown' ? undefined : 'excluded_rename',
        ...(origin.heldOrigin ? { renameFromOverride: origin.heldOrigin, renameOrigins: origin.allOrigins } : {}),
      });
    }
  }
  const modOrigins = batchModified.length > 0
    ? batchModified
    : fallbackBase && filtered.modified?.length
      ? filtered.modified.map(p => ({ path: p, gitPath: toGit(p), baseCommit: fallbackBase }))
      : [];
  const allTargets = [...new Set([...filtered.added, ...(filtered.modified ?? []), ...confirmedCopies.map(d => d.to), ...mappedDowngraded.map(d => d.to)])]
    .filter(p => !(excludedFn?.(p)));
  if (allTargets.length > 0 && hasClassicDbOnlyConfig(scope)) {
    const inherited = await computeDbOnlyInheritedLabels(engine, {
      sourceId: sid,
      scope,
      syncImportRoot: importRoot ?? originRoot,
      targetPaths: allTargets,
      modifiedTargetPaths: new Set(filtered.modified ?? []),
      confirmedCopies,
      downgraded: mappedDowngraded,
      disappearedOrigins,
      modifiedOrigins: modOrigins,
      runningOrigins,
      holds,
    });
    mergeInheritedMap(scope, inherited);
  }
  // Durably hold excluded A-only copies of restricted db_only pages so a later unexcluded sync inherits their labels.
  if (excludedFn && hasClassicDbOnlyConfig(scope)) {
    const alreadyHeldTo = new Set(storageInvalidRenames.map(r => r.to));
    const excTargets = [...new Set([...batchAdded, ...(excludedAdded ?? []), ...confirmedCopies.map(d => d.to), ...mappedDowngraded.map(d => d.to)])]
      .filter(p => excludedFn(p) && !alreadyHeldTo.has(p));
    if (excTargets.length > 0) {
      const matchedExc = new Map<string, SyncRename>();
      await computeDbOnlyInheritedLabels(engine, {
        sourceId: sid,
        scope,
        syncImportRoot: importRoot ?? originRoot,
        targetPaths: excTargets,
        confirmedCopies,
        downgraded: mappedDowngraded,
        disappearedOrigins,
        modifiedOrigins: modOrigins,
        runningOrigins,
        holds,
        onMatch: (dest, ref) => { if (!matchedExc.has(dest)) matchedExc.set(dest, ref); },
      });
      for (const [dest, ref] of matchedExc) {
        storageInvalidRenames.push({ from: ref.sourcePath, to: dest, oldSlug: ref.slug, reason: 'ignored', key: 'excluded_copy', copyOf: ref });
      }
    }
  }
  return { storageInvalidKeptCount, storageInvalidRenames };
}

export interface SkippedOriginUnknownPair {
  readonly from: string;
  readonly to: string;
  readonly oldSlug: string;
  readonly key?: string;
  readonly renameFromOverride?: SyncRename;
  readonly renameOrigins?: ReadonlyArray<SyncRename>;
}

export interface ReplayFullSyncDbOnlyResult {
  readonly heldPaths: string[];
  readonly handledPaths: string[];
  readonly storageInvalidKept: number;
  readonly failedFiles: Array<{ path: string; error: string; storageInvalid?: boolean; noAutoSkip?: boolean }>;
  readonly hasStorageInvalidFailure: boolean;
  readonly hasNoAutoSkipFailure: boolean;
  readonly inheritedLabelsByPath?: ReadonlyMap<string, Record<string, unknown>>;
  readonly replayCkptKey?: OpCheckpointKey;
  readonly headReplayCkptKey?: OpCheckpointKey;
  readonly movedPairs?: ReadonlyArray<{ from: string; to: string }>;
  readonly workingTreePairs?: ReadonlyArray<{ from: string; to: string }>;
  readonly skippedOriginUnknown?: ReadonlyArray<SkippedOriginUnknownPair>;
}

export function replayCheckpointKey(sourceId: string, commit: string | null | undefined): OpCheckpointKey {
  return { op: 'db-only-full-replay', fingerprint: `${sourceId}:${commit ?? ''}` };
}

export async function loadReplayCheckpoint(
  engine: BrainEngine,
  sourceId: string,
  commits: ReadonlyArray<string | null | undefined>,
): Promise<Map<string, { pageId: number; revision: string }>> {
  const merged = new Map<string, { pageId: number; revision: string }>();
  const seen = new Set<string>();
  for (const c of commits) {
    const fp = c ?? '';
    if (seen.has(fp)) continue;
    seen.add(fp);
    const entries = await loadOpCheckpoint(engine, replayCheckpointKey(sourceId, c));
    for (const [k, v] of parseReplayCheckpoint(entries)) merged.set(k, v);
  }
  return merged;
}

async function listAllSourcePages(engine: BrainEngine, sourceId: string) {
  const all: Awaited<ReturnType<BrainEngine['listPages']>> = [];
  let slugAfter: string | undefined;
  const pageSize = 500;
  for (;;) {
    const batch = await engine.listPages({ sourceId, sort: 'slug', slugAfter, limit: pageSize });
    all.push(...batch);
    if (batch.length < pageSize) break;
    const lastSlug = batch[batch.length - 1]?.slug;
    if (!lastSlug || lastSlug === slugAfter) break;
    slugAfter = lastSlug;
  }
  return all;
}

/**
 * When `last_commit` was amended/pruned so Git cannot diff
 * against it, walks every page in the source (keyset-paged, zero raw SQL) and
 * matches absent `db_only` pages against on-disk Markdown (`.md`/`.mdx`, including
 * excluded paths so they get durable holds). Confirms moves ONLY on strict
 * identity continuity (unique ID + continuity, exact stripped body, or unique
 * title + strong overlap); weaker restricted overlaps hold as ambiguous without
 * ever overwriting an unrelated long-absent DB-only page.
 */
async function recoverUnreadableAnchorDbOnly(
  engine: BrainEngine,
  input: {
    sourceId: string;
    scope: ClassicDbOnlyScope;
    syncImportRoot: string;
    gitContextRoot: string;
    sourceRootMode: boolean;
    untrackedPaths: readonly string[];
    holds: LegacyHolds | null; pagePath: (gitPath: string) => string | null; isExcluded: (modePath: string) => boolean;
  },
): Promise<{
  confirmed: Array<{ from: string; to: string }>;
  ambiguous: Array<{ from: string; to: string }>;
  extraCopies: Array<{ from: string; to: string }>;
}> {
  const confirmed: Array<{ from: string; to: string }> = [];
  const ambiguous: Array<{ from: string; to: string }> = [];
  const extraCopies: Array<{ from: string; to: string }> = [];
  // List skip-worktree paths relative to syncImportRoot so source-root subdirs match p.source_path.
  const skipWorktree = listSkipWorktreePaths(input.syncImportRoot);
  if (skipWorktree === null) return { confirmed, ambiguous, extraCopies };
  const pages = await listAllSourcePages(engine, input.sourceId);
  const liveByPath = new Map<string, (typeof pages)[number]>();
  const dbIdCounts = new Map<string, number>();
  const absentProtected: Array<{ sourcePath: string; slug: string; restricted: boolean; prep: PreparedChainText | null }> = [];
  const absentOrdinary: Array<(typeof pages)[number] & { source_path: string }> = [];
  const absentByPath = new Map<string, { restricted: boolean }>();
  for (const p of pages) {
    if (p.source_path) liveByPath.set(p.source_path, p);
    const fm = p.frontmatter as Record<string, unknown> | undefined;
    const fmId = typeof fm?.id === 'string' && fm.id.trim() ? fm.id.trim() : null;
    if (fmId) dbIdCounts.set(fmId, (dbIdCounts.get(fmId) ?? 0) + 1);
    if (!p.source_path) continue;
    if (classifyPreservedSourcePath(input.syncImportRoot, p.source_path, { gitRoot: input.gitContextRoot, skipWorktree })) continue;
    if (!isOriginAbsentOnDisk(input.syncImportRoot, p.source_path)) continue;
    if (classicDbOnlyVerdict(input.scope, p.slug, { recordedPath: p.source_path }) === false) { absentOrdinary.push({ ...p, source_path: p.source_path }); continue; }
    const body = await readBoundedPageBody(engine, p, CHAIN_HEAD_BYTES);
    const prep = body || p.title ? prepareChainText(body, { title: p.title ?? null, fmId }) : null;
    const restricted = isRestrictedFrontmatter(fm);
    absentProtected.push({ sourcePath: p.source_path, slug: p.slug, restricted, prep });
    absentByPath.set(p.source_path, { restricted });
  }
  if (absentProtected.length === 0) return { confirmed, ambiguous, extraCopies };

  let tracked: string[] = [];
  try {
    const raw = await gitAsync(input.gitContextRoot, ['ls-files', '-z'], { silenceStderr: true, raw: true });
    tracked = raw ? raw.split('\0').filter(Boolean) : [];
  } catch { // silent-read-ok: unreadable ls-files falls back to untracked list
  }
  const diskGitPaths = [...new Set([...tracked, ...input.untrackedPaths])].filter(p => isMarkdownFilePath(p));
  const candidates: Array<{ modePath: string; gitPath: string; isNew: boolean; isDbOnly: boolean }> = [];
  for (const gp of diskGitPaths) {
    const mp = mapGitPathToMode(gp, input.gitContextRoot, input.syncImportRoot, input.sourceRootMode);
    if (!mp) continue;
    const isNew = !liveByPath.has(mp);
    const isDbOnly = classicDbOnlyVerdict(input.scope, resolveSlugForPath(mp), { recordedPath: mp }) !== false;
    if (!isNew && !isDbOnly) continue;
    candidates.push({ modePath: mp, gitPath: gp, isNew, isDbOnly });
  }
  if (candidates.length === 0) return { confirmed, ambiguous, extraCopies };

  const newPrep = new Map<string, PreparedChainText | null>();
  await ensurePreparedTexts(newPrep, input.gitContextRoot, null, candidates.map(c => c.gitPath));
  const candIdCounts = new Map<string, number>();
  for (const c of candidates) {
    const n = newPrep.get(c.gitPath);
    if (n?.fmId) candIdCounts.set(n.fmId, (candIdCounts.get(n.fmId) ?? 0) + 1);
  }
  const liveSelfPrep = new Map<string, PreparedChainText | null>();
  const getLivePrep = async (modePath: string): Promise<PreparedChainText | null> => {
    if (!liveSelfPrep.has(modePath)) {
      const cur = liveByPath.get(modePath);
      const curFm = cur?.frontmatter as Record<string, unknown> | undefined;
      const curId = typeof curFm?.id === 'string' && curFm.id.trim() ? curFm.id.trim() : null;
      const curBody = cur ? await readBoundedPageBody(engine, cur, CHAIN_HEAD_BYTES) : '';
      liveSelfPrep.set(modePath, curBody || cur?.title ? prepareChainText(curBody, { title: cur?.title ?? null, fmId: curId }) : null);
    }
    return liveSelfPrep.get(modePath) ?? null;
  };

  const matchesAbsentOrdinary = createAbsentOrdinaryMatcher(engine, { sourceId: input.sourceId, pageRoot: input.syncImportRoot, gitContextRoot: input.gitContextRoot, holds: input.holds, absentPages: absentOrdinary, pagePath: input.pagePath, isExcluded: input.isExcluded });
  const scored: Array<{ from: string; to: string; score: number }> = [];
  const restrictedFallback: Array<{ from: string; to: string }> = [];
  for (const a of absentProtected) {
    if (!a.prep) continue;
    for (const c of candidates) {
      if (c.modePath === a.sourcePath) continue;
      const n = newPrep.get(c.gitPath);
      if (!n) continue;
      if (a.prep.fmId && n.fmId && a.prep.fmId !== n.fmId) continue;
      const sameId = !!(a.prep.fmId && a.prep.fmId === n.fmId);
      const uniqueId = sameId && (dbIdCounts.get(a.prep.fmId!) ?? 0) === 1 && (candIdCounts.get(n.fmId!) ?? 0) === 1;
      const exactBody = a.prep.exactNorm.length > 0 && a.prep.exactNorm === n.exactNorm;
      // Without git diff history, confirm moves ONLY on verified exact full-text match; hold fuzzy restricted overlaps.
      const confirmScore = uniqueId && exactBody ? 100 : !a.prep.fmId && !n.fmId && exactBody ? 95 : 0;
      if (confirmScore > 0) {
        if (!c.isNew) {
          const curP = await getLivePrep(c.modePath);
          const selfSim = curP ? bagSimilarityScore(curP, n) : 0;
          if (confirmScore <= selfSim) continue;
        }
        scored.push({ from: a.sourcePath, to: c.modePath, score: confirmScore });
      } else if (a.restricted) {
        const sim = Math.max(bagSimilarityScore(a.prep, n), denyBagSimilarityScore(a.prep, n));
        const cont = Math.max(originContainmentScore(a.prep, n), denyOriginContainmentScore(a.prep, n));
        if (sameId || exactBody || sim >= 50 || cont >= 60) {
          if (c.isNew && !sameId && !exactBody && await matchesAbsentOrdinary(c.modePath)) continue;
          if (!c.isNew) {
            const curP = await getLivePrep(c.modePath);
            const selfSim = curP ? Math.max(bagSimilarityScore(curP, n), denyBagSimilarityScore(curP, n)) : 0;
            const overlapScore = sameId || exactBody ? 100 : Math.max(sim, cont >= 60 ? 60 : 0);
            if (overlapScore <= selfSim) continue;
          }
          restrictedFallback.push({ from: a.sourcePath, to: c.modePath });
        }
      }
    }
  }
  scored.sort((x, y) => y.score - x.score);
  const usedFrom = new Set<string>();
  const usedTo = new Set<string>();
  const addExtraCopy = (from: string, to: string) => {
    if (!extraCopies.some(x => x.from === from && x.to === to)) extraCopies.push({ from, to });
  };
  for (const cand of scored) {
    if (usedTo.has(cand.to)) continue;
    if (usedFrom.has(cand.from)) {
      if (absentByPath.get(cand.from)?.restricted) addExtraCopy(cand.from, cand.to);
      continue;
    }
    const tied = scored.some(o => o !== cand && ((o.from === cand.from && !usedTo.has(o.to)) || (o.to === cand.to && !usedFrom.has(o.from))) && o.score === cand.score);
    if (tied) {
      if (!ambiguous.some(x => x.from === cand.from && x.to === cand.to)) ambiguous.push({ from: cand.from, to: cand.to });
      continue;
    }
    confirmed.push({ from: cand.from, to: cand.to });
    usedFrom.add(cand.from);
    usedTo.add(cand.to);
  }
  for (const f of restrictedFallback) {
    if (usedTo.has(f.to)) continue;
    if (usedFrom.has(f.from)) {
      addExtraCopy(f.from, f.to);
      continue;
    }
    if (!ambiguous.some(x => x.from === f.from && x.to === f.to)) ambiguous.push(f);
  }
  return { confirmed, ambiguous, extraCopies };
}

async function executeFullSyncDbOnlyReplays(
  engine: BrainEngine,
  ctx: {
    sid: string;
    syncImportRoot: string;
    gitContextRoot: string;
    dbOnlyScope: ClassicDbOnlyScope;
    holds: LegacyHolds | null;
    replayCkptKey: OpCheckpointKey;
    priorReplays: ReadonlyMap<string, { pageId: number; revision: string }>;
    scoped: ReadonlyArray<{ from: string; to: string }>;
    scopedAmbiguous: ReadonlyArray<{ from: string; to: string }>;
    excludedScoped: ReadonlyArray<{ from: string; to: string }>;
    excludedAmbiguous: ReadonlyArray<{ from: string; to: string }>;
    chainVacated: ReadonlySet<string>;
    ambiguousVacated: ReadonlySet<string>;
    batchConfirmedCopies: Array<{ from: string; to: string }>;
    recordInvalidOrFail: (pair: { from: string; to: string; oldSlug: string; reason?: 'storage_invalid' | 'origin_unknown' | 'ignored'; key?: string; renameFromOverride?: SyncRename; renameOrigins?: ReadonlyArray<SyncRename>; copyOf?: SyncRename }) => Promise<void>;
    heldPaths: string[];
    handledPaths: string[];
    failedFiles: Array<{ path: string; error: string; storageInvalid?: boolean; noAutoSkip?: boolean }>;
    movedFromTo: Map<string, string>;
  },
): Promise<{ storageInvalidKept: number; hasStorageInvalidFailure: boolean; hasNoAutoSkipFailure: boolean }> {
  const { sid, syncImportRoot, gitContextRoot, dbOnlyScope, holds, replayCkptKey, priorReplays, scoped, scopedAmbiguous, excludedScoped, excludedAmbiguous, chainVacated, ambiguousVacated, batchConfirmedCopies, recordInvalidOrFail, heldPaths, handledPaths, failedFiles, movedFromTo } = ctx;
  let storageInvalidKept = 0;
  let hasStorageInvalidFailure = false;
  let hasNoAutoSkipFailure = false;
  const allFromPaths = [...new Set([...scoped, ...scopedAmbiguous, ...excludedScoped, ...excludedAmbiguous].map(r => r.from))];
  const resolved = await resolveSlugsForRemovedPaths(engine, allFromPaths, sid);
  const invalidToHold: Array<{
    from: string; to: string; oldSlug: string; reason: 'storage_invalid' | 'origin_unknown' | 'ignored';
    key?: string; renameFromOverride?: SyncRename; renameOrigins?: ReadonlyArray<SyncRename>; copyOf?: SyncRename; emitNotice: boolean;
  }> = [];
  for (const r of [...excludedScoped, ...excludedAmbiguous]) {
    const excCopy = holds?.existing.get(r.from)?.meta.copy_of;
    if (excCopy && !owedRename(holds!, r.from)) { invalidToHold.push({ from: excCopy.sourcePath, to: r.to, oldSlug: excCopy.slug, reason: 'ignored', key: 'excluded_copy', copyOf: excCopy, emitNotice: false }); continue; }
    const origin = resolveRenameOrigin(resolved.slugs, holds, r.from);
    if (!origin) continue;
    const verdict = classicDbOnlyVerdict(dbOnlyScope, origin.oldSlug, { recordedPath: origin.recordedPath });
    if (verdict === false && !origin.heldOrigin) continue;
    const isAmb = excludedAmbiguous.includes(r);
    invalidToHold.push({
      from: r.from, to: r.to, oldSlug: origin.oldSlug,
      reason: origin.originUnknown || isAmb ? 'origin_unknown' : verdict === 'unknown' ? 'storage_invalid' : 'ignored',
      key: origin.originUnknown ? origin.heldKey : isAmb || verdict === 'unknown' ? undefined : 'excluded_rename',
      renameFromOverride: origin.heldOrigin ?? undefined, renameOrigins: origin.allOrigins, emitNotice: verdict === 'unknown',
    });
  }
  for (const r of scopedAmbiguous) {
    const origin = resolveRenameOrigin(resolved.slugs, holds, r.from);
    if (!origin || !(chainVacated.has(r.from) || ambiguousVacated.has(r.from) || isOriginAbsentOnDisk(syncImportRoot, r.from))) continue;
    const verdict = classicDbOnlyVerdict(dbOnlyScope, origin.oldSlug, { recordedPath: origin.recordedPath });
    if (verdict === false) continue;
    invalidToHold.push({
      from: r.from, to: r.to, oldSlug: origin.oldSlug, reason: verdict === 'unknown' ? 'storage_invalid' : 'origin_unknown',
      renameFromOverride: origin.heldOrigin ?? undefined, renameOrigins: origin.allOrigins, emitNotice: verdict === 'unknown',
    });
  }
  for (const r of resolved.refused) serr(refusedRemovedPathMessage(r));
  const eligible: Array<{ from: string; to: string; oldSlug: string; heldFrom: string | null; heldOrigin: SyncRename | null }> = [];
  for (const r of scoped) {
    // Check priorReplays BEFORE resolveRenameOrigin/verdict so already-replayed inherited out-of-folder moves honor the revision guard even when oldSlug is gone.
    const prior = priorReplays.get(`${r.from}\0${r.to}`);
    if (prior) {
      const newSlug = destinationSlugOf(syncImportRoot, r.to);
      const atNew = newSlug ? await engine.getPage(newSlug, { sourceId: sid }) : null;
      if (atNew && Number(atNew.id) === prior.pageId) {
        if (String(atNew.knowledge_revision ?? '') === prior.revision) {
          handledPaths.push(r.to);
          movedFromTo.set(r.from, r.to);
        } else {
          invalidToHold.push({
            from: r.from, to: r.to, oldSlug: atNew.slug, reason: 'storage_invalid',
            renameFromOverride: { sourcePath: r.from, slug: atNew.slug, pageId: prior.pageId, revision: prior.revision }, emitNotice: false,
          });
        }
        continue;
      }
    }
    const origin = resolveRenameOrigin(resolved.slugs, holds, r.from);
    if (!origin) continue;
    if (origin.originUnknown) {
      invalidToHold.push({
        from: r.from, to: r.to, oldSlug: origin.oldSlug, reason: 'origin_unknown',
        key: origin.heldKey, renameFromOverride: origin.heldOrigin ?? undefined, renameOrigins: origin.allOrigins, emitNotice: false,
      });
      continue;
    }
    const verdict = classicDbOnlyVerdict(dbOnlyScope, origin.oldSlug, { recordedPath: origin.recordedPath });
    const vacated = chainVacated.has(r.from);
    const copyHoldOf = holds?.existing.get(r.from)?.meta.copy_of;
    if (verdict === 'unknown') {
      if (vacated || isOriginAbsentOnDisk(syncImportRoot, r.from)) {
        invalidToHold.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug, reason: 'storage_invalid', renameFromOverride: origin.heldOrigin ?? undefined, renameOrigins: origin.allOrigins, ...(copyHoldOf && !origin.heldOrigin ? { copyOf: copyHoldOf } : {}), emitNotice: true });
        storageInvalidKept++;
      }
      continue;
    }
    if (copyHoldOf && !origin.heldOrigin && !(await engine.getPage(origin.oldSlug, { sourceId: sid }))) continue;
    if (verdict !== true) {
      // Preserve inherited db_only access across subsequent renames outside db_only.
      const origPage = await engine.getPage(origin.oldSlug, { sourceId: sid });
      if (!hasInheritedDbOnlyAccess(origPage?.frontmatter as Record<string, unknown> | undefined)) continue;
      if (!(vacated || isOriginAbsentOnDisk(syncImportRoot, r.from))) {
        batchConfirmedCopies.push({ from: r.from, to: r.to });
        continue;
      }
    } else if (!isWithinDbOnlyMove(verdict, origin.oldSlug, dbOnlyScope, r.to, syncImportRoot, r.from, syncImportRoot, vacated)) {
      if (destinationSlugOf(syncImportRoot, r.to) === normalizeSlug(origin.oldSlug)) {
        invalidToHold.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug, reason: 'origin_unknown', key: 'live_destination', renameFromOverride: origin.heldOrigin ?? undefined, emitNotice: false });
      } else {
        batchConfirmedCopies.push({ from: r.from, to: r.to });
      }
      continue;
    }
    if (origin.heldOrigin && !(await isHeldRenameCurrent(engine, sid, origin.heldOrigin))) {
      invalidToHold.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug, reason: 'storage_invalid', renameFromOverride: origin.heldOrigin, emitNotice: false });
      continue;
    }
    if (!isMarkdownFilePath(r.to)) continue;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- confined by isPathSafe below before any read
    const destFull = join(syncImportRoot, r.to);
    if (!isPathSafe(destFull, gitContextRoot) || classifyClassicFile(syncImportRoot, r.to, gitContextRoot)) continue;
    eligible.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug, heldFrom: origin.heldOrigin ? r.from : null, heldOrigin: origin.heldOrigin });
  }
  for (const item of orderChainedRenames(invalidToHold)) {
    if (item.emitNotice) emitClassicDbOnlyNotices([], [item.oldSlug]);
    await recordInvalidOrFail(item);
  }
  const newReplayEntries: string[] = [];
  for (const r of orderChainedRenames(eligible)) {
    const newSlug = destinationSlugOf(syncImportRoot, r.to);
    if (!newSlug || newSlug === normalizeSlug(r.oldSlug)) continue;
    try {
      // Consult priorReplays before renamePageOntoSlug so an already-replayed chain (b->c, a->b) never false-collides.
      const expected = r.heldOrigin ? { pageId: r.heldOrigin.pageId, revision: r.heldOrigin.revision } : priorReplays.get(`${r.from}\0${r.to}`);
      if (expected) {
        const atNew = await engine.getPage(newSlug, { sourceId: sid });
        if (atNew && Number(atNew.id) === expected.pageId) {
          if (String(atNew.knowledge_revision ?? '') === expected.revision) {
            handledPaths.push(r.to);
            movedFromTo.set(r.from, r.to);
          } else {
            await recordInvalidOrFail({
              from: r.from, to: r.to, oldSlug: r.oldSlug, reason: 'storage_invalid',
              renameFromOverride: r.heldOrigin ?? { sourcePath: r.from, slug: atNew.slug, pageId: expected.pageId, revision: expected.revision },
            });
          }
          continue;
        }
      }
      const liveOld = await engine.getPage(r.oldSlug, { sourceId: sid });
      const outcome = liveOld ? await renamePageOntoSlug(engine, { sourceId: sid, oldSlug: r.oldSlug, newSlug, to: r.to }) : 'noop';
      if (outcome === 'renamed') {
        handledPaths.push(r.to);
        movedFromTo.set(r.from, r.to);
        const moved = await engine.getPage(newSlug, { sourceId: sid });
        if (moved) newReplayEntries.push(JSON.stringify([r.from, r.to, Number(moved.id), String(moved.knowledge_revision ?? '')]));
        if (r.heldFrom && holds) {
          holds.undone.add(r.heldFrom);
          if (!holds.gone.includes(r.heldFrom)) holds.gone.push(r.heldFrom);
          handledPaths.push(r.heldFrom);
        }
      } else if (outcome === 'live_destination') {
        await recordInvalidOrFail({ from: r.from, to: r.to, oldSlug: r.oldSlug, reason: 'origin_unknown', key: 'live_destination', renameFromOverride: r.heldOrigin ?? undefined });
      } else {
        const atNew = await engine.getPage(newSlug, { sourceId: sid });
        const verified = !liveOld && !!atNew && !!expected && Number(atNew.id) === expected.pageId && String(atNew.knowledge_revision ?? '') === expected.revision;
        if (!verified) await recordInvalidOrFail({ from: r.from, to: r.to, oldSlug: r.oldSlug, reason: 'storage_invalid', renameFromOverride: r.heldOrigin ?? undefined });
        else { handledPaths.push(r.to); movedFromTo.set(r.from, r.to); }
      }
    } catch (e) {
      failedFiles.push({ path: r.to, error: `full replay rename ${r.from} -> ${r.to} failed: ${e instanceof Error ? e.message : String(e)}`, storageInvalid: true, noAutoSkip: true });
      hasStorageInvalidFailure = true;
      hasNoAutoSkipFailure = true;
      heldPaths.push(r.to);
      handledPaths.push(r.to);
    }
  }
  if (newReplayEntries.length > 0) {
    await recordCompleted(engine, replayCkptKey, [...(await loadOpCheckpoint(engine, replayCkptKey)), ...newReplayEntries]);
  }
  return { storageInvalidKept, hasStorageInvalidFailure, hasNoAutoSkipFailure };
}

export async function refreshFullSyncReplayCheckpoint(
  engine: BrainEngine,
  input: {
    sourceId: string;
    holdRoot: string;
    replayCkptKey: OpCheckpointKey | undefined;
    movedPairs: ReadonlyArray<{ from: string; to: string }> | undefined;
    failedPaths: ReadonlySet<string>;
  },
): Promise<void> {
  if (!input.replayCkptKey || !input.movedPairs?.length) return;
  const existing = await loadOpCheckpoint(engine, input.replayCkptKey);
  const byPair = new Map<string, string>();
  for (const raw of existing) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length === 4 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        byPair.set(`${parsed[0]}\0${parsed[1]}`, raw);
      }
    } catch { // silent-read-ok: ignore malformed replay checkpoint entry
    }
  }
  let changed = false;
  for (const mp of input.movedPairs) {
    if (input.failedPaths.has(mp.to)) continue;
    const slug = destinationSlugOf(input.holdRoot, mp.to);
    const cur = slug ? await engine.getPage(slug, { sourceId: input.sourceId }) : null;
    if (cur) {
      byPair.set(`${mp.from}\0${mp.to}`, JSON.stringify([mp.from, mp.to, Number(cur.id), String(cur.knowledge_revision ?? '')]));
      changed = true;
    }
  }
  if (changed) await recordCompleted(engine, input.replayCkptKey, [...byPair.values()]);
}

function parseReplayCheckpoint(keys: Iterable<string>): Map<string, { pageId: number; revision: string }> {
  const map = new Map<string, { pageId: number; revision: string }>();
  for (const entry of keys) {
    try {
      const parsed = JSON.parse(entry) as unknown;
      if (!Array.isArray(parsed) || parsed.length !== 4) continue;
      const [from, to, idRaw, revRaw] = parsed;
      const pageId = Number(idRaw);
      if (typeof from === 'string' && typeof to === 'string' && Number.isFinite(pageId)) {
        map.set(`${from}\0${to}`, { pageId, revision: String(revRaw ?? '') });
      }
    } catch { // silent-read-ok: ignore malformed checkpoint entry
    }
  }
  return map;
}

export async function replayFullSyncDbOnlyRenames(
  engine: BrainEngine,
  input: {
    sourceId: string | undefined;
    gitContextRoot: string;
    syncScopeRoot: string;
    slugRootMode: SlugRootMode;
    headCommit: string;
    dbOnlyScope: ClassicDbOnlyScope;
    holds?: LegacyHolds | null;
    exclude?: string[];
    includeGitignored?: boolean;
  },
): Promise<ReplayFullSyncDbOnlyResult> {
  const { sourceId, gitContextRoot, syncScopeRoot, slugRootMode, headCommit, dbOnlyScope, holds = null, exclude, includeGitignored = false } = input;
  const heldPaths: string[] = [];
  const handledPaths: string[] = [];
  const failedFiles: Array<{ path: string; error: string; storageInvalid?: boolean; noAutoSkip?: boolean }> = [];
  let storageInvalidKept = 0;
  let hasStorageInvalidFailure = false;
  let hasNoAutoSkipFailure = false;
  if (!hasClassicDbOnlyConfig(dbOnlyScope)) {
    return { heldPaths, handledPaths, storageInvalidKept, failedFiles, hasStorageInvalidFailure, hasNoAutoSkipFailure };
  }

  const sourceRootMode = slugRootMode === 'source-root';
  const syncImportRoot = sourceRootMode ? syncScopeRoot : gitContextRoot;
  const sid = sourceId ?? DEFAULT_SOURCE_ID;
  const toMode = (gp: string) => mapGitPathToMode(gp, gitContextRoot, syncScopeRoot, sourceRootMode) ?? gp;
  const isExcluded = (p: string): boolean => isExcludedInScope(p, dbOnlyScope, exclude);
  const lastCommit = await readSyncAnchor(engine, sourceId, 'last_commit');
  const replayCkptKey = replayCheckpointKey(sid, lastCommit);
  const headReplayCkptKey = replayCheckpointKey(sid, headCommit);
  const priorReplays = await loadReplayCheckpoint(engine, sid, [lastCommit, headCommit]);
  const { batches: rawBatches, anchorUnreadable, untrackedPaths } = await collectGitDiffBatches(gitContextRoot, lastCommit, headCommit, true, includeGitignored);

  const scopePairs = (list: ReadonlyArray<{ from: string; to: string }>) => list.flatMap(({ from, to }) => {
    const mf = mapGitPathToMode(from, gitContextRoot, syncScopeRoot, sourceRootMode);
    const mt = mapGitPathToMode(to, gitContextRoot, syncScopeRoot, sourceRootMode);
    return mf && mt && mf !== mt ? [{ from: mf, to: mt }] : [];
  });

  let runningOrigins = heldRenameOriginsMap(holds);
  const scopedBatches: Array<{ confirmed: Array<{ from: string; to: string }>; ambiguous: Array<{ from: string; to: string }>; ambiguousVacated: Set<string> }> = [];
  const batchAdded: string[] = [];
  const batchDeleted: Array<{ path: string; gitPath: string; baseCommit: string | null }> = [];
  const batchConfirmedCopies: Array<{ from: string; to: string }> = [];
  const batchDowngraded: Array<{ from: string; to: string }> = [];
  const batchModified: Array<{ path: string; gitPath: string; baseCommit: string | null }> = [];
  const wtBatchPairs: Array<{ from: string; to: string }> = [];
  for (const batch of rawBatches) {
    const detected = await detectConfirmedGitRenames(engine, {
      gitRoot: gitContextRoot,
      baseCommit: batch.base,
      targetCommit: batch.target,
      rawDiff: batch.raw,
      untrackedAdded: batch.untrackedAdded,
      sourceId: sid,
      sourcePathOf: toMode,
      heldRenameOrigins: runningOrigins,
    });
    const mappedAmbVacated = new Set<string>();
    for (const v of detected.ambiguousVacated) {
      const mv = mapGitPathToMode(v, gitContextRoot, syncScopeRoot, sourceRootMode);
      if (mv) mappedAmbVacated.add(mv);
    }
    const batchScoped = scopePairs(detected.renames);
    if (batch.target === null) wtBatchPairs.push(...batchScoped);
    scopedBatches.push({ confirmed: batchScoped, ambiguous: scopePairs(detected.ambiguous), ambiguousVacated: mappedAmbVacated });
    for (const a of detected.added) { const m = mapGitPathToMode(a, gitContextRoot, syncScopeRoot, sourceRootMode); if (m) batchAdded.push(m); }
    for (const d of detected.deleted) { const m = mapGitPathToMode(d, gitContextRoot, syncScopeRoot, sourceRootMode); if (m) batchDeleted.push({ path: m, gitPath: d, baseCommit: batch.base }); }
    for (const d of detected.downgraded) {
      const mf = mapGitPathToMode(d.from, gitContextRoot, syncScopeRoot, sourceRootMode);
      const mt = mapGitPathToMode(d.to, gitContextRoot, syncScopeRoot, sourceRootMode);
      if (mf && mt && mf !== mt) {
        const held = holds ? owedRename(holds, mf) : undefined;
        batchDowngraded.push({ from: held ? held.sourcePath : mf, to: mt });
      }
    }
    for (const m of detected.modified) {
      const mp = mapGitPathToMode(m, gitContextRoot, syncScopeRoot, sourceRootMode);
      if (mp) batchModified.push({ path: mp, gitPath: m, baseCommit: batch.base });
    }
    for (const r of detected.renames) {
      const mt = mapGitPathToMode(r.to, gitContextRoot, syncScopeRoot, sourceRootMode);
      if (mt) batchModified.push({ path: mt, gitPath: r.to, baseCommit: null });
    }
    runningOrigins = extendRenameOrigins(runningOrigins, detected.renames, toMode);
  }
  if (anchorUnreadable) {
    const recovered = await recoverUnreadableAnchorDbOnly(engine, {
      sourceId: sid, scope: dbOnlyScope, syncImportRoot, gitContextRoot, sourceRootMode, untrackedPaths, holds, pagePath: toMode, isExcluded,
    });
    if (recovered.confirmed.length > 0 || recovered.ambiguous.length > 0) {
      scopedBatches.unshift({ confirmed: recovered.confirmed, ambiguous: recovered.ambiguous, ambiguousVacated: new Set() });
    }
    for (const ec of recovered.extraCopies) batchConfirmedCopies.push(ec);
  }

  const composed = composeScopedRenameBatches(scopedBatches, syncImportRoot);
  for (const c of composed.scopedCopies) batchConfirmedCopies.push(c);
  const chainVacated = chainVacatedOrigins(composed.scoped, syncImportRoot);
  const movedFrom = new Set([...composed.scoped, ...composed.scopedAmbiguous].map(r => r.from));
  const keepForReplay = (r: { from: string; to: string }) => {
    if (!holds) return true;
    if (holds.heldPaths.includes(r.to)) return false;
    const owed = owedRename(holds, r.to);
    return !owed || movedFrom.has(r.to) || owed.sourcePath !== r.from;
  };
  const allScoped = composed.scoped.filter(keepForReplay);
  const allAmbiguous = composed.scopedAmbiguous.filter(keepForReplay);
  const excludedScoped = allScoped.filter(r => isExcluded(r.to));
  const excludedAmbiguous = allAmbiguous.filter(r => isExcluded(r.to));
  const scoped = allScoped.filter(r => !isExcluded(r.to));
  const scopedAmbiguous = allAmbiguous.filter(r => !isExcluded(r.to));

  const skippedOriginUnknown: SkippedOriginUnknownPair[] = [];
  const recordInvalidOrFail = async (pair: {
    from: string; to: string; oldSlug: string; reason?: 'storage_invalid' | 'origin_unknown' | 'ignored';
    key?: string; renameFromOverride?: SyncRename; renameOrigins?: ReadonlyArray<SyncRename>; copyOf?: SyncRename;
  }): Promise<void> => {
    const recorded = await holdStorageInvalidRename(engine, holds, { root: syncImportRoot, ...pair });
    if (!recorded) {
      const fail = storageInvalidRenameFailure(pair);
      failedFiles.push(fail);
      if (fail.storageInvalid) hasStorageInvalidFailure = true;
      if (fail.noAutoSkip) hasNoAutoSkipFailure = true;
      if (pair.reason === 'origin_unknown' && pair.key !== 'live_destination') {
        skippedOriginUnknown.push({
          from: pair.from, to: pair.to, oldSlug: pair.oldSlug,
          ...(pair.key ? { key: pair.key } : {}),
          ...(pair.renameFromOverride ? { renameFromOverride: pair.renameFromOverride } : {}),
          ...(pair.renameOrigins ? { renameOrigins: pair.renameOrigins } : {}),
        });
      }
    }
    heldPaths.push(pair.to);
    handledPaths.push(pair.to);
    if (recorded && pair.renameFromOverride && pair.from !== pair.to) handledPaths.push(pair.from);
  };

  const movedFromTo = new Map<string, string>();
  const allFromPaths = [...new Set([...scoped, ...scopedAmbiguous, ...excludedScoped, ...excludedAmbiguous].map(r => r.from))];
  if (allFromPaths.length > 0) {
    const applied = await executeFullSyncDbOnlyReplays(engine, {
      sid, syncImportRoot, gitContextRoot, dbOnlyScope, holds, replayCkptKey, priorReplays,
      scoped, scopedAmbiguous, excludedScoped, excludedAmbiguous, chainVacated,
      ambiguousVacated: composed.ambiguousVacated, batchConfirmedCopies,
      recordInvalidOrFail, heldPaths, handledPaths, failedFiles, movedFromTo,
    });
    storageInvalidKept += applied.storageInvalidKept;
    if (applied.hasStorageInvalidFailure) hasStorageInvalidFailure = true;
    if (applied.hasNoAutoSkipFailure) hasNoAutoSkipFailure = true;
  }
  // Sweep remaining priorReplays for full-sync D+A retries and refresh checkpoint when sync itself re-imports.
  const checkedPriorPairs: Array<{ from: string; to: string }> = [];
  if (priorReplays.size > 0) {
    const handledNow = new Set(handledPaths);
    for (const [k, prior] of priorReplays) {
      const sepIdx = k.indexOf('\0');
      if (sepIdx <= 0) continue;
      const pFrom = k.slice(0, sepIdx), pTo = k.slice(sepIdx + 1);
      if (handledNow.has(pTo) || isExcluded(pTo) || isOriginAbsentOnDisk(syncImportRoot, pTo)) continue;
      const dSlug = destinationSlugOf(syncImportRoot, pTo);
      const atNew = dSlug ? await engine.getPage(dSlug, { sourceId: sid }) : null;
      if (!atNew || Number(atNew.id) !== prior.pageId) continue;
      if (String(atNew.knowledge_revision ?? '') !== prior.revision) {
        await recordInvalidOrFail({ from: pFrom, to: pTo, oldSlug: atNew.slug, reason: 'storage_invalid', renameFromOverride: { sourcePath: pFrom, slug: atNew.slug, pageId: prior.pageId, revision: prior.revision } });
        handledNow.add(pTo);
      } else {
        checkedPriorPairs.push({ from: pFrom, to: pTo });
      }
    }
  }
  const remapMoved = (p: string): string => movedFromTo.get(p) ?? p;
  const remappedOrigins = new Map<string, HeldOriginInfo>(runningOrigins);
  for (const [from, to] of movedFromTo) {
    remappedOrigins.set(from, { sourcePath: to, slug: destinationSlugOf(syncImportRoot, to) || resolveSlugForPath(to) });
  }
  for (const [k, info] of runningOrigins) {
    const moved = movedFromTo.get(info.sourcePath);
    if (moved) remappedOrigins.set(k, { ...info, sourcePath: moved, slug: destinationSlugOf(syncImportRoot, moved) || resolveSlugForPath(moved) });
  }
  const confirmedTo = new Set(handledPaths);
  const excCopyPairs = [...scoped, ...batchDowngraded].flatMap(p => { const o = holds?.existing.get(p.from)?.meta.copy_of; return o ? [{ from: o.sourcePath, to: p.to }] : []; });
  const remappedConfirmedCopies = [...batchConfirmedCopies, ...excCopyPairs].map(d => ({ from: remapMoved(d.from), to: d.to }));
  const remappedDowngraded = batchDowngraded.map(d => ({ from: remapMoved(d.from), to: d.to }));
  const disappearedForLabels = batchDeleted.filter(d => !movedFrom.has(d.path));
  const modPaths = batchModified.map(m => m.path).filter(p => !confirmedTo.has(p) && !isExcluded(p));
  const allTargets = [...new Set([...batchAdded, ...modPaths, ...batchConfirmedCopies.map(d => d.to), ...batchDowngraded.map(d => d.to)])].filter(p => !confirmedTo.has(p) && !isExcluded(p));
  const inheritedLabelsByPath = allTargets.length > 0
    ? await computeDbOnlyInheritedLabels(engine, {
      sourceId: sid,
      scope: dbOnlyScope,
      syncImportRoot,
      targetPaths: allTargets,
      modifiedTargetPaths: new Set(modPaths),
      confirmedCopies: remappedConfirmedCopies,
      downgraded: remappedDowngraded,
      disappearedOrigins: disappearedForLabels,
      modifiedOrigins: batchModified,
      runningOrigins: remappedOrigins,
      holds,
    })
    : undefined;
  // Durably hold excluded A-only copies so a later unexcluded --full inherits their access labels.
  const excludedTargets = [...new Set([...batchAdded, ...batchConfirmedCopies.map(d => d.to), ...batchDowngraded.map(d => d.to)])]
    .filter(p => !confirmedTo.has(p) && isExcluded(p));
  if (excludedTargets.length > 0) {
    const matchedExc = new Map<string, SyncRename>();
    await computeDbOnlyInheritedLabels(engine, {
      sourceId: sid,
      scope: dbOnlyScope,
      syncImportRoot,
      targetPaths: excludedTargets,
      confirmedCopies: remappedConfirmedCopies,
      downgraded: remappedDowngraded,
      disappearedOrigins: disappearedForLabels,
      modifiedOrigins: batchModified,
      runningOrigins: remappedOrigins,
      holds,
      onMatch: (dest, ref) => { if (!matchedExc.has(dest)) matchedExc.set(dest, ref); },
    });
    for (const [dest, ref] of matchedExc) {
      await recordInvalidOrFail({ from: ref.sourcePath, to: dest, oldSlug: ref.slug, reason: 'ignored', key: 'excluded_copy', copyOf: ref });
    }
  }
  const movedPairs = [...movedFromTo.entries()].map(([from, to]) => ({ from, to }));
  for (const cp of checkedPriorPairs) if (!movedFromTo.has(cp.from)) movedPairs.push(cp);
  const movedToSet = new Set(movedFromTo.values());
  const workingTreePairs = wtBatchPairs.filter(p => movedToSet.has(p.to));
  return {
    heldPaths,
    handledPaths,
    storageInvalidKept,
    failedFiles,
    hasStorageInvalidFailure,
    hasNoAutoSkipFailure,
    replayCkptKey,
    headReplayCkptKey,
    movedPairs,
    workingTreePairs,
    ...(skippedOriginUnknown.length > 0 ? { skippedOriginUnknown } : {}),
    ...(inheritedLabelsByPath?.size ? { inheritedLabelsByPath } : {}),
  };
}
