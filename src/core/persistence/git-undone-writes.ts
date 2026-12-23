/**
 * #13712: whether a page's last write was undone in Git, on a source where Git wins. A file that differs from what the write
 * left proves nothing by itself: the checkout can be another branch, an older commit or a new clone, the commit read can be
 * older than the write, and the file can be somebody's new one. So the history has to show the undo, at exactly the write's path:
 *
 * - the commit that put the version sync reads there came after the write, on a line of history that took the write over. A
 *   merge that kept its own file took nothing over, so neither it nor a later commit on its line undoes the write;
 * - that version is one the path held before the write.
 *
 * `undone` when the file on disk is that version too, `waiting` when it is another one or gone: somebody works on it, or the
 * commit was made without looking at it, so the page stays until the disk settles it.
 *
 * Every other case, and any Git read that fails, answers neither, and the page stays as it is. A write dropped with
 * `git reset` is one of those: afterwards the history is the same as on a branch that never had it.
 *
 * The history is read once for all writes, and the commits' parents once more when a path did change back: a read per write
 * took minutes when many were reverted together.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HISTORY_LOG_OPTIONS, hardenedGitStream, hardenedStreamComplete, NulRecordSplitter } from '../hardened-git.ts';
import { gitBlobOid } from './digest.ts';
import { gitBytes } from './pending-import.ts';
import { foldCrlf } from './sync-git-stream.ts';
import { loopYield } from './sync-yield.ts';

/** A page's last write: its Git path, its commit, whether it removed the file, and the blob the commit sync reads holds there. */
export interface WriteInGit { path: string; commit: string | null | undefined; removed: boolean; level: string | null }
/** What a commit left at a path whose bytes it changed, a merge against its first parent; null where it left no file. */
interface Change { commit: string; after: string | null }
interface Commits { place: ReadonlyMap<string, number>; parents: ReadonlyArray<readonly number[]> }
export type UndoneInGit = 'undone' | 'waiting';

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, READ_MS = 120_000, FILE_MAX_BYTES = 64 * 1024 * 1024;
/** Git compares every entry it walks with every pathspec, so past this many paths reading the whole tree's changes is faster (git-gap.ts). */
const PATHSPECS_MAX = 32;

/** The paths of `writes` that commits up to `head` undid. */
export async function writesUndoneInGit(gitRoot: string, head: string, writes: readonly WriteInGit[], run: { assertActive?: () => void; signal?: AbortSignal } = {}): Promise<Map<string, UndoneInGit>> {
  const found = new Map<string, UndoneInGit>(), step = loopYield();
  const asked = writes.filter(({ path, commit, level }) => OID.test(commit ?? '') && OID.test(level ?? '') && !/[\r\n]/.test(path));
  if (!asked.length) return found;
  const history = await readChanges(gitRoot, head, new Set(asked.map(({ path }) => path)), run.signal);
  run.assertActive?.();
  const candidates = asked.flatMap(({ path, commit, removed, level }) => {
    const changes = history?.get(path) ?? [], write = changes.find(change => change.commit === commit);
    return write && removed === (write.after === null) && write.after !== level && changes.some(change => change.after === level) ? [{ path, commit: write.commit, level: level!, changes }] : [];
  });
  const commits = candidates.length ? await readParents(gitRoot, head, run.signal) : null;
  run.assertActive?.();
  if (!commits) return found;
  for (const { path, commit, level, changes } of candidates) {
    if (step.over()) { await step.pause(); run.assertActive?.(); }
    if (broughtBack(commits, commit, level, changes)) found.set(path, diskHolds(join(gitRoot, path), level) ? 'undone' : 'waiting');
  }
  return found;
}

/** What is known of a path at a commit: it held the version there or before, holds it there, took the write over, and got the version back after it. */
const HAD = 1, HOLDS = 2, AFTER = 4, BACK = 8;

/** Whether the version `level` the newest commit holds came back after `write`, and was there before it. `changes`: every change of the path. */
function broughtBack({ place, parents }: Commits, write: string, level: string, changes: readonly Change[]): boolean {
  const known = new Uint8Array(parents.length), written = place.get(write), after = new Map(changes.map(change => [place.get(change.commit), change.after]));
  if (written === undefined) return false;
  for (let at = parents.length - 1; at >= 0; at--) {
    const from = parents[at]!, changed = after.get(at);
    const holds = changed !== undefined ? changed === level : from.length > 0 && (known[from[0]!]! & HOLDS) !== 0;
    let now = holds ? HAD | HOLDS : 0;
    for (const parent of from) now |= known[parent]! & (HAD | (changed !== undefined || parent === from[0] ? AFTER : 0) | (holds ? BACK : 0));
    if (at === written) {
      if (!(now & HAD)) return false;
      now |= AFTER;
    } else if (holds && changed !== undefined && now & AFTER) now |= BACK;
    known[at] = now;
  }
  return (known[0]! & BACK) !== 0;
}

/** What the commits in the history of `head` changed at `paths`; null when Git gave no complete answer. */
async function readChanges(gitRoot: string, head: string, paths: ReadonlySet<string>, signal?: AbortSignal): Promise<Map<string, Change[]> | null> {
  const found = new Map<string, Change[]>(), splitter = new NulRecordSplitter();
  const stdin = paths.size > PATHSPECS_MAX ? undefined : ['--', ...[...paths].map(path => `:(literal)${path}`), ''].join('\n');
  const oid = (id: string | undefined) => id && /[^0]/.test(id) ? id : null;
  let commit = '', raw: string | null = null;
  const read = await hardenedGitStream(gitRoot, ['log', ...HISTORY_LOG_OPTIONS, ...(stdin === undefined ? [] : ['--stdin']), '--end-of-options', head, '--'], { ...(stdin === undefined ? {} : { stdin }), ...(signal ? { signal } : {}), timeoutMs: READ_MS, onChunk: chunk => {
    for (const record of splitter.push(chunk)) {
      const text = record.toString('utf8');
      if (raw !== null) {
        const [, , before, after] = raw.split(' ');
        raw = null;
        if (!paths.has(text) || before === after) continue;
        const change = { commit, after: oid(after) }, changes = found.get(text);
        if (changes) changes.push(change); else found.set(text, [change]);
        continue;
      }
      const token = text.replace(/^\n+/, '');
      if (token.startsWith('\x1e')) commit = token.slice(1).split('\x1f')[0]!;
      else if (token.startsWith(':')) raw = token;
    }
  } });
  return hardenedStreamComplete(read) && splitter.atRecordBoundary ? found : null;
}

/** The commits in the history of `head`, newest first, so every parent has a higher place than its child; null when Git gave no answer. */
async function readParents(gitRoot: string, head: string, signal?: AbortSignal): Promise<Commits | null> {
  let listed: Buffer;
  try { listed = await gitBytes(gitRoot, ['rev-list', '--topo-order', '--parents', '--end-of-options', head, '--'], signal); }
  // silent-read-ok: without an answer no write counts as undone, and the pages stay as they are
  catch { return null; }
  const lines = listed.toString('utf8').trimEnd().split('\n').map(line => line.split(' '));
  const place = new Map(lines.map(([commit], at) => [commit!, at]));
  return { place, parents: lines.map(([, ...ids]) => ids.flatMap(id => place.get(id) ?? [])) };
}

/** Whether the file at `path` is the blob `oid`, also with the line endings a checkout converts. */
function diskHolds(path: string, oid: string): boolean {
  try {
    const file = statSync(path);
    if (!file.isFile() || file.size > FILE_MAX_BYTES) return false;
    const bytes = readFileSync(path), format = oid.length === 64 ? 'sha256' : 'sha1';
    return gitBlobOid(bytes, format) === oid || gitBlobOid(foldCrlf(bytes), format) === oid;
  // silent-read-ok: a file nobody can read is not the committed version, so the page stays as it is
  } catch { return false; }
}
