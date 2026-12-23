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
import {
  gitAsync,
  gitRelativePath,
  isPathSafe,
  refusedRemovedPathMessage,
  resolveSlugsForRemovedPaths,
} from '../../core/sync-git.ts';
import { confirmRenameIdentities, frontmatterIdentity } from '../../core/sync-rename-identity.ts';
import { DEFAULT_SOURCE_ID, resolveSlugForPath, slugifyPath } from '../../core/sync.ts';
import { normalizeSlug } from '../../core/utils.ts';
import { holdStorageInvalidRename, owedRename, type LegacyHolds } from './holds.ts';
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
  const resolved = await resolveSlugsForRemovedPaths(engine, renames.map(r => r.from), sourceId ?? DEFAULT_SOURCE_ID);
  const storedSlugs = resolved.slugs;
  const originRoot = originScope.slugRootMode === 'source-root' ? originScope.syncScopeRoot : originScope.gitContextRoot;
  const vacated = chainVacatedOrigins(renames, originRoot);
  const remaining: T[] = [];
  const dbOnlyKept: T[] = [];
  const storageInvalidKept: T[] = [];
  for (const r of renames) {
    const originSlug = storedSlugs.get(r.from);
    if (!originSlug) {
      remaining.push(r);
      continue;
    }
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

export interface StorageInvalidRename {
  readonly from: string;
  readonly to: string;
  readonly oldSlug: string;
}

export interface PreflightDbOnlyOutcome {
  readonly storageInvalidKeptCount: number;
  readonly storageInvalidRenames: StorageInvalidRename[];
}

interface ParsedDiffEntries {
  renames: Array<{ from: string; to: string; similarity: number }>;
  deleted: Array<{ path: string; oldOid: string }>;
  modified: Array<{ path: string; oldOid: string; newOid: string }>;
  added: Array<{ path: string; newOid: string }>;
}

function parseRawDiffEntries(raw: string): ParsedDiffEntries {
  const tokens = raw.split('\0');
  const renames: Array<{ from: string; to: string; similarity: number }> = [];
  const deleted: Array<{ path: string; oldOid: string }> = [];
  const modified: Array<{ path: string; oldOid: string; newOid: string }> = [];
  const added: Array<{ path: string; newOid: string }> = [];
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
      const sim = Number.parseInt(status.slice(1), 10);
      if (status.startsWith('R') && from && to) renames.push({ from, to, similarity: Number.isFinite(sim) ? sim : 100 });
    } else {
      const path = tokens[i++] ?? '';
      if (!path) continue;
      if (status === 'D') deleted.push({ path, oldOid });
      else if (status === 'M') modified.push({ path, oldOid, newOid });
      else if (status === 'A') added.push({ path, newOid });
    }
  }
  return { renames, deleted, modified, added };
}

function tokenBag(text: string): Map<string, number> {
  const bag = new Map<string, number>();
  const words = text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  for (const w of words) bag.set(w, (bag.get(w) ?? 0) + 1);
  return bag;
}

function textSimilarityScore(a: string, b: string): number {
  if (a === b) return 100;
  const bagA = tokenBag(a);
  const bagB = tokenBag(b);
  let totalA = 0;
  let totalB = 0;
  let overlap = 0;
  for (const [k, c] of bagA) {
    totalA += c;
    const cb = bagB.get(k);
    if (cb) overlap += Math.min(c, cb);
  }
  for (const c of bagB.values()) totalB += c;
  if (totalA === 0 || totalB === 0) return 0;
  return Math.round((200 * overlap) / (totalA + totalB));
}

async function readGitTextAt(gitRoot: string, commit: string | null, gitPath: string): Promise<string | null> {
  if (commit === null) {
    try {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- gitPath is from git diff-index and confined by isPathContained
      const abs = join(gitRoot, gitPath);
      return isPathContained(abs, gitRoot) ? readSourceFileSync(abs, 'utf-8') : null;
    } catch { // silent-read-ok: missing working-tree file simply yields no chain candidate
      return null;
    }
  }
  try {
    return await gitAsync(gitRoot, ['show', `${commit}:${gitPath}`], { silenceStderr: true, raw: true });
  } catch { // silent-read-ok: missing git blob simply yields no chain candidate
    return null;
  }
}

/**
 * Matches chained renames Git's `-B` did not break (e.g. exact OID swaps or
 * small <400B edited files where Git skips break detection). Requires unique
 * 1:1 matching strictly stronger than in-place self-similarity for any modified
 * path involved; callers still pass every pair through `confirmRenameIdentities`.
 */
async function matchUnbrokenChainPairs(
  gitRoot: string,
  baseCommit: string,
  targetCommit: string | null,
  entries: ParsedDiffEntries,
): Promise<{ pairs: Array<{ from: string; to: string; similarity: number }>; ambiguous: Array<{ from: string; to: string }> }> {
  const pairs: Array<{ from: string; to: string; similarity: number }> = [];
  const ambiguous: Array<{ from: string; to: string }> = [];
  if (entries.modified.length === 0 || (entries.deleted.length === 0 && entries.added.length === 0)) return { pairs, ambiguous };
  const usedFrom = new Set<string>();
  const usedTo = new Set<string>();
  const oldByOid = new Map<string, string[]>();
  const newByOid = new Map<string, string[]>();
  for (const d of entries.deleted) if (d.oldOid) oldByOid.set(d.oldOid, [...(oldByOid.get(d.oldOid) ?? []), d.path]);
  for (const m of entries.modified) {
    if (m.oldOid) oldByOid.set(m.oldOid, [...(oldByOid.get(m.oldOid) ?? []), m.path]);
    if (m.newOid) newByOid.set(m.newOid, [...(newByOid.get(m.newOid) ?? []), m.path]);
  }
  for (const a of entries.added) if (a.newOid) newByOid.set(a.newOid, [...(newByOid.get(a.newOid) ?? []), a.path]);
  for (const [oid, olds] of oldByOid) {
    const news = newByOid.get(oid);
    if (olds.length === 1 && news?.length === 1 && olds[0] !== news[0]) {
      pairs.push({ from: olds[0]!, to: news[0]!, similarity: 100 });
      usedFrom.add(olds[0]!);
      usedTo.add(news[0]!);
    }
  }
  const remFrom = [...entries.deleted.map(d => d.path), ...entries.modified.map(m => m.path)].filter(p => !usedFrom.has(p));
  const remTo = [...entries.modified.map(m => m.path), ...entries.added.map(a => a.path)].filter(p => !usedTo.has(p));
  const modSet = new Set(entries.modified.map(m => m.path));
  const hasMod = remFrom.some(p => modSet.has(p)) || remTo.some(p => modSet.has(p));
  if (!hasMod || remFrom.length === 0 || remTo.length === 0 || remFrom.length > 64 || remTo.length > 64) return { pairs, ambiguous };

  const oldText = new Map<string, string>();
  const newText = new Map<string, string>();
  await Promise.all([
    ...new Set([...remFrom, ...remTo.filter(p => modSet.has(p))]).values(),
  ].map(async (p) => {
    const t = await readGitTextAt(gitRoot, baseCommit, p);
    if (t !== null) oldText.set(p, t);
  }));
  await Promise.all([
    ...new Set([...remTo, ...remFrom.filter(p => modSet.has(p))]).values(),
  ].map(async (p) => {
    const t = await readGitTextAt(gitRoot, targetCommit, p);
    if (t !== null) newText.set(p, t);
  }));

  const selfSim = new Map<string, number>();
  for (const m of modSet) {
    const o = oldText.get(m);
    const n = newText.get(m);
    selfSim.set(m, o !== undefined && n !== undefined ? textSimilarityScore(o, n) : 100);
  }
  const scored: Array<{ from: string; to: string; similarity: number }> = [];
  for (const f of remFrom) {
    const o = oldText.get(f);
    if (o === undefined) continue;
    const fId = frontmatterIdentity(o);
    for (const t of remTo) {
      if (f === t || (!modSet.has(f) && !modSet.has(t))) continue;
      const n = newText.get(t);
      if (n === undefined) continue;
      const tId = frontmatterIdentity(n);
      if (fId.id && tId.id && fId.id !== tId.id) continue;
      const sim = fId.id && fId.id === tId.id ? Math.max(85, textSimilarityScore(o, n)) : textSimilarityScore(o, n);
      if (sim < 50) continue;
      if (modSet.has(f) && sim <= (selfSim.get(f) ?? 100)) continue;
      if (modSet.has(t) && sim <= (selfSim.get(t) ?? 100)) continue;
      scored.push({ from: f, to: t, similarity: sim });
    }
  }
  scored.sort((a, b) => b.similarity - a.similarity);
  for (const cand of scored) {
    if (usedFrom.has(cand.from) || usedTo.has(cand.to)) continue;
    const tiedFrom = scored.some(o => o !== cand && o.from === cand.from && !usedTo.has(o.to) && o.similarity === cand.similarity);
    const tiedTo = scored.some(o => o !== cand && o.to === cand.to && !usedFrom.has(o.from) && o.similarity === cand.similarity);
    if (tiedFrom || tiedTo) {
      if (!ambiguous.some(a => a.to === cand.to)) ambiguous.push({ from: cand.from, to: cand.to });
      continue;
    }
    pairs.push(cand);
    usedFrom.add(cand.from);
    usedTo.add(cand.to);
  }
  return { pairs, ambiguous };
}

async function detectConfirmedGitRenames(
  engine: BrainEngine,
  input: {
    gitRoot: string;
    baseCommit: string;
    targetCommit: string | null;
    rawDiff: string;
    sourceId: string;
    sourcePathOf: (gitPath: string) => string;
  },
): Promise<{
  renames: Array<{ from: string; to: string; similarity: number }>;
  ambiguous: Array<{ from: string; to: string }>;
  modifiedGitPaths: Set<string>;
}> {
  const entries = parseRawDiffEntries(input.rawDiff);
  const { pairs: extra, ambiguous } = await matchUnbrokenChainPairs(input.gitRoot, input.baseCommit, input.targetCommit, entries);
  const all = [...entries.renames, ...extra];
  const modifiedGitPaths = new Set(entries.modified.map(m => m.path));
  if (all.length === 0) return { renames: [], ambiguous, modifiedGitPaths };
  const confirmed = await confirmRenameIdentities(
    engine,
    input.gitRoot,
    input.baseCommit,
    input.targetCommit,
    { added: [], modified: [], deleted: [], renamed: all },
    { sourceId: input.sourceId, sourcePathOf: input.sourcePathOf, holdUnreadable: false },
  );
  return {
    renames: confirmed.renamed.map(r => ({ from: r.from, to: r.to, similarity: r.similarity ?? 100 })),
    ambiguous,
    modifiedGitPaths,
  };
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

async function promoteChainedDbOnlyRenames(
  engine: BrainEngine,
  filtered: { added: string[]; modified: string[]; deleted: string[]; renamed: Array<{ from: string; to: string }> },
  renameOriginInScope: boolean[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
  importRoot: string | undefined,
  gitRange: { lastCommit: string; pin: string },
): Promise<StorageInvalidRename[]> {
  if (!filtered.modified.length || (!filtered.deleted.length && !filtered.added.length)) return [];
  if (!hasClassicDbOnlyConfig(scope)) return [];
  let rawDiff = '';
  try {
    rawDiff = await gitAsync(scope.gitContextRoot, ['diff-tree', '-r', '-M', '-B', '-z', gitRange.lastCommit, gitRange.pin], { silenceStderr: true, raw: true });
  } catch { // silent-read-ok: unreachable commit leaves chained-rename promotion inactive
    return [];
  }
  const sourceRootMode = scope.slugRootMode === 'source-root';
  const sid = sourceId ?? DEFAULT_SOURCE_ID;
  const toMode = (gp: string) => mapGitPathToMode(gp, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode) ?? gp;
  const { renames: confirmedGit, ambiguous: ambiguousGit, modifiedGitPaths } = await detectConfirmedGitRenames(engine, {
    gitRoot: scope.gitContextRoot,
    baseCommit: gitRange.lastCommit,
    targetCommit: gitRange.pin,
    rawDiff,
    sourceId: sid,
    sourcePathOf: toMode,
  });
  if (confirmedGit.length === 0 && ambiguousGit.length === 0) return [];

  const delSet = new Set(filtered.deleted);
  const modSet = new Set(filtered.modified);
  const addSet = new Set(filtered.added);
  const mapScoped = (list: ReadonlyArray<{ from: string; to: string }>) => list.flatMap(({ from, to }) => {
    const mf = mapGitPathToMode(from, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
    const mt = mapGitPathToMode(to, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
    if (!mf || !mt || mf === mt) return [];
    if (!(delSet.has(mf) || modSet.has(mf)) || !(modSet.has(mt) || addSet.has(mt))) return [];
    return [{ from: mf, to: mt, fromWasMod: modSet.has(mf) || modifiedGitPaths.has(from) }];
  });
  const candidates = mapScoped(confirmedGit);
  const ambiguous = mapScoped(ambiguousGit);
  if (candidates.length === 0 && ambiguous.length === 0) return [];

  const originRoot = sourceRootMode ? scope.syncScopeRoot : scope.gitContextRoot;
  const chainVacated = chainVacatedOrigins(candidates, originRoot);
  const resolved = await resolveSlugsForRemovedPaths(engine, [...new Set([...candidates, ...ambiguous].map(c => c.from))], sid);
  const promoted: Array<{ from: string; to: string }> = [];
  const invalidHeld: StorageInvalidRename[] = [];
  for (const r of candidates) {
    const originSlug = resolved.slugs.get(r.from);
    if (!originSlug) continue;
    const verdict = classicDbOnlyVerdict(scope, originSlug, { recordedPath: r.from });
    const vacated = r.fromWasMod || chainVacated.has(r.from);
    if (verdict === true && isWithinDbOnlyMove(verdict, originSlug, scope, r.to, importRoot, r.from, originRoot, vacated)) {
      promoted.push({ from: r.from, to: r.to });
    } else if (verdict === 'unknown' && (vacated || isOriginAbsentOnDisk(originRoot, r.from))) {
      invalidHeld.push({ from: r.from, to: r.to, oldSlug: originSlug });
    }
  }
  for (const r of ambiguous) {
    const originSlug = resolved.slugs.get(r.from);
    if (!originSlug) continue;
    if (classicDbOnlyVerdict(scope, originSlug, { recordedPath: r.from }) !== false) {
      invalidHeld.push({ from: r.from, to: r.to, oldSlug: originSlug });
    }
  }
  const handledFrom = new Set([...promoted.map(r => r.from), ...invalidHeld.map(r => r.from)]);
  const handledTo = new Set([...promoted.map(r => r.to), ...invalidHeld.map(r => r.to)]);
  if (handledFrom.size === 0) return [];
  filtered.deleted = filtered.deleted.filter(p => !handledFrom.has(p));
  filtered.added = filtered.added.filter(p => !handledTo.has(p));
  filtered.modified = filtered.modified.filter(p => !handledTo.has(p));
  for (const r of promoted) {
    filtered.renamed.push(r);
    renameOriginInScope.push(true);
  }
  return invalidHeld;
}

export async function applyPreflightDbOnlyProtection<R extends { readonly from: string; readonly to: string }>(
  engine: BrainEngine,
  filtered: { added: string[]; modified?: string[]; deleted: string[]; renamed: R[] },
  renameOriginInScope: boolean[],
  sourceId: string | undefined,
  scope: ClassicDbOnlyScope,
  importRoot?: string,
  gitRange?: { lastCommit: string; pin: string },
): Promise<PreflightDbOnlyOutcome> {
  const storageInvalidRenames: StorageInvalidRename[] = [];
  let storageInvalidKeptCount = 0;
  if (gitRange && filtered.modified) {
    const chainInvalid = await promoteChainedDbOnlyRenames(
      engine,
      filtered as { added: string[]; modified: string[]; deleted: string[]; renamed: Array<{ from: string; to: string }> },
      renameOriginInScope,
      sourceId,
      scope,
      importRoot,
      gitRange,
    );
    if (chainInvalid.length > 0) {
      emitClassicDbOnlyNotices([], chainInvalid.map(r => r.from));
      storageInvalidRenames.push(...chainInvalid);
      storageInvalidKeptCount += chainInvalid.length;
    }
  }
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
          storageInvalidRenames.push({ from: r.from, to: r.to, oldSlug: slug });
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
  return { storageInvalidKeptCount, storageInvalidRenames };
}

export interface ReplayFullSyncDbOnlyResult {
  readonly heldPaths: string[];
  readonly storageInvalidKept: number;
}

/**
 * #13034: before `sync --full` walks the tree, replay confirmed git-detected
 * in-tier `db_only -> db_only` renames since the source's last anchor commit
 * (and staged index renames) using `confirmRenameIdentities` and
 * `resolveSlugsForRemovedPaths` (#3942), and durably hold `storage_invalid`
 * rename destinations so `runImport` never publishes unlabelled copies.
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
    holds?: LegacyHolds | null;
  },
): Promise<ReplayFullSyncDbOnlyResult> {
  const { sourceId, gitContextRoot, syncScopeRoot, slugRootMode, headCommit, dbOnlyScope, holds = null } = input;
  const heldPaths: string[] = [];
  let storageInvalidKept = 0;
  if (!hasClassicDbOnlyConfig(dbOnlyScope)) return { heldPaths, storageInvalidKept };

  const sourceRootMode = slugRootMode === 'source-root';
  const syncImportRoot = sourceRootMode ? syncScopeRoot : gitContextRoot;
  const sid = sourceId ?? DEFAULT_SOURCE_ID;
  const toMode = (gp: string) => mapGitPathToMode(gp, gitContextRoot, syncScopeRoot, sourceRootMode) ?? gp;
  const batches: Array<{ base: string; target: string | null; raw: string }> = [];
  const lastCommit = await readSyncAnchor(engine, sourceId, 'last_commit');
  if (lastCommit && lastCommit !== headCommit) {
    try {
      const raw = await gitAsync(gitContextRoot, ['diff-tree', '-r', '-M', '-B', '-z', lastCommit, headCommit], { silenceStderr: true, raw: true });
      if (raw) batches.push({ base: lastCommit, target: headCommit, raw });
    } catch { // silent-read-ok: unreachable anchor skips committed rename replay
    }
  }
  try {
    const staged = await gitAsync(gitContextRoot, ['diff-index', '-r', '-M', '-B', '-z', 'HEAD'], { silenceStderr: true, raw: true });
    if (staged) batches.push({ base: 'HEAD', target: null, raw: staged });
  } catch { // silent-read-ok: unborn/unreadable index skips staged rename replay
  }

  for (const batch of batches) {
    const { renames: confirmedGit, ambiguous: ambiguousGit, modifiedGitPaths } = await detectConfirmedGitRenames(engine, {
      gitRoot: gitContextRoot,
      baseCommit: batch.base,
      targetCommit: batch.target,
      rawDiff: batch.raw,
      sourceId: sid,
      sourcePathOf: toMode,
    });
    const scopePairs = (list: ReadonlyArray<{ from: string; to: string }>) => list.flatMap(({ from, to }) => {
      const mf = mapGitPathToMode(from, gitContextRoot, syncScopeRoot, sourceRootMode);
      const mt = mapGitPathToMode(to, gitContextRoot, syncScopeRoot, sourceRootMode);
      if (!mf || !mt || mf === mt) return [];
      if (holds && (holds.heldPaths.includes(mt) || owedRename(holds, mt))) return [];
      return [{ from: mf, to: mt, fromWasMod: modifiedGitPaths.has(from) }];
    });
    const scoped = scopePairs(confirmedGit);
    const scopedAmbiguous = scopePairs(ambiguousGit);
    if (scoped.length === 0 && scopedAmbiguous.length === 0) continue;

    const resolved = await resolveSlugsForRemovedPaths(engine, [...new Set([...scoped, ...scopedAmbiguous].map(r => r.from))], sid);
    for (const r of scopedAmbiguous) {
      const oldSlug = resolved.slugs.get(r.from);
      if (!oldSlug || classicDbOnlyVerdict(dbOnlyScope, oldSlug, { recordedPath: r.from }) === false) continue;
      await holdStorageInvalidRename(engine, holds, { root: syncImportRoot, from: r.from, to: r.to, oldSlug });
      heldPaths.push(r.to);
    }
    for (const r of resolved.refused) serr(refusedRemovedPathMessage(r));
    const chainVacated = chainVacatedOrigins(scoped, syncImportRoot);
    const eligible: Array<{ from: string; to: string; oldSlug: string }> = [];
    for (const r of scoped) {
      const oldSlug = resolved.slugs.get(r.from);
      if (!oldSlug) continue;
      const verdict = classicDbOnlyVerdict(dbOnlyScope, oldSlug, { recordedPath: r.from });
      const vacated = r.fromWasMod || chainVacated.has(r.from);
      if (verdict === 'unknown') {
        if (vacated || isOriginAbsentOnDisk(syncImportRoot, r.from)) {
          emitClassicDbOnlyNotices([], [oldSlug]);
          await holdStorageInvalidRename(engine, holds, { root: syncImportRoot, from: r.from, to: r.to, oldSlug });
          heldPaths.push(r.to);
          storageInvalidKept++;
        }
        continue;
      }
      if (verdict !== true) continue;
      if (!isWithinDbOnlyMove(verdict, oldSlug, dbOnlyScope, r.to, syncImportRoot, r.from, syncImportRoot, vacated)) {
        if (destinationSlugOf(syncImportRoot, r.to) === normalizeSlug(oldSlug)) heldPaths.push(r.to);
        continue;
      }
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- confined by isPathSafe below before any read
      const destFull = join(syncImportRoot, r.to);
      if (!isPathSafe(destFull, gitContextRoot) || classifyClassicFile(syncImportRoot, r.to, gitContextRoot)) continue;
      eligible.push({ from: r.from, to: r.to, oldSlug });
    }
    for (const r of orderChainedRenames(eligible)) {
      const newSlug = destinationSlugOf(syncImportRoot, r.to);
      if (!newSlug || newSlug === normalizeSlug(r.oldSlug)) continue;
      try {
        const outcome = await renamePageOntoSlug(engine, { sourceId: sid, oldSlug: r.oldSlug, newSlug, to: r.to });
        if (outcome === 'live_destination') heldPaths.push(r.to);
      } catch { // silent-read-ok: hold destination rather than publishing unlabelled copy on move failure
        heldPaths.push(r.to);
      }
    }
  }
  return { heldPaths, storageInvalidKept };
}
