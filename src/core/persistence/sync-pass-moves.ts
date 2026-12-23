/**
 * #14001: the last look for a file before a pass deletes a page because its file is gone. The batch pairs new files with
 * leaving pages one at a time (sync-pass-run.ts `batchEntries`), first by the bytes each page was last synced with. Those
 * can be an uncommitted edit that was undone since, so a file can go to the wrong page and leave its own without one.
 *
 * Here a page that would be deleted gets a file the commits, or what is staged, show it moved to (`moveClaims`). A file another page has by its
 * last synced bytes alone changes hands only when that page gets a file the same way too. So no page that had a file is
 * left without one, and a round that deletes no page keeps its pairs. Where one note moved and another was removed, and the
 * file fits the one by its commits and the other by its last synced bytes, nothing tells which of them moved, and the pair stays.
 */
import { execFileBounded } from '../bounded-child-exec.ts';
import { GIT_READ_ENV, gitChildEnv } from '../git-env.ts';
import { HARDENED_GIT_ARGS, noLazyFetchEnv } from '../hardened-git.ts';
import type { ShadowPath } from './sync-pass.ts';
import { loopYield } from './sync-yield.ts';

const REGULAR_MODES = new Set(['100644', '100755']);

/**
 * What a range of commits did to one path: the blob it was last given, and the commits (0 is the newest) that added and
 * removed it. `from` is where the file now at the path was before the range, `to` where the file that was there is now, as
 * Git's renames show it commit by commit, merges aside (`exact`: with its bytes each time).
 */
export interface PathMoves { blob?: string; added: number[]; removed: number[]; from?: { path: string; exact: boolean }; to?: string }

/** Each commit's parents and raw changes with its renames, the newest first and merges against their first parent. Scoring a rename reads the two blobs; no filter, textconv or external diff runs. */
const LOG_OPTIONS = ['-z', '--raw', '--no-abbrev', '--topo-order', '--diff-merges=first-parent', '--find-renames', '--no-relative', '--no-ext-diff', '--no-textconv', '--no-show-signature', '--format=%x1e%P'];
const LOG_MAX_BYTES = 256 * 1024 ** 2;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * What the commits `head` has and `after` has not did to `paths` (a path they left alone has no entry), and with `staged` what is
 * staged since, as if it were the newest commit; null when that was not read in full.
 */
export async function pathMoves(gitRoot: string, head: string, after: string, paths: Iterable<string>, { staged = false, signal }: { staged?: boolean; signal?: AbortSignal } = {}): Promise<Map<string, PathMoves> | null> {
  if (!OID.test(head) || !OID.test(after)) return null;
  const git = (...args: string[]) => execFileBounded('git', [...HARDENED_GIT_ARGS, '-C', gitRoot, ...args],
    { env: gitChildEnv({ ...GIT_READ_ENV, ...noLazyFetchEnv(), LC_ALL: 'C' }), timeout: 120_000, maxBuffer: LOG_MAX_BYTES, encoding: 'buffer', ...(signal ? { signal } : {}) });
  const log = await git('log', ...LOG_OPTIONS, '--end-of-options', head, `^${after}`, '--'), index = staged ? await git('diff-index', '--cached', '-z', '--raw', '--find-renames', '--no-ext-diff', '--no-textconv', head, '--') : null;
  if (log.error || index?.error) return null;
  const raw = Buffer.concat([...(index ? [Buffer.from('\x1e\0'), index.stdout] : []), log.stdout]);
  const wanted = new Set(paths), moves = new Map<string, PathMoves>(), step = loopYield();
  // Where the file at each path is at `head`, as of the commit being read: itself when no commit read so far touched the path, null when it is gone.
  const trail = new Map<string, { to: string; exact: boolean } | null>(), renames: Array<{ from: string; to: string; exact: boolean }> = [];
  let commit = -1, merge = false;
  const endCommit = () => {
    // The renames of one commit apply together.
    const files = renames.splice(0).map(({ from, to, exact }) => { const file = trail.get(to); return { from, to, file: file === undefined ? { to, exact } : file && { to: file.to, exact: file.exact && exact } }; });
    for (const { to } of files) trail.set(to, null);
    for (const { from, file } of files) trail.set(from, file);
  };
  const at = (path: string) => { const known = moves.get(path) ?? { added: [], removed: [] }; if (wanted.has(path)) moves.set(path, known); return known; };
  let start = 0;
  const next = () => { const end = raw.indexOf(0, start), token = raw.toString('utf8', start, end); start = end + 1; return token; };
  while (raw.indexOf(0, start) >= 0) {
    if (step.due()) await step.pause();
    const text = next().replace(/^\n+/, '');
    if (text.startsWith('\x1e')) { endCommit(); commit++; merge = text.includes(' '); }
    if (!text.startsWith(':')) continue;
    const [, mode = '', was = '', oid = '', status = ''] = text.slice(1).split(' '), from = status.startsWith('R') ? next() : undefined, path = next(), change = at(path);
    if (from !== undefined) at(from).removed.push(commit);
    if (from !== undefined && !merge) renames.push({ from, to: path, exact: was === oid });
    if (status === 'D') change.removed.push(commit);
    if (status === 'A' || from !== undefined) change.added.push(commit);
    if ((status === 'A' || status === 'D') && !merge) trail.set(path, null);
    if (change.blob === undefined && REGULAR_MODES.has(mode)) change.blob = oid;
  }
  endCommit();
  for (const [path, file] of trail) if (file) { at(path).to = file.to; at(file.to).from = { path, exact: file.exact }; }
  return moves;
}

/** More files than this with the same bytes are told apart by Git's pairs alone. */
const SAME_BYTES_MAX = 50;

/**
 * The files a page can have moved to: Git's pair, then those with its file's last committed bytes. `unsure`: there are more of
 * those than pages they can belong to. `copies` are such files the commits don't show the page's own file became: better than
 * no file, but no reason to take a page off the file it has.
 */
export interface MoveClaim { git?: string; bytes: readonly string[]; unsure: boolean; copies?: readonly string[] }

export interface MoveEvidence {
  /** Git's renames since the last synced commit, by the new path; `disk`: made since HEAD. */
  git: ReadonlyMap<string, { from: string; at: 'commit' | 'disk' }> | null;
  /** The blob of each path at the last synced commit. */
  baseline: ReadonlyMap<string, string>;
  /** What the commits since, and what is staged, did to each path. */
  moves: ReadonlyMap<string, PathMoves>;
}

export function moveClaims(files: readonly ShadowPath[], pages: readonly ShadowPath[], { git, baseline, moves }: MoveEvidence): (page: ShadowPath) => MoveClaim {
  const committed = (page: ShadowPath) => moves.get(page.path)?.blob ?? baseline.get(page.path);
  // A file that was there while the page's own file still was is a copy, not that file moved.
  const after = (page: ShadowPath, file: ShadowPath) => {
    const added = moves.get(file.path)?.added ?? [], removed = moves.get(page.path)?.removed ?? [];
    if (!added.length) return file.state.tree === null;
    const first = added.reduce((oldest, at) => Math.max(oldest, at));
    return removed.length > 0 && removed.every(at => added.includes(at) || at > first);
  };
  const filesAt = new Map<string, ShadowPath[]>(), pagesAt = new Map<string, number>(), renamedTo = new Map<string, ShadowPath>(), movedTo = new Map<string, ShadowPath>();
  // Read one by one, the commits show where a file came from, whatever it or a copy of it was made to say later. It is that page's alone.
  const leaving = new Set(pages.map(({ path }) => path)), origin = (file: ShadowPath) => {
    const move = moves.get(file.path), from = file.state.level === (move?.blob ?? file.state.tree) ? move?.from : undefined;
    return from && leaving.has(from.path) ? from : undefined;
  };
  for (const file of files) {
    const now = file.state.level, pair = git?.get(file.path), from = origin(file);
    if (from?.exact) movedTo.set(from.path, file);
    if (now !== null) filesAt.set(now, [...(filesAt.get(now) ?? []).slice(0, SAME_BYTES_MAX), file]);
    // A committed rename says nothing about a file changed on disk since.
    if (pair && (pair.at === 'disk' || now === file.state.tree)) renamedTo.set(pair.from, file);
  }
  for (const page of pages) { const oid = committed(page); if (oid !== undefined) pagesAt.set(oid, (pagesAt.get(oid) ?? 0) + 1); }
  const claims = new Map<ShadowPath, MoveClaim>(), paths = new Set(files.map(({ path }) => path));
  return page => {
    const known = claims.get(page);
    if (known) return known;
    const oid = committed(page), same = (oid !== undefined && filesAt.get(oid)) || [], to = renamedTo.get(page.path), moved = movedTo.get(page.path);
    const open = (file: ShadowPath) => (origin(file)?.path ?? page.path) === page.path && after(page, file);
    // While the file the commits show it became is still there, or once a new file is committed or staged, any other file is a copy as far as Git can tell.
    const own = moves.get(page.path)?.to, copy = (file: ShadowPath) => own !== file.path && (paths.has(own ?? '') || !!moves.get(file.path)?.added.length);
    const found = same.length > SAME_BYTES_MAX ? [] : same.filter(open), bytes = found.filter(file => !copy(file)).map(file => file.path);
    // Nor does Git's pair count when it rests on bytes the page's file no longer had when it left.
    const stale = to && to.state.level === baseline.get(page.path) && to.state.level !== oid;
    const pair = moved ?? (to && !stale && open(to) ? to : undefined), copies = [...new Set([...(pair ? [pair] : []), ...found].filter(copy).map(file => file.path))];
    const claim = { ...(pair && !copy(pair) ? { git: pair.path } : {}), bytes, copies, unsure: found.length > (pagesAt.get(oid ?? '') ?? 0) };
    claims.set(page, claim);
    return claim;
  };
}

/** `pageOf` holds the round's pairs by the path of the new file, and is corrected in place. */
export function keepMovedPages(lost: readonly ShadowPath[], pageOf: Map<string, ShadowPath>, claimOf: (page: ShadowPath) => MoveClaim): void {
  const shown = (page: ShadowPath, path: string) => { const claim = claimOf(page); return claim.git === path || claim.bytes.includes(path); };
  // Git's pairs first, then the files with the same bytes, which only their names tell apart, then copies, for the page without a file alone.
  for (const round of ['git', 'bytes', 'copies']) {
    const placed = new Set(pageOf.values()), dead = new Set<string>();
    const wanted = (page: ShadowPath, first: boolean) => {
      const { git, bytes, copies = [], unsure } = claimOf(page);
      return [...(git === undefined ? [] : [git]), ...((round === 'git' && git !== undefined) || unsure ? [] : bytes), ...(first && round === 'copies' && !unsure ? copies : [])];
    };
    for (const page of lost) {
      if (placed.has(page)) continue;
      const queue = [page], wantedBy = new Map<string, ShadowPath>(), fileOf = new Map<ShadowPath, string>();
      let free: string | undefined;
      for (const next of queue) {
        const paths = wanted(next, next === page);
        free = paths.find(path => !pageOf.has(path));
        if (free !== undefined) { wantedBy.set(free, next); break; }
        for (const path of paths) {
          const holder = pageOf.get(path)!;
          if (dead.has(path) || wantedBy.has(path) || shown(holder, path)) continue;
          wantedBy.set(path, next); fileOf.set(holder, path); queue.push(holder);
        }
      }
      // What a failed search went through leads to no free file, and later searches leave it out.
      if (free === undefined) { for (const path of wantedBy.keys()) dead.add(path); continue; }
      for (let path: string | undefined = free; path !== undefined;) {
        const taker: ShadowPath = wantedBy.get(path)!;
        pageOf.set(path, taker);
        path = taker === page ? undefined : fileOf.get(taker);
      }
    }
  }
}
