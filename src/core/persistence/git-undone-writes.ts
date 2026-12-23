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
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { literalPathspecs } from '../git-env.ts';
import { gitBlobOid } from './digest.ts';
import { gitBytes } from './pending-import.ts';
import { foldCrlf } from './sync-git-stream.ts';

/** A page's last write: its Git path, its commit, whether it removed the file, and the blob the commit sync reads holds there. */
export interface WriteInGit { path: string; commit: string | null | undefined; removed: boolean; level: string | null }

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, READ_MS = 60_000, LOGS_AT_ONCE = 8, FILE_MAX_BYTES = 64 * 1024 * 1024;

/** The paths of `writes` that commits up to `head` undid. */
export async function writesUndoneInGit(gitRoot: string, head: string, writes: readonly WriteInGit[], assertActive?: () => void): Promise<Set<string>> {
  const undone = new Set<string>();
  const named = writes.filter((write): write is WriteInGit & { commit: string; level: string } =>
    OID.test(write.commit ?? '') && OID.test(write.level ?? '') && !/[\r\n]/.test(write.path) && diskHolds(join(gitRoot, write.path), write.level!));
  if (!named.length) return undone;
  const left = await blobsAt(gitRoot, named.map(({ commit, path }) => `${commit}:${path}`));
  const asked = named.map((write, i) => ({ ...write, left: left[i] ?? null })).filter(write => write.removed === (write.left === null) && write.left !== write.level);
  for (let i = 0; i < asked.length; i += LOGS_AT_ONCE) {
    assertActive?.();
    await Promise.all(asked.slice(i, i + LOGS_AT_ONCE).map(async ({ path, commit, level, left }) => {
      const replaced = (await changes(gitRoot, ['--ancestry-path', `${commit}..${head}`], path)).some(change => change.before === left && change.after !== left);
      if (replaced && (await changes(gitRoot, [`${commit}^`], path)).some(change => change.after === level)) undone.add(path);
    }));
  }
  return undone;
}

/** What each `<commit>:<path>` names; null where it names nothing. */
async function blobsAt(gitRoot: string, names: string[]): Promise<Array<string | null>> {
  // silent-read-ok: without an answer no write counts as undone, and the pages stay as they are
  const read = await gitBytes(gitRoot, ['cat-file', '--batch-check'], AbortSignal.timeout(READ_MS), names.join('\n') + '\n').catch(() => null);
  return read ? read.toString('utf8').split('\n').map(line => /^([0-9a-f]+) blob \d+$/.exec(line)?.[1] ?? null) : [];
}

/** What the commits of `range` changed at `path`, a merge against its first parent; null where there was, or is, no file. */
async function changes(gitRoot: string, range: string[], path: string): Promise<Array<{ before: string | null; after: string | null }>> {
  // silent-read-ok: as above; a range whose commit this repository does not have ends here
  const read = await gitBytes(gitRoot, ['log', '--format=', '--raw', '--no-abbrev', '--no-renames', '--full-history', '--diff-merges=first-parent', '--root', ...range, '--', ...literalPathspecs([path])],
    AbortSignal.timeout(READ_MS)).catch(() => null);
  const oid = (id: string) => /[^0]/.test(id) ? id : null;
  return read ? [...read.toString('utf8').matchAll(/^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) /gm)].map(([, before, after]) => ({ before: oid(before!), after: oid(after!) })) : [];
}

/** Whether the file at `path` is the blob `oid`, also with the line endings a checkout converts. */
function diskHolds(path: string, oid: string): boolean {
  try {
    if (statSync(path).size > FILE_MAX_BYTES) return false;
    const bytes = readFileSync(path), format = oid.length === 64 ? 'sha256' : 'sha1';
    return gitBlobOid(bytes, format) === oid || gitBlobOid(foldCrlf(bytes), format) === oid;
  } catch { return false; }
}
