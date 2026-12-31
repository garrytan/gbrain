/**
 * Async, chunked Git level reads for the managed-sync reconcile (#6712): the
 * committed tree (`T`), the index (`X`), exact-OID rename hints, blob contents
 * and per-path dirtiness (`Dp`, a batched `hardenedPathDirty`). Every call goes
 * through `hardenedGitStream`, so only allow-listed, filter-free plumbing runs
 * and the checkout's clean/process filters and textconv never execute. Output
 * is parsed as it streams; nothing but the result maps is held, so a
 * 600k-path tree costs its map and one chunk.
 */
import { randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { configDir } from '../config.ts';
import { HISTORY_LOG_OPTIONS, hardenedGitStream, hardenedStreamComplete, NulRecordSplitter, type HardenedGitStreamResult } from '../hardened-git.ts';
import { gitBlobOid, sha256 } from './digest.ts';
import { readSyncFile } from './sync-discovery.ts';
import { faultPointNow } from './fault-points.ts';
import { loopYield, type LoopYield } from './sync-yield.ts';

export type Dp = 'clean' | 'clean_eol' | 'clean_lfs' | 'modified' | 'deleted' | 'staged' | 'untracked' | 'unknown';
export interface GitTreeEntry { mode: string; oid: string }
/** `hidden`: the entry carries the skip-worktree bit, so Git counts it as unchanged with no file on disk (a sparse checkout). */
export interface GitIndexEntry extends GitTreeEntry { stage: number; hidden?: true }
export interface GitRenameHint { from: string; to: string; oid: string }
export interface DirtinessProbe { dp: Dp; rawOid: string | null; rawSha256: string | null }

/** A level read that did not satisfy the completeness rule (exit 0, no signal, output ended at a NUL), so its absences prove nothing. */
export class SyncTreeReadIncomplete extends Error {
  readonly code = 'reconcile_read_incomplete';
  constructor(read: string, detail: string) {
    super(`git ${read} did not finish a complete read (${detail}); nothing it omitted may be treated as absent`);
    this.name = 'SyncTreeReadIncomplete';
  }
}

const READ_TIMEOUT_MS = 120_000;
/** GST-2515, GST-3328: held paths per history read: one pathspec each, so a group's command line stays short on every platform. */
const HISTORY_GROUP_PATHS = 100;
/** GST-3328 follow-up: the shortest gap between two liveness beats while a history read streams. */
const HISTORY_BEAT_MS = 1_000;
const PROBE_TIMEOUT_MS = 60_000;
const LFS_POINTER_MAX_BYTES = 1024;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REGULAR_MODES = new Set(['100644', '100755']);

let gitStream = hardenedGitStream;
/** Replaces the Git runner (tests only: a truncated or signalled stream); no argument restores it. */
export function __setSyncGitStreamForTests(runner?: typeof hardenedGitStream): void { gitStream = runner ?? hardenedGitStream; }

function outcome(result: HardenedGitStreamResult): string {
  if (!result.ok) return `${result.reason}${result.status === undefined ? '' : ` ${result.status}`}${result.signal ? ` ${result.signal}` : ''}`;
  return result.endsWithNul || result.bytes === 0 ? 'complete' : 'output did not end at a NUL';
}

const malformed = (read: string, record: string) => new SyncTreeReadIncomplete(read, `malformed record ${JSON.stringify(record.slice(0, 80))}`);

async function readRecords(gitRoot: string, args: string[], read: string, visit: (record: Buffer) => void, shared?: LoopYield, signal?: AbortSignal): Promise<void> {
  const splitter = new NulRecordSplitter();
  // A 600k-path read arrives faster than it parses: past the stretch budget, the stream waits one macrotask.
  const step = shared ?? loopYield();
  const visitChunk = (chunk: Buffer) => {
    if (shared) faultPointNow('sync:level_chunk', { read });
    const records = splitter.push(chunk);
    for (const record of records) visit(record);
    return step.due(records.length) ? step.pause() : undefined;
  };
  // A budget shared with the level's cursor (sync-yield.ts `turnYield`): a chunk waits a turn the cursor already spent.
  const take = (chunk: Buffer) => shared?.over() ? shared.pause().then(() => visitChunk(chunk)) : visitChunk(chunk);
  // Bun can close the stream (and hand the next chunk) before a held chunk settles: chunks chain here and the read waits for the last.
  let tail: Promise<void> | undefined;
  const result = await gitStream(gitRoot, args, { timeoutMs: READ_TIMEOUT_MS, ...(signal ? { signal } : {}), onChunk: chunk => {
    const held = tail ? tail.then(() => take(chunk)) : take(chunk);
    if (!held) return;
    const settled: Promise<void> = held.finally(() => { if (tail === settled) tail = undefined; });
    return tail = settled;
  } });
  await tail;
  if (!hardenedStreamComplete(result) || !splitter.atRecordBoundary) throw new SyncTreeReadIncomplete(read, outcome(result));
}

/** The common modes and `ls-tree` types as one string each, so a 600k-entry map holds no per-entry copy and a read decodes none. */
const MODE_NAMES = ['100644', '100755', '120000', '160000', '040000'], TYPE_NAMES = ['blob', 'commit', 'tree'];

/** `record.toString('latin1', start, end)`, as the one string of `names` it spells when it spells one. */
function latin1Named(record: Buffer, start: number, end: number, names: readonly string[]): string {
  next: for (const name of names) {
    if (name.length !== end - start) continue;
    for (let i = 0; i < name.length; i++) if (record[start + i] !== name.charCodeAt(i)) continue next;
    return name;
  }
  return record.toString('latin1', start, end);
}

/** Whether an `ls-files -s` record (its first tab at `tab`) is exactly `<mode> <oid> 0` of `entry`: the parse it skips reads stage 0 at the entry's blob and mode. */
function sameIndexRecord(record: Buffer, tab: number, entry: GitTreeEntry): boolean {
  const { mode, oid } = entry;
  if (tab !== mode.length + oid.length + 3 || record[mode.length] !== 32 || record[tab - 2] !== 32 || record[tab - 1] !== 48) return false;
  for (let i = 0; i < mode.length; i++) if (record[i] !== mode.charCodeAt(i)) return false;
  for (let i = 0; i < oid.length; i++) if (record[mode.length + 1 + i] !== oid.charCodeAt(i)) return false;
  return true;
}

/**
 * One `<mode> <a> <b>\t<path>` record (`ls-tree`: type and OID; `ls-files -s`: OID and stage), its fields decoded straight
 * from the record's bytes as strings of their own (no substring keeps the record alive), or null when the header before the
 * tab has fewer than three fields (a fourth is ignored, as `split(' ')` did).
 */
function headerFields(record: Buffer): { mode: string; a: string; b: string; path: string } | null {
  const tab = record.indexOf(9);
  const first = tab < 0 ? -1 : record.indexOf(32);
  const second = first < 0 || first > tab ? -1 : record.indexOf(32, first + 1);
  if (second < 0 || second > tab) return null;
  const third = record.indexOf(32, second + 1);
  return { mode: latin1Named(record, 0, first, MODE_NAMES), a: latin1Named(record, first + 1, second, TYPE_NAMES), b: record.toString('latin1', second + 1, third < 0 || third > tab ? tab : third),
    path: record.toString('utf8', tab + 1) };
}

function* lines(items: readonly string[], terminator: string): Generator<Buffer> {
  for (let i = 0; i < items.length; i += 1000) yield Buffer.from(items.slice(i, i + 1000).map(item => item + terminator).join(''));
}

/**
 * `T`: blob entries of `commit` under `scope` (a Git-root-relative directory
 * prefix; empty lists the whole tree), keyed by Git-root-relative path.
 * Symlinks (120000) and gitlinks (160000) are kept with their mode so a caller
 * can mark them unknown.
 */
export async function readTreeLevel(gitRoot: string, commit: string, scope: string, shared?: LoopYield, signal?: AbortSignal): Promise<Map<string, GitTreeEntry>> {
  const tree = new Map<string, GitTreeEntry>();
  await walkTreeLevel(gitRoot, commit, scope, (path, mode, oid) => tree.set(path, { mode, oid }), shared, signal);
  return tree;
}

/** `readTreeLevel`'s entries handed to `visit` in `ls-tree` order as they arrive, none kept: a caller that needs only a pass over `T` holds no map of it. */
export async function walkTreeLevel(gitRoot: string, commit: string, scope: string, visit: (path: string, mode: string, oid: string) => void, shared?: LoopYield, signal?: AbortSignal): Promise<void> {
  await readRecords(gitRoot, ['ls-tree', '-r', '-z', commit, '--', scope === '' ? '.' : scope], 'ls-tree', record => {
    const fields = headerFields(record);
    if (!fields || !OID.test(fields.b)) throw malformed('ls-tree', record.toString('utf8'));
    if (fields.a === 'blob' || fields.a === 'commit') visit(fields.path, fields.mode, fields.b);
  }, shared, signal);
}

/** One `diff-tree -r` change of a `T` path: its entry at the new commit, or null where the new commit has none. */
export interface GitTreeChange { path: string; entry: GitTreeEntry | null }
/** The modes `readTreeLevel` keeps (blob and gitlink entries); a change to anything else is not a `T` change it can apply. */
const TREE_ENTRY_MODE = /^(?:10[0-7]{4}|120000|160000)$/;

/**
 * The changes of `T` under `scope` from commit `from` to `to` (one `diff-tree -r -z --no-renames`, raw: full OIDs),
 * or null when a record names an entry `readTreeLevel` would not list the same way: the caller reads `T` whole then.
 */
export async function readTreeChanges(gitRoot: string, from: string, to: string, scope: string, shared?: LoopYield, signal?: AbortSignal): Promise<GitTreeChange[] | null> {
  const changes: GitTreeChange[] = [];
  let meta: string | null = null, foreign = false;
  await readRecords(gitRoot, ['diff-tree', '-r', '-z', '--no-renames', from, to, ...(scope ? ['--', scope] : [])], 'diff-tree', bytes => {
    if (meta === null) {
      meta = bytes.toString('latin1');
      if (!meta.startsWith(':')) throw malformed('diff-tree', meta);
      return;
    }
    const [, dstMode = '', , dstOid = '', status = ''] = meta.slice(1).split(' ');
    meta = null;
    const path = bytes.toString('utf8');
    if (status === 'D') changes.push({ path, entry: null });
    else if ((status === 'A' || status === 'M' || status === 'T') && TREE_ENTRY_MODE.test(dstMode) && OID.test(dstOid)) changes.push({ path, entry: { mode: dstMode, oid: dstOid } });
    else foreign = true;
  }, shared, signal);
  if (meta !== null) throw new SyncTreeReadIncomplete('diff-tree', 'a status record had no path');
  return foreign ? null : changes;
}

/** `X`: the index (never the worktree), keyed by Git-root-relative path; a conflicted path keeps its highest stage. */
export async function readIndexLevel(gitRoot: string, shared?: LoopYield, signal?: AbortSignal): Promise<Map<string, GitIndexEntry>> {
  const index = new Map<string, GitIndexEntry>();
  await readRecords(gitRoot, ['ls-files', '-s', '-v', '-z'], 'ls-files', record => {
    const tag = String.fromCharCode(record[0] ?? 0);
    const fields = record[1] === 32 && /[A-Za-z]/.test(tag) ? headerFields(record.subarray(2)) : null;
    if (!fields || !OID.test(fields.a) || !/^[0-3]$/.test(fields.b)) throw malformed('ls-files', record.toString('utf8'));
    const stage = Number(fields.b);
    if ((index.get(fields.path)?.stage ?? -1) < stage) index.set(fields.path, { mode: fields.mode, oid: fields.a, stage, ...(tag === 'S' || tag === 's' ? { hidden: true as const } : {}) });
  }, shared, signal);
  return index;
}

/**
 * `X` as committed mode reads it: only the tree paths whose index entry differs from `T` (OID, mode or a non-zero stage,
 * the highest stage kept; null: absent from the index). A 600k-path checkout whose index matches its tree holds no second
 * map of every path. Paths outside `tree` are not kept; when some tree path never appeared, the index is read whole
 * once more to name them.
 */
export async function readIndexDelta(gitRoot: string, tree: Map<string, GitTreeEntry>, shared?: LoopYield, signal?: AbortSignal): Promise<Map<string, GitIndexEntry | null>> {
  const delta = new Map<string, GitIndexEntry | null>();
  let same = 0;
  await readRecords(gitRoot, ['ls-files', '-s', '-z'], 'ls-files', record => {
    const tab = record.indexOf(9);
    const matched = tab < 0 ? undefined : tree.get(record.toString('utf8', tab + 1));
    if (matched && sameIndexRecord(record, tab, matched)) { same++; return; }
    const fields = headerFields(record);
    if (!fields || !OID.test(fields.a) || !/^[0-3]$/.test(fields.b)) throw malformed('ls-files', record.toString('utf8'));
    const committed = tree.get(fields.path);
    if (!committed) return;
    const stage = Number(fields.b);
    if (stage === 0 && fields.a === committed.oid && fields.mode === committed.mode) { same++; return; }
    if ((delta.get(fields.path)?.stage ?? -1) < stage) delta.set(fields.path, { mode: fields.mode, oid: fields.a, stage });
  }, shared, signal);
  if (same + delta.size === tree.size) return delta;
  const index = await readIndexLevel(gitRoot, shared, signal);
  const whole = new Map<string, GitIndexEntry | null>();
  for (const [path, committed] of tree) {
    const indexed = index.get(path);
    if (!indexed) whole.set(path, null);
    else if (indexed.stage !== 0 || indexed.oid !== committed.oid || indexed.mode !== committed.mode) whole.set(path, indexed);
  }
  return whole;
}

/** Git's rename pairs from `commit` to the index (never the worktree, so no clean filter runs), the new path to the old one. */
export async function readStagedRenames(gitRoot: string, commit: string, shared?: LoopYield, signal?: AbortSignal): Promise<Map<string, string>> {
  const renames = new Map<string, string>();
  let status: string | null = null, from: string | null = null;
  await readRecords(gitRoot, ['diff-index', '--cached', '-M', '-z', commit], 'diff-index', bytes => {
    const record = bytes.toString('utf8');
    if (status === null) {
      if (!record.startsWith(':')) throw malformed('diff-index', record);
      status = record.split(' ')[4] ?? '';
      return;
    }
    if (status.startsWith('R') && from === null) { from = record; return; }
    if (from !== null) renames.set(record, from);
    status = null; from = null;
  }, shared, signal);
  if (status !== null) throw new SyncTreeReadIncomplete('diff-index', 'a status record had no path');
  return renames;
}

/**
 * Exact-OID rename hints from `from` to `to`: a deleted and an added regular
 * file with the same blob, only when that OID has exactly one of each. Hints
 * only; never a source of candidates.
 */
export async function readRenameHints(gitRoot: string, from: string, to: string): Promise<GitRenameHint[]> {
  const byOid = new Map<string, { deleted: string[]; added: string[] }>();
  let meta: string | null = null;
  await readRecords(gitRoot, ['diff-tree', '-r', '-z', '--no-renames', from, to], 'diff-tree', bytes => {
    const record = bytes.toString('utf8');
    if (meta === null) {
      if (!record.startsWith(':')) throw malformed('diff-tree', record);
      meta = record;
      return;
    }
    const [srcMode = '', dstMode = '', srcOid = '', dstOid = '', status = ''] = meta.slice(1).split(' ');
    meta = null;
    const side = status === 'D' && REGULAR_MODES.has(srcMode) ? { oid: srcOid, key: 'deleted' as const }
      : status === 'A' && REGULAR_MODES.has(dstMode) ? { oid: dstOid, key: 'added' as const } : null;
    if (!side) return;
    const entry = byOid.get(side.oid) ?? { deleted: [], added: [] };
    entry[side.key].push(record);
    byOid.set(side.oid, entry);
  });
  if (meta !== null) throw new SyncTreeReadIncomplete('diff-tree', 'a status record had no path');
  const hints: GitRenameHint[] = [];
  for (const [oid, { deleted, added }] of byOid) {
    if (deleted.length === 1 && added.length === 1) hints.push({ from: deleted[0]!, to: added[0]!, oid });
  }
  return hints.sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
}

/** Ends a history walk early: every path of its group already holds `depth` blobs. */
class HistoryRead extends Error {}

/**
 * #7199, GST-2515: the distinct blob ids each path held in the commits that changed it, from `commit` back, newest first, at
 * most `depth` each. GST-3328: read from the path's own history (one filter-free `git log --raw` per group of paths, the
 * HISTORY_LOG_OPTIONS shape), so an earlier version is found however many commits to other paths came since. The walk stops
 * once every path of the group holds `depth` blobs. `onPath` runs for each path that got an entry as its group's read ends;
 * `beat` runs at most every HISTORY_BEAT_MS while a group streams, so a long walk still reports progress. A throw from either
 * (an abort) rejects. No group starts at or after `deadline` (epoch ms), and a group's read ends by it; the paths of groups
 * never started go to `unstarted`. A group whose read is incomplete (a timeout, the deadline, a Git failure) keeps the blobs
 * it read for the paths that got some, and adds its paths with fewer than `depth` to `partial`: each blob is a version that
 * path held, so a match against it is as sound as after a full walk, and a path with none has no entry. A path a pathspec
 * cannot carry has no entry and is in neither set.
 */
export async function pathBlobHistories(gitRoot: string, commit: string, paths: readonly string[], depth: number,
  onPath?: (path: string) => void, options: { beat?: () => void; deadline?: number; partial?: Set<string>; unstarted?: Set<string>; signal?: AbortSignal } = {}): Promise<Map<string, string[]>> {
  const histories = new Map<string, string[]>();
  if (!OID.test(commit) || depth < 1) return histories;
  const carried = paths.filter(path => !/[\n\r]/.test(path));
  let beatAt = Date.now();
  for (let start = 0; start < carried.length; start += HISTORY_GROUP_PATHS) {
    if (options.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const left = (options.deadline ?? Infinity) - Date.now();
    if (left <= 0) { for (const path of carried.slice(start)) options.unstarted?.add(path); break; }
    const group = carried.slice(start, start + HISTORY_GROUP_PATHS);
    const wanted = new Set(group), found = new Map<string, string[]>();
    const splitter = new NulRecordSplitter();
    let raw: string | null = null, full = 0;
    const result = await gitStream(gitRoot, ['log', ...HISTORY_LOG_OPTIONS, '--end-of-options', commit, '--', ...group.map(path => `:(literal)${path}`)], {
      timeoutMs: Math.min(READ_TIMEOUT_MS, left), ...(options.signal ? { signal: options.signal } : {}), onChunk: chunk => {
        if (options.beat && Date.now() - beatAt >= HISTORY_BEAT_MS) { beatAt = Date.now(); options.beat(); }
        for (const record of splitter.push(chunk)) {
          if (raw === null) {
            const token = record.toString('utf8').replace(/^\n+/, '');
            if (token.startsWith(':')) raw = token;
            continue;
          }
          const path = record.toString('utf8');
          const [, mode = '', , oid = '', status = ''] = raw.slice(1).split(' ');
          raw = null;
          if (!wanted.has(path) || status === 'D' || !REGULAR_MODES.has(mode) || !OID.test(oid)) continue;
          const list = found.get(path) ?? [];
          if (list.length >= depth || list.includes(oid)) continue;
          list.push(oid);
          found.set(path, list);
          if (list.length === depth && ++full === wanted.size) throw new HistoryRead();
        }
      } }).catch((error: unknown) => { if (error instanceof HistoryRead) return null; throw error; });
    const complete = result === null || (hardenedStreamComplete(result) && splitter.atRecordBoundary);
    for (const path of wanted) {
      const list = found.get(path);
      if (!complete && (list?.length ?? 0) < depth) options.partial?.add(path);
      if (!complete && !list) continue;
      histories.set(path, list ?? []);
      onPath?.(path);
    }
  }
  return histories;
}

/**
 * Blob contents by OID through one `cat-file --batch`. A blob over `maxBytes`,
 * a non-blob, a missing object, or one that would pass `maxTotalBytes` is left
 * out of the map (its bytes are still consumed); a Git failure or a short read
 * throws `SyncTreeReadIncomplete`.
 */
export async function readBlobs(gitRoot: string, oids: string[], maxBytes: number, maxTotalBytes = 64 * 1024 * 1024): Promise<Map<string, Buffer>> {
  const blobs = new Map<string, Buffer>();
  if (oids.length === 0) return blobs;
  const bad = oids.find(oid => !OID.test(oid));
  if (bad !== undefined) throw new Error(`readBlobs takes full hexadecimal object ids, not ${JSON.stringify(bad)}`);
  let header: Buffer[] = [];
  let body: { oid: string; keep: boolean; remaining: number; parts: Buffer[] } | null = null;
  let answered = 0;
  let stored = 0;
  const result = await gitStream(gitRoot, ['cat-file', '--batch'], { timeoutMs: READ_TIMEOUT_MS, stdin: lines(oids, '\n'), onChunk: chunk => {
    let at = 0;
    while (at < chunk.length) {
      if (body) {
        const take = Math.min(body.remaining, chunk.length - at);
        if (body.keep) body.parts.push(chunk.subarray(at, at + take));
        body.remaining -= take;
        at += take;
        if (body.remaining > 0) continue;
        if (chunk[at - 1] !== 10) throw new SyncTreeReadIncomplete('cat-file', `object ${body.oid} did not end with a newline`);
        if (body.keep) { const all = Buffer.concat(body.parts); blobs.set(body.oid, all.subarray(0, all.length - 1)); }
        body = null;
        continue;
      }
      const newline = chunk.indexOf(10, at);
      if (newline < 0) { header.push(chunk.subarray(at)); break; }
      const line = Buffer.concat([...header, chunk.subarray(at, newline)]).toString('utf8');
      header = [];
      at = newline + 1;
      answered += 1;
      const [oid = '', type = '', size = ''] = line.split(' ');
      if (type === 'missing' || type === 'ambiguous') continue;
      if (!/^\d+$/.test(size)) throw malformed('cat-file', line);
      const keep = type === 'blob' && Number(size) <= maxBytes && stored + Number(size) <= maxTotalBytes;
      if (keep) stored += Number(size);
      body = { oid, keep, remaining: Number(size) + 1, parts: [] };
    }
  } });
  if (!result.ok || body !== null || header.length > 0 || answered !== oids.length) {
    throw new SyncTreeReadIncomplete('cat-file', result.ok ? `${answered} of ${oids.length} objects answered` : outcome(result));
  }
  return blobs;
}

function foldCrlf(bytes: Buffer): Buffer {
  const folded = Buffer.allocUnsafe(bytes.length);
  let length = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10) continue;
    folded[length++] = bytes[i]!;
  }
  return folded.subarray(0, length);
}

function lfsPointer(blob: Buffer): { oid: string; size: number } | null {
  const text = blob.toString('utf8');
  if (!text.startsWith('version https://git-lfs.github.com/spec/v1\n') || !text.endsWith('\n')) return null;
  const fields = new Map(text.slice(0, -1).split('\n').map(line => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)] as const));
  const oid = /^sha256:([0-9a-f]{64})$/.exec(fields.get('oid') ?? '')?.[1];
  const size = fields.get('size') ?? '';
  return oid && /^\d+$/.test(size) ? { oid, size: Number(size) } : null;
}

const attributeSet = (value: string | undefined): boolean => value !== undefined && value !== 'unspecified' && value !== 'unset';

interface ReadFile { path: string; sha256: string; localOid: string; foldedOid: string; size: number; executable: boolean | null; statKey: string | null }

/**
 * `Dp` for each Git-root-relative path, first match wins: `untracked` (in
 * neither index nor tree), `staged` (index differs from tree in OID or mode,
 * a non-zero stage, or in only one of them), `deleted` (no file backs the path,
 * as `readSyncFile` reports it), `unknown` (a symlink or gitlink in the tree,
 * a file sync cannot read, a path `hash-object --stdin-paths` cannot carry, or
 * any Git failure for its batch), then from the raw bytes: `clean` (raw OID is
 * the tree OID with the executable bit matching), `clean_eol` (only
 * `text`/`eol` set and the CRLF-folded bytes hash to the tree OID),
 * `clean_lfs` (`filter=lfs`, the tree blob is a valid pointer whose sha256 and
 * size are the raw bytes'), else `modified`. Another filter, a
 * `working-tree-encoding`, an executable-bit-only difference, or CRLF bytes
 * that fold to the tree with no attribute (repository `core.autocrlf` may
 * apply) are `unknown`, which is never clean. Raw OIDs come from one
 * `hash-object --no-filters --stdin-paths` per batch and must agree with the
 * bytes read here; attributes from one `check-attr -z --stdin`. A present,
 * readable file also reports its raw OID and sha256 under `staged` and
 * `untracked`.
 *
 * `working` (design v3.2 §2.1, the working level is the physical bytes):
 * the index is not read. A path is `deleted` when no file backs it, whatever
 * the index says; a present file outside the tree is `untracked` with its raw
 * OID; every other present file is judged from its bytes against the tree,
 * through the same `clean_eol`/`clean_lfs` domains. So a staged edit, a staged
 * new file, `git rm --cached`, a staged deletion and a staged file removed from
 * disk probe exactly as the same disk does with a pristine index.
 *
 * Committed mode reuses a `clean` probe (#7338) where the path's lstat key and
 * its tree entry are the ones the probe was vouched under, and the index entry
 * is the tree's: a clean verdict depends on the raw bytes alone, so it needs no
 * read, hash or attribute lookup. A probe is vouched only when the stat taken
 * before the read is unchanged after the batch's hash and its `mtime` and
 * `ctime` are older than 2 s before the call began, by the earlier of the
 * process's and the filesystem's clocks (`racyFloor`, the working stat cache's
 * racy window), so an edit made during or after the read always rehashes.
 *
 * With `persist` (`sync.level_reuse`, GBRA-133 wave 4) the vouched probes also outlive the process: a process with none
 * for this root and Git root starts from the ones the last process saved (`cleanProbeFile`), each still checked against
 * the path's lstat key and tree entry, and saves its own when they changed (at most once a minute per root). A file that
 * is missing, unreadable, for another root or with any malformed entry is ignored whole. With `verify` every reused probe
 * is read and hashed anyway, and `verify` gets the reused count and the first path whose fresh probe differs. `stats` are
 * the caller's own `workingStatKey`s of these paths, taken just before: they save the second lstat of each path, and a
 * file is still vouched only when a stat after its read equals the one from before it.
 */
export async function probeDirtiness(root: string, gitRoot: string, paths: string[], tree: Map<string, GitTreeEntry>,
  index: Map<string, GitIndexEntry>, opts: { batch?: number; working?: boolean; step?: LoopYield; persist?: boolean; stats?: ReadonlyMap<string, string>; verify?: (reused: number, differs: string | null) => void } = {}): Promise<Map<string, DirtinessProbe>> {
  const batch = Math.max(1, opts.batch ?? 2000);
  const results = new Map<string, DirtinessProbe>();
  const firstOid = tree.values().next().value?.oid ?? index.values().next().value?.oid ?? '';
  const format = firstOid.length === 64 ? 'sha256' as const : 'sha1' as const;
  let realRoot: string | null = null;
  let realGitRoot: string | null = null;
  try { realRoot = realpathSync.native(root); realGitRoot = realpathSync.native(gitRoot); } catch {}
  const step = opts.step ?? loopYield();
  const cleanKey = !opts.working && realRoot !== null && realGitRoot !== null ? `${realRoot}\0${realGitRoot}` : null;
  const vouched = cleanKey === null ? null : new Map(cleanProbes.get(cleanKey) ?? (opts.persist ? await loadCleanProbes(cleanKey, step) : undefined));
  const checked = new Map<string, DirtinessProbe>();
  let touched = false;
  const racyFrom = vouched ? racyFloor(realGitRoot!) : 0n;
  const knownStat = (path: string): string | null => { const seen = opts.stats?.get(path); return seen !== undefined && STAT_KEY.test(seen) ? seen : statAt(realGitRoot!, path); };
  for (let start = 0; start < paths.length; start += batch) {
    const decided = new Map<string, Dp | null>();
    const read: ReadFile[] = [];
    for (const path of paths.slice(start, start + batch)) {
      // Each entry reads and hashes a file: the clock, not the entry counter, decides its stretch.
      if (step.over()) await step.pause();
      const committed = tree.get(path);
      const indexed = index.get(path);
      let dp: Dp | null = opts.working ? (committed ? null : 'untracked') : !committed && !indexed ? 'untracked'
        : !committed || !indexed || indexed.oid !== committed.oid || indexed.mode !== committed.mode || indexed.stage !== 0 ? 'staged' : null;
      let bytes: Buffer | null = null;
      let unreadable = realRoot === null || realGitRoot === null;
      const statKey = vouched && dp === null && !unreadable ? knownStat(path) : null;
      const prior = statKey && statKey !== ABSENT ? vouched!.get(path) : undefined;
      const signature = `${statKey}|${committed?.oid}|${committed?.mode}|`;
      if (prior?.startsWith(signature)) {
        const kept: DirtinessProbe = { dp: 'clean', rawOid: committed!.oid, rawSha256: prior.slice(signature.length) };
        if (!opts.verify) { results.set(path, kept); continue; }
        checked.set(path, kept);
      }
      if (vouched?.delete(path)) touched = true;
      const sourcePath = unreadable ? '' : relative(realRoot!, join(realGitRoot!, path)).split(sep).join('/');
      if (!unreadable) { try { bytes = readSyncFile(root, sourcePath); } catch { unreadable = true; } }
      if ((dp === null || opts.working) && !unreadable && bytes === null) dp = 'deleted';
      const hashable = bytes !== null && !path.includes('\n') && !path.startsWith('"');
      if (dp === null && (committed!.mode === '120000' || committed!.mode === '160000' || unreadable || !hashable)) dp = 'unknown';
      decided.set(path, dp);
      if (bytes === null) { results.set(path, { dp: dp!, rawOid: null, rawSha256: null }); continue; }
      if (!hashable) { results.set(path, { dp: dp!, rawOid: null, rawSha256: sha256(bytes) }); continue; }
      let executable: boolean | null = null;
      try { executable = (lstatSync(join(realRoot!, ...sourcePath.split('/'))).mode & 0o111) !== 0; } catch {}
      const localOid = gitBlobOid(bytes, format);
      read.push({ path, sha256: sha256(bytes), localOid, size: bytes.length, executable, statKey: statKey === ABSENT ? null : statKey,
        foldedOid: bytes.includes('\r\n') ? gitBlobOid(foldCrlf(bytes), format) : localOid });
    }
    const undecided = read.filter(file => decided.get(file.path) === null).map(file => file.path);
    const [rawOids, attrs] = await Promise.all([hashRaw(gitRoot, read.map(file => file.path)), readAttributes(gitRoot, undecided)]);
    const lfs: Array<{ file: ReadFile; treeOid: string; executableMatches: boolean }> = [];
    for (const [i, file] of read.entries()) {
      if (step.due()) await step.pause();
      const rawOid = rawOids?.[i] === file.localOid ? file.localOid : null;
      const settle = (dp: Dp) => { results.set(file.path, { dp, rawOid, rawSha256: file.sha256 }); };
      const prior = decided.get(file.path);
      if (prior) { settle(prior); continue; }
      const committed = tree.get(file.path)!;
      const attr = attrs?.get(file.path);
      if (rawOid === null || attr === undefined || file.executable === null) { settle('unknown'); continue; }
      const executableMatches = file.executable === (committed.mode === '100755');
      if (rawOid === committed.oid) {
        settle(executableMatches ? 'clean' : 'unknown');
        if (executableMatches && file.statKey && vouched!.size < CLEAN_PROBES_MAX_ENTRIES && statAt(realGitRoot!, file.path) === file.statKey
          && file.statKey.split(':').slice(5).every(ns => BigInt(ns) < racyFrom)) { vouched!.set(file.path, `${file.statKey}|${committed.oid}|${committed.mode}|${file.sha256}`); touched = true; }
        continue;
      }
      if (attributeSet(attr['working-tree-encoding']) || (attributeSet(attr.filter) && attr.filter !== 'lfs')) { settle('unknown'); continue; }
      if (attr.filter === 'lfs') { lfs.push({ file, treeOid: committed.oid, executableMatches }); continue; }
      const folds = file.foldedOid === committed.oid;
      if (attr.text !== 'unset' && (attributeSet(attr.text) || attributeSet(attr.eol))) settle(!folds ? 'modified' : executableMatches ? 'clean_eol' : 'unknown');
      else settle(folds ? 'unknown' : 'modified');
    }
    if (lfs.length === 0) continue;
    let pointers: Map<string, Buffer> | null = null;
    try { pointers = await readBlobs(gitRoot, [...new Set(lfs.map(entry => entry.treeOid))], LFS_POINTER_MAX_BYTES); } catch {}
    for (const { file, treeOid, executableMatches } of lfs) {
      const blob = pointers?.get(treeOid);
      const pointer = blob ? lfsPointer(blob) : null;
      const dp: Dp = !blob ? 'unknown' : !pointer || pointer.oid !== file.sha256 || pointer.size !== file.size ? 'modified'
        : executableMatches ? 'clean_lfs' : 'unknown';
      results.set(file.path, { dp, rawOid: file.localOid, rawSha256: file.sha256 });
    }
  }
  if (cleanKey !== null) {
    cleanProbes.delete(cleanKey);
    cleanProbes.set(cleanKey, vouched!);
    while (cleanProbes.size > WORKING_STAT_CACHES_REMEMBERED) cleanProbes.delete(cleanProbes.keys().next().value!);
    if (opts.persist && touched && Date.now() - (cleanProbesSavedAt.get(cleanKey) ?? -Infinity) >= CLEAN_PROBE_SAVE_EVERY_MS) await saveCleanProbes(cleanKey, vouched!, step);
  }
  if (opts.verify) {
    const differs = [...checked].find(([path, kept]) => JSON.stringify(results.get(path)) !== JSON.stringify(kept));
    opts.verify(checked.size, differs ? `${differs[0]}: kept ${JSON.stringify(differs[1])}, read ${JSON.stringify(results.get(differs[0]))}` : null);
  }
  return results;
}

/** Committed-mode `clean` probes this process vouched, by root and Git root: path -> `<stat key>|<tree oid>|<tree mode>|<sha256>`. */
const cleanProbes = new Map<string, Map<string, string>>();
const cleanProbesSavedAt = new Map<string, number>();
const CLEAN_PROBE_SAVE_EVERY_MS = 60_000;
/**
 * Entries one root and Git root keep, about 200 bytes each. A candidate past the bound is read and hashed by every round: at
 * 100,000, a source with 150,000 pages the database is ahead of (or no import record proves) read 50,000 files each time.
 */
const CLEAN_PROBES_MAX_ENTRIES = 600_000;
const CLEAN_PROBE_SLICE = 1 << 18;
/** A save writes every few milliseconds, so a file untouched this long has no writer. */
const CLEAN_PROBE_UNFINISHED_MS = 60 * 60_000;
const CLEAN_PROBE = /^\d+:\d+:\d+:\d+:\d+:\d+:\d+\|[0-9a-f]{40}(?:[0-9a-f]{24})?\|\d{6}\|[0-9a-f]{64}$/;

/** Where `persist` keeps the vouched probes of one root and Git root (`key`): this machine's gbrain home, never the brain. */
export function cleanProbeFile(key: string): string {
  return join(configDir(), 'persistence', 'clean-probes', `${sha256(key).slice(0, 32)}.json`);
}

/** Adds the entries of one JSON object to `probes`; false when one is malformed or there are too many. */
function addCleanProbes(probes: Map<string, string>, entries: unknown): boolean {
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return false;
  for (const [path, entry] of Object.entries(entries)) {
    if (typeof entry !== 'string' || !CLEAN_PROBE.test(entry) || probes.size >= CLEAN_PROBES_MAX_ENTRIES) return false;
    probes.set(path, entry);
  }
  return true;
}

/** Reads what `saveCleanProbes` wrote, a slice of whole lines at a time, or nothing when any of it is not as written. */
async function loadCleanProbes(key: string, step: LoopYield): Promise<Map<string, string> | undefined> {
  const probes = new Map<string, string>(), file = cleanProbeFile(key), head = cleanProbeHead(key);
  let rest = '', started = false, first = true;
  const { pause, passOnStop } = stopThrough(step);
  try {
    for await (const chunk of createReadStream(file, { encoding: 'utf8', highWaterMark: CLEAN_PROBE_SLICE })) {
      if (step.over()) await pause();
      rest += chunk as string;
      if (!started) {
        const end = rest.indexOf('\n');
        if (end < 0) continue;
        if (rest.slice(0, end) !== head) return undefined;
        rest = rest.slice(end + 1);
        started = true;
      }
      const end = rest.lastIndexOf('\n,');
      if (end < 0) continue;
      if (!addCleanProbes(probes, JSON.parse(`{${rest.slice(first ? 0 : 1, end)}}`))) return undefined;
      rest = rest.slice(end + 1);
      first = false;
    }
    if (started) return rest.endsWith('\n}}') && addCleanProbes(probes, JSON.parse(`{${rest.slice(first ? 0 : 1, -3)}}`)) ? probes : undefined;
    // Up to 0.60.897.0 the document was one line of at most 100,000 entries.
    const doc = JSON.parse(rest) as { v?: unknown; key?: unknown; entries?: unknown };
    return doc.v === 1 && doc.key === key && addCleanProbes(probes, doc.entries) ? probes : undefined;
  } catch { passOnStop(); return undefined; }
}

/** `step`'s pause for code that shrugs off a file it cannot read or write: `passOnStop` in its catch throws the error a pause ended with (the pass has to stop). */
function stopThrough(step: LoopYield): { pause(): Promise<void>; passOnStop(): void } {
  let stop: { error: unknown } | undefined;
  return {
    pause: async () => { try { await step.pause(); } catch (error) { stop = { error }; throw error; } },
    passOnStop: () => { if (stop) throw stop.error; },
  };
}

const cleanProbeHead = (key: string): string => `{"v":1,"key":${JSON.stringify(key)},"entries":{`;

/**
 * One JSON document with a line per entry, so it is written and read in slices: a large source's is tens of megabytes, too
 * much for one stretch. A process that ends halfway leaves its unfinished file behind; a later save removes it.
 */
async function saveCleanProbes(key: string, probes: ReadonlyMap<string, string>, step: LoopYield): Promise<void> {
  const file = cleanProbeFile(key), dir = dirname(file), staged = `${file}.${randomUUID()}.tmp`;
  const { pause, passOnStop } = stopThrough(step);
  cleanProbesSavedAt.set(key, Date.now());
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.tmp') && Date.now() - (statSync(join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > CLEAN_PROBE_UNFINISHED_MS) rmSync(join(dir, name), { force: true });
    }
    const out = await open(staged, 'wx', 0o600);
    try {
      let slice = `${cleanProbeHead(key)}\n`, first = true;
      for (const [path, entry] of probes) {
        slice += `${first ? '' : ','}${JSON.stringify(path)}:${JSON.stringify(entry)}\n`;
        first = false;
        if (slice.length >= CLEAN_PROBE_SLICE) { await out.write(slice); slice = ''; }
        if (step.due()) await pause();
      }
      await out.write(`${slice}}}`);
    } finally { await out.close(); }
    renameSync(staged, file);
  } catch { rmSync(staged, { force: true }); passOnStop(); }
}

/** Tests: forget this process's vouched probes and save times, as a new process starts. */
export function __resetCleanProbesForTests(): void { cleanProbes.clear(); cleanProbesSavedAt.clear(); }

/** Raw blob ids (no filters) of present files, in order, or null when Git did not answer every path. */
async function hashRaw(gitRoot: string, paths: string[]): Promise<string[] | null> {
  if (paths.length === 0) return [];
  const chunks: Buffer[] = [];
  const result = await gitStream(gitRoot, ['hash-object', '--no-filters', '--stdin-paths'],
    { timeoutMs: PROBE_TIMEOUT_MS, maxBytes: paths.length * 66, stdin: lines(paths, '\n'), onChunk: chunk => { chunks.push(chunk); } }).catch(() => null);
  if (!result?.ok) return null;
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.endsWith('\n')) return null;
  const oids = text.slice(0, -1).split('\n');
  return oids.length === paths.length && oids.every(oid => OID.test(oid)) ? oids : null;
}

const ATTRIBUTES = ['filter', 'text', 'eol', 'working-tree-encoding'] as const;

/** The four conversion attributes per path, or null when Git did not answer every path completely. */
async function readAttributes(gitRoot: string, paths: string[]): Promise<Map<string, Record<string, string>> | null> {
  const attrs = new Map<string, Record<string, string>>();
  if (paths.length === 0) return attrs;
  const splitter = new NulRecordSplitter();
  const fields: string[] = [];
  const result = await gitStream(gitRoot, ['check-attr', '-z', '--stdin', ...ATTRIBUTES],
    { timeoutMs: PROBE_TIMEOUT_MS, stdin: lines(paths, '\0'), onChunk: chunk => { for (const record of splitter.push(chunk)) fields.push(record.toString('utf8')); } }).catch(() => null);
  if (!result || !hardenedStreamComplete(result) || !splitter.atRecordBoundary || fields.length !== paths.length * ATTRIBUTES.length * 3) return null;
  for (let i = 0; i < fields.length; i += 3) {
    const entry = attrs.get(fields[i]!) ?? {};
    entry[fields[i + 1]!] = fields[i + 2]!;
    attrs.set(fields[i]!, entry);
  }
  return paths.every(path => ATTRIBUTES.every(name => attrs.get(path)?.[name] !== undefined)) ? attrs : null;
}

/**
 * The working stat cache (design v3.2 §2.1, Git's freshness contract). Each
 * Git-root-relative path maps to the `lstat` key `dev:ino:mode:uid:size:mtime_ns:ctime_ns`
 * it had when its bytes were hashed, `absent`, or `hidden` (no file, and the
 * index marks the path skip-worktree). A user can restore `mtime` but
 * not `ctime`, so a same-size, same-inode edit still changes the key. Plain JSON;
 * entries are self-contained, so two caches of one root merge by spreading
 * their entries. `unvouched` lists the paths the read saw but wrote no entry
 * for: they read as changed even once they are gone (#8527).
 */
export interface WorkingStatCache { v: 1; root: string; entries: Record<string, string>; unvouched: string[] }

const WORKING_RACY_WINDOW_NS = 2_000_000_000n;

/**
 * The newest time a vouched stat may carry: 2 s before the earlier of this process's clock and the filesystem's, read as
 * the mtime of a file just written in the Git directory (Git anchors its racy entries to the index's mtime). On a mount
 * whose clock lags the process's, the process clock alone vouched a file written a moment ago, and a same-size edit in
 * the same timestamp tick then kept its stale verdict. The process clock alone when the Git directory cannot be written.
 */
function racyFloor(gitRoot: string): bigint {
  const local = BigInt(Date.now()) * 1_000_000n;
  let fs: bigint | null = null;
  try {
    const dotGit = join(gitRoot, '.git');
    const dir = lstatSync(dotGit).isDirectory() ? dotGit : resolve(gitRoot, /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim() ?? '.git');
    const clock = join(dir, `gbrain-clock-${process.pid}-${randomUUID()}`);
    writeFileSync(clock, '');
    try { fs = lstatSync(clock, { bigint: true }).mtimeNs; } finally { rmSync(clock, { force: true }); }
  } catch {}
  return (fs !== null && fs < local ? fs : local) - WORKING_RACY_WINDOW_NS;
}
const WORKING_HASH_ATTEMPTS = 3;
const WORKING_STAT_CACHES_REMEMBERED = 64;
const ABSENT = 'absent', HIDDEN = 'hidden';
const STAT_KEY = /^\d+:\d+:\d+:\d+:\d+:\d+:\d+$/;
/** Entries a cache keeps (by path order); a path beyond the bound reads as changed [estimated]. */
export const WORKING_STAT_CACHE_MAX_ENTRIES = 100_000;

/** The cache key of one bigint `lstat`, or null when it cannot vouch for the file (no stat, or no `ctime`). */
export function workingStatKey(stats: Pick<BigIntStats, 'dev' | 'ino' | 'mode' | 'uid' | 'size' | 'mtimeNs' | 'ctimeNs'> | null): string | null {
  if (!stats || !stats.ctimeNs) return null;
  return [stats.dev, stats.ino, stats.mode, stats.uid, stats.size, stats.mtimeNs, stats.ctimeNs].join(':');
}

/** Whether the index marks a path skip-worktree. */
const isHidden = (index: ReadonlyMap<string, GitIndexEntry> | undefined, path: string): boolean => index?.get(path)?.hidden === true;

/** `absent` for a path nothing backs, its key, or null for any other stat failure (uncertain). */
function statAt(root: string, path: string): string | null {
  try { return workingStatKey(lstatSync(join(root, path), { bigint: true })); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ABSENT : null; }
}

/** `statAt`, with a path nothing backs told apart by its skip-worktree bit: setting or clearing the bit alone is a change. */
function levelStatAt(root: string, path: string, index: ReadonlyMap<string, GitIndexEntry> | undefined): string | null {
  const key = statAt(root, path);
  return key === ABSENT && isHidden(index, path) ? HIDDEN : key;
}

function rootStill(root: string): boolean {
  try { return realpathSync.native(root) === root; } catch { return false; }
}

/**
 * The idle tick's working-mode check: every path in `paths` or in the cache whose
 * stat no longer matches its entry is changed, as is a path the cache does not
 * hold (new, racy when hashed, past the bound), a stat that fails or has no
 * `ctime`, and every path when there is no cache or its root moved. Uncertainty is
 * never "no change". Returns the changed paths, sorted, and the cache without
 * their entries.
 */
export function workingChanged(cache: WorkingStatCache | null, paths: Iterable<string>, index?: ReadonlyMap<string, GitIndexEntry>): { changed: string[]; cache: WorkingStatCache | null } {
  const all = new Set(paths);
  if (!cache || !rootStill(cache.root)) return { changed: [...all].sort(), cache: null };
  for (const path of [...Object.keys(cache.entries), ...cache.unvouched]) all.add(path);
  const changed: string[] = [];
  const entries: Record<string, string> = {};
  for (const path of [...all].sort()) {
    const entry = cache.entries[path];
    if (entry !== undefined && levelStatAt(cache.root, path, index) === entry) entries[path] = entry;
    else changed.push(path);
  }
  return { changed, cache: { v: 1, root: cache.root, entries, unvouched: changed } };
}

/**
 * The working level of `paths` (`probeDirtiness` with `working`, every path hashed:
 * full rounds rehash unconditionally) and the stat cache it leaves. Each path is
 * stat'd before and after its bytes are hashed; a path whose stat moved is
 * discarded and rehashed, up to three attempts, and one still moving keeps its
 * last probe but no entry. An entry is written only for a stable stat whose
 * `mtime` and `ctime` are older than 2 s before that attempt began, by the earlier of
 * the process's and the filesystem's clocks (`racyFloor`; a racy entry is
 * left out, so the next pass rehashes it), and only for a probe with a level
 * (raw bytes read, or nothing at the path). A regular file of `tree` that the index marks
 * skip-worktree and no file backs is `clean`: Git still has it, unchanged, so its
 * level is the committed blob. `afterHash` runs between
 * the hash and the re-stat (tests inject an edit there).
 */
export async function hashWorkingLevel(root: string, gitRoot: string, paths: string[], tree: Map<string, GitTreeEntry>,
  opts: { batch?: number; maxEntries?: number; index?: ReadonlyMap<string, GitIndexEntry>; afterHash?: (paths: string[]) => void | Promise<void> } = {}): Promise<{ probes: Map<string, DirtinessProbe>; cache: WorkingStatCache | null }> {
  let realGitRoot: string | null = null;
  try { realGitRoot = realpathSync.native(gitRoot); } catch {}
  const statOf = (path: string) => (realGitRoot === null ? null : levelStatAt(realGitRoot, path, opts.index));
  const probes = new Map<string, DirtinessProbe>();
  const entries = new Map<string, string>();
  let pending = [...new Set(paths)];
  for (let attempt = 0; attempt < WORKING_HASH_ATTEMPTS && pending.length > 0; attempt++) {
    const racyFrom = realGitRoot === null ? BigInt(Date.now()) * 1_000_000n - WORKING_RACY_WINDOW_NS : racyFloor(realGitRoot);
    const before = new Map(pending.map(path => [path, statOf(path)]));
    const probed = await probeDirtiness(root, gitRoot, pending, tree, new Map(), { batch: opts.batch, working: true });
    await opts.afterHash?.(pending);
    const moved: string[] = [];
    for (const path of pending) {
      const key = before.get(path)!;
      let probe = probed.get(path)!;
      if (key === HIDDEN && probe.dp === 'deleted' && REGULAR_MODES.has(tree.get(path)?.mode ?? '')) probe = { ...probe, dp: 'clean' };
      probes.set(path, probe);
      if (statOf(path) !== key) { moved.push(path); continue; }
      if (key === null) continue;
      const [mtimeNs = '0', ctimeNs = '0'] = key === ABSENT || key === HIDDEN ? [] : key.split(':').slice(5);
      const vouched = key === ABSENT || key === HIDDEN ? probe.rawSha256 === null && (probe.dp === 'deleted' || probe.dp === 'clean') : probe.rawOid !== null && BigInt(mtimeNs) < racyFrom && BigInt(ctimeNs) < racyFrom;
      if (vouched) entries.set(path, key);
    }
    pending = moved;
  }
  if (realGitRoot === null) return { probes, cache: null };
  const kept = [...entries.keys()].sort().slice(0, Math.max(0, opts.maxEntries ?? WORKING_STAT_CACHE_MAX_ENTRIES));
  return { probes, cache: { v: 1, root: realGitRoot, entries: Object.fromEntries(kept.map(path => [path, entries.get(path)!])),
    unvouched: [...probes.keys()].filter(path => !entries.has(path)) } };
}

/** A serialized cache (a pass row's copy), or null for anything that is not one; null reads as "everything changed". */
export function parseWorkingStatCache(value: unknown): WorkingStatCache | null {
  if (!value || typeof value !== 'object') return null;
  const { v, root, entries, unvouched } = value as Record<string, unknown>;
  if (v !== 1 || typeof root !== 'string' || !entries || typeof entries !== 'object' || Array.isArray(entries)
    || !Array.isArray(unvouched) || !unvouched.every(path => typeof path === 'string')) return null;
  const list = Object.entries(entries as Record<string, unknown>);
  if (list.length > WORKING_STAT_CACHE_MAX_ENTRIES || !list.every(([, key]) => typeof key === 'string' && (key === ABSENT || key === HIDDEN || STAT_KEY.test(key)))) return null;
  return { v: 1, root, entries: Object.fromEntries(list) as Record<string, string>, unvouched };
}

const rememberedCaches = new Map<string, WorkingStatCache>();

/** Keeps a cache in this process under `key` (the pass uses `<source>:<incarnation>`); the least recently stored past 64 are dropped. */
export function rememberWorkingStatCache(key: string, cache: WorkingStatCache): void {
  rememberedCaches.delete(key);
  rememberedCaches.set(key, cache);
  while (rememberedCaches.size > WORKING_STAT_CACHES_REMEMBERED) rememberedCaches.delete(rememberedCaches.keys().next().value!);
}

/** The cache this process remembered under `key`, or null. */
export function recallWorkingStatCache(key: string): WorkingStatCache | null {
  return rememberedCaches.get(key) ?? null;
}
