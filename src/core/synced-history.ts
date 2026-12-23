/**
 * #13778: a clone made again after the old one was lost is one commit deep. Without the commit the source was last synced
 * at there is nothing to diff from, and a file deleted upstream looks like one Git never held (#2426), so its page stayed
 * and its file was written back. The missing history is fetched; where that can't be done, the pages concerned are named
 * as unknown instead.
 */
import type { BrainEngine } from './engine.ts';
import { serr } from './console-prefix.ts';
import { deepenShallowRepo } from './git-remote.ts';
import { gitRead, hasCommit, readSourceConfig } from './sync-upstream-rewrite.ts';
export { hasCommit };

/** `sources.config`: the commits the source was synced at that its repository no longer has, and the newest page at that time. */
const LOST_HISTORY_KEY = 'lost_history';

export const isShallow = (root: string): boolean => gitRead(root, ['rev-parse', '--is-shallow-repository']) === 'true';

/** Fetches the history a shallow clone lacks. False, with the reason on stderr, when it couldn't be fetched. */
export async function fetchMissingHistory(root: string, sourceId: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await deepenShallowRepo(root, { signal });
    return true;
  } catch (e) {
    serr(`[sync] Could not fetch the full history of source "${sourceId}": ${(e as Error).message.slice(0, 300)}`);
    return false;
  }
}

/** Whether the repository holds `commit`, after fetching the history when it is a shallow clone. */
export async function hasSyncedCommit(root: string, commit: string, sourceId: string, signal?: AbortSignal): Promise<boolean> {
  if (hasCommit(root, commit)) return true;
  return isShallow(root) && await fetchMissingHistory(root, sourceId, signal) && hasCommit(root, commit);
}

export interface PageAge { slug: string; created_at: Date | string }
const createdMs = (page: PageAge): number => new Date(page.created_at).getTime();

/**
 * Before a full sync moves the bookmark: remember that the commit the source was synced at is gone, and the newest page of
 * that time. A later full sync must not read those pages as never committed either, until every such commit is there again.
 */
export async function recordLostHistory(engine: BrainEngine, sourceId: string, commit: string, root: string, pages: readonly PageAge[]): Promise<void> {
  const before = await readLostHistory(engine, sourceId, root);
  await engine.updateSourceConfig(sourceId, { [LOST_HISTORY_KEY]: {
    commits: [...new Set([...before.commits, commit])],
    newest_page_ms: pages.reduce((newest, page) => Math.max(newest, createdMs(page)), before.newest),
  } });
}

async function readLostHistory(engine: BrainEngine, sourceId: string, root: string): Promise<{ commits: string[]; newest: number }> {
  const lost = (await readSourceConfig(engine, sourceId))[LOST_HISTORY_KEY] as { commits?: unknown; newest_page_ms?: unknown } | undefined;
  const commits = Array.isArray(lost?.commits) ? lost.commits.filter((commit): commit is string => typeof commit === 'string' && !hasCommit(root, commit)) : [];
  return { commits, newest: commits.length ? Number(lost!.newest_page_ms) || 0 : 0 };
}

/** The pages that may have had a file in history the repository lost; null when none was lost, or all of it is there again. */
export async function pagesOfLostHistory(engine: BrainEngine, sourceId: string, root: string): Promise<{ commit: string; has: (page: PageAge) => boolean } | null> {
  const { commits, newest } = await readLostHistory(engine, sourceId, root);
  return commits.length ? { commit: commits[0]!, has: page => !(createdMs(page) > newest) } : null;
}
