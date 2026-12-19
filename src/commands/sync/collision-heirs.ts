/**
 * Two files can map to one slug (`project-plan.md`, `Project Plan.md`). The import keeps the one that holds the page and
 * skips the other as a slug collision (import-identity.ts `collidingSlugOwner`), and no later Git delta names the
 * skipped file again. When a classic incremental sync deletes or renames away the page of a slug, the files of the
 * pinned tree that map to that slug join its imports, so the one that was skipped takes the slug, as a full sync and a
 * managed sync give it. A file that still collides is skipped again, with the same message.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import { gitRawOutput } from '../../core/sync-git.ts';
import { resolveSlugForPath } from '../../core/sync.ts';
import type { SyncPlan } from './sync-run.ts';

type HeirPlan = Pick<SyncPlan, 'company' | 'filtered' | 'pin' | 'gitContextRoot' | 'syncImportRoot' | 'inScope' | 'excluded' | 'isSelectedForRun' | 'syncOpts' | 'modePath'>;

/** The pinned tree's files (mode paths) that map to a slug this run frees and that the delta does not already name. */
export function collisionHeirs(plan: HeirPlan): string[] {
  const { filtered } = plan;
  if (plan.company) return [];
  const freed = new Set([...filtered.deleted, ...filtered.renamed.map(r => r.from)].map(path => resolveSlugForPath(path)).filter(slug => slug !== ''));
  if (freed.size === 0) return [];
  const named = new Set([...filtered.added, ...filtered.modified, ...filtered.deleted, ...filtered.renamed.flatMap(r => [r.from, r.to])]);
  let listing = '';
  try {
    listing = gitRawOutput(plan.gitContextRoot, ['ls-tree', '-r', '-z', '--name-only', plan.pin]);
  } catch (e) {
    serr(`  [sync] could not list ${plan.pin.slice(0, 8)} to find a file that maps to a freed slug (${e instanceof Error ? e.message.slice(0, 120) : String(e)}); \`gbrain sync --full\` imports it.`);
  }
  return listing.split('\u0000')
    .filter(path => path !== '' && plan.inScope(path) && !plan.excluded(path) && plan.isSelectedForRun(path, plan.syncOpts))
    .map(path => plan.modePath(path))
    .filter(path => !named.has(path) && freed.has(resolveSlugForPath(path)) && existsSync(join(plan.syncImportRoot, path)));
}
