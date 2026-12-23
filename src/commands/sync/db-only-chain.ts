/**
 * Pure Git-diff batching, chain/swap rename matching, UTF-8 byte-capped text
 * preparation, and Layer B inherited-label computation for classic `storage.db_only`
 * sync protection (#13034). Zero raw SQL.
 */
import { join } from 'node:path';
import type { BrainEngine } from '../../core/engine.ts';
import { denyOnlyAccessLabels, hasInheritedDbOnlyAccess, isRestrictedFrontmatter, mergeStrictestAccessLabels } from '../../core/import-identity.ts';
import type { SyncRename } from '../../core/persistence/sync-discovery.ts';
import { readSourceFileSync } from '../../core/minions/source-filesystem.ts';
import { isPathContained, relativeEscapesRoot } from '../../core/path-confine.ts';
import { classicDbOnlyVerdict, hasClassicDbOnlyConfig, type ClassicDbOnlyScope } from '../../core/persistence/source-storage.ts';
import { gitAsync, gitRelativePath, resolveSlugsForRemovedPaths } from '../../core/sync-git.ts';
import { catFileHeads, confirmRenameIdentities, frontmatterIdentity } from '../../core/sync-rename-identity.ts';
import { isMarkdownFilePath, resolveSlugForPath, type DowngradedRename } from '../../core/sync.ts';
import { chainVacatedOrigins, isOriginAbsentOnDisk, resolveRenameOrigin } from './db-only.ts';
import type { HeldOriginInfo, LegacyHolds } from './holds.ts';

export const CHAIN_HEAD_BYTES = 65_536;

export interface ParsedDiffEntries {
  renames: Array<{ from: string; to: string; similarity: number }>;
  deleted: Array<{ path: string; oldOid: string }>;
  modified: Array<{ path: string; oldOid: string; newOid: string }>;
  added: Array<{ path: string; newOid: string }>;
}

export function parseRawDiffEntries(raw: string): ParsedDiffEntries {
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
      else if (status.startsWith('M')) modified.push({ path, oldOid, newOid });
      else if (status === 'A') added.push({ path, newOid });
    }
  }
  return { renames, deleted, modified, added };
}

export interface PreparedChainText {
  readonly text: string;
  /** Full normalized frontmatter-stripped text (title + ALL headings + body) for exact equality only. */
  readonly exactNorm: string;
  /** Substantive non-heading body token bag (excluding frontmatter, title, and ATX headings). */
  readonly bag: Map<string, number>;
  readonly total: number;
  /** Deny-only token bag (body + headings + CJK n-grams; never used for positive grants or rename confirmation). */
  readonly denyBag: Map<string, number>;
  readonly denyTotal: number;
  readonly fmId: string | null;
  readonly fmTitle: string | null;
}

const FM_BLOCK_RE = /^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const HEADING_LINE_RE = /^#{1,6}[ \t]+/;
const H1_LINE_RE = /^#[ \t]+(.+?)[ \t]*#*$/;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const DENY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'not', 'but',
  'have', 'has', 'had', 'into', 'over', 'under', 'about', 'after', 'before', 'all', 'any',
  'our', 'your', 'its', 'their', 'you', 'they', 'she', 'him', 'her', 'one', 'two', 'new',
]);

const tokenizeWords = (raw: string): string[] =>
  (raw.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? []).filter(w => /[\p{L}\p{N}]/u.test(w));

/** Tokenizes words plus CJK character bigrams (and single CJK chars) for deny-only privacy overlap. */
const tokenizeDenyWords = (raw: string): string[] => {
  const out: string[] = [];
  for (const w of tokenizeWords(raw)) {
    const cjk = w.match(CJK_RUN_RE);
    if (!cjk) { out.push(w); continue; }
    const nonCjk = w.replace(CJK_RUN_RE, ' ').trim();
    if (nonCjk) out.push(...tokenizeWords(nonCjk));
    for (const run of cjk) {
      const chars = [...run];
      if (chars.length === 1) out.push(chars[0]!);
      else for (let i = 0; i < chars.length - 1; i++) out.push(chars[i]! + chars[i + 1]!);
    }
  }
  return out;
};

/** Exact UTF-8 byte truncation matching catFileHeads (64 KiB bytes, not UTF-16 code units). */
export function truncateUtf8Bytes(raw: string, maxBytes: number = CHAIN_HEAD_BYTES): string {
  const buf = Buffer.from(raw, 'utf8');
  return buf.byteLength > maxBytes ? buf.subarray(0, maxBytes).toString('utf8') : raw;
}

/**
 * Separates exact full-text normalization (including title + all headings, with
 * single H1 de-duplication matching parseMarkdown/DB) from the substantive
 * non-heading body bag so template headings and repeated titles never trigger
 * false similarity matches while byte-identical short moves match 100%.
 */
export function prepareChainText(text: string, override?: { title?: string | null; fmId?: string | null }): PreparedChainText {
  const ident = frontmatterIdentity(text);
  const fmId = override?.fmId !== undefined ? override.fmId : ident.id;
  const fmTitle = override?.title !== undefined ? override.title : ident.title;
  const noFm = text.replace(/^\uFEFF/, '').replace(FM_BLOCK_RE, '');
  const lines = noFm.split(/\r?\n/);
  const normTitle = (fmTitle ?? '').trim().toLowerCase();
  let strippedH1 = false;
  const bodyLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!strippedH1 && trimmed.length > 0) {
      const m = H1_LINE_RE.exec(trimmed);
      if (m && normTitle && m[1]!.trim().toLowerCase() === normTitle) {
        strippedH1 = true;
        continue;
      }
      strippedH1 = true;
    }
    bodyLines.push(line);
  }
  const joinedBody = bodyLines.join('\n');
  const exactNorm = tokenizeWords([fmTitle ?? '', joinedBody].filter(Boolean).join('\n')).join(' ');
  const nonHeading = bodyLines.filter(l => !HEADING_LINE_RE.test(l.trim())).join('\n').trim();
  const words = tokenizeWords(nonHeading);
  const bag = new Map<string, number>();
  for (const w of words) bag.set(w, (bag.get(w) ?? 0) + 1);
  // Use headings in denyBag only when non-heading body is empty (heading-only outlines), so template headings never taint prose notes.
  const denyWords = tokenizeDenyWords(nonHeading.length > 0 ? nonHeading : joinedBody);
  const denyBag = new Map<string, number>();
  for (const w of denyWords) denyBag.set(w, (denyBag.get(w) ?? 0) + 1);
  return { text, exactNorm, bag, total: words.length, denyBag, denyTotal: denyWords.length, fmId, fmTitle };
}

function bagOverlap(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let overlap = 0;
  for (const [k, c] of small) {
    const cb = big.get(k);
    if (cb) overlap += Math.min(c, cb);
  }
  return overlap;
}

export function bodyTokenOverlap(a: PreparedChainText, b: PreparedChainText): number {
  return bagOverlap(a.bag, b.bag);
}

export function denyTokenOverlap(a: PreparedChainText, b: PreparedChainText): number {
  return bagOverlap(a.denyBag, b.denyBag);
}

export function hasDistinctiveDenyOverlap(a: PreparedChainText, b: PreparedChainText): boolean {
  const [small, big] = a.denyBag.size <= b.denyBag.size ? [a.denyBag, b.denyBag] : [b.denyBag, a.denyBag];
  for (const [k] of small) {
    if (!big.has(k)) continue;
    if (CJK_RUN_RE.test(k)) { CJK_RUN_RE.lastIndex = 0; return true; }
    CJK_RUN_RE.lastIndex = 0;
    if (k.length >= 3 && !DENY_STOPWORDS.has(k)) return true;
  }
  return false;
}

export function denyBagSimilarityScore(a: PreparedChainText, b: PreparedChainText): number {
  if (a.text === b.text || (a.exactNorm.length > 0 && a.exactNorm === b.exactNorm)) return 100;
  if (a.denyTotal === 0 || b.denyTotal === 0) return 0;
  const overlap = denyTokenOverlap(a, b);
  if (overlap === 0) return 0;
  if (a.denyTotal >= 3 && b.denyTotal >= 3 && overlap < 2) return 0;
  return Math.round((200 * overlap) / (a.denyTotal + b.denyTotal));
}

export function denyOriginContainmentScore(origin: PreparedChainText, candidate: PreparedChainText): number {
  if ((origin.exactNorm.length > 0 && origin.exactNorm === candidate.exactNorm) || (origin.text.trim() && origin.text.trim() === candidate.text.trim())) return 100;
  if (origin.denyTotal === 0 || candidate.denyTotal === 0) return 0;
  const overlap = denyTokenOverlap(origin, candidate);
  if (overlap === 0) return 0;
  if (origin.denyTotal >= 3 && overlap < 2) return 0;
  return Math.round((100 * overlap) / origin.denyTotal);
}

export function bagSimilarityScore(a: PreparedChainText, b: PreparedChainText): number {
  if (a.text === b.text || (a.exactNorm.length > 0 && a.exactNorm === b.exactNorm)) return 100;
  if (a.total === 0 || b.total === 0) return 0;
  // Exact rounding bound: Math.round(200 * min / (min + max)) >= 50 iff 301 * min >= 99 * max.
  if (Math.min(a.total, b.total) * 301 < Math.max(a.total, b.total) * 99) return 0;
  const overlap = bodyTokenOverlap(a, b);
  if (overlap < 3) return 0;
  return Math.round((200 * overlap) / (a.total + b.total));
}

/** Fraction of origin non-heading body tokens present in candidate (0..100). */
export function originContainmentScore(origin: PreparedChainText, candidate: PreparedChainText): number {
  if ((origin.exactNorm.length > 0 && origin.exactNorm === candidate.exactNorm) || (origin.text.trim() && origin.text.trim() === candidate.text.trim())) return 100;
  if (origin.total < 3 || candidate.total === 0) return 0;
  const overlap = bodyTokenOverlap(origin, candidate);
  if (overlap < 3) return 0;
  return Math.round((100 * overlap) / origin.total);
}

export async function ensurePreparedTexts(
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
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- gitPath is confined by isPathContained
        const abs = join(gitRoot, p);
        const raw = isPathContained(abs, gitRoot) ? readSourceFileSync(abs, 'utf-8') : null;
        const t = raw === null ? null : truncateUtf8Bytes(raw, CHAIN_HEAD_BYTES);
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
  ambiguousVacated: Set<string>,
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
        for (const f of olds) {
          if (f !== t && !ambiguous.some(a => a.from === f && a.to === t)) ambiguous.push({ from: f, to: t });
          if (modSet.has(f)) ambiguousVacated.add(f);
        }
        if (modSet.has(t) && !visited.has(t)) { visited.add(t); nextFrontier.push(t); }
      }
    }
  }
}

/** O(N) exact-OID swap cycle detection on modified entries (zero file reads). */
function detectExactOidSwapCycles(
  entries: ParsedDiffEntries,
  usedFrom: Set<string>,
  usedTo: Set<string>,
  pairs: Array<{ from: string; to: string; similarity: number }>,
  ambiguous: Array<{ from: string; to: string }>,
  ambiguousVacated: Set<string>,
): void {
  if (entries.modified.length < 2) return;
  const oldByOid = new Map<string, string[]>();
  const newByOid = new Map<string, string[]>();
  for (const m of entries.modified) {
    if (!m.oldOid || !m.newOid || m.oldOid === m.newOid) continue;
    if (!usedFrom.has(m.path)) oldByOid.set(m.oldOid, [...(oldByOid.get(m.oldOid) ?? []), m.path]);
    if (!usedTo.has(m.path)) newByOid.set(m.newOid, [...(newByOid.get(m.newOid) ?? []), m.path]);
  }
  const modNewSet = new Set(newByOid.keys());
  const modOldSet = new Set(oldByOid.keys());
  for (const [oid, olds] of oldByOid) {
    if (!modNewSet.has(oid)) continue;
    const news = (newByOid.get(oid) ?? []).filter(t => olds.some(f => f !== t));
    if (news.length === 0) continue;
    // Only treat as swap cycle when every involved modified path's newOid matches another modified path's oldOid.
    const inCycle = olds.every(f => {
      const m = entries.modified.find(x => x.path === f);
      return m !== undefined && modOldSet.has(m.newOid);
    });
    if (!inCycle) continue;
    if (olds.length === 1 && news.length === 1) {
      const f = olds[0]!;
      const t = news[0]!;
      if (!usedFrom.has(f) && !usedTo.has(t)) {
        pairs.push({ from: f, to: t, similarity: 100 });
        usedFrom.add(f);
        usedTo.add(t);
      }
    } else {
      for (const t of news) {
        for (const f of olds) {
          if (f !== t && !ambiguous.some(a => a.from === f && a.to === t)) ambiguous.push({ from: f, to: t });
          ambiguousVacated.add(f);
        }
      }
    }
  }
}

function scoredChainSimilarity(o: PreparedChainText, n: PreparedChainText, fromPath: string, toPath: string): { sim: number; exactMatch: boolean } {
  const bagSim = bagSimilarityScore(o, n);
  const exactMatch = o.text === n.text || (o.exactNorm.length > 0 && o.exactNorm === n.exactNorm);
  // Opus P13-RT-2: shared template ID without text or filename continuity never pairs unrelated files as a rename.
  const sameIdContinuous = !!(o.fmId && o.fmId === n.fmId && (bagSim >= 50 || exactMatch || fromPath.split('/').pop() === toPath.split('/').pop()));
  return { sim: sameIdContinuous ? Math.max(85, bagSim) : bagSim, exactMatch };
}

async function breakCrossPairedInexactRenames(
  gitRoot: string,
  baseCommit: string,
  targetCommit: string | null,
  entries: ParsedDiffEntries,
  oldPrep: Map<string, PreparedChainText | null>,
  newPrep: Map<string, PreparedChainText | null>,
  selfSim: Map<string, number>,
  usedFrom: Set<string>,
  usedTo: Set<string>,
  pairs: Array<{ from: string; to: string; similarity: number }>,
  ambiguous: Array<{ from: string; to: string }>,
  ambiguousVacated: Set<string>,
): Promise<Set<number>> {
  const replaced = new Set<number>();
  const inexact = entries.renames.map((r, i) => ({ r, i })).filter(({ r }) => r.similarity < 100);
  if (inexact.length === 0 || entries.modified.length === 0) return replaced;
  const modPaths = entries.modified.map(m => m.path);
  await Promise.all([
    ensurePreparedTexts(oldPrep, gitRoot, baseCommit, [...inexact.map(({ r }) => r.from), ...modPaths]),
    ensurePreparedTexts(newPrep, gitRoot, targetCommit, [...inexact.map(({ r }) => r.to), ...modPaths]),
  ]);
  for (const m of modPaths) {
    if (!selfSim.has(m)) {
      const o = oldPrep.get(m);
      const n = newPrep.get(m);
      selfSim.set(m, o && n ? bagSimilarityScore(o, n) : 100);
    }
  }
  for (const { r, i } of inexact) {
    const oFrom = oldPrep.get(r.from);
    const nTo = newPrep.get(r.to);
    if (!oFrom || !nTo) continue;
    const hits: Array<{ m: string; s1: number; s2: number; score: number }> = [];
    for (const m of modPaths) {
      if (m === r.from || m === r.to || usedFrom.has(m) || usedTo.has(m)) continue;
      const oM = oldPrep.get(m);
      const nM = newPrep.get(m);
      if (!oM || !nM) continue;
      if ((oFrom.fmId && nM.fmId && oFrom.fmId !== nM.fmId) || (oM.fmId && nTo.fmId && oM.fmId !== nTo.fmId)) continue;
      const s1 = scoredChainSimilarity(oFrom, nM, r.from, m).sim;
      const s2 = scoredChainSimilarity(oM, nTo, m, r.to).sim;
      const self = selfSim.get(m) ?? 100;
      if (s1 > r.similarity && s2 > r.similarity && s1 > self && s2 > self) {
        hits.push({ m, s1, s2, score: Math.min(s1, s2) });
      }
    }
    if (hits.length === 0) continue;
    hits.sort((a, b) => b.score - a.score);
    const best = hits[0]!;
    const tied = hits.filter(h => h.score === best.score);
    replaced.add(i);
    if (tied.length === 1) {
      pairs.push({ from: r.from, to: best.m, similarity: best.s1 }, { from: best.m, to: r.to, similarity: best.s2 });
      usedFrom.add(r.from); usedTo.add(best.m); usedFrom.add(best.m); usedTo.add(r.to);
    } else {
      for (const h of tied) {
        if (!ambiguous.some(a => a.from === r.from && a.to === h.m)) ambiguous.push({ from: r.from, to: h.m });
        if (!ambiguous.some(a => a.from === h.m && a.to === r.to)) ambiguous.push({ from: h.m, to: r.to });
        ambiguousVacated.add(h.m);
      }
    }
  }
  return replaced;
}

export async function matchUnbrokenChainPairs(
  gitRoot: string,
  baseCommit: string,
  targetCommit: string | null,
  entries: ParsedDiffEntries,
): Promise<{
  pairs: Array<{ from: string; to: string; similarity: number }>;
  ambiguous: Array<{ from: string; to: string }>;
  replacedRenames: Set<number>;
  ambiguousVacated: Set<string>;
}> {
  const pairs: Array<{ from: string; to: string; similarity: number }> = [];
  const ambiguous: Array<{ from: string; to: string }> = [];
  const ambiguousVacated = new Set<string>();
  const usedFrom = new Set<string>();
  const usedTo = new Set<string>();
  detectExactOidSwapCycles(entries, usedFrom, usedTo, pairs, ambiguous, ambiguousVacated);

  const hasOverwriteSeed = entries.renames.length > 0 && (entries.added.length > 0 || entries.modified.length > 0);
  const hasDeleteModSeed = entries.deleted.length > 0 && entries.modified.length > 0;
  const hasUntrackedSeed = targetCommit === null && entries.deleted.length > 0 && entries.added.length > 0;
  const hasInexactCross = entries.modified.length > 0 && entries.renames.some(r => r.similarity < 100);
  if (!hasDeleteModSeed && !hasOverwriteSeed && !hasInexactCross && !hasUntrackedSeed) {
    return { pairs, ambiguous, replacedRenames: new Set(), ambiguousVacated };
  }
  const modSet = new Set(entries.modified.map(m => m.path));
  const oldOidByPath = new Map<string, string>();
  for (const d of entries.deleted) if (d.oldOid) oldOidByPath.set(d.path, d.oldOid);
  for (const m of entries.modified) if (m.oldOid) oldOidByPath.set(m.path, m.oldOid);
  const oldPrep = new Map<string, PreparedChainText | null>();
  const newPrep = new Map<string, PreparedChainText | null>();
  const selfSim = new Map<string, number>();

  const replacedRenames = hasInexactCross
    ? await breakCrossPairedInexactRenames(gitRoot, baseCommit, targetCommit, entries, oldPrep, newPrep, selfSim, usedFrom, usedTo, pairs, ambiguous, ambiguousVacated)
    : new Set<number>();

  const visited = new Set<string>(entries.deleted.map(d => d.path));
  let frontier: string[] = entries.deleted.map(d => d.path);
  if (hasOverwriteSeed) {
    const renameTos = [...new Set(entries.renames.filter((_, i) => !replacedRenames.has(i)).map(r => r.to))].filter(p => !visited.has(p) && !p.includes('\n'));
    if (renameTos.length > 0) {
      const baseHeads = await catFileHeads(gitRoot, renameTos.map(p => `${baseCommit}:${p}`));
      renameTos.forEach((p, idx) => {
        const buf = baseHeads[idx];
        if (!buf) return;
        oldPrep.set(p, prepareChainText(buf.toString('utf8')));
        modSet.add(p);
        visited.add(p);
        frontier.push(p);
      });
    }
  }

  while (frontier.length > 0) {
    const nextFrontier: string[] = [];
    advanceChainOidStep(frontier, entries, modSet, oldOidByPath, usedFrom, usedTo, pairs, ambiguous, ambiguousVacated, visited, nextFrontier);
    const remFrontier = frontier.filter(p => !usedFrom.has(p));
    if (remFrontier.length > 0) {
      const remModTo = entries.modified.map(m => m.path).filter(p => !usedTo.has(p));
      const remAddTo = entries.added.map(a => a.path).filter(p => !usedTo.has(p));
      const allowAddForDeleted = targetCommit === null;
      const hasVacatedMod = remFrontier.some(p => modSet.has(p));
      const candTo = hasVacatedMod || allowAddForDeleted ? [...remModTo, ...remAddTo] : remModTo;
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
          const targets = modSet.has(f) || allowAddForDeleted ? candTo : remModTo;
          for (const t of targets) {
            if (f === t) continue;
            const n = newPrep.get(t);
            if (!n) continue;
            if (o.fmId && n.fmId && o.fmId !== n.fmId) continue;
            const { sim, exactMatch } = scoredChainSimilarity(o, n, f, t);
            if (sim < 50) continue;
            // Astra B2 (P12-OV-B2): reserve R100 exact-rename treatment for verified identical text, never a rounded fuzzy bag score.
            raw.push({ from: f, to: t, similarity: exactMatch ? 100 : Math.min(99, sim) });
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
            if (!ambiguous.some(a => a.from === cand.from && a.to === cand.to)) ambiguous.push({ from: cand.from, to: cand.to });
            if (modSet.has(cand.from)) ambiguousVacated.add(cand.from);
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
  return { pairs, ambiguous, replacedRenames, ambiguousVacated };
}

export interface DetectedGitBatch {
  readonly renames: Array<{ from: string; to: string; similarity: number }>;
  readonly ambiguous: Array<{ from: string; to: string }>;
  readonly ambiguousVacated: Set<string>;
  readonly downgraded: DowngradedRename[];
  readonly deleted: string[];
  readonly modified: string[];
  readonly added: string[];
  readonly replacedRenames: Array<{ from: string; to: string }>;
}

export async function detectConfirmedGitRenames(
  engine: BrainEngine,
  input: {
    gitRoot: string;
    baseCommit: string;
    targetCommit: string | null;
    rawDiff: string;
    untrackedAdded?: readonly string[];
    sourceId: string;
    sourcePathOf: (gitPath: string) => string;
    heldRenameOrigins?: ReadonlyMap<string, HeldOriginInfo>;
  },
): Promise<DetectedGitBatch> {
  const entries = parseRawDiffEntries(input.rawDiff);
  if (input.targetCommit === null && input.untrackedAdded?.length) {
    const known = new Set([
      ...entries.added.map(a => a.path),
      ...entries.modified.map(m => m.path),
      ...entries.renames.map(r => r.to),
    ]);
    for (const u of input.untrackedAdded) {
      if (u && !known.has(u)) { entries.added.push({ path: u, newOid: '' }); known.add(u); }
    }
  }
  const { pairs: extra, ambiguous, replacedRenames, ambiguousVacated } = await matchUnbrokenChainPairs(input.gitRoot, input.baseCommit, input.targetCommit, entries);
  const keptGitRenames = entries.renames.filter((_, i) => !replacedRenames.has(i));
  const droppedGitRenames = entries.renames.filter((_, i) => replacedRenames.has(i)).map(r => ({ from: r.from, to: r.to }));
  const extraFrom = new Set(extra.map(p => p.from));
  const extraTo = new Set(extra.map(p => p.to));
  const ambTo = new Set(ambiguous.map(a => a.to));
  const droppedAdds = droppedGitRenames.map(r => r.to).filter(p => !extraTo.has(p) && !ambTo.has(p));
  const droppedDels = droppedGitRenames.map(r => r.from).filter(p => !extraFrom.has(p));
  const unmatchedAdded = [...new Set([...entries.added.map(a => a.path).filter(p => !extraTo.has(p)), ...droppedAdds])];
  const unmatchedDeleted = [...new Set([...entries.deleted.map(d => d.path).filter(p => !extraFrom.has(p)), ...droppedDels])];
  const all = [...keptGitRenames, ...extra];
  if (all.length === 0 && (unmatchedAdded.length === 0 || unmatchedDeleted.length === 0)) {
    return {
      renames: [],
      ambiguous,
      ambiguousVacated,
      downgraded: [],
      deleted: [...new Set([...entries.deleted.map(d => d.path), ...droppedDels])],
      modified: entries.modified.map(m => m.path),
      added: [...new Set([...entries.added.map(a => a.path), ...droppedAdds])],
      replacedRenames: droppedGitRenames,
    };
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
  const downgraded = confirmed.downgradedRenames ?? [];
  const downgradedHeld = downgraded
    .filter(d => d.reason !== 'id_conflict' && (input.heldRenameOrigins?.has(d.from) || input.heldRenameOrigins?.has(input.sourcePathOf(d.from))))
    .map(d => ({ from: d.from, to: d.to }));
  return {
    renames: confirmed.renamed.map(r => ({ from: r.from, to: r.to, similarity: r.similarity ?? 100 })),
    ambiguous: [...ambiguous, ...heldAmbiguous, ...downgradedHeld],
    ambiguousVacated,
    downgraded,
    deleted: confirmed.deleted,
    modified: entries.modified.map(m => m.path),
    added: confirmed.added,
    replacedRenames: droppedGitRenames,
  };
}

export interface CollectedGitBatches {
  readonly batches: Array<{ base: string; target: string | null; raw: string; untrackedAdded?: string[] }>;
  readonly anchorUnreadable: boolean;
  readonly untrackedPaths: string[];
}

export async function collectGitDiffBatches(
  gitRoot: string,
  fromCommit: string | null,
  toCommit: string,
  includeWorkingTree: boolean,
  includeGitignored = false,
): Promise<CollectedGitBatches> {
  const batches: Array<{ base: string; target: string | null; raw: string; untrackedAdded?: string[] }> = [];
  let anchorUnreadable = false;
  if (fromCommit && fromCommit !== toCommit) {
    try {
      const raw = await gitAsync(gitRoot, ['diff-tree', '-r', '-M', '-B', '-z', fromCommit, toCommit], { silenceStderr: true, raw: true });
      if (raw) batches.push({ base: fromCommit, target: toCommit, raw });
    } catch { // silent-read-ok: unreachable anchor flags anchorUnreadable for DB-based recovery
      anchorUnreadable = true;
    }
  }
  let untrackedPaths: string[] = [];
  if (includeWorkingTree) {
    try {
      const lsArgs = includeGitignored ? ['ls-files', '--others', '-z'] : ['ls-files', '--others', '--exclude-standard', '-z'];
      const rawUntracked = await gitAsync(gitRoot, lsArgs, { silenceStderr: true, raw: true });
      untrackedPaths = rawUntracked ? rawUntracked.split('\0').filter(p => Boolean(p) && isMarkdownFilePath(p)) : [];
    } catch { // silent-read-ok: unreadable working tree yields empty untracked list
    }
    try {
      const staged = await gitAsync(gitRoot, ['diff-index', '-r', '-M', '-B', '-z', 'HEAD'], { silenceStderr: true, raw: true });
      if (staged || untrackedPaths.length > 0) {
        batches.push({ base: 'HEAD', target: null, raw: staged ?? '', ...(untrackedPaths.length > 0 ? { untrackedAdded: untrackedPaths } : {}) });
      }
    } catch { // silent-read-ok: unborn/unreadable index skips working-tree rename batch
    }
  }
  return { batches, anchorUnreadable, untrackedPaths };
}

export function composeScopedRenameBatches(
  batches: ReadonlyArray<{
    confirmed: ReadonlyArray<{ from: string; to: string }>;
    ambiguous: ReadonlyArray<{ from: string; to: string }>;
    ambiguousVacated?: ReadonlySet<string>;
  }>,
  originRoot: string,
): {
  scoped: Array<{ from: string; to: string }>;
  scopedAmbiguous: Array<{ from: string; to: string }>;
  scopedCopies: Array<{ from: string; to: string }>;
  ambiguousVacated: Set<string>;
} {
  let confirmedByTo = new Map<string, string>();
  let ambiguousList: Array<{ from: string; to: string }> = [];
  const scopedCopies: Array<{ from: string; to: string }> = [];
  const allAmbVacated = new Set<string>();
  for (let idx = 0; idx < batches.length; idx++) {
    const batch = batches[idx]!;
    for (const v of batch.ambiguousVacated ?? []) allAmbVacated.add(v);
    const prevByTo = confirmedByTo;
    const prevAmbByTo = new Map<string, string[]>();
    for (const a of ambiguousList) prevAmbByTo.set(a.to, [...(prevAmbByTo.get(a.to) ?? []), a.from]);
    const consumedPrevTo = new Set<string>();
    const nextByTo = new Map<string, string>();
    const nextAmb: Array<{ from: string; to: string }> = [];
    const batchVacated = idx > 0 ? chainVacatedOrigins(batch.confirmed, originRoot) : null;
    const isVacated = (p: string) => batchVacated === null || batchVacated.has(p) || allAmbVacated.has(p) || isOriginAbsentOnDisk(originRoot, p);

    for (const { from, to } of batch.confirmed) {
      if (prevByTo.has(from)) {
        const orig = prevByTo.get(from)!;
        if (isVacated(from)) {
          consumedPrevTo.add(from);
          if (orig !== to) nextByTo.set(to, orig);
        } else if (orig !== to) {
          scopedCopies.push({ from: orig, to });
        }
      } else if (prevAmbByTo.has(from)) {
        if (isVacated(from)) {
          consumedPrevTo.add(from);
          for (const orig of prevAmbByTo.get(from)!) if (orig !== to) nextAmb.push({ from: orig, to });
        } else {
          for (const orig of prevAmbByTo.get(from)!) if (orig !== to) scopedCopies.push({ from: orig, to });
        }
      } else {
        nextByTo.set(to, from);
      }
    }
    for (const { from, to } of batch.ambiguous) {
      if (prevByTo.has(from)) {
        const orig = prevByTo.get(from)!;
        if (isVacated(from)) {
          consumedPrevTo.add(from);
          if (orig !== to) nextAmb.push({ from: orig, to });
        } else if (orig !== to) {
          scopedCopies.push({ from: orig, to });
        }
      } else if (prevAmbByTo.has(from)) {
        if (isVacated(from)) {
          consumedPrevTo.add(from);
          for (const orig of prevAmbByTo.get(from)!) if (orig !== to) nextAmb.push({ from: orig, to });
        } else {
          for (const orig of prevAmbByTo.get(from)!) if (orig !== to) scopedCopies.push({ from: orig, to });
        }
      } else {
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
    scopedCopies,
    ambiguousVacated: allAmbVacated,
  };
}

/**
 * #13034 Layer B fail-closed privacy guard (0 raw SQL): inherits strictest DB
 * access labels for direct downgraded/copied pairs and content/identity-matched
 * disappeared or modified restricted origins — NEVER granting positive
 * readable_by labels to unrelated new files.
 */
export async function computeDbOnlyInheritedLabels(
  engine: BrainEngine,
  input: {
    sourceId: string;
    scope: ClassicDbOnlyScope;
    syncImportRoot: string;
    targetPaths: readonly string[];
    modifiedTargetPaths?: ReadonlySet<string>;
    confirmedCopies?: ReadonlyArray<{ readonly from: string; readonly to: string }>;
    downgraded: ReadonlyArray<{ readonly from: string; readonly to: string }>;
    disappearedOrigins: ReadonlyArray<{ readonly path: string; readonly gitPath: string; readonly baseCommit: string | null }>;
    modifiedOrigins: ReadonlyArray<{ readonly path: string; readonly gitPath: string; readonly baseCommit: string | null }>;
    runningOrigins?: ReadonlyMap<string, HeldOriginInfo>;
    holds?: LegacyHolds | null;
    onMatch?: (dest: string, origin: SyncRename) => void;
  },
): Promise<Map<string, Record<string, unknown>>> {
  const inherited = new Map<string, Record<string, unknown>>();
  if (!hasClassicDbOnlyConfig(input.scope) || input.targetPaths.length === 0) return inherited;
  const targetSet = new Set(input.targetPaths);
  const dbOnlyTargets = [...targetSet];
  const resolveAlias = (p: string): string => input.runningOrigins?.get(p)?.sourcePath ?? p;
  const confirmedPairs = (input.confirmedCopies ?? []).filter(d => targetSet.has(d.to));
  const downgradedPairs = input.downgraded.filter(d => targetSet.has(d.to));
  const rawLookup = [
    ...confirmedPairs.map(d => resolveAlias(d.from)),
    ...downgradedPairs.map(d => resolveAlias(d.from)),
    ...input.disappearedOrigins.map(d => resolveAlias(d.path)),
    ...(dbOnlyTargets.length > 0 ? input.modifiedOrigins.map(m => resolveAlias(m.path)) : []),
  ];
  const lookupOrigins = [...new Set(rawLookup)];
  if (lookupOrigins.length === 0) return inherited;

  const resolved = await resolveSlugsForRemovedPaths(engine, lookupOrigins, input.sourceId);
  const restrictedByOrigin = new Map<string, { fm: Record<string, unknown>; dbBody: string; title: string | null; fmId: string | null; ref: SyncRename }>();
  for (const p of lookupOrigins) {
    const origin = resolveRenameOrigin(resolved.slugs, input.holds, p);
    if (!origin) continue;
    const page = await engine.getPage(origin.oldSlug, { sourceId: input.sourceId });
    const fm = page?.frontmatter as Record<string, unknown> | undefined;
    if (!page || !fm || !isRestrictedFrontmatter(fm)) continue;
    const inDbOnly = classicDbOnlyVerdict(input.scope, origin.oldSlug, { recordedPath: origin.recordedPath }) !== false;
    if (!inDbOnly && !hasInheritedDbOnlyAccess(fm)) continue;
    const dbBody = truncateUtf8Bytes([page.compiled_truth ?? '', page.timeline ?? ''].filter(Boolean).join('\n'));
    const fmId = typeof fm.id === 'string' && fm.id.trim() ? fm.id.trim() : null;
    restrictedByOrigin.set(p, {
      fm, dbBody, title: page.title ?? null, fmId,
      ref: { sourcePath: page.source_path ?? p, slug: page.slug, pageId: Number(page.id), revision: String(page.knowledge_revision ?? '') },
    });
  }
  if (restrictedByOrigin.size === 0) return inherited;

  const applyTo = (dest: string, fm: Record<string, unknown>, ref: SyncRename) => {
    const cur = inherited.get(dest) ?? {};
    if (mergeStrictestAccessLabels(cur, fm)) inherited.set(dest, cur);
    input.onMatch?.(dest, ref);
  };
  // Opus N3 (P12-RT-N3): a Git-detected rename downgraded by identity check (e.g. retitled outline, short note, CJK) gets deny-only privacy without widening readable_by.
  for (const d of downgradedPairs) {
    const rec = restrictedByOrigin.get(resolveAlias(d.from));
    if (!rec) continue;
    const deny = denyOnlyAccessLabels(rec.fm);
    if (deny) applyTo(d.to, deny, rec.ref);
  }
  if (dbOnlyTargets.length === 0) return inherited;

  const sourceRootMode = input.scope.slugRootMode === 'source-root';
  const toGitPath = (modePath: string): string => {
    if (!sourceRootMode) return modePath;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- modePath under verified syncScopeRoot converted to gitContextRoot-relative path
    const rel = gitRelativePath(input.scope.gitContextRoot, join(input.scope.syncScopeRoot, modePath));
    return relativeEscapesRoot(rel) ? modePath : rel;
  };
  const restrictedSources: Array<{ modePath: string; originKey: string; gitPath: string; baseCommit: string | null }> = [];
  const seenSrc = new Set<string>();
  const addSrc = (modePath: string, originKey: string, gitPath: string, baseCommit: string | null) => {
    if (!restrictedByOrigin.has(originKey)) return;
    const key = `${modePath}\0${originKey}\0${baseCommit ?? ''}`;
    if (seenSrc.has(key)) return;
    seenSrc.add(key);
    restrictedSources.push({ modePath, originKey, gitPath, baseCommit });
  };
  for (const d of input.disappearedOrigins) addSrc(d.path, resolveAlias(d.path), d.gitPath, d.baseCommit);
  for (const m of input.modifiedOrigins) addSrc(m.path, resolveAlias(m.path), m.gitPath, m.baseCommit);
  for (const d of downgradedPairs) addSrc(d.from, resolveAlias(d.from), toGitPath(d.from), null);
  if (restrictedSources.length === 0 && confirmedPairs.length === 0) return inherited;

  const newPrep = new Map<string, PreparedChainText | null>();
  await ensurePreparedTexts(newPrep, input.scope.gitContextRoot, null, dbOnlyTargets.map(toGitPath));
  // Opus P9-OV-1: confirmedPairs (which include rule-(c) template-ID promotions) only grant positive readable_by on verified exact body match; otherwise deny-only.
  for (const d of confirmedPairs) {
    const rec = restrictedByOrigin.get(resolveAlias(d.from));
    if (!rec) continue;
    const n = newPrep.get(toGitPath(d.to));
    const o = rec.dbBody || rec.title ? prepareChainText(rec.dbBody, { title: rec.title, fmId: rec.fmId }) : null;
    const exact = !!(o && n && o.exactNorm.length > 0 && o.exactNorm === n.exactNorm);
    const labels = exact ? rec.fm : denyOnlyAccessLabels(rec.fm);
    if (labels) applyTo(d.to, labels, rec.ref);
  }
  if (restrictedSources.length === 0) return inherited;
  const modTargets = input.modifiedTargetPaths ?? new Set<string>();
  const modSelfSim = new Map<string, number>();
  const modBaseByTarget = new Map<string, string>();
  for (const m of input.modifiedOrigins) if (m.baseCommit) modBaseByTarget.set(m.path, m.baseCommit);

  const byBase = new Map<string, typeof restrictedSources>();
  const noBase: typeof restrictedSources = [];
  for (const s of restrictedSources) {
    if (s.baseCommit) byBase.set(s.baseCommit, [...(byBase.get(s.baseCommit) ?? []), s]);
    else noBase.push(s);
  }
  const checkSource = async (s: { modePath: string; originKey: string; gitPath: string; baseCommit: string | null }, oldPrepText: PreparedChainText | null) => {
    const rec = restrictedByOrigin.get(s.originKey)!;
    const o = oldPrepText ?? (rec.dbBody || rec.title ? prepareChainText(rec.dbBody, { title: rec.title, fmId: rec.fmId }) : null);
    if (!o) return;
    for (const dest of dbOnlyTargets) {
      if (dest === s.modePath || dest === s.originKey) continue;
      const n = newPrep.get(toGitPath(dest));
      if (!n) continue;
      const idMatch = !!(o.fmId && o.fmId === n.fmId);
      const exactBody = o.exactNorm.length > 0 && o.exactNorm === n.exactNorm;
      const denySim = denyBagSimilarityScore(o, n);
      const denyCont = denyOriginContainmentScore(o, n);
      const shortOverlap = o.denyTotal > 0 && o.denyTotal <= 4 && denyTokenOverlap(o, n) >= Math.max(1, o.denyTotal - 1);
      const sim = idMatch || exactBody
        ? 100
        : Math.max(bagSimilarityScore(o, n), denySim, originContainmentScore(o, n) >= 60 || denyCont >= 60 || shortOverlap ? 60 : 0);
      if (sim < 50) continue;
      if (!idMatch && modTargets.has(dest)) {
        if (!modSelfSim.has(dest)) {
          const destBase = modBaseByTarget.get(dest) ?? s.baseCommit;
          let self = 0;
          if (destBase) {
            const destOld = new Map<string, PreparedChainText | null>();
            await ensurePreparedTexts(destOld, input.scope.gitContextRoot, destBase, [toGitPath(dest)]);
            const od = destOld.get(toGitPath(dest));
            self = od ? Math.max(bagSimilarityScore(od, n), denyBagSimilarityScore(od, n)) : 0;
          }
          modSelfSim.set(dest, self);
        }
        if (sim <= (modSelfSim.get(dest) ?? 0)) continue;
      }
      // Opus P9-OV-1: positive readable_by grants apply ONLY on verified exact full-body copy; template IDs or fuzzy similarity are deny-only private.
      const labels = exactBody ? rec.fm : denyOnlyAccessLabels(rec.fm);
      if (labels) applyTo(dest, labels, rec.ref);
    }
  };
  for (const [baseCommit, list] of byBase) {
    const oldPrep = new Map<string, PreparedChainText | null>();
    await ensurePreparedTexts(oldPrep, input.scope.gitContextRoot, baseCommit, list.map(x => x.gitPath));
    for (const s of list) await checkSource(s, oldPrep.get(s.gitPath) ?? null);
  }
  if (noBase.length > 0) {
    const diskPrep = new Map<string, PreparedChainText | null>();
    await ensurePreparedTexts(diskPrep, input.scope.gitContextRoot, null, noBase.map(x => x.gitPath));
    for (const s of noBase) await checkSource(s, diskPrep.get(s.gitPath) ?? null);
  }
  return inherited;
}
