/**
 * #13399: a full sync follows the files renamed since the last sync before it walks the tree. Without this the walk imports
 * a renamed note as a new page and the delete reconcile removes the old one with everything saved on it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliOptsToProgressOptions, getCliOptions } from '../../core/cli-options.ts';
import { listEverCommittedPaths, listSkipWorktreePaths } from '../../core/sync-reconcile.ts';
import { classifyClassicFile, classifyPreservedSourcePath } from '../../core/classic-file-holds.ts';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { applyInference } from '../../core/frontmatter-inference.ts';
import { parseMarkdown } from '../../core/markdown.ts';
import { isPrivatePage } from '../../core/search/private-visibility.ts';
import { createProgress } from '../../core/progress.ts';
import { buildLosslessWorkingTreeManifest, computeLosslessSyncDelta, mergeSyncManifests } from '../../core/sync-delta.ts';
import { confirmRenameIdentities, explicitIdVeto, frontmatterIdentity, workingTreeHead, type ConfirmedManifest } from '../../core/sync-rename-identity.ts';
import { DEFAULT_SOURCE_ID, isMarkdownFilePath, resolveSlugForPath, sanitizePathForDisplay, type SyncManifest } from '../../core/sync.ts';
import type { SyncOpts, SyncResult } from '../sync.ts';
import { classicDbOnlyVerdict, hasClassicDbOnlyConfig } from '../../core/persistence/source-storage.ts';
import { heldRenameOrigins, holdUnreadableRenames, screenLegacyFile, type LegacyHolds } from './holds.ts';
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
  /** Whether sync may move this page to another file. */
  movable: (page: { slug: string; source_path: string }) => boolean;
  /** Every file the walk imports, as page paths. */
  walked: () => string[];
}

export async function followRenames(engine: BrainEngine, input: FullSyncPaths & Pick<SyncPlan, 'gitContextRoot' | 'syncActivePack' | 'holds' | 'dbOnlyScope'> & {
  opts: SyncOpts; previousCommit: string | null; headCommit: string }): Promise<FollowedRenames> {
  const { opts, gitContextRoot, holds, previousCommit, headCommit, pagePath, selected, pageRoot } = input;
  const sourceId = opts.sourceId ?? DEFAULT_SOURCE_ID;
  // An unreadable index can't tell a sparse file from a deleted one, so nothing moves; the reconcile keeps those pages.
  const nothing = { failedFiles: [], renamed: 0, unclear: [] };
  if (listSkipWorktreePaths(pageRoot) === null) return nothing;
  const delta = previousCommit ? await computeLosslessSyncDelta(gitContextRoot, previousCommit, headCommit) : null;
  if (!previousCommit || delta?.status !== 'ok') return { failedFiles: [], ...await followUnchangedText(engine, sourceId, input) };

  const modePath = (path: string) => pagePath(path) ?? path;
  const confirm = (base: string, target: string | null, manifest: SyncManifest) => confirmRenameIdentities(engine, gitContextRoot, base, target, manifest,
    { sourceId, sourcePathOf: modePath, holdUnreadable: !!holds?.active });
  const committed = await confirm(previousCommit, headCommit, delta.manifest);
  // The walk reads the working tree, so an uncommitted rename counts too.
  const uncommitted: ConfirmedManifest = await confirm('HEAD', null, (await buildLosslessWorkingTreeManifest(gitContextRoot)).manifest);
  const later = new Map(uncommitted.renamed.map(pair => [pair.from, pair]));
  for (const pair of committed.renamed) {
    const next = later.get(pair.to);
    if (!next) continue;
    Object.assign(pair, { ...next, from: pair.from });
    uncommitted.renamed.splice(uncommitted.renamed.indexOf(next), 1);
  }
  const manifest = mergeSyncManifests(committed, uncommitted);
  const filterDbOnly = hasClassicDbOnlyConfig(input.dbOnlyScope);
  const toPages = <T extends { from: string; to: string }>(pairs: T[]) => pairs.flatMap(pair => {
    const from = pagePath(pair.from), to = pagePath(pair.to);
    if (from === null || to === null || !selected(to)) return [];
    if (filterDbOnly && classicDbOnlyVerdict(input.dbOnlyScope, resolveSlugForPath(from), { recordedPath: from }) !== false) return [];
    return [{ ...pair, from, to }];
  });
  if (holds?.active) await holdUnreadableRenames(engine, holds, pageRoot, toPages([...committed.heldRenames ?? [], ...uncommitted.heldRenames ?? []]));
  const renamed = await stillRenamed(engine, sourceId, pageRoot, (await input.pages()).filter(input.movable), toPages(manifest.renamed));
  if (!renamed.length) return nothing;
  const run = createSyncRun(engine, { ckptPaths: null, onProgress: opts.onProgress, completedPaths: [], checkpointEvery: Infinity, swept: 0 });
  const done = await runRenamesPhase(run, { opts, company: undefined, filtered: { added: [], modified: [], deleted: [], renamed }, manifest, lastCommit: previousCommit, pin: headCommit,
    gitContextRoot, modePath, syncImportRoot: pageRoot, syncActivePack: input.syncActivePack, holds, dbOnlyScope: input.dbOnlyScope }, createProgress(cliOptsToProgressOptions(getCliOptions())), true);
  return { ...(done ? { done } : {}), renamed: run.pagesAffected.length, failedFiles: run.failedFiles, unclear: [] };
}

/**
 * The pairs that still hold for the files on disk, which are what the walk imports: the old file is gone, the page records
 * exactly that file, the new file isn't another note, and no live page or other renamed file has the new name. The walk handles the rest as if
 * they weren't renames, and the delete limits count the pages that lose their file.
 */
async function stillRenamed<T extends { from: string; to: string }>(engine: BrainEngine, sourceId: string, pageRoot: string, rows: Array<{ slug: string; source_path: string }>, pairs: T[]): Promise<T[]> {
  const slugs = new Map(rows.map(row => [row.source_path, row.slug]));
  const names = pairs.map(pair => resolveSlugForPath(pair.to));
  const kept: T[] = [];
  for (const [index, pair] of pairs.entries()) {
    const slug = slugs.get(pair.from), name = names[index]!;
    if (names.indexOf(name) !== names.lastIndexOf(name)) continue;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- existence probe of a path Git reported; nothing is read through it
    if (slug === undefined || existsSync(join(pageRoot, pair.from))) continue;
    const page = await engine.getPage(slug, { sourceId });
    const holder = await engine.getPage(name, { sourceId });
    if (!page || (holder && holder.id !== page.id) || explicitIdVeto(frontmatterIdentity(workingTreeHead(pageRoot, pair.to)).id, pageIdentity(page))) continue;
    kept.push(pair);
  }
  return kept;
}

/** The page's frontmatter id as `frontmatterIdentity` reads one from a file (YAML turns `id: 123` into a number). */
const pageIdentity = (page: { frontmatter?: Record<string, unknown> | null }): string | null => {
  const id = page.frontmatter?.id;
  return typeof id === 'string' || typeof id === 'number' ? String(id).trim() || null : null;
};

type AbsentOrdinaryProbe = {
  pageRoot: string;
  gitContextRoot: string;
  holds: LegacyHolds | null;
  absentPages: ReadonlyArray<{ slug: string; source_path: string; title: string; type: string; frontmatter?: Record<string, unknown> | null }>;
  pagePath: (gitPath: string) => string | null;
  isExcluded: (modePath: string) => boolean;
};

/**
 * The last synced commit is gone, so Git can't say what was renamed. A page whose file is gone moves to the new file that
 * has its text unchanged. When that isn't exactly one page and one file, nothing moves and the caller keeps them all.
 * With `probe`, returns a lazy matcher sharing the exact same text/title/id/readers rules so pruned-anchor db_only
 * recovery leaves unchanged ordinary renames to this pass.
 */
export function followUnchangedText(engine: BrainEngine, sourceId: string, input: FullSyncPaths & Pick<SyncPlan, 'gitContextRoot' | 'holds'>): Promise<{ renamed: number; unclear: UnclearRename[] }>;
export function followUnchangedText(engine: BrainEngine, sourceId: string, input: { probe: AbsentOrdinaryProbe }): (filePath: string) => Promise<boolean>;
export function followUnchangedText(
  engine: BrainEngine,
  sourceId: string,
  input: (FullSyncPaths & Pick<SyncPlan, 'gitContextRoot' | 'holds'>) | { probe: AbsentOrdinaryProbe },
): Promise<{ renamed: number; unclear: UnclearRename[] }> | ((filePath: string) => Promise<boolean>) {
  const textKey = (page: { compiled_truth: string; timeline?: string | null }) => `${page.compiled_truth.trim()}\0${(page.timeline ?? '').trim()}`;
  if ('probe' in input) {
    const p = input.probe;
    let candidates: Array<{ slug: string; sourcePath: string; title: string; id: string | null; readers: string }> | null = null;
    const cache = new Map<string, boolean>();
    const pageKeys = new Map<string, string | null>();
    return async (filePath: string): Promise<boolean> => {
      const cached = cache.get(filePath);
      if (cached !== undefined) return cached;
      if (!p.absentPages.length || !isMarkdownFilePath(filePath) || p.isExcluded(filePath)
        || p.holds?.heldPaths.includes(filePath) || p.holds?.existing.get(filePath)?.meta.rename_from) {
        cache.set(filePath, false);
        return false;
      }
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- path comes from the source's own tree and is confined before reading
      if (classifyClassicFile(p.pageRoot, filePath, p.gitContextRoot) || screenLegacyFile(join(p.pageRoot, filePath), filePath).refusal) {
        cache.set(filePath, false);
        return false;
      }
      if (!candidates) {
        candidates = [];
        const committed = new Set([...listEverCommittedPaths(p.gitContextRoot) ?? []].map(p.pagePath));
        const held = await heldRenameOrigins(engine, sourceId);
        for (const row of p.absentPages) {
          if (!isMarkdownFilePath(row.source_path) || p.isExcluded(row.source_path) || p.holds?.heldPaths.includes(row.source_path)
            || !committed.has(row.source_path) || held.has(row.source_path) || probeUncheckablePath(p.pageRoot, row.source_path)) continue;
          candidates.push({ slug: row.slug, sourcePath: row.source_path, title: row.title, id: pageIdentity(row), readers: readers(row) });
        }
      }
      if (!candidates.length) { cache.set(filePath, false); return false; }
      let content: string;
      try {
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- verified regular file inside pageRoot
        content = readFileSync(join(p.pageRoot, filePath), 'utf-8').replace(/^\uFEFF/, '');
      } catch { // silent-read-ok: unreadable disk candidate cannot match an ordinary page
        cache.set(filePath, false);
        return false;
      }
      const diskId = frontmatterIdentity(content).id;
      const key = textKey(parseMarkdown(content, filePath));
      let matched = false;
      for (const ord of candidates) {
        if (explicitIdVeto(diskId, ord.id)) continue;
        const file = parseMarkdown(applyInference(ord.sourcePath, content).content, ord.sourcePath);
        if (file.title !== ord.title || readers(file) !== ord.readers) continue;
        let storedKey = pageKeys.get(ord.slug);
        if (storedKey === undefined) {
          const page = await engine.getPage(ord.slug, { sourceId });
          storedKey = page?.compiled_truth?.trim() ? textKey(page) : null;
          pageKeys.set(ord.slug, storedKey);
        }
        if (storedKey !== null && storedKey === key) { matched = true; break; }
      }
      cache.set(filePath, matched);
      return matched;
    };
  }
  return (async () => {
    const { pageRoot, gitContextRoot, selected, holds } = input;
    const nothing = { renamed: 0, unclear: [] };
    const rows = await input.pages();
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- existence probe of a stored page path; nothing is read through it
    const missing = rows.filter(row => input.movable(row) && isMarkdownFilePath(row.source_path) && selected(row.source_path) && !existsSync(join(pageRoot, row.source_path)));
    if (!missing.length) return nothing;
    const skipWorktree = listSkipWorktreePaths(pageRoot);
    if (skipWorktree === null) return nothing;
    const held = await heldRenameOrigins(engine, sourceId);
    // A file that no commit ever had is not renamed but lost: the reconcile writes it again.
    const committed = new Set([...listEverCommittedPaths(gitContextRoot) ?? []].map(input.pagePath));
    const gone = missing.filter(row => committed.has(row.source_path) && !held.has(row.source_path) && !probeUncheckablePath(pageRoot, row.source_path)
      && !classifyPreservedSourcePath(pageRoot, row.source_path, { gitRoot: gitContextRoot, skipWorktree }));
    const owned = new Set(rows.map(row => row.source_path));
    const newFiles = new Map<string, Array<{ path: string; content: string }>>();
    if (gone.length) for (const path of input.walked().filter(path => isMarkdownFilePath(path) && selected(path) && !owned.has(path))) {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- path comes from the source's own walk; a file sync would refuse takes no page
      if (holds?.existing.get(path)?.meta.rename_from || classifyClassicFile(pageRoot, path, gitContextRoot) || screenLegacyFile(join(pageRoot, path), path).refusal) continue;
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
      const pageId = pageIdentity(page);
      const files = (newFiles.get(textKey(page)) ?? []).filter(({ content }) => {
        const file = parseMarkdown(applyInference(row.source_path, content).content, row.source_path);
        return file.title === page.title && !explicitIdVeto(frontmatterIdentity(content).id, pageId) && readers(file) === readers(page);
      });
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
  })();
}

/** Who may read a page or file, as far as its own frontmatter says. */
const readers = (page: { type?: string | null; frontmatter?: Record<string, unknown> | null }): string => JSON.stringify([isPrivatePage(page), page.frontmatter?.readable_by ?? null]);

/** What sync says when it can't tell which file a page belongs to. */
export function unclearRenameMessage(unclear: UnclearRename[]): string {
  const lines = unclear.slice(0, 20).map(({ slug, path, files }) => `  page ${slug} (${sanitizePathForDisplay(path)}): ${files.map(sanitizePathForDisplay).join(', ')}`);
  return `\n  WARNING: the last synced commit is gone, and sync can't tell which file these pages belong to now. It kept the pages and didn't import the files:\n`
    + `${lines.join('\n')}${unclear.length > 20 ? `\n  … and ${unclear.length - 20} more` : ''}\n`
    + `  Put a copy of the right file back at the page's old path, commit, then run gbrain sync again. The page stays with that file, and the others import as new pages.`;
}
