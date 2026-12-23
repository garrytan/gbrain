/** #2426, #13778: what Git's history says about pages whose file is gone from the checkout. */
import type { BrainEngine } from '../../core/engine.ts';
import { serr } from '../../core/console-prefix.ts';
import { sanitizePathForDisplay } from '../../core/sync.ts';
import { listEverCommittedPaths } from '../../core/sync-reconcile.ts';
import { fetchMissingHistory, isShallow, pagesOfLostHistory, type PageAge } from '../../core/synced-history.ts';
import { shellQuote } from '../../core/shell-quote.ts';

export interface StalePageOrigins { committed: string[]; neverCommitted: string[] }

/**
 * `committed`: some commit held the file, so its absence is a deletion. `neverCommitted`: the whole history is here and
 * none did. A page that history can't settle is in neither list: it is kept, no file is written for it, and it is named on
 * stderr. Null when Git could not list the history.
 */
export async function stalePageOrigins(engine: BrainEngine, input: {
  sid: string; gitContextRoot: string; mayFetch: boolean; signal?: AbortSignal;
  pages: readonly PageAge[]; stale: ReadonlyArray<{ slug: string; gitPath: string }>;
}): Promise<StalePageOrigins | null> {
  const { sid, gitContextRoot: root, stale } = input;
  let held = listEverCommittedPaths(root);
  if (!held) return null;
  let partial = isShallow(root);
  if (partial && input.mayFetch && stale.some(page => !held!.has(page.gitPath)) && await fetchMissingHistory(root, sid, input.signal)) {
    held = listEverCommittedPaths(root);
    if (!held) return null;
    partial = isShallow(root);
  }
  const lost = await pagesOfLostHistory(engine, sid);
  const ages = new Map(input.pages.map(page => [page.slug, page]));
  const origins: StalePageOrigins = { committed: [], neverCommitted: [] };
  const unknown: string[] = [];
  for (const { slug, gitPath } of stale) {
    if (held.has(gitPath)) origins.committed.push(slug);
    else if (partial || lost?.has(ages.get(slug)!)) unknown.push(slug);
    else origins.neverCommitted.push(slug);
  }
  if (unknown.length) {
    const named = unknown.sort().slice(0, 20).map(sanitizePathForDisplay).join(', ') + (unknown.length > 20 ? `, … (+${unknown.length - 20} more)` : '');
    const source = shellQuote(sid);
    serr(
      `\n  Kept ${unknown.length} page(s) of source '${sid}' whose file is gone: ${named}.\n` +
      `  GBrain can't tell whether the file was deleted or renamed upstream, or was never committed: ` +
      (partial ? 'this clone holds only the newest part of the history.' : `commit ${lost!.commit.slice(0, 8)}, which this source was synced at, is no longer in the repository.`) +
      ` No file was written for these pages.\n` +
      (partial
        ? `  Fetch the history with git -C ${shellQuote(root)} fetch --unshallow, then run gbrain sync --source ${source} --full.`
        : `  If a page was deleted or renamed upstream, remove it with gbrain delete <slug> --source ${source}. If it exists only in the brain, nothing needs to be done.`),
    );
  }
  return origins;
}
