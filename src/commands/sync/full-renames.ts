/**
 * #13399: a full sync follows the files renamed since the last sync before it walks the tree. Without this the walk imports
 * a renamed note as a new page and the delete reconcile removes the old one with everything saved on it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliOptsToProgressOptions, getCliOptions } from '../../core/cli-options.ts';
import { listSkipWorktreePaths } from '../../core/sync-reconcile.ts';
import { classifyClassicFile, classifyPreservedSourcePath } from '../../core/classic-file-holds.ts';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { applyInference } from '../../core/frontmatter-inference.ts';
import { parseMarkdown } from '../../core/markdown.ts';
import { createProgress } from '../../core/progress.ts';
import { buildLosslessWorkingTreeManifest, computeLosslessSyncDelta, mergeSyncManifests } from '../../core/sync-delta.ts';
import { confirmRenameIdentities, explicitIdVeto, frontmatterIdentity, type ConfirmedManifest } from '../../core/sync-rename-identity.ts';
import { DEFAULT_SOURCE_ID, isMarkdownFilePath, resolveSlugForPath, sanitizePathForDisplay, type SyncManifest } from '../../core/sync.ts';
import type { SyncOpts, SyncResult } from '../sync.ts';
import { heldRenameOrigins, holdUnreadableRenames, type LegacyHolds } from './holds.ts';
import { renamePageOntoSlug } from './rename-collision.ts';
import { runRenamesPhase } from './renames.ts';
import { createSyncRun, type SyncPlan } from './sync-run.ts';
import { probeUncheckablePath } from './uncheckable.ts';

/** A page whose file is gone and whose text several new files have (or several such pages and one file). */
export interface UnclearRename { slug: string; path: string; files: string[] }
export interface FollowedRenames { done?: SyncResult; renamed: number; failedFiles: Array<{ path: string; error: string }>; unclear: UnclearRename[] }

export interface FullSyncPaths {
  /** The directory page paths are relative to. */
  pageRoot: string;
  /** Git path -> page path; null outside the synced folder. */
  pagePath: (gitPath: string) => string | null;
  /** Whether this run imports the file at a page path. */
  selected: (path: string) => boolean;
  /** The source's live pages that record a file. */
  pages: () => Promise<Array<{ slug: string; source_path: string }>>;
  /** Every file the walk imports, as page paths. */
  walked: () => string[];
}

export async function followRenames(engine: BrainEngine, input: FullSyncPaths & Pick<SyncPlan, 'gitContextRoot' | 'syncActivePack' | 'holds'> & {
  opts: SyncOpts; previousCommit: string | null; headCommit: string }): Promise<FollowedRenames> {
  const { opts, gitContextRoot, holds, previousCommit, headCommit, pagePath, selected, pageRoot } = input;
  const sourceId = opts.sourceId ?? DEFAULT_SOURCE_ID;
  const delta = previousCommit ? await computeLosslessSyncDelta(gitContextRoot, previousCommit, headCommit) : null;
  if (!previousCommit || delta?.status !== 'ok') return { failedFiles: [], ...await followUnchangedText(engine, sourceId, input) };

  const modePath = (path: string) => pagePath(path) ?? path;
  const confirm = (base: string, target: string | null, manifest: SyncManifest) => confirmRenameIdentities(engine, gitContextRoot, base, target, manifest,
    { sourceId, sourcePathOf: modePath, holdUnreadable: !!holds?.active });
  const committed = await confirm(previousCommit, headCommit, delta.manifest);
  // The walk reads the working tree, so an uncommitted rename counts too.
  const uncommitted: ConfirmedManifest = await confirm('HEAD', null, (await buildLosslessWorkingTreeManifest(gitContextRoot)).manifest);
  const manifest = mergeSyncManifests(committed, uncommitted);
  const toPages = <T extends { from: string; to: string }>(pairs: T[]) => pairs.flatMap(pair => {
    const from = pagePath(pair.from), to = pagePath(pair.to);
    return from !== null && to !== null && selected(to) ? [{ ...pair, from, to }] : [];
  });
  if (holds?.active) await holdUnreadableRenames(engine, holds, pageRoot, toPages([...committed.heldRenames ?? [], ...uncommitted.heldRenames ?? []]));
  const renamed = toPages(manifest.renamed);
  if (!renamed.length) return { renamed: 0, failedFiles: [], unclear: [] };
  const run = createSyncRun(engine, { ckptPaths: null, onProgress: opts.onProgress, completedPaths: [], checkpointEvery: Infinity, swept: 0 });
  const done = await runRenamesPhase(run, { opts, filtered: { added: [], modified: [], deleted: [], renamed }, manifest, lastCommit: previousCommit, pin: headCommit,
    gitContextRoot, modePath, syncImportRoot: pageRoot, syncActivePack: input.syncActivePack, holds }, createProgress(cliOptsToProgressOptions(getCliOptions())), true);
  return { ...(done ? { done } : {}), renamed: run.pagesAffected.length, failedFiles: run.failedFiles, unclear: [] };
}

/**
 * The last synced commit is gone, so Git can't say what was renamed. A page whose file is gone moves to the new file that
 * has its text unchanged. When that isn't exactly one page and one file, nothing moves and the caller keeps them all.
 */
async function followUnchangedText(engine: BrainEngine, sourceId: string, input: FullSyncPaths & { gitContextRoot: string }): Promise<{ renamed: number; unclear: UnclearRename[] }> {
  const { pageRoot, gitContextRoot, selected } = input;
  const nothing = { renamed: 0, unclear: [] };
  const rows = await input.pages();
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- existence probe of a stored page path; nothing is read through it
  const missing = rows.filter(row => isMarkdownFilePath(row.source_path) && selected(row.source_path) && !existsSync(join(pageRoot, row.source_path)));
  if (!missing.length) return nothing;
  const skipWorktree = listSkipWorktreePaths(pageRoot);
  if (skipWorktree === null) return nothing;
  const held = await heldRenameOrigins(engine, sourceId);
  const gone = missing.filter(row => !held.has(row.source_path) && !probeUncheckablePath(pageRoot, row.source_path)
    && !classifyPreservedSourcePath(pageRoot, row.source_path, { gitRoot: gitContextRoot, skipWorktree }));
  const owned = new Set(rows.map(row => row.source_path));
  const textKey = (page: { compiled_truth: string; timeline?: string | null }) => `${page.compiled_truth.trim()}\0${(page.timeline ?? '').trim()}`;
  const newFiles = new Map<string, Array<{ path: string; content: string }>>();
  if (gone.length) for (const path of input.walked().filter(path => isMarkdownFilePath(path) && selected(path) && !owned.has(path))) {
    if (classifyClassicFile(pageRoot, path, gitContextRoot)) continue;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- path comes from the source's own walk and was just checked to be a regular file inside it
    const content = readFileSync(join(pageRoot, path), 'utf-8').replace(/^\uFEFF/, '');
    const key = textKey(parseMarkdown(content, path));
    newFiles.set(key, [...newFiles.get(key) ?? [], { path, content }]);
  }
  if (!newFiles.size) return nothing;

  const matches: UnclearRename[] = [];
  for (const row of gone) {
    const page = await engine.getPage(row.slug, { sourceId });
    if (!page?.compiled_truth?.trim()) continue;
    // Read as if it were still at the page's old path, the file gives the page's title too.
    const pageId = typeof page.frontmatter?.id === 'string' ? page.frontmatter.id : null;
    const files = (newFiles.get(textKey(page)) ?? []).filter(({ content }) => !explicitIdVeto(frontmatterIdentity(content).id, pageId) && parseMarkdown(applyInference(row.source_path, content).content, row.source_path).title === page.title);
    if (files.length) matches.push({ slug: row.slug, path: row.source_path, files: files.map(file => file.path) });
  }
  const claims = new Map<string, number>();
  for (const { files } of matches) for (const file of files) claims.set(file, (claims.get(file) ?? 0) + 1);
  let renamed = 0;
  const unclear: UnclearRename[] = [];
  for (const match of matches) {
    const [to] = match.files;
    const single = match.files.length === 1 && claims.get(to!) === 1;
    if (single && await renamePageOntoSlug(engine, { sourceId, oldSlug: match.slug, newSlug: resolveSlugForPath(to!), to: to! }) === 'renamed') renamed++;
    else unclear.push(match);
  }
  return { renamed, unclear };
}

/** What sync says when it can't tell which file a page belongs to. */
export function unclearRenameMessage(unclear: UnclearRename[]): string {
  const lines = unclear.slice(0, 20).map(({ slug, path, files }) => `  page ${slug} (${sanitizePathForDisplay(path)}): ${files.map(sanitizePathForDisplay).join(', ')}`);
  return `\n  WARNING: the last synced commit is gone, and sync can't tell which file these pages belong to now. It kept the pages and didn't import the files:\n`
    + `${lines.join('\n')}${unclear.length > 20 ? `\n  … and ${unclear.length - 20} more` : ''}\n`
    + `  Put a copy of the right file back at the page's old path, commit, then run gbrain sync again. The page stays with that file, and the others import as new pages.`;
}
