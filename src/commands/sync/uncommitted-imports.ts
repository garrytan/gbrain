/**
 * #12483: what a classic sync left in the brain from files nobody had committed, so the next sync can follow the user
 * when that text is discarded. Git names no change then: the file is what the last commit says, and only the page differs.
 *
 * One config row per source keeps, per checkout, each such file with the content hash of the page the sync wrote
 * (`null`: its page went because the file was gone). A later sync that finds the file back at its committed state
 * imports it again, only while the page still is what the sync wrote. It deletes nothing: the page of a file that was
 * never committed may be the last copy of its text, so it stays and is named once.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { shellQuote } from '../../core/shell-quote.ts';
import type { ConfirmedManifest } from '../../core/sync-rename-identity.ts';
import { sanitizePathForDisplay } from '../../core/sync.ts';
import { gitAsync } from '../../core/sync-git.ts';

const recordKey = (sourceId: string) => `sync.uncommitted_imports.${sourceId}`;
const GONE_SHOWN = 10;

type Entries = Record<string, string | null>;
type LivePage = { path: string; slug: string; hash: string | null };

export interface UncommittedImports {
  /** Git paths back at their committed state whose page still holds the discarded text. */
  readonly restore: string[];
  /** Reads what the pages are before the run changes them. */
  begin(): Promise<void>;
  /** Writes the record for the next sync; `processed` and `imported` answer by the page's source path (and slug). */
  settle(run: { processed: (path: string) => boolean; imported: (path: string, slug: string) => boolean }): Promise<void>;
}

export const NOTHING_RAN = { processed: () => false, imported: () => false };

async function readRecord(engine: BrainEngine, sourceId: string): Promise<Record<string, Entries>> {
  const raw = await engine.getConfig(recordKey(sourceId));
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, Entries> : {};
  } catch { return {}; }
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
    'SELECT source_path AS path, slug, content_hash AS hash FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND source_path = ANY($2::text[]) ORDER BY id DESC',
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
  const restore = back.filter(path => {
    const page = pagesBack.get(pagePath(path)), wrote = known.get(path);
    return wrote === null ? !page : page?.hash === wrote;
  });
  const waiting = new Set(restore);

  const candidates = [...dirty];
  let before = new Map<string, LivePage>();
  return {
    restore,
    async begin() { before = await livePages(candidates); },
    async settle(run) {
      const next = new Map(known);
      for (const path of ignored) next.delete(path);
      for (const path of back) if (!waiting.has(path) || run.processed(pagePath(path))) next.delete(path);
      const after = await livePages([...candidates, ...gone]);
      for (const path of candidates) {
        const key = pagePath(path), page = after.get(key);
        if (page) { if (page.hash && (run.imported(key, page.slug) || (!before.has(key) && run !== NOTHING_RAN))) next.set(path, page.hash); }
        else if (before.has(key)) next.set(path, null);
      }
      const left = gone.flatMap(path => {
        const page = after.get(pagePath(path)), wrote = known.get(path);
        next.delete(path);
        return page && page.hash === wrote ? [{ path, slug: page.slug }] : [];
      });
      if (left.length) {
        serr(`[sync] ${left.length} page(s) came from files that were imported uncommitted and are now neither on disk nor in Git. ` +
          `Their pages stay, as they may be the only copy; remove one you no longer want with gbrain delete <slug> --source ${shellQuote(sourceId)}:`);
        for (const { path, slug } of left.slice(0, GONE_SHOWN)) serr(`  ${slug} (${sanitizePathForDisplay(path)})`);
        if (left.length > GONE_SHOWN) serr(`  … and ${left.length - GONE_SHOWN} more`);
      }
      if (next.size === known.size && [...next].every(([path, hash]) => known.get(path) === hash && known.has(path))) return;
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
