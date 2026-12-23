/**
 * #13712: whether a page's last write was undone in Git, on a source where Git wins. A file that differs from what the write
 * left proves nothing by itself: the checkout can be another branch, an older commit or a new clone, the commit read can be
 * older than the write, and the file can be somebody's new one. So the history has to show the undo, at exactly the write's path:
 *
 * - a commit made after the write, and in the history of the commit sync reads, replaced what the write left there;
 * - the path now holds a version it had before the write;
 * - the file on disk is that version.
 *
 * Every other case, and any Git read that fails, answers no, and the page stays as it is. A write dropped with `git reset` is
 * one of those: afterwards the history is the same as on a branch that never had it.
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
/** What a commit changed at a path, a merge against its first parent; null where there was, or is, no file. */
interface Change { commit: string; before: string | null; after: string | null }

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, READ_MS = 120_000, FILE_MAX_BYTES = 64 * 1024 * 1024;
/** Git compares every entry it walks with every pathspec, so past this many paths reading the whole tree's changes is faster (git-gap.ts). */
const PATHSPECS_MAX = 32;

/** The paths of `writes` that commits up to `head` undid. */
export async function writesUndoneInGit(gitRoot: string, head: string, writes: readonly WriteInGit[], assertActive?: () => void): Promise<Set<string>> {
  const undone = new Set<string>(), step = loopYield();
  const pause = async () => { if (step.over()) { await step.pause(); assertActive?.(); } };
  const asked: WriteInGit[] = [];
  for (const write of writes) {
    await pause();
    if (OID.test(write.commit ?? '') && OID.test(write.level ?? '') && !/[\r\n]/.test(write.path) && diskHolds(join(gitRoot, write.path), write.level!)) asked.push(write);
  }
  if (!asked.length) return undone;
  const history = await readChanges(gitRoot, head, new Set(asked.map(({ path }) => path)));
  assertActive?.();
  const candidates = asked.flatMap(({ path, commit, removed, level }) => {
    const changes = history?.get(path) ?? [], write = changes.find(change => change.commit === commit);
    if (!write || removed !== (write.after === null) || write.after === level) return [];
    const replaced = changes.filter(change => change.before === write.after && change.after !== write.after);
    const held = changes.filter(change => change.after === level && change !== write);
    return replaced.length && (write.before === level || held.length) ? [{ path, write, level, replaced, held }] : [];
  });
  const descends = candidates.length ? await readDescent(gitRoot, head) : null;
  if (!descends) return undone;
  for (const { path, write, level, replaced, held } of candidates) {
    await pause();
    if (replaced.some(change => descends(change.commit, write.commit)) && (write.before === level || held.some(change => descends(write.commit, change.commit)))) undone.add(path);
  }
  return undone;
}

/** What the commits in the history of `head` changed at `paths`; null when Git gave no complete answer. */
async function readChanges(gitRoot: string, head: string, paths: ReadonlySet<string>): Promise<Map<string, Change[]> | null> {
  const found = new Map<string, Change[]>(), splitter = new NulRecordSplitter();
  const stdin = paths.size > PATHSPECS_MAX ? undefined : ['--', ...[...paths].map(path => `:(literal)${path}`), ''].join('\n');
  const oid = (id: string | undefined) => id && /[^0]/.test(id) ? id : null;
  let commit = '', raw: string | null = null;
  const read = await hardenedGitStream(gitRoot, ['log', ...HISTORY_LOG_OPTIONS, ...(stdin === undefined ? [] : ['--stdin']), '--end-of-options', head, '--'], { ...(stdin === undefined ? {} : { stdin }), timeoutMs: READ_MS, onChunk: chunk => {
    for (const record of splitter.push(chunk)) {
      const text = record.toString('utf8');
      if (raw !== null) {
        const [, , before, after] = raw.split(' ');
        raw = null;
        if (!paths.has(text)) continue;
        const change = { commit, before: oid(before), after: oid(after) }, changes = found.get(text);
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

/** Whether a commit in the history of `head` descends from another one (or is it); null when Git gave no answer. */
async function readDescent(gitRoot: string, head: string): Promise<((commit: string, ancestor: string) => boolean) | null> {
  // silent-read-ok: without an answer no write counts as undone, and the pages stay as they are
  const listed = await gitBytes(gitRoot, ['rev-list', '--topo-order', '--parents', '--end-of-options', head, '--'], AbortSignal.timeout(READ_MS)).catch(() => null);
  if (!listed) return null;
  const lines = listed.toString('utf8').trimEnd().split('\n').map(line => line.split(' '));
  // Newest first: a parent always has a higher place than its child, so no search goes past the ancestor's place.
  const place = new Map(lines.map(([commit], i) => [commit!, i]));
  const parents = lines.map(([, ...ids]) => ids.flatMap(id => place.get(id) ?? []));
  const seen = new Uint32Array(lines.length);
  let search = 0;
  return (commit, ancestor) => {
    const from = place.get(commit), to = place.get(ancestor);
    if (from === undefined || to === undefined) return false;
    search++;
    for (const next = [from]; next.length;) {
      const at = next.pop()!;
      if (at === to) return true;
      for (const parent of parents[at]!) if (parent <= to && seen[parent] !== search) { seen[parent] = search; next.push(parent); }
    }
    return false;
  };
}

/** Whether the file at `path` is the blob `oid`, also with the line endings a checkout converts. */
function diskHolds(path: string, oid: string): boolean {
  try {
    if (statSync(path).size > FILE_MAX_BYTES) return false;
    const bytes = readFileSync(path), format = oid.length === 64 ? 'sha256' : 'sha1';
    return gitBlobOid(bytes, format) === oid || gitBlobOid(foldCrlf(bytes), format) === oid;
  } catch { return false; }
}
