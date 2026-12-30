/**
 * #12483: what a classic sync left in the brain from files nobody had committed, so the next sync can follow the user
 * when that text is discarded. Git names no change then: the file is what the last commit says, and only the page differs.
 *
 * One config row per source keeps, per checkout, each such file with the revision of the page the sync wrote
 * (`null`: its page went because the file was gone). A later sync that finds the file back at its committed state
 * imports it again, only while nothing changed the page since (its text, title, type, tags or frontmatter, a
 * private mark included). It deletes nothing: the page of a file that was
 * never committed may be the last copy of its text, so it stays and is named once.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { shellQuote } from '../../core/shell-quote.ts';
import type { ConfirmedManifest } from '../../core/sync-rename-identity.ts';
import { resolveSlugForPath, sanitizePathForDisplay } from '../../core/sync.ts';
import { gitAsync } from '../../core/sync-git.ts';
import type { SyncResult } from '../sync.ts';

const recordKey = (sourceId: string) => `sync.uncommitted_imports.${sourceId}`;
const GONE_SHOWN = 10;
const ATTRIBUTE_BATCH = 500;

type Entries = Record<string, string | null>;
type LivePage = { path: string; slug: string; revision: string | null };

export interface UncommittedImports {
  /** Git paths back at their committed state whose page still holds the discarded text. */
  readonly restore: string[];
  /** Reads what the pages are before the run changes them. */
  begin(): Promise<void>;
  /** Notes the page this sync just imported from the file at source path `path`, before anything else can change it. A page it only moved or left as it was isn't its own. */
  wrote(path: string): Promise<void>;
  /**
   * Writes the record for the next sync. `processed` answers by the page's source path; `finished` when the sync
   * moved on, past a discarded file it could not import too: the failure ledger names that one, and no sync tries it again.
   */
  settle(run: { processed: (path: string) => boolean; finished: boolean }): Promise<void>;
}

export const syncFinished = (result: SyncResult | undefined): boolean => !!result && result.status !== 'blocked_by_failures' && result.status !== 'partial';
export const NOTHING_RAN = { processed: () => false, finished: true };

async function readRecord(engine: BrainEngine, sourceId: string): Promise<Record<string, Entries>> {
  const raw = await engine.getConfig(recordKey(sourceId));
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, Entries> : {};
  } catch { return {}; }
}

/** The paths Git runs through a content filter (git-crypt, LFS): their files differ from the commit without an edit. */
async function contentFiltered(gitRoot: string, paths: string[]): Promise<Set<string>> {
  const filtered = new Set<string>();
  for (let at = 0; at < paths.length; at += ATTRIBUTE_BATCH) {
    const fields = (await gitAsync(gitRoot, ['check-attr', '-z', 'filter', '--', ...paths.slice(at, at + ATTRIBUTE_BATCH)], { raw: true })).split('\0');
    for (let i = 0; i + 2 < fields.length; i += 3) if (!['unspecified', 'unset'].includes(fields[i + 2]!)) filtered.add(fields[i]!);
  }
  return filtered;
}

/**
 * `tree` is the checkout's uncommitted state, or null when it could not be read in full: then nothing counts as
 * discarded. `selected` keeps a Git path this sync would import; `pagePath` is the source path of its page.
 */
export async function openUncommittedImports(engine: BrainEngine, input: {
  sourceId: string;
  gitRoot: string;
  tree: ConfirmedManifest | null;
  inScope: (path: string) => boolean;
  selected: (path: string) => boolean;
  pagePath: (path: string) => string;
}): Promise<UncommittedImports> {
  const { sourceId, gitRoot, tree, pagePath } = input;
  const livePages = async (paths: string[]): Promise<Map<string, LivePage>> => new Map(paths.length === 0 ? [] : (await engine.executeRaw<LivePage>(
    'SELECT source_path AS path, slug, knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND source_path = ANY($2::text[]) ORDER BY id DESC',
    [sourceId, paths.map(pagePath)])).map(page => [page.path, page]));

  const known = new Map(Object.entries((await readRecord(engine, sourceId))[gitRoot] ?? {}));
  const moves = tree ? [...tree.renamed, ...tree.heldRenames ?? []] : [];
  const dirty = new Set(tree ? [...tree.added, ...tree.modified, ...tree.deleted, ...moves.flatMap(move => [move.from, move.to])].filter(input.inScope) : []);

  const settled = tree ? [...known.keys()].filter(path => !dirty.has(path)) : [];
  const tracked = new Set(settled.length ? (await gitAsync(gitRoot, ['ls-files', '-z', '--cached'], { raw: true })).split('\0') : []);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a path an earlier sync recorded, joined to its own checkout only to see whether it exists
  const onDisk = (path: string) => existsSync(join(gitRoot, path));
  const back = settled.filter(path => tracked.has(path) && onDisk(path) && input.selected(path));
  const gone = settled.filter(path => !tracked.has(path) && !onDisk(path));
  const ignored = settled.filter(path => !tracked.has(path) && onDisk(path));
  const pagesBack = await livePages(back);
  // A page saved since under the name of a page that went may have no file path.
  const slugOf = (path: string) => resolveSlugForPath(pagePath(path));
  const missing = back.filter(path => known.get(path) === null);
  const taken = new Set(missing.length === 0 ? [] : (await engine.executeRaw<{ slug: string }>(
    'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug = ANY($2::text[])', [sourceId, missing.map(slugOf)])).map(page => page.slug));
  const restore = back.filter(path => {
    const page = pagesBack.get(pagePath(path)), wrote = known.get(path);
    return wrote === null ? !page && !taken.has(slugOf(path)) : page?.revision === wrote;
  });
  const waiting = new Set(restore);

  const candidates = new Map([...dirty].map(path => [pagePath(path), path]));
  const written: Entries = {};
  let before = new Map<string, LivePage>();
  return {
    restore,
    async begin() { before = await livePages([...dirty]); },
    async wrote(key) {
      const path = candidates.get(key);
      const revision = path === undefined ? null : (await livePages([path])).get(key)?.revision;
      if (path !== undefined && revision) written[path] = revision;
    },
    async settle(run) {
      const next = new Map(known);
      for (const path of ignored) next.delete(path);
      for (const path of back) if (!waiting.has(path) || run.finished || run.processed(pagePath(path))) next.delete(path);
      const after = await livePages([...dirty, ...gone]);
      const noted: Entries = { ...written };
      for (const [key, path] of candidates) if (before.has(key) && !after.has(key) && !onDisk(path)) noted[path] = null;
      const filtered = await contentFiltered(gitRoot, Object.keys(noted));
      for (const [path, revision] of Object.entries(noted)) if (!filtered.has(path)) next.set(path, revision);
      const left = gone.flatMap(path => {
        const page = after.get(pagePath(path)), wrote = known.get(path);
        next.delete(path);
        return page && page.revision === wrote ? [{ path, slug: page.slug }] : [];
      });
      if (left.length) {
        serr(`[sync] ${left.length} page(s) came from files that were imported uncommitted and are now neither on disk nor in Git. ` +
          `Their pages stay, as they may be the only copy; remove one you no longer want with gbrain delete <slug> --source ${shellQuote(sourceId)}:`);
        for (const { path, slug } of left.slice(0, GONE_SHOWN)) serr(`  ${slug} (${sanitizePathForDisplay(path)})`);
        if (left.length > GONE_SHOWN) serr(`  … and ${left.length - GONE_SHOWN} more`);
      }
      if (next.size === known.size && [...next].every(([path, revision]) => known.get(path) === revision && known.has(path))) return;
      const { [gitRoot]: _old, ...others } = await readRecord(engine, sourceId);
      await engine.setConfig(recordKey(sourceId), JSON.stringify(next.size ? { ...others, [gitRoot]: Object.fromEntries(next) } : others));
    },
  };
}

/** The pages are already saved when this fails, so it is said and never fails the sync. */
export async function settleUncommittedImports(uncommitted: UncommittedImports | null | undefined, run: Parameters<UncommittedImports['settle']>[0]): Promise<void> {
  try { await uncommitted?.settle(run); }
  catch (error) {
    serr(`[sync] could not record which uncommitted files this sync imported (${error instanceof Error ? error.message : String(error)}). ` +
      `If you discard them, run gbrain sync --full to bring their pages back to the committed text.`);
  }
}
