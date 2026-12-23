/** #2426, #13778: what Git's history says about pages whose file is gone from the checkout. */
import type { BrainEngine } from '../../core/engine.ts';
import { serr } from '../../core/console-prefix.ts';
import { sanitizePathForDisplay } from '../../core/sync.ts';
import { committedPathHistory } from '../../core/sync-reconcile.ts';
import { createdMs, fetchMissingHistory, isShallow, pagesOfLostHistory, type PageAge } from '../../core/synced-history.ts';
import { execFileSync } from '../../core/spawn.ts';
import { gitChildEnv } from '../../core/git-env.ts';
import { shellQuote } from '../../core/shell-quote.ts';

export interface StalePageOrigins { committed: string[]; neverCommitted: string[] }

/**
 * `committed`: a commit held the page's file, so its absence is a deletion. `neverCommitted`: the whole history is here and
 * no commit did. A page that history can't settle is in neither list: it is kept, no file is written for it, and it is
 * named on stderr. That includes a page newer than the last deletion of its path: an older file had that name, and the
 * page may be the only copy of another one. Git keeps whole seconds. Null when Git could not list the history.
 */
export async function stalePageOrigins(engine: BrainEngine, input: {
  sid: string; gitContextRoot: string; previousCommit: string | null; mayFetch: boolean; signal?: AbortSignal;
  pages: readonly PageAge[]; stale: ReadonlyArray<{ slug: string; gitPath: string }>;
}): Promise<StalePageOrigins | null> {
  const { sid, gitContextRoot: root, stale } = input;
  let history = committedPathHistory(root);
  if (!history) return null;
  let partial = isShallow(root);
  if (partial && input.mayFetch && stale.some(page => !history!.has(page.gitPath)) && await fetchMissingHistory(root, sid, input.signal)) {
    history = committedPathHistory(root);
    if (!history) return null;
    partial = isShallow(root);
  }
  const lost = await pagesOfLostHistory(engine, sid, root);
  const synced = filesAt(root, input.previousCommit);
  const ages = new Map(input.pages.map(page => [page.slug, page]));
  const origins: StalePageOrigins = { committed: [], neverCommitted: [] };
  const unknown: Record<'reused' | 'partial' | 'lost', string[]> = { reused: [], partial: [], lost: [] };
  for (const { slug, gitPath } of stale) {
    const deletedAt = history.get(gitPath), page = ages.get(slug)!;
    if (deletedAt !== undefined) {
      if (deletedAt === null || synced.has(gitPath) || Math.floor(createdMs(page) / 1000) * 1000 <= deletedAt) origins.committed.push(slug);
      else unknown.reused.push(slug);
    } else if (partial) unknown.partial.push(slug);
    else if (lost?.has(page)) unknown.lost.push(slug);
    else origins.neverCommitted.push(slug);
  }
  const source = shellQuote(sid);
  const remove = `If one was deleted or renamed upstream, remove it with gbrain delete <slug> --source ${source}. If it exists only in the brain, nothing needs to be done.`;
  report(sid, unknown.reused, 'Git last deleted a file of that name before the page was made, so the page may come from another file.', remove);
  report(sid, unknown.partial, 'GBrain can\'t tell whether the file was deleted or renamed upstream, or was never committed: this clone holds only the newest part of the history.',
    `Fetch the history with git -C ${shellQuote(root)} fetch --unshallow, then run gbrain sync --source ${source} --full.`);
  report(sid, unknown.lost, `GBrain can't tell whether the file was deleted or renamed upstream, or was never committed: commit ${lost?.commit.slice(0, 8)}, which this source was synced at, is no longer in the repository.`, remove);
  return origins;
}

/** Every file `commit` holds, by path from the repository's top; none when the commit is gone. */
function filesAt(root: string, commit: string | null): Set<string> {
  if (!commit) return new Set();
  try {
    return new Set(execFileSync('git', ['-C', root, 'ls-tree', '-r', '-z', '--name-only', '--full-tree', commit],
      { env: gitChildEnv(), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0'));
  } catch {
    return new Set();
  }
}

function report(sid: string, slugs: string[], why: string, next: string): void {
  if (!slugs.length) return;
  const named = slugs.sort().slice(0, 20).map(sanitizePathForDisplay).join(', ') + (slugs.length > 20 ? `, … (+${slugs.length - 20} more)` : '');
  serr(`\n  Kept ${slugs.length} page(s) of source '${sid}' whose file is gone: ${named}.\n  ${why} No file was written for these pages.\n  ${next}`);
}
