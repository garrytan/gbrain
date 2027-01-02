import type { BrainEngine } from '../engine.ts';
import { syncDeleteReturns } from './sync-delete-tombstones.ts';
import { syncGitAsync } from './sync-discovery.ts';
import { syncOriginPath, type SyncOriginScope } from './sync-origin.ts';

type Level = SyncOriginScope & { sourceId: string; gitRoot: string; baselineCommit: string | null };
type CommitStep = { moves: Map<string, string>; deleted: Set<string>; replaced: Set<string> };
type UndoneMemo = { steps: Map<string, Promise<CommitStep>>; verdicts: Map<string, Promise<boolean>> };
const MEMO = Symbol('undone-rename-memo');
type MemoizedLevel = Level & { [MEMO]?: UndoneMemo };
const MAX_LINEAGE_HOPS = 256;

async function blobAt(gitRoot: string, commit: string, path: string): Promise<string | null> {
  const out = await syncGitAsync(gitRoot, ['ls-tree', '-r', '-z', commit, '--', `:(top,literal)${path}`]);
  return /^\d+ blob ([0-9a-f]+)\t/.exec(out)?.[1] ?? null;
}

/** Where each file that left in `commit` went: the one file that has its exact bytes, else Git's rename. */
async function stepOf(gitRoot: string, commit: string): Promise<CommitStep> {
  const tokens = (await syncGitAsync(gitRoot, ['diff-tree', '-r', '--raw', '-z', '--no-abbrev', '-M', '-B20%', `${commit}^1`, commit])).split('\0');
  const moves = new Map<string, string>(), deleted = new Set<string>(), replaced = new Set<string>();
  const left: Array<{ path: string; blob: string }> = [], arrived = new Map<string, string | null>();
  for (let i = 0; i < tokens.length; i++) {
    const change = /^:\S+ \S+ (\S+) (\S+) ([A-Z])/.exec(tokens[i]!);
    if (!change) continue;
    const path = tokens[++i]!;
    if (change[3] === 'R') {
      const dest = tokens[++i]!;
      moves.set(path, dest);
      replaced.add(dest);
    } else if (change[3] === 'D') {
      deleted.add(path);
      left.push({ path, blob: change[1]! });
    } else {
      arrived.set(change[2]!, arrived.has(change[2]!) ? null : path);
    }
  }
  for (const { path, blob } of left) {
    const dest = arrived.get(blob);
    if (dest) { moves.set(path, dest); replaced.add(dest); }
  }
  return { moves, deleted, replaced };
}

function logCommits(gitRoot: string, range: string, path: string, extra: string[]): Promise<string[]> {
  return syncGitAsync(gitRoot,
    ['log', '--format=%H', '--no-show-signature', '--no-follow', '--no-renames', '-m', '--first-parent', '--no-patch', ...extra, range, '--', `:(top,literal)${path}`])
    .then(out => out.split('\n').filter(Boolean));
}

/** True when the file at `from` in the last synced commit is the exact file that left `to` (traced all the way to baseline). */
async function cameFrom(level: Level, steps: Map<string, Promise<CommitStep>>, to: string, from: string): Promise<boolean> {
  const baseline = level.baselineCommit!;
  if (await blobAt(level.gitRoot, baseline, to) !== null || await blobAt(level.gitRoot, baseline, from) === null) return false;
  const getStep = (commit: string) => {
    let pending = steps.get(commit);
    if (!pending) { pending = stepOf(level.gitRoot, commit); steps.set(commit, pending); }
    return pending;
  };
  let commit = (await logCommits(level.gitRoot, baseline, to, ['--diff-filter=D', '-1']))[0];
  if (!commit) return false;
  let path = (await getStep(commit)).moves.get(to);
  if (!path || path === to) return false;
  for (let hops = 0; hops < MAX_LINEAGE_HOPS; hops++) {
    const history = await logCommits(level.gitRoot, `${commit}..${baseline}`, path, ['--reverse']);
    let moved = false;
    for (const c of history) {
      const step = await getStep(c);
      const next = step.moves.get(path);
      if (next !== undefined && next !== path) { path = next; commit = c; moved = true; break; }
      if (step.deleted.has(path) || step.replaced.has(path)) return false;
    }
    if (!moved) return path === from;
  }
  return false;
}

/** True when Git history confirms `from` traces back to a creation after `to`'s deletion with `to`'s pre-deletion blob (or `from` is uncommitted). */
async function createdAsCopy(level: Level, steps: Map<string, Promise<CommitStep>>, to: string, from: string): Promise<boolean> {
  const baseline = level.baselineCommit;
  if (!baseline) return true;
  if (await blobAt(level.gitRoot, baseline, from) === null) return true;
  if (await blobAt(level.gitRoot, baseline, to) !== null) return false;
  const delCommit = (await logCommits(level.gitRoot, baseline, to, ['--diff-filter=D', '-1']))[0];
  if (!delCommit) return false;
  const oldBlob = await blobAt(level.gitRoot, `${delCommit}^1`, to);
  if (oldBlob === null) return false;
  const getStep = (commit: string) => {
    let pending = steps.get(commit);
    if (!pending) { pending = stepOf(level.gitRoot, commit); steps.set(commit, pending); }
    return pending;
  };
  let curPath = from, curRange = baseline;
  for (let hops = 0; hops < MAX_LINEAGE_HOPS; hops++) {
    const addCommit = (await logCommits(level.gitRoot, curRange, curPath, ['--diff-filter=A', '-1']))[0];
    if (!addCommit) return false;
    if ((await syncGitAsync(level.gitRoot, ['rev-list', '--count', `${addCommit}..${delCommit}`])).trim() !== '0') return false;
    const step = await getStep(addCommit);
    let prev: string | undefined;
    for (const [src, dst] of step.moves) if (dst === curPath && src !== curPath) { prev = src; break; }
    if (prev === undefined) return (await blobAt(level.gitRoot, addCommit, curPath)) === oldBlob;
    if (prev === to && addCommit === delCommit) return true;
    curPath = prev;
    curRange = `${addCommit}^1`;
  }
  return false;
}

/**
 * #13015: a file renamed onto a deleted page's name brings its own page along, unless the rename only puts the deleted page's
 * file back. An older gbrain (and a rename that replaces another note, still) deleted the page at the old name and gave its
 * file to the page at the new one. Moving that page back would leave the deleted one, with its records, to the purge. It is
 * that file when Git renamed it away from there to the current baseline, or when the page it has now was originally created
 * after the deletion with the deleted page's exact content.
 */
export function undoesRename(engine: BrainEngine, level: Level, deletedId: number, livePageId: number): Promise<boolean> {
  const host = level as MemoizedLevel;
  const memo = host[MEMO] ??= { steps: new Map(), verdicts: new Map() };
  const key = `${deletedId}:${livePageId}`, known = memo.verdicts.get(key);
  if (known) return known;
  const verdict = (async () => {
    const [pair] = await engine.executeRaw<{ deleted_path: string | null; live_path: string | null; copied: boolean }>(
      `SELECT d.source_path AS deleted_path, l.source_path AS live_path,
              l.created_at > d.deleted_at AND (
                CASE WHEN EXISTS (SELECT 1 FROM page_versions pv WHERE pv.page_id = l.id) THEN
                  EXISTS (
                    SELECT 1 FROM (
                      SELECT content_hash, body_storage, compiled_truth, timeline, title, type, frontmatter, tags
                        FROM page_versions WHERE page_id = l.id ORDER BY id ASC LIMIT 1
                    ) v0
                    WHERE v0.content_hash = d.content_hash
                       OR (v0.content_hash IS NULL
                           AND v0.body_storage = 'inline' AND d.body_storage = 'inline'
                           AND v0.compiled_truth = d.compiled_truth
                           AND COALESCE(v0.timeline, '') = COALESCE(d.timeline, '')
                           AND COALESCE(v0.title, '') = COALESCE(d.title, '')
                           AND COALESCE(v0.type, '') = COALESCE(d.type, '')
                           AND COALESCE(v0.frontmatter, '{}'::jsonb) = COALESCE(d.frontmatter, '{}'::jsonb)
                           AND (jsonb_typeof(v0.tags) IS DISTINCT FROM 'array'
                                OR COALESCE((SELECT array_agg(DISTINCT vt ORDER BY vt) FROM jsonb_array_elements_text(v0.tags) AS vt), ARRAY[]::text[])
                                 = COALESCE((SELECT array_agg(DISTINCT dt.tag ORDER BY dt.tag) FROM tags dt WHERE dt.page_id = d.id), ARRAY[]::text[])))
                  )
                ELSE l.content_hash = d.content_hash
                END
              ) AS copied
         FROM pages d JOIN pages l ON l.source_id = d.source_id AND l.id = $3 AND l.deleted_at IS NULL
        WHERE d.source_id = $1 AND d.id = $2 AND d.deleted_at IS NOT NULL AND ${syncDeleteReturns('d')}`, [level.sourceId, deletedId, livePageId]);
    if (!pair) return false;
    const gitPath = (origin: string) => level.slugMode === 'source-root' && level.scope ? `${level.scope}/${syncOriginPath(origin)}` : syncOriginPath(origin);
    if (pair.copied) {
      if (pair.deleted_path === null || pair.live_path === null) return true;
      // silent-read-ok: if Git history is unreadable, fall back to the DB creation-version proof above
      if (await createdAsCopy(level, memo.steps, gitPath(pair.deleted_path), gitPath(pair.live_path)).catch(() => true)) return true;
    }
    if (!level.baselineCommit || pair.deleted_path === null || pair.live_path === null) return false;
    // silent-read-ok: a history Git can't read proves no undo, and the file is then an ordinary rename
    return cameFrom(level, memo.steps, gitPath(pair.deleted_path), gitPath(pair.live_path)).catch(() => false);
  })();
  memo.verdicts.set(key, verdict);
  return verdict;
}
