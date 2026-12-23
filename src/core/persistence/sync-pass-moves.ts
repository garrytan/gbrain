/**
 * #14001: the last look for a file before a pass deletes a page because its file is gone. The batch pairs new files with
 * leaving pages one at a time (sync-pass-run.ts `batchEntries`), first by the bytes each page was last synced with. Those
 * can be an uncommitted edit that was undone since, so a file can go to the wrong page and leave its own without one.
 *
 * Here a page that would be deleted gets a file the commits show it moved to (`moveClaims`). A file another page has by its
 * last synced bytes alone changes hands only when that page gets a file the same way too. So no page that had a file is
 * left without one, and a round that deletes no page keeps its pairs. Where one note moved and another was removed, and the
 * file fits the one by its commits and the other by its last synced bytes, nothing tells which of them moved, and the pair stays.
 */
import type { PathMoves } from './sync-git-stream.ts';
import type { ShadowPath } from './sync-pass.ts';

/** More files than this with the same bytes are told apart by Git's pairs alone. */
const SAME_BYTES_MAX = 50;

/** The files a page can have moved to: Git's pair, then those with its file's last committed bytes. `unsure`: there are more of those than pages they can belong to. */
export interface MoveClaim { git?: string; bytes: readonly string[]; unsure: boolean }

export interface MoveEvidence {
  /** Git's renames since the last synced commit, by the new path; `disk`: made since HEAD. */
  git: ReadonlyMap<string, { from: string; at: 'commit' | 'disk' }> | null;
  /** The blob of each path at the last synced commit. */
  baseline: ReadonlyMap<string, string>;
  /** What the commits since did to each path. */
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
    const from = file.state.level === file.state.tree ? moves.get(file.path)?.from : undefined;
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
  const claims = new Map<ShadowPath, MoveClaim>();
  return page => {
    const known = claims.get(page);
    if (known) return known;
    const oid = committed(page), same = (oid !== undefined && filesAt.get(oid)) || [], to = renamedTo.get(page.path), moved = movedTo.get(page.path);
    const open = (file: ShadowPath) => (origin(file)?.path ?? page.path) === page.path && after(page, file);
    const bytes = same.length > SAME_BYTES_MAX ? [] : same.filter(open).map(file => file.path);
    // Nor does Git's pair count when it rests on bytes the page's file no longer had when it left.
    const stale = to && to.state.level === baseline.get(page.path) && to.state.level !== oid;
    const claim = { ...(moved ? { git: moved.path } : to && !stale && open(to) ? { git: to.path } : {}), bytes, unsure: bytes.length > (pagesAt.get(oid ?? '') ?? 0) };
    claims.set(page, claim);
    return claim;
  };
}

/** `pageOf` holds the round's pairs by the path of the new file, and is corrected in place. */
export function keepMovedPages(lost: readonly ShadowPath[], pageOf: Map<string, ShadowPath>, claimOf: (page: ShadowPath) => MoveClaim): void {
  const shown = (page: ShadowPath, path: string) => { const claim = claimOf(page); return claim.git === path || claim.bytes.includes(path); };
  // Git's pairs first, then the files with the same bytes, which only their names tell apart.
  for (const byGit of [true, false]) {
    const placed = new Set(pageOf.values()), dead = new Set<string>();
    const wanted = (page: ShadowPath) => { const { git, bytes, unsure } = claimOf(page); return [...(git === undefined ? [] : [git]), ...((byGit && git !== undefined) || unsure ? [] : bytes)]; };
    for (const page of lost) {
      if (placed.has(page)) continue;
      const queue = [page], wantedBy = new Map<string, ShadowPath>(), fileOf = new Map<ShadowPath, string>();
      let free: string | undefined;
      for (const next of queue) {
        const paths = wanted(next);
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
