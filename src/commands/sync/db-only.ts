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
import { catFileHeads, confirmRenameIdentities, frontmatterIdentity } from '../../core/sync-rename-identity.ts';
import { DEFAULT_SOURCE_ID, matchesAnyGlob, resolveSlugForPath, slugifyPath } from '../../core/sync.ts';
import { normalizeSlug } from '../../core/utils.ts';
import type { SyncRename } from '../../core/persistence/sync-discovery.ts';
import { heldRenameOriginsMap, holdStorageInvalidRename, isHeldRenameCurrent, owedRename, storageInvalidRenameFailure, type LegacyHolds } from './holds.ts';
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

interface ResolvedRenameOrigin {
  readonly oldSlug: string;
  readonly recordedPath: string;
  readonly heldOrigin: SyncRename | null;
}

function resolveRenameOrigin(
  resolvedSlugs: ReadonlyMap<string, string>,
  holds: LegacyHolds | null | undefined,
  fromPath: string,
): ResolvedRenameOrigin | null {
  const held = holds ? owedRename(holds, fromPath) : undefined;
  if (held) return { oldSlug: held.slug, recordedPath: held.sourcePath, heldOrigin: held };
  const slug = resolvedSlugs.get(fromPath);
  return slug ? { oldSlug: slug, recordedPath: fromPath, heldOrigin: null } : null;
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
    if (!origin) {
      remaining.push(r);
      continue;
    }
    if (origin.heldOrigin) storedSlugs.set(r.from, origin.oldSlug);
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
  emitClassicDbOnlyNotices(
    dbOnlyKept.map(r => r.from),
    storageInvalidKept.map(r => r.from),
  );
  return { partition: { remaining, dbOnlyKept, storageInvalidKept }, storedSlugs, vacated };
}

export interface StorageInvalidRename {
  readonly from: string;
  readonly to: string;
  readonly oldSlug: string;
  readonly reason?: 'storage_invalid' | 'origin_unknown';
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

interface PreparedChainText {
  readonly text: string;
  readonly bag: Map<string, number>;
  readonly total: number;
  readonly fmId: string | null;
}

function prepareChainText(text: string): PreparedChainText {
  const bag = new Map<string, number>();
  const words = text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  for (const w of words) bag.set(w, (bag.get(w) ?? 0) + 1);
  return { text, bag, total: words.length, fmId: frontmatterIdentity(text).id };
}

function bagSimilarityScore(a: PreparedChainText, b: PreparedChainText): number {
  if (a.text === b.text) return 100;
  if (a.total === 0 || b.total === 0) return 0;
  // Exact rounding bound: Math.round(200 * min / (min + max)) >= 50 iff 301 * min >= 99 * max.
  if (Math.min(a.total, b.total) * 301 < Math.max(a.total, b.total) * 99) return 0;
  const [small, big] = a.bag.size <= b.bag.size ? [a.bag, b.bag] : [b.bag, a.bag];
  let overlap = 0;
  for (const [k, c] of small) {
    const cb = big.get(k);
    if (cb) overlap += Math.min(c, cb);
  }
  return Math.round((200 * overlap) / (a.total + b.total));
}

async function ensurePreparedTexts(
  cache: Map<string, PreparedChainText | null>,
  gitRoot: string,
  commit: string | null,
  paths: readonly string[],
): Promise<void> {
  const missing = [...new Set(paths)].filter(p => !cache.has(p));
  if (missing.length === 0) return;
  if (commit === null) {
    for (const p of missing) {
      try {
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- gitPath is from git diff-index and confined by isPathContained
        const abs = join(gitRoot, p);
        const t = isPathContained(abs, gitRoot) ? readSourceFileSync(abs, 'utf-8') : null;
        cache.set(p, t !== null ? prepareChainText(t) : null);
      } catch { // silent-read-ok: missing working-tree file simply yields no chain candidate
        cache.set(p, null);
      }
    }
    return;
  }
  const readable = missing.filter(p => !p.includes('\n'));
  const heads = readable.length ? await catFileHeads(gitRoot, readable.map(p => `${commit}:${p}`)) : [];
  for (const p of missing) cache.set(p, null);
  readable.forEach((p, idx) => {
    const buf = heads[idx];
    if (buf) cache.set(p, prepareChainText(buf.toString('utf8')));
  });
}

function advanceChainOidStep(
  frontier: readonly string[],
  entries: ParsedDiffEntries,
  modSet: ReadonlySet<string>,
  oldOidByPath: ReadonlyMap<string, string>,
  usedFrom: Set<string>,
  usedTo: Set<string>,
  pairs: Array<{ from: string; to: string; similarity: number }>,
  ambiguous: Array<{ from: string; to: string }>,
  visited: Set<string>,
  nextFrontier: string[],
): void {
  const oldByOid = new Map<string, string[]>();
  for (const f of frontier) {
    const oid = oldOidByPath.get(f);
    if (oid && !usedFrom.has(f)) oldByOid.set(oid, [...(oldByOid.get(oid) ?? []), f]);
  }
  if (oldByOid.size === 0) return;
  const newByOid = new Map<string, string[]>();
  for (const m of entries.modified) if (m.newOid && !usedTo.has(m.path)) newByOid.set(m.newOid, [...(newByOid.get(m.newOid) ?? []), m.path]);
  for (const a of entries.added) if (a.newOid && !usedTo.has(a.path)) newByOid.set(a.newOid, [...(newByOid.get(a.newOid) ?? []), a.path]);
  for (const [oid, olds] of oldByOid) {
    const news = (newByOid.get(oid) ?? []).filter(t => olds.some(f => f !== t && (modSet.has(f) || modSet.has(t))));
    if (news.length === 0) continue;
    if (olds.length === 1 && news.length === 1) {
      const f = olds[0]!;
      const t = news[0]!;
      pairs.push({ from: f, to: t, similarity: 100 });
      usedFrom.add(f);
      usedTo.add(t);
      if (modSet.has(t) && !visited.has(t)) { visited.add(t); nextFrontier.push(t); }
    } else {
      for (const t of news) {
        if (!ambiguous.some(a => a.to === t)) ambiguous.push({ from: olds[0]!, to: t });
        if (modSet.has(t) && !visited.has(t)) { visited.add(t); nextFrontier.push(t); }
      }
    }
  }
}

/**
 * Matches chained renames Git's `-B` did not break (e.g. exact OID swaps or
 * small <400B edited files where Git skips break detection). Uses frontier BFS
 * starting strictly from vacated `entries.deleted` origins (never firing on
 * copy+edit when no origin left, and avoiding O(N^2) scans across unrelated
 * modified files). Reads blobs in batched `git cat-file --batch` calls and
 * computes `selfSim` lazily only for candidates hitting similarity >= 50.
 */
async function matchUnbrokenChainPairs(
  gitRoot: string,
  baseCommit: string,
  targetCommit: string | null,
  entries: ParsedDiffEntries,
): Promise<{ pairs: Array<{ from: string; to: string; similarity: number }>; ambiguous: Array<{ from: string; to: string }> }> {
  const pairs: Array<{ from: string; to: string; similarity: number }> = [];
  const ambiguous: Array<{ from: string; to: string }> = [];
  if (entries.deleted.length === 0 || entries.modified.length === 0) return { pairs, ambiguous };
  const usedFrom = new Set<string>();
  const usedTo = new Set<string>();
  const modSet = new Set(entries.modified.map(m => m.path));
  const oldOidByPath = new Map<string, string>();
  for (const d of entries.deleted) if (d.oldOid) oldOidByPath.set(d.path, d.oldOid);
  for (const m of entries.modified) if (m.oldOid) oldOidByPath.set(m.path, m.oldOid);
  const oldPrep = new Map<string, PreparedChainText | null>();
  const newPrep = new Map<string, PreparedChainText | null>();
  const selfSim = new Map<string, number>();
  const visited = new Set<string>(entries.deleted.map(d => d.path));
  let frontier: string[] = entries.deleted.map(d => d.path);

  while (frontier.length > 0) {
    const nextFrontier: string[] = [];
    advanceChainOidStep(frontier, entries, modSet, oldOidByPath, usedFrom, usedTo, pairs, ambiguous, visited, nextFrontier);
    const remFrontier = frontier.filter(p => !usedFrom.has(p));
    if (remFrontier.length > 0) {
      const remModTo = entries.modified.map(m => m.path).filter(p => !usedTo.has(p));
      const remAddTo = entries.added.map(a => a.path).filter(p => !usedTo.has(p));
      const hasVacatedMod = remFrontier.some(p => modSet.has(p));
      const candTo = hasVacatedMod ? [...remModTo, ...remAddTo] : remModTo;
      if (candTo.length > 0) {
        await Promise.all([
          ensurePreparedTexts(oldPrep, gitRoot, baseCommit, remFrontier),
          ensurePreparedTexts(newPrep, gitRoot, targetCommit, candTo),
        ]);
        const raw: Array<{ from: string; to: string; similarity: number }> = [];
        const needSelf = new Set<string>();
        for (const f of remFrontier) {
          const o = oldPrep.get(f);
          if (!o) continue;
          const targets = modSet.has(f) ? candTo : remModTo;
          for (const t of targets) {
            if (f === t) continue;
            const n = newPrep.get(t);
            if (!n) continue;
            if (o.fmId && n.fmId && o.fmId !== n.fmId) continue;
            const sim = o.fmId && o.fmId === n.fmId ? Math.max(85, bagSimilarityScore(o, n)) : bagSimilarityScore(o, n);
            if (sim < 50) continue;
            raw.push({ from: f, to: t, similarity: sim });
            if (modSet.has(f) && !selfSim.has(f)) needSelf.add(f);
            if (modSet.has(t) && !selfSim.has(t)) needSelf.add(t);
          }
        }
        if (needSelf.size > 0) {
          const needList = [...needSelf];
          await Promise.all([
            ensurePreparedTexts(oldPrep, gitRoot, baseCommit, needList),
            ensurePreparedTexts(newPrep, gitRoot, targetCommit, needList),
          ]);
          for (const m of needList) {
            const o = oldPrep.get(m);
            const n = newPrep.get(m);
            selfSim.set(m, o && n ? bagSimilarityScore(o, n) : 100);
          }
        }
        const scored = raw
          .filter(c => (!modSet.has(c.from) || c.similarity > (selfSim.get(c.from) ?? 100)) && (!modSet.has(c.to) || c.similarity > (selfSim.get(c.to) ?? 100)))
          .sort((a, b) => b.similarity - a.similarity);
        for (const cand of scored) {
          if (usedFrom.has(cand.from) || usedTo.has(cand.to)) continue;
          const tiedFrom = scored.some(o => o !== cand && o.from === cand.from && !usedTo.has(o.to) && o.similarity === cand.similarity);
          const tiedTo = scored.some(o => o !== cand && o.to === cand.to && !usedFrom.has(o.from) && o.similarity === cand.similarity);
          if (tiedFrom || tiedTo) {
            if (!ambiguous.some(a => a.to === cand.to)) ambiguous.push({ from: cand.from, to: cand.to });
            if (modSet.has(cand.to) && !visited.has(cand.to)) { visited.add(cand.to); nextFrontier.push(cand.to); }
            continue;
          }
          pairs.push(cand);
          usedFrom.add(cand.from);
          usedTo.add(cand.to);
          if (modSet.has(cand.to) && !visited.has(cand.to)) { visited.add(cand.to); nextFrontier.push(cand.to); }
        }
      }
    }
    frontier = nextFrontier;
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
    heldRenameOrigins?: ReadonlyMap<string, { sourcePath: string; slug: string }>;
  },
): Promise<{
  renames: Array<{ from: string; to: string; similarity: number }>;
  ambiguous: Array<{ from: string; to: string }>;
}> {
  const entries = parseRawDiffEntries(input.rawDiff);
  const { pairs: extra, ambiguous } = await matchUnbrokenChainPairs(input.gitRoot, input.baseCommit, input.targetCommit, entries);
  const extraFrom = new Set(extra.map(p => p.from));
  const extraTo = new Set(extra.map(p => p.to));
  const unmatchedAdded = entries.added.map(a => a.path).filter(p => !extraTo.has(p));
  const unmatchedDeleted = entries.deleted.map(d => d.path).filter(p => !extraFrom.has(p));
  const all = [...entries.renames, ...extra];
  if (all.length === 0 && (unmatchedAdded.length === 0 || unmatchedDeleted.length === 0)) {
    return { renames: [], ambiguous };
  }
  const confirmed = await confirmRenameIdentities(
    engine,
    input.gitRoot,
    input.baseCommit,
    input.targetCommit,
    { added: unmatchedAdded, modified: [], deleted: unmatchedDeleted, renamed: all },
    {
      sourceId: input.sourceId,
      sourcePathOf: input.sourcePathOf,
      holdUnreadable: true,
      ...(input.heldRenameOrigins?.size ? { heldRenameOrigins: input.heldRenameOrigins } : {}),
    },
  );
  const heldAmbiguous = (confirmed.heldRenames ?? []).map(h => ({ from: h.from, to: h.to }));
  const downgradedHeld = (confirmed.downgradedRenames ?? [])
    .filter(d => input.heldRenameOrigins?.has(d.from) || input.heldRenameOrigins?.has(input.sourcePathOf(d.from)))
    .map(d => ({ from: d.from, to: d.to }));
  return {
    renames: confirmed.renamed.map(r => ({ from: r.from, to: r.to, similarity: r.similarity ?? 100 })),
    ambiguous: [...ambiguous, ...heldAmbiguous, ...downgradedHeld],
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
  holds?: LegacyHolds | null,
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
  const { renames: confirmedGit, ambiguous: ambiguousGit } = await detectConfirmedGitRenames(engine, {
    gitRoot: scope.gitContextRoot,
    baseCommit: gitRange.lastCommit,
    targetCommit: gitRange.pin,
    rawDiff,
    sourceId: sid,
    sourcePathOf: toMode,
    heldRenameOrigins: heldRenameOriginsMap(holds),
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
    return [{ from: mf, to: mt }];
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
    const origin = resolveRenameOrigin(resolved.slugs, holds, r.from);
    if (!origin) continue;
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
    if (!(chainVacated.has(r.from) || isOriginAbsentOnDisk(originRoot, r.from))) continue;
    const verdict = classicDbOnlyVerdict(scope, origin.oldSlug, { recordedPath: origin.recordedPath });
    if (verdict !== false) {
      invalidHeld.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug, reason: verdict === 'unknown' ? 'storage_invalid' : 'origin_unknown' });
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
  holds?: LegacyHolds | null,
  downgradedRenames?: ReadonlyArray<{ readonly from: string; readonly to: string }>,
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
      holds,
    );
    if (chainInvalid.length > 0) {
      const invalidConfigOnly = chainInvalid.filter(r => r.reason !== 'origin_unknown');
      if (invalidConfigOnly.length > 0) emitClassicDbOnlyNotices([], invalidConfigOnly.map(r => r.from));
      storageInvalidRenames.push(...chainInvalid);
      storageInvalidKeptCount += invalidConfigOnly.length;
    }
  }
  if (downgradedRenames?.length && holds && hasClassicDbOnlyConfig(scope)) {
    const sourceRootMode = scope.slugRootMode === 'source-root';
    const originRoot = sourceRootMode ? scope.syncScopeRoot : scope.gitContextRoot;
    const heldTo = new Set(storageInvalidRenames.map(r => r.to));
    for (const d of downgradedRenames) {
      const mf = mapGitPathToMode(d.from, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
      const mt = mapGitPathToMode(d.to, scope.gitContextRoot, scope.syncScopeRoot, sourceRootMode);
      if (!mf || !mt || mf === mt || heldTo.has(mt)) continue;
      const heldOrigin = owedRename(holds, mf);
      if (!heldOrigin || !isOriginAbsentOnDisk(originRoot, mf)) continue;
      const verdict = classicDbOnlyVerdict(scope, heldOrigin.slug, { recordedPath: heldOrigin.sourcePath });
      if (verdict === false) continue;
      heldTo.add(mt);
      storageInvalidRenames.push({ from: mf, to: mt, oldSlug: heldOrigin.slug, reason: verdict === 'unknown' ? 'storage_invalid' : 'origin_unknown' });
      if (verdict === 'unknown') storageInvalidKeptCount++;
      filtered.added = filtered.added.filter(p => p !== mt);
      filtered.deleted = filtered.deleted.filter(p => p !== mf);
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
    const inScopeRes = await filterPreflightDbOnlyRenames(engine, inScopeRenames, sourceId, scope, scope, importRoot, holds);
    const outScopeRes = scope.slugRootMode === 'git-root' && outOfScopeRenames.length > 0
      ? await filterPreflightDbOnlyRenames(
        engine,
        outOfScopeRenames,
        sourceId,
        { gitContextRoot: scope.gitContextRoot, syncScopeRoot: scope.gitContextRoot, slugRootMode: 'git-root' },
        scope,
        importRoot,
        holds,
      )
      : { partition: { remaining: outOfScopeRenames, dbOnlyKept: [], storageInvalidKept: [] }, storedSlugs: new Map<string, string>(), vacated: new Set<string>() };
    const protectedRenames = [
      ...inScopeRes.partition.dbOnlyKept.map(r => ({ r, slug: inScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from), invalid: false, originRoot: inScopeOriginRoot, vacated: inScopeRes.vacated.has(r.from) })),
      ...inScopeRes.partition.storageInvalidKept.map(r => ({ r, slug: inScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from), invalid: true, originRoot: inScopeOriginRoot, vacated: inScopeRes.vacated.has(r.from) })),
      ...outScopeRes.partition.dbOnlyKept.map(r => ({ r, slug: outScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from), invalid: false, originRoot: scope.gitContextRoot, vacated: outScopeRes.vacated.has(r.from) })),
      ...outScopeRes.partition.storageInvalidKept.map(r => ({ r, slug: outScopeRes.storedSlugs.get(r.from) ?? resolveSlugForPath(r.from), invalid: true, originRoot: scope.gitContextRoot, vacated: outScopeRes.vacated.has(r.from) })),
    ];
    if (protectedRenames.length > 0) {
      filtered.renamed = [...inScopeRes.partition.remaining, ...outScopeRes.partition.remaining];
      storageInvalidKeptCount += inScopeRes.partition.storageInvalidKept.length + outScopeRes.partition.storageInvalidKept.length;
      const addedSet = new Set(filtered.added);
      for (const { r, slug, invalid, originRoot, vacated } of protectedRenames) {
        if (invalid && (vacated || isOriginAbsentOnDisk(originRoot, r.from))) {
          storageInvalidRenames.push({ from: r.from, to: r.to, oldSlug: slug, reason: 'storage_invalid' });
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
  readonly handledPaths: string[];
  readonly storageInvalidKept: number;
  readonly failedFiles: Array<{ path: string; error: string; storageInvalid?: boolean }>;
  readonly hasStorageInvalidFailure: boolean;
}

/**
 * Composes sequential rename batches (e.g. committed `a -> b` followed by
 * staged `b -> c`) into end-to-end `a -> c` renames before DB replay, only
 * consuming an earlier destination when the later batch genuinely vacates it.
 */
function composeScopedRenameBatches(
  batches: ReadonlyArray<{ confirmed: ReadonlyArray<{ from: string; to: string }>; ambiguous: ReadonlyArray<{ from: string; to: string }> }>,
  originRoot: string,
): { scoped: Array<{ from: string; to: string }>; scopedAmbiguous: Array<{ from: string; to: string }> } {
  let confirmedByTo = new Map<string, string>();
  let ambiguousList: Array<{ from: string; to: string }> = [];
  for (let idx = 0; idx < batches.length; idx++) {
    const batch = batches[idx]!;
    const prevByTo = confirmedByTo;
    const prevAmbByTo = new Map<string, string[]>();
    for (const a of ambiguousList) prevAmbByTo.set(a.to, [...(prevAmbByTo.get(a.to) ?? []), a.from]);
    const consumedPrevTo = new Set<string>();
    const nextByTo = new Map<string, string>();
    const nextAmb: Array<{ from: string; to: string }> = [];
    const batchVacated = idx > 0 ? chainVacatedOrigins(batch.confirmed, originRoot) : null;
    const isVacated = (p: string) => batchVacated === null || batchVacated.has(p) || isOriginAbsentOnDisk(originRoot, p);

    for (const { from, to } of batch.confirmed) {
      if (prevByTo.has(from) && isVacated(from)) {
        const orig = prevByTo.get(from)!;
        consumedPrevTo.add(from);
        if (orig !== to) nextByTo.set(to, orig);
      } else if (prevAmbByTo.has(from) && isVacated(from)) {
        consumedPrevTo.add(from);
        for (const orig of prevAmbByTo.get(from)!) if (orig !== to) nextAmb.push({ from: orig, to });
      } else if (!prevByTo.has(from) && !prevAmbByTo.has(from)) {
        nextByTo.set(to, from);
      }
    }
    for (const { from, to } of batch.ambiguous) {
      if (prevByTo.has(from) && isVacated(from)) {
        const orig = prevByTo.get(from)!;
        consumedPrevTo.add(from);
        if (orig !== to) nextAmb.push({ from: orig, to });
      } else if (prevAmbByTo.has(from) && isVacated(from)) {
        consumedPrevTo.add(from);
        for (const orig of prevAmbByTo.get(from)!) if (orig !== to) nextAmb.push({ from: orig, to });
      } else if (!prevByTo.has(from) && !prevAmbByTo.has(from)) {
        nextAmb.push({ from, to });
      }
    }
    for (const [to, from] of prevByTo) {
      if (!consumedPrevTo.has(to) && !nextByTo.has(to)) nextByTo.set(to, from);
    }
    for (const a of ambiguousList) {
      if (!consumedPrevTo.has(a.to)) nextAmb.push(a);
    }
    confirmedByTo = nextByTo;
    ambiguousList = nextAmb;
  }
  return {
    scoped: [...confirmedByTo.entries()].map(([to, from]) => ({ from, to })),
    scopedAmbiguous: ambiguousList,
  };
}

/**
 * #13034: before `sync --full` walks the tree, replay confirmed git-detected
 * in-tier `db_only -> db_only` renames since the source's last anchor commit
 * (composed with staged/working-tree renames) using `confirmRenameIdentities`
 * and `resolveSlugsForRemovedPaths` (#3942), and durably hold `storage_invalid`
 * rename destinations (or fail closed under `sync.holds=fail`) so `runImport`
 * never publishes unlabelled copies.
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
    exclude?: string[];
  },
): Promise<ReplayFullSyncDbOnlyResult> {
  const { sourceId, gitContextRoot, syncScopeRoot, slugRootMode, headCommit, dbOnlyScope, holds = null, exclude } = input;
  const heldPaths: string[] = [];
  const handledPaths: string[] = [];
  const failedFiles: Array<{ path: string; error: string; storageInvalid?: boolean }> = [];
  let storageInvalidKept = 0;
  let hasStorageInvalidFailure = false;
  if (!hasClassicDbOnlyConfig(dbOnlyScope)) return { heldPaths, handledPaths, storageInvalidKept, failedFiles, hasStorageInvalidFailure };

  const sourceRootMode = slugRootMode === 'source-root';
  const syncImportRoot = sourceRootMode ? syncScopeRoot : gitContextRoot;
  const sid = sourceId ?? DEFAULT_SOURCE_ID;
  const toMode = (gp: string) => mapGitPathToMode(gp, gitContextRoot, syncScopeRoot, sourceRootMode) ?? gp;
  const isExcluded = (p: string): boolean => !!(exclude?.length && matchesAnyGlob(p, exclude));
  const rawBatches: Array<{ base: string; target: string | null; raw: string }> = [];
  const lastCommit = await readSyncAnchor(engine, sourceId, 'last_commit');
  if (lastCommit && lastCommit !== headCommit) {
    try {
      const raw = await gitAsync(gitContextRoot, ['diff-tree', '-r', '-M', '-B', '-z', lastCommit, headCommit], { silenceStderr: true, raw: true });
      if (raw) rawBatches.push({ base: lastCommit, target: headCommit, raw });
    } catch { // silent-read-ok: unreachable anchor skips committed rename replay
    }
  }
  try {
    const staged = await gitAsync(gitContextRoot, ['diff-index', '-r', '-M', '-B', '-z', 'HEAD'], { silenceStderr: true, raw: true });
    if (staged) rawBatches.push({ base: 'HEAD', target: null, raw: staged });
  } catch { // silent-read-ok: unborn/unreadable index skips staged rename replay
  }

  const scopePairs = (list: ReadonlyArray<{ from: string; to: string }>) => list.flatMap(({ from, to }) => {
    const mf = mapGitPathToMode(from, gitContextRoot, syncScopeRoot, sourceRootMode);
    const mt = mapGitPathToMode(to, gitContextRoot, syncScopeRoot, sourceRootMode);
    if (!mf || !mt || mf === mt || isExcluded(mt)) return [];
    return [{ from: mf, to: mt }];
  });

  const heldOrigins = heldRenameOriginsMap(holds);
  const scopedBatches: Array<{ confirmed: Array<{ from: string; to: string }>; ambiguous: Array<{ from: string; to: string }> }> = [];
  for (const batch of rawBatches) {
    const { renames: confirmedGit, ambiguous: ambiguousGit } = await detectConfirmedGitRenames(engine, {
      gitRoot: gitContextRoot,
      baseCommit: batch.base,
      targetCommit: batch.target,
      rawDiff: batch.raw,
      sourceId: sid,
      sourcePathOf: toMode,
      heldRenameOrigins: heldOrigins,
    });
    scopedBatches.push({ confirmed: scopePairs(confirmedGit), ambiguous: scopePairs(ambiguousGit) });
  }
  const composed = composeScopedRenameBatches(scopedBatches, syncImportRoot);
  const movedFrom = new Set([...composed.scoped, ...composed.scopedAmbiguous].map(r => r.from));
  const keepForReplay = (r: { from: string; to: string }) => {
    if (!holds) return true;
    if (holds.heldPaths.includes(r.to)) return false;
    const owed = owedRename(holds, r.to);
    return !owed || movedFrom.has(r.to);
  };
  const scoped = composed.scoped.filter(keepForReplay);
  const scopedAmbiguous = composed.scopedAmbiguous.filter(keepForReplay);
  if (scoped.length === 0 && scopedAmbiguous.length === 0) return { heldPaths, handledPaths, storageInvalidKept, failedFiles, hasStorageInvalidFailure };

  const recordInvalidOrFail = async (pair: { from: string; to: string; oldSlug: string; reason?: 'storage_invalid' | 'origin_unknown'; renameFromOverride?: SyncRename }): Promise<void> => {
    const recorded = await holdStorageInvalidRename(engine, holds, { root: syncImportRoot, ...pair });
    if (!recorded) {
      const fail = storageInvalidRenameFailure(pair);
      failedFiles.push(fail);
      if (fail.storageInvalid) hasStorageInvalidFailure = true;
    }
    heldPaths.push(pair.to);
    handledPaths.push(pair.to);
    if (pair.renameFromOverride && pair.from !== pair.to) handledPaths.push(pair.from);
  };

  const resolved = await resolveSlugsForRemovedPaths(engine, [...new Set([...scoped, ...scopedAmbiguous].map(r => r.from))], sid);
  const chainVacated = chainVacatedOrigins(scoped, syncImportRoot);
  const invalidToHold: Array<{ from: string; to: string; oldSlug: string; reason: 'storage_invalid' | 'origin_unknown'; renameFromOverride?: SyncRename; emitNotice: boolean }> = [];
  for (const r of scopedAmbiguous) {
    const origin = resolveRenameOrigin(resolved.slugs, holds, r.from);
    if (!origin || !(chainVacated.has(r.from) || isOriginAbsentOnDisk(syncImportRoot, r.from))) continue;
    const verdict = classicDbOnlyVerdict(dbOnlyScope, origin.oldSlug, { recordedPath: origin.recordedPath });
    if (verdict === false) continue;
    invalidToHold.push({
      from: r.from,
      to: r.to,
      oldSlug: origin.oldSlug,
      reason: verdict === 'unknown' ? 'storage_invalid' : 'origin_unknown',
      renameFromOverride: origin.heldOrigin ?? undefined,
      emitNotice: verdict === 'unknown',
    });
  }
  for (const r of resolved.refused) serr(refusedRemovedPathMessage(r));

  const eligible: Array<{ from: string; to: string; oldSlug: string; heldFrom: string | null; heldOrigin: SyncRename | null }> = [];
  for (const r of scoped) {
    const origin = resolveRenameOrigin(resolved.slugs, holds, r.from);
    if (!origin) continue;
    const verdict = classicDbOnlyVerdict(dbOnlyScope, origin.oldSlug, { recordedPath: origin.recordedPath });
    const vacated = chainVacated.has(r.from);
    if (verdict === 'unknown') {
      if (vacated || isOriginAbsentOnDisk(syncImportRoot, r.from)) {
        invalidToHold.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug, reason: 'storage_invalid', renameFromOverride: origin.heldOrigin ?? undefined, emitNotice: true });
        storageInvalidKept++;
      }
      continue;
    }
    if (verdict !== true) continue;
    if (!isWithinDbOnlyMove(verdict, origin.oldSlug, dbOnlyScope, r.to, syncImportRoot, r.from, syncImportRoot, vacated)) {
      if (destinationSlugOf(syncImportRoot, r.to) === normalizeSlug(origin.oldSlug)) { heldPaths.push(r.to); handledPaths.push(r.to); }
      continue;
    }
    if (origin.heldOrigin && !(await isHeldRenameCurrent(engine, sid, origin.heldOrigin))) {
      invalidToHold.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug, reason: 'storage_invalid', renameFromOverride: origin.heldOrigin, emitNotice: false });
      continue;
    }
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- confined by isPathSafe below before any read
    const destFull = join(syncImportRoot, r.to);
    if (!isPathSafe(destFull, gitContextRoot) || classifyClassicFile(syncImportRoot, r.to, gitContextRoot)) continue;
    eligible.push({ from: r.from, to: r.to, oldSlug: origin.oldSlug, heldFrom: origin.heldOrigin ? r.from : null, heldOrigin: origin.heldOrigin });
  }
  for (const item of orderChainedRenames(invalidToHold)) {
    if (item.emitNotice) emitClassicDbOnlyNotices([], [item.oldSlug]);
    await recordInvalidOrFail(item);
  }
  for (const r of orderChainedRenames(eligible)) {
    const newSlug = destinationSlugOf(syncImportRoot, r.to);
    if (!newSlug || newSlug === normalizeSlug(r.oldSlug)) continue;
    try {
      const outcome = await renamePageOntoSlug(engine, { sourceId: sid, oldSlug: r.oldSlug, newSlug, to: r.to });
      if (outcome === 'renamed') {
        handledPaths.push(r.to);
        if (r.heldFrom && holds) {
          holds.undone.add(r.heldFrom);
          if (!holds.gone.includes(r.heldFrom)) holds.gone.push(r.heldFrom);
          handledPaths.push(r.heldFrom);
        }
      } else if (outcome === 'live_destination') {
        heldPaths.push(r.to);
        handledPaths.push(r.to);
      } else {
        const stillOld = await engine.getPage(r.oldSlug, { sourceId: sid });
        if (stillOld) await recordInvalidOrFail({ from: r.from, to: r.to, oldSlug: r.oldSlug, renameFromOverride: r.heldOrigin ?? undefined });
        else handledPaths.push(r.to);
      }
    } catch { // silent-read-ok: hold destination rather than publishing unlabelled copy on move failure
      heldPaths.push(r.to);
      handledPaths.push(r.to);
    }
  }
  return { heldPaths, handledPaths, storageInvalidKept, failedFiles, hasStorageInvalidFailure };
}
