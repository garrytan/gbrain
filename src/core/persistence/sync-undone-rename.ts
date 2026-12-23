import type { BrainEngine } from '../engine.ts';
import { syncDeleteOrigin } from './sync-delete-tombstones.ts';
import { syncGitAsync } from './sync-discovery.ts';
import { syncOriginPath, type SyncOriginScope } from './sync-origin.ts';

type Level = SyncOriginScope & { sourceId: string; gitRoot: string; baselineCommit: string | null };
type Moves = Map<string, string>;
type UndoneMemo = { moves: Map<string, Promise<Moves>>; verdicts: Map<string, Promise<boolean>> };
const MEMO = Symbol('undone-rename-memo');
type MemoizedLevel = Level & { [MEMO]?: UndoneMemo };

/** Where each file that left in `commit` went: the one file that has its exact bytes, else Git's rename. */
async function movesOf(gitRoot: string, commit: string): Promise<Moves> {
  const tokens = (await syncGitAsync(gitRoot, ['diff-tree', '-r', '--raw', '-z', '--no-abbrev', '-M', '-B20%', `${commit}^1`, commit])).split('\0');
  const moves: Moves = new Map(), left: Array<{ path: string; blob: string }> = [], arrived = new Map<string, string | null>();
  for (let i = 0; i < tokens.length; i++) {
    const change = /^:\S+ \S+ (\S+) (\S+) ([A-Z])/.exec(tokens[i]!);
    if (!change) continue;
    const path = tokens[++i]!;
    if (change[3] === 'R') moves.set(path, tokens[++i]!);
    else if (change[3] === 'D') left.push({ path, blob: change[1]! });
    else arrived.set(change[2]!, arrived.has(change[2]!) ? null : path);
  }
  for (const { path, blob } of left) if (arrived.get(blob)) moves.set(path, arrived.get(blob)!);
  return moves;
}

/** True when the file at `from` in the last synced commit is the file that was at `to` before: Git renamed it away, in one or more steps. */
async function cameFrom(level: Level, moves: Map<string, Promise<Moves>>, to: string, from: string): Promise<boolean> {
  const removals = async (range: string, path: string, latest: boolean) => (await syncGitAsync(level.gitRoot,
    ['log', '--format=%H', '--no-show-signature', '--no-follow', '--no-renames', '--diff-filter=D', '-m', '--first-parent', '--no-patch', ...(latest ? ['-1'] : []), range, '--', `:(top,literal)${path}`]))
    .split('\n').filter(Boolean);
  let path = to, commit: string | undefined = (await removals(level.baselineCommit!, to, true))[0];
  while (commit) {
    if (!moves.has(commit)) moves.set(commit, movesOf(level.gitRoot, commit));
    const next = (await moves.get(commit)!).get(path);
    if (next === undefined || next === from) return next === from;
    path = next;
    commit = (await removals(`${commit}..${level.baselineCommit}`, path, false)).at(-1);
  }
  return false;
}

/**
 * #13015: a file renamed onto a deleted page's name brings its own page along, unless the rename only puts the deleted page's
 * file back. An older gbrain (and a rename that replaces another note, still) deleted the page at the old name and gave its
 * file to the page at the new one. Moving that page back would leave the deleted one, with its records, to the purge. It is
 * that file when Git renamed it away from there, or when the page it has now was made after the deletion with the same text.
 */
export function undoesRename(engine: BrainEngine, level: Level, deletedId: number, livePageId: number): Promise<boolean> {
  const host = level as MemoizedLevel;
  const memo = host[MEMO] ??= { moves: new Map(), verdicts: new Map() };
  const key = `${deletedId}:${livePageId}`, known = memo.verdicts.get(key);
  if (known) return known;
  const verdict = (async () => {
    const [pair] = await engine.executeRaw<{ deleted_path: string | null; live_path: string | null; copied: boolean }>(
      `SELECT d.source_path AS deleted_path, l.source_path AS live_path, l.created_at > d.deleted_at AND l.content_hash = d.content_hash AS copied
         FROM pages d JOIN pages l ON l.source_id = d.source_id AND l.id = $3 AND l.deleted_at IS NULL
        WHERE d.source_id = $1 AND d.id = $2 AND d.deleted_at IS NOT NULL AND ${syncDeleteOrigin('d')}`, [level.sourceId, deletedId, livePageId]);
    if (!pair || pair.copied) return pair?.copied === true;
    if (!level.baselineCommit || pair.deleted_path === null || pair.live_path === null) return false;
    const gitPath = (origin: string) => level.slugMode === 'source-root' && level.scope ? `${level.scope}/${syncOriginPath(origin)}` : syncOriginPath(origin);
    // silent-read-ok: a history Git can't read proves no undo, and the file is then an ordinary rename
    return cameFrom(level, memo.moves, gitPath(pair.deleted_path), gitPath(pair.live_path)).catch(() => false);
  })();
  memo.verdicts.set(key, verdict);
  return verdict;
}
