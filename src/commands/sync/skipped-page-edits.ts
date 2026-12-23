/**
 * #11919: a page can have a file sync never reads (`log.md`, `vendor/x.md`): put_page saved it, or an export brought it in.
 * An edit of that file used to be passed over without a word. After a sync this names each such page whose file holds
 * something else, with the command that saves the file. An incremental sync looks at the files its commits changed; a full
 * one, and a sync of a folder without Git, at every such page and at the pages gbrain's own export in that folder lists.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { isNamedSkip } from '../../core/export-skipped-names.ts';
import { hardenedGitSync } from '../../core/hardened-git.ts';
import { PAGE_MAX_BYTES } from '../../core/page-size-policy.ts';
import { isSegmentedPage } from '../../core/page-body/page-shape.ts';
import { readManagedMode } from '../../core/persistence/managed-mode.ts';
import { fileMatchesSnapshot } from '../../core/persistence/page-prepare.ts';
import { diskMetafileHeads, metafilePagePredicate } from '../../core/sync-metafile-pages.ts';
import { readSyncAnchor } from '../../core/sync-anchor.ts';
import { readMetafilePagesMode, resolveSlugForPath, unsyncableReason } from '../../core/sync.ts';
import { resolveBoundSourceRoot } from '../import-reserved-paths.ts';
import { exportListedPages, repairFileCommand, saveFileCommand } from '../import-skipped-names.ts';
import type { SyncOpts, SyncResult } from '../sync.ts';

export interface SkippedPageEdits { count: number; truncated?: true; files: Array<{ slug: string; path: string; not_in_brain?: true; command: string }> }

const CHECKED_FILES = 500;
const NAMED_FILES = 20;
/** Slugs whose file name or folder sync skips; `isNamedSkip` decides. */
const SKIPPED_SLUG_SQL = String.raw`(^|/)(node_modules|vendor|dist|build|venv)/|(^|/)(schema|index|log)$`;

export async function nameSkippedPageEdits(engine: BrainEngine, opts: SyncOpts, result: SyncResult): Promise<SkippedPageEdits | null> {
  if (!['synced', 'first_sync', 'up_to_date'].includes(result.status) || opts.strategy === 'code') return null;
  const incremental = !opts.full && result.status !== 'first_sync' && !!result.toCommit;
  if (incremental && (!result.fromCommit || result.fromCommit === result.toCommit)) return null;
  const sourceId = opts.sourceId ?? 'default';
  try {
    const configured = opts.repoPath ?? await readSyncAnchor(engine, opts.sourceId, 'repo_path');
    if (!configured) return null;
    const root = realpathSync(configured), boundRoot = await readManagedMode(engine) ? await resolveBoundSourceRoot(engine, sourceId) : null;
    const metafilePage = metafilePagePredicate(await readMetafilePagesMode(engine), diskMetafileHeads(root));
    const top = hardenedGitSync(root, ['rev-parse', '--show-toplevel'], { timeoutMs: 10_000, maxBytes: 64 * 1024 });
    const below = top.ok ? relative(realpathSync(top.stdout.toString('utf8').trim()), root).split(sep).join('/') : '';
    const scope = below && `${below}/`;
    let paths: string[];
    if (incremental) {
      const diff = hardenedGitSync(root, ['diff-tree', '-r', '-z', '--no-renames', result.fromCommit!, result.toCommit, '--', '.'], { timeoutMs: 60_000, maxBytes: 256 * 1024 ** 2 });
      if (!diff.ok) return null;
      const fields = diff.stdout.toString('utf8').split('\0');
      paths = fields.filter((_, i) => i % 2 === 1 && !fields[i - 1]!.endsWith('D')).map(path => path.slice(scope.length));
    } else {
      const listed = exportListedPages(root);
      const rows = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND slug ~ $2 ORDER BY slug LIMIT $3', [sourceId, SKIPPED_SLUG_SQL, CHECKED_FILES + 1]);
      paths = [...(Array.isArray(listed) ? listed : []), ...rows.map(row => `${scope && row.slug.startsWith(scope) ? row.slug.slice(scope.length) : row.slug}.md`)];
    }
    const candidates = [...new Set(paths)].filter(path => isNamedSkip(path) && !(unsyncableReason(path) === 'metafile' && metafilePage(path)));
    const files: SkippedPageEdits['files'] = [];
    for (const path of candidates.slice(0, CHECKED_FILES)) {
      const text = readPageFile(join(root, ...path.split('/')));
      if (text === null) continue;
      let snapshot = null;
      for (const origin of new Set([path, scope + path])) snapshot ??= await engine.readPageSnapshot(resolveSlugForPath(origin), { sourceId });
      // Without a page the file is the user's own and stays filtered, unless gbrain's export says it is a page.
      if (!snapshot && incremental) continue;
      if (snapshot && text !== undefined && !isSegmentedPage(snapshot.page) && await fileMatchesSnapshot(engine, snapshot.page.slug, text, snapshot, path)) continue;
      files.push({ slug: snapshot?.page.slug ?? resolveSlugForPath(path), path, ...(snapshot ? {} : { not_in_brain: true as const }),
        command: boundRoot && snapshot ? repairFileCommand(sourceId, snapshot.page.slug) : saveFileCommand(root, path, sourceId, boundRoot, snapshot?.page.slug) });
    }
    if (!files.length) return null;
    const truncated = candidates.length > CHECKED_FILES;
    const absent = files.filter(file => file.not_in_brain).length, edited = files.length - absent;
    serr(`[sync] sync never reads page files with names like README.md, index.md or log.md, or under vendor, node_modules, dist, build or venv. ${[...(edited ? [`${edited} of them hold(s) a change its page doesn't have`] : []), ...(absent ? [`${absent} page(s) of the gbrain export in this folder are not in the brain`] : [])].join('; ')}${truncated ? `; more than ${CHECKED_FILES} such files exist and the rest were not checked` : ''}. To save a file as its page, run its command:`);
    for (const file of files.slice(0, NAMED_FILES)) serr(`  ${file.command}`);
    if (files.length > NAMED_FILES) serr(`  and ${files.length - NAMED_FILES} more; gbrain sync --json lists them`);
    return { count: files.length, ...(truncated ? { truncated: true as const } : {}), files };
    // capability-refusal-ok: the sync has finished, and the message says this check of skipped files could not run
  } catch (error) {
    serr(`[sync] could not check the page files sync skips because of their names: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** The file's text; undefined when it is too large to compare, null when there is no regular file. */
function readPageFile(path: string): string | undefined | null {
  // silent-read-ok: a file that is gone or cannot be read holds no edit this notice could name
  try { const stat = lstatSync(path); return !stat.isFile() ? null : stat.size > PAGE_MAX_BYTES ? undefined : readFileSync(path, 'utf8'); } catch { return null; }
}
