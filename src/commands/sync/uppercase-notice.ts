import { serr } from '../../core/console-prefix.ts';
import { currentCompanyBrainSync, getCompanyBrainProfile } from '../../core/company-brain/profile.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { loadSyncEligibility } from '../../core/persistence/sync-discovery.ts';
import { readSyncAnchor } from '../../core/sync-anchor.ts';
import { discoverGitRoot } from '../../core/sync-git.ts';
import { DEFAULT_SOURCE_ID, sanitizePathForDisplay } from '../../core/sync.ts';
import { readUppercaseMarkdown } from '../../core/uppercase-markdown.ts';
import type { SyncOpts } from '../sync.ts';

const NAMED = 20;

/** #13036: names the Git source's `.MD` files, which sync skips. Best effort: a sync never fails over this line. */
export async function noteSkippedUppercaseMarkdown(engine: BrainEngine, opts: SyncOpts): Promise<void> {
  try {
    const sourceId = opts.sourceId ?? DEFAULT_SOURCE_ID;
    if (currentCompanyBrainSync(sourceId) || await getCompanyBrainProfile(engine, sourceId)) return;
    const root = opts.repoPath ?? await readSyncAnchor(engine, opts.sourceId, 'repo_path');
    if (!root) return;
    const gitRoot = discoverGitRoot(root), { files } = readUppercaseMarkdown(gitRoot);
    if (files.length === 0) return;
    const [source] = await engine.executeRaw<{ config: Record<string, unknown> | null; last_commit: string | null }>('SELECT config, last_commit FROM sources WHERE id=$1', [sourceId]);
    const { eligible } = await loadSyncEligibility(engine, { root, gitRoot, sourceId, source: source as never }, opts);
    const skipped = files.filter(path => eligible(path.replace(/\.mdx?$/i, extension => extension.toLowerCase())));
    if (skipped.length === 0) return;
    const more = skipped.length > NAMED ? `, … (+${skipped.length - NAMED} more)` : '';
    serr(`  Skipped ${skipped.length} Markdown file(s) because the extension has a capital letter: ${skipped.slice(0, NAMED).map(sanitizePathForDisplay).join(', ')}${more}. ` +
      'Rename each to .md or .mdx and commit to import it. A page such a file already had stays, with its old text.');
  } catch { /* the sync itself already finished */ }
}
