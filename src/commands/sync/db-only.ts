/**
 * Classic (unmanaged) sync `storage.db_only` delete protection (#13034, parity
 * with managed sync's `retireDbOnlyDeletes` #7324 / #8007 / #8015).
 *
 * Pure scope/verdict evaluation lives in `src/core/persistence/source-storage.ts`
 * so sync, import, doctor, and restore share one source of truth without
 * core -> commands edges.
 */
import { lstatSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { classifyClassicFile } from '../../core/classic-file-holds.ts';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { rethrowCapabilityRefusal } from '../../core/engine-capability-refusal.ts';
import { DELETE_BATCH_SIZE } from '../../core/engine-constants.ts';
import { parseMarkdown } from '../../core/markdown.ts';
import { readSourceFileSync } from '../../core/minions/source-filesystem.ts';
import { isPathContained, relativeEscapesRoot, resolvedPrefixContained } from '../../core/path-confine.ts';
import {
  classicDbOnlyVerdict,
  hasClassicDbOnlyConfig,
  type ClassicDbOnlyScope,
  type ClassicDbOnlyVerdictOpts,
  type DbOnlyVerdict,
} from '../../core/persistence/source-storage.ts';
import { readSyncAnchor, type SlugRootMode } from '../../core/sync-anchor.ts';
import { gitAsync, gitRelativePath, isPathSafe } from '../../core/sync-git.ts';
import { DEFAULT_SOURCE_ID, resolveSlugForPath, slugifyPath } from '../../core/sync.ts';
import { normalizeSlug } from '../../core/utils.ts';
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
 * Mirrors `importFromFile`'s canonical DB slug resolution (normalization-equivalent
 * explicit frontmatter `slug:` restore, empty-path fallback, `.md`/`.mdx`, and
 * lowercase/NFC `normalizeSlug`) so preflight, rename, and held-replay guards agree
 * with the importer on the exact canonical target key.
 */
export function destinationSlugOf(importRoot: string | undefined, relPath: string): string {
  const pathSlug = resolveSlugForPath(relPath);
  if (!importRoot || !/\.mdx?$/i.test(relPath)) return normalizeSlug(pathSlug);
  try {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- importRoot is the verified sync root and isPathContained confines relPath beneath it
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

/**
 * True only when the origin path is genuinely absent from disk (ENOENT/ENOTDIR),
 * distinguishing a real `git mv` from a paired `git rm --cached` + identical copy
 * where the untracked origin still sits on disk. Fails closed (false) on any other
 * stat error or when root/path is unavailable.
 */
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

/**
 * True when both ends of a genuine file move (origin absent on disk) are durably
 * declared `storage.db_only` (`true`, never `'unknown'`) with distinct canonical
 * slugs, so moving the row in place preserves its identity and DB-only privacy
 * labels rather than creating an unlabelled duplicate copy.
 */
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
  if (originPath !== undefined && !originVacatedByChain && !isOriginAbsentOnDisk(originRoot, originPath)) return false;
  const destSlug = destinationSlugOf(importRoot, destPath);
  if (destSlug === normalizeSlug(originSlug)) return false;
  return classicDbOnlyVerdict(destScope, destSlug, { recordedPath: destPath }) === true;
}

/**
 * Paths in a rename batch whose origin is vacated because another rename in the
 * same batch moves into it AND the chain's root origin is genuinely absent on disk
 * (never a cycle and never an untracked-on-disk `git rm --cached` copy).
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
    if (!seen.has(cur) && isOriginAbsentOnDisk(originRoot, cur)) vacated.add(r.from);
  }
  return vacated;
}

/**
 * Topologically orders chained renames (e.g. `b -> c` before `a -> b`) so each
 * destination slug is vacated before the next rename moves into it, preserving
 * page IDs and DB-only visibility labels across chained commits.
 */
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
  const originRoot = originScope.slugRootMode === 'source-root' ? originScope.syncScopeRoot : originScope.gitContextRoot;
  const vacated = chainVacatedOrigins(renames, originRoot);
  const remaining: T[] = [];
  const dbOnlyKept: T[] = [];
  const storageInvalidKept: T[] = [];
  for (const r of renames) {
    const originSlug = storedSlugs.get(r.from) ?? resolveSlugForPath(r.from);
    const verdict = classicDbOnlyVerdict(originScope, originSlug, { recordedPath: r.from });
    if (verdict === true && isWithinDbOnlyMove(verdict, originSlug, destScope, r.to, importRoot, r.from, originRoot, vacated.has(r.from))) {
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

/**
 * Promote chained in-tier `db_only` renames (e.g. `p2 -> p3` and `p1 -> p2` in
 * one commit) that plain `git diff -M` reports as `D p1 + M p2 + A p3` because
 * `p2` was rewritten in place. Runs `git diff -M -B` only when all three buckets
 * are non-empty and `storage.db_only` is configured.
 */
async function gitBlobOidsAtCommit(
  gitRoot: string,
  commit: string,
  gitPaths: readonly string[],
): Promise<Map<string, string>> {
  const oids = new Map<string, string>();
  if (gitPaths.length === 0) return oids;
  let raw = '';
  try {
    raw = await gitAsync(gitRoot, ['ls-tree', '-z', commit, '--', ...gitPaths], { silenceStderr: true, raw: true });
  } catch { // silent-read-ok: unreachable commit leaves chained-rename promotion inactive
    return oids;
  }
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) continue;
    const parts = entry.slice(0, tab).split(' ');
    const oid = parts[2];
    const path = entry.slice(tab + 1);
    if (oid && path) oids.set(path, oid);
  }
  return oids;
}

async function promoteChainedDbOnlyRenames(
  engine: BrainEngine,
  filtered: { added: string[]; modified: string[]; deleted: string[]; renamed: Array<{ from: string; to: string }> },
  renameOriginInScope: boolean[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
  importRoot: string | undefined,
  gitRange: { lastCommit: string; pin: string },
): Promise<void> {
  if (!filtered.deleted.length || !filtered.modified.length || !filtered.added.length) return;
  if (!hasClassicDbOnlyConfig(scope)) return;
  const sourceRootMode = scope.slugRootMode === 'source-root';
  const scopePrefix = sourceRootMode ? gitRelativePath(scope.gitContextRoot, scope.syncScopeRoot) : '';
  const toGitPath = (p: string) => (scopePrefix ? `${scopePrefix}/${p}` : p);
  const fromPaths = [...filtered.deleted, ...filtered.modified];
  const toPaths = [...filtered.modified, ...filtered.added];
  const [oldOids, newOids] = await Promise.all([
    gitBlobOidsAtCommit(scope.gitContextRoot, gitRange.lastCommit, fromPaths.map(toGitPath)),
    gitBlobOidsAtCommit(scope.gitContextRoot, gitRange.pin, toPaths.map(toGitPath)),
  ]);
  const oldByOid = new Map<string, string[]>();
  for (const p of fromPaths) {
    const oid = oldOids.get(toGitPath(p));
    if (!oid) continue;
    const list = oldByOid.get(oid) ?? [];
    list.push(p);
    oldByOid.set(oid, list);
  }
  const newByOid = new Map<string, string[]>();
  for (const p of toPaths) {
    const oid = newOids.get(toGitPath(p));
    if (!oid) continue;
    const list = newByOid.get(oid) ?? [];
    list.push(p);
    newByOid.set(oid, list);
  }
  const candidates: Array<{ from: string; to: string }> = [];
  for (const [oid, olds] of oldByOid) {
    const news = newByOid.get(oid);
    if (olds.length === 1 && news?.length === 1 && olds[0] !== news[0]) {
      candidates.push({ from: olds[0]!, to: news[0]! });
    }
  }
  if (candidates.length < 2) return;
  const originRoot = sourceRootMode ? scope.syncScopeRoot : scope.gitContextRoot;
  const vacated = chainVacatedOrigins(candidates, originRoot);
  if (vacated.size === 0) return;
  // Keep only renames that belong to a valid chain (either their origin is vacated or their destination vacates another).
  const chainLinks = candidates.filter(r => vacated.has(r.from) || vacated.has(r.to));
  const storedSlugs = await resolveStoredSlugs(engine, chainLinks.map(r => r.from), sourceId);
  const promoted = chainLinks.filter((r) => {
    const originSlug = storedSlugs.get(r.from) ?? resolveSlugForPath(r.from);
    const verdict = classicDbOnlyVerdict(scope, originSlug, { recordedPath: r.from });
    return isWithinDbOnlyMove(verdict, originSlug, scope, r.to, importRoot, r.from, originRoot, vacated.has(r.from));
  });
  if (promoted.length < 2) return;
  const promotedFrom = new Set(promoted.map(r => r.from));
  const promotedTo = new Set(promoted.map(r => r.to));
  filtered.deleted = filtered.deleted.filter(p => !promotedFrom.has(p));
  filtered.modified = filtered.modified.filter(p => !promotedFrom.has(p) && !promotedTo.has(p));
  filtered.added = filtered.added.filter(p => !promotedTo.has(p));
  for (const r of promoted) {
    filtered.renamed.push(r);
    renameOriginInScope.push(true);
  }
}

export async function applyPreflightDbOnlyProtection<R extends { readonly from: string; readonly to: string }>(
  engine: BrainEngine,
  filtered: { added: string[]; modified?: string[]; deleted: string[]; renamed: R[] },
  renameOriginInScope: boolean[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
  importRoot?: string,
  gitRange?: { lastCommit: string; pin: string },
): Promise<number> {
  if (gitRange && filtered.modified) {
    await promoteChainedDbOnlyRenames(engine, filtered as { added: string[]; modified: string[]; deleted: string[]; renamed: Array<{ from: string; to: string }> }, renameOriginInScope, sourceId, scope, importRoot, gitRange);
  }
  let storageInvalidKeptCount = 0;
  if (filtered.deleted.length > 0) {
    const keptDeletes = await filterPreflightDbOnlyDeletes(engine, filtered.deleted, sourceId, scope);
    filtered.deleted = keptDeletes.remaining;
    storageInvalidKeptCount += keptDeletes.storageInvalidKept.length;
  }
  if (filtered.renamed.length > 0) {
    const inScopeRenames = filtered.renamed.filter((_, i) => renameOriginInScope[i]);
    const outOfScopeRenames = filtered.renamed.filter((_, i) => !renameOriginInScope[i]);
    const inScopeOriginRoot = scope.slugRootMode === 'source-root' ? scope.syncScopeRoot : scope.gitContextRoot;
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
      ...inScopeRes.partition.dbOnlyKept.map(r => ({ r, slug: inScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from), invalid: false, originRoot: inScopeOriginRoot })),
      ...inScopeRes.partition.storageInvalidKept.map(r => ({ r, slug: inScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from), invalid: true, originRoot: inScopeOriginRoot })),
      ...outScopeRes.partition.dbOnlyKept.map(r => ({ r, slug: outScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from), invalid: false, originRoot: scope.gitContextRoot })),
      ...outScopeRes.partition.storageInvalidKept.map(r => ({ r, slug: outScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from), invalid: true, originRoot: scope.gitContextRoot })),
    ];
    if (protectedRenames.length > 0) {
      filtered.renamed = [...inScopeRes.partition.remaining, ...outScopeRes.partition.remaining];
      storageInvalidKeptCount += inScopeRes.partition.storageInvalidKept.length + outScopeRes.partition.storageInvalidKept.length;
      const addedSet = new Set(filtered.added);
      for (const { r, slug, invalid, originRoot } of protectedRenames) {
        if (invalid && isOriginAbsentOnDisk(originRoot, r.from)) {
          serr(`\n  WARNING: held renamed destination ${r.to} (from ${r.from}) because gbrain.yml's storage config is invalid or ambiguous about db_only; keeping the existing page and labels intact until gbrain.yml is fixed.`);
          continue;
        }
        if (destinationSlugOf(importRoot, r.to) === normalizeSlug(slug)) {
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

function parseRawDiffTreeRenames(raw: string): Array<{ from: string; to: string }> {
  const tokens = raw.split('\0');
  const renames: Array<{ from: string; to: string }> = [];
  const oldByOid = new Map<string, string[]>();
  const newByOid = new Map<string, string[]>();
  let sawD = false;
  let sawM = false;
  let sawA = false;
  for (let i = 0; i < tokens.length; ) {
    const meta = tokens[i++] ?? '';
    if (!meta || !meta.startsWith(':')) continue;
    const parts = meta.slice(1).split(' ');
    const oldOid = parts[2] ?? '';
    const newOid = parts[3] ?? '';
    const status = parts[4] ?? '';
    if (status.startsWith('R') || status.startsWith('C')) {
      const from = tokens[i++] ?? '';
      const to = tokens[i++] ?? '';
      if (status.startsWith('R') && from && to) renames.push({ from, to });
    } else {
      const path = tokens[i++] ?? '';
      if (!path) continue;
      if (status === 'D') { sawD = true; if (oldOid) oldByOid.set(oldOid, [...(oldByOid.get(oldOid) ?? []), path]); }
      else if (status === 'M') {
        sawM = true;
        if (oldOid) oldByOid.set(oldOid, [...(oldByOid.get(oldOid) ?? []), path]);
        if (newOid) newByOid.set(newOid, [...(newByOid.get(newOid) ?? []), path]);
      } else if (status === 'A') { sawA = true; if (newOid) newByOid.set(newOid, [...(newByOid.get(newOid) ?? []), path]); }
    }
  }
  if (sawD && sawM && sawA) {
    for (const [oid, olds] of oldByOid) {
      const news = newByOid.get(oid);
      if (olds.length === 1 && news?.length === 1 && olds[0] !== news[0]) {
        renames.push({ from: olds[0]!, to: news[0]! });
      }
    }
  }
  return renames;
}

/**
 * #13034: before `sync --full` walks the tree, replay genuine git-detected
 * in-tier `db_only -> db_only` renames since the source's last anchor commit so
 * renamed files (including those without `frontmatter.id` or edited alongside the
 * move) move their DB rows in place and keep DB-only `visibility: private` labels
 * instead of publishing unlabelled duplicate copies.
 */
export async function replayFullSyncDbOnlyRenames(
  engine: BrainEngine,
  input: {
    sourceId: string | undefined;
    gitContextRoot: string;
    syncScopeRoot: string;
    slugRootMode: SlugRootMode;
    headCommit: string;
    dbOnlyScope: ClassicDbOnlyScope;
  },
): Promise<void> {
  const { sourceId, gitContextRoot, syncScopeRoot, slugRootMode, headCommit, dbOnlyScope } = input;
  if (!hasClassicDbOnlyConfig(dbOnlyScope)) return;
  const lastCommit = await readSyncAnchor(engine, sourceId, 'last_commit');
  if (!lastCommit || lastCommit === headCommit) return;
  let rawDiff = '';
  try {
    rawDiff = await gitAsync(gitContextRoot, ['diff-tree', '-r', '-M', '-B', '-z', lastCommit, headCommit], { silenceStderr: true, raw: true });
  } catch { // silent-read-ok: unreachable/amended anchor falls back to import-identity pure-move detection
    return;
  }
  const gitRenames = parseRawDiffTreeRenames(rawDiff);
  if (gitRenames.length === 0) return;

  const sourceRootMode = slugRootMode === 'source-root';
  const syncImportRoot = sourceRootMode ? syncScopeRoot : gitContextRoot;
  const scoped = gitRenames.flatMap(({ from, to }) => {
    if (!sourceRootMode) {
      if (syncScopeRoot !== gitContextRoot) {
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- git diff paths joined under verified gitContextRoot and checked via relativeEscapesRoot
        const relFrom = gitRelativePath(syncScopeRoot, join(gitContextRoot, from));
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- git diff paths joined under verified gitContextRoot and checked via relativeEscapesRoot
        const relTo = gitRelativePath(syncScopeRoot, join(gitContextRoot, to));
        if (relativeEscapesRoot(relFrom) || relativeEscapesRoot(relTo)) return [];
      }
      return [{ from, to }];
    }
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- git diff paths joined under verified gitContextRoot and checked via relativeEscapesRoot
    const relFrom = gitRelativePath(syncScopeRoot, join(gitContextRoot, from));
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- git diff paths joined under verified gitContextRoot and checked via relativeEscapesRoot
    const relTo = gitRelativePath(syncScopeRoot, join(gitContextRoot, to));
    if (relativeEscapesRoot(relFrom) || relativeEscapesRoot(relTo)) return [];
    return [{ from: relFrom, to: relTo }];
  });
  if (scoped.length === 0) return;

  const storedSlugs = await resolveStoredSlugs(engine, scoped.map(r => r.from), sourceId);
  const vacated = chainVacatedOrigins(scoped, syncImportRoot);
  const eligible = orderChainedRenames(scoped.filter((r) => {
    const originSlug = storedSlugs.get(r.from) ?? resolveSlugForPath(r.from);
    if (!originSlug) return false;
    const verdict = classicDbOnlyVerdict(dbOnlyScope, originSlug, { recordedPath: r.from });
    if (!isWithinDbOnlyMove(verdict, originSlug, dbOnlyScope, r.to, syncImportRoot, r.from, syncImportRoot, vacated.has(r.from))) return false;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- confined by isPathSafe below before any read
    const destFull = join(syncImportRoot, r.to);
    if (!isPathSafe(destFull, gitContextRoot)) return false;
    return !classifyClassicFile(syncImportRoot, r.to, gitContextRoot);
  }));
  const sid = sourceId ?? DEFAULT_SOURCE_ID;
  for (const r of eligible) {
    const oldSlug = storedSlugs.get(r.from) ?? resolveSlugForPath(r.from);
    const newSlug = destinationSlugOf(syncImportRoot, r.to);
    if (!oldSlug || !newSlug || newSlug === normalizeSlug(oldSlug)) continue;
    try {
      await renamePageOntoSlug(engine, { sourceId: sid, oldSlug, newSlug, to: r.to });
    } catch { // silent-read-ok: full-sync walk handles any destination that could not move cleanly
    }
  }
}
