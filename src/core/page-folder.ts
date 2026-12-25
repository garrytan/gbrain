import { join } from 'node:path';
import type { BrainEngine } from './engine.ts';

/** Where a source without a checkout of its own has its pages under `sync.repo_path`. */
export const pageFolderUnder = (repoPath: string, sourceId: string): string => sourceId === 'default' ? repoPath : join(repoPath, '.sources', sourceId);

/** The folder GBrain writes a source's pages to: its checkout, else its place under `sync.repo_path` (`shared`: other sources' `.sources/` lies inside it); null when it writes none. */
export async function sourcePageFolder(engine: Pick<BrainEngine, 'getConfig' | 'getSource'>, sourceId: string): Promise<{ path: string; shared: boolean } | null> {
  const own = (await engine.getSource(sourceId))?.local_path;
  if (own) return { path: own, shared: false };
  const repoPath = await engine.getConfig('sync.repo_path');
  return repoPath ? { path: pageFolderUnder(repoPath, sourceId), shared: sourceId === 'default' } : null;
}
