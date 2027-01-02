/** #2426, #13778: what Git says about pages whose file is gone from the checkout. */
import type { BrainEngine } from '../../core/engine.ts';
import { serr } from '../../core/console-prefix.ts';
import { DEFAULT_SOURCE_ID, sanitizePathForDisplay } from '../../core/sync.ts';
import { committedFileVersions } from '../../core/sync-reconcile.ts';
import { fetchMissingHistory, isShallow, lostHistory, type PageAge } from '../../core/synced-history.ts';
import { gitRead } from '../../core/sync-upstream-rewrite.ts';
import { parseMarkdown } from '../../core/markdown.ts';
import { readPageTextIdentity } from '../../core/engine-sql/page-text-identity.ts';
import { contentHash, contentHashLegacy } from '../../core/utils.ts';
import { execFileSync } from '../../core/spawn.ts';
import { gitChildEnv } from '../../core/git-env.ts';
import { shellQuote } from '../../core/shell-quote.ts';
import { resolveSlugsForRemovedPaths, type RefusedSlugResolution } from '../../core/sync-git.ts';
import type { SyncPlan } from './sync-run.ts';

export interface StalePageOrigins { committed: string[]; neverCommitted: string[] }

/**
 * `committed`: the commit last synced (when HEAD leads to it), or HEAD, held the page's file, or the page's text is a version of that file in Git, so its
 * absence is a deletion. `neverCommitted`: the whole history is here and no commit held the file. A page that Git can't
 * settle, and one whose file was renamed in history that was lost for a while (the new file has a page of its own by then), is in neither list: it is kept, no file is written for it, and it is named on stderr. That includes a page whose
 * text isn't any version of the file of that name: that file can be another one, and the page the only copy of its text.
 * Null when Git could not list the history.
 */
export async function stalePageOrigins(engine: BrainEngine, input: {
  sid: string; gitContextRoot: string; previousCommit: string | null; mayFetch: boolean; signal?: AbortSignal;
  pages: readonly PageAge[]; stale: ReadonlyArray<{ slug: string; gitPath: string }>;
}): Promise<StalePageOrigins | null> {
  const { sid, gitContextRoot: root, stale } = input;
  // A last synced commit that HEAD no longer leads to (rewritten history) proves no deletion.
  const lastSynced = input.previousCommit && gitRead(root, ['merge-base', '--is-ancestor', input.previousCommit, 'HEAD']) !== null ? input.previousCommit : undefined;
  const synced = new Set([...filesAt(root, lastSynced), ...filesAt(root, 'HEAD')]);
  const origins: StalePageOrigins = { committed: stale.filter(page => synced.has(page.gitPath)).map(page => page.slug), neverCommitted: [] };
  const open = stale.filter(page => !synced.has(page.gitPath));
  const read = async () => {
    const { found, missing } = await lostHistory(engine, sid, root);
    const versions = committedFileVersions(root, ['--all', ...found]);
    const renamed = renamedSince(root, found);
    return versions && renamed && { versions, renamed, lost: missing, same: new Set((await pagesWithTextOf(engine, sid, root, open.map(page => ({ ...page, objects: [...versions.get(page.gitPath) ?? []] })))).map(page => page.slug)) };
  };
  let history = await read();
  if (!history) return null;
  if (input.mayFetch && open.some(page => !history!.same.has(page.slug)) && isShallow(root) && await fetchMissingHistory(root, sid, input.signal)) history = await read();
  if (!history) return null;
  const partial = isShallow(root), { lost } = history;
  const ages = new Map(input.pages.map(page => [page.slug, page]));
  const unknown: Record<'renamed' | 'other' | 'partial' | 'lost', string[]> = { renamed: [], other: [], partial: [], lost: [] };
  for (const { slug, gitPath } of open) {
    if (history.renamed.has(gitPath)) unknown.renamed.push(slug);
    else if (history.same.has(slug)) origins.committed.push(slug);
    else if (partial) unknown.partial.push(slug);
    else if (history.versions.has(gitPath)) unknown.other.push(slug);
    else if (lost?.has(ages.get(slug)!)) unknown.lost.push(slug);
    else origins.neverCommitted.push(slug);
  }
  reportKeptPages(sid, unknown.renamed, 'The file was renamed upstream while this clone lacked the history, so the new file has a page of its own, and what was saved on the old page is only there.',
    `Move what you want to keep to the new page, then remove the old one with gbrain delete <slug> --source ${shellQuote(sid)}.`);
  reportKeptPages(sid, unknown.other, 'Git\'s history has a file of that name, but never with the text of the page, so the page may come from another file.');
  reportKeptPages(sid, unknown.partial, 'GBrain can\'t tell whether the file was deleted or renamed upstream, or was never committed: this clone holds only the newest part of the history.',
    `Fetch the history with git -C ${shellQuote(root)} fetch --unshallow, then run gbrain sync --source ${shellQuote(sid)} --full.`);
  reportKeptPages(sid, unknown.lost, `GBrain can't tell whether the file was deleted or renamed upstream, or was never committed: commit ${lost?.commit.slice(0, 8)}, which this source was synced at, is no longer in the repository.`);
  return origins;
}

/**
 * The pages of files that left the source. A page that records no file is only named by the file's path: it is the file's page
 * when it holds the text the file had at the last synced commit, or is the code page that names the file. Any other page is
 * another note; it is named on stderr and its file is in `kept`. A company source follows its own manifest.
 */
export async function resolveOwnPages(
  engine: BrainEngine, plan: Pick<SyncPlan, 'company' | 'gitContextRoot' | 'lastCommit' | 'syncScopeRelPath' | 'modePath'>,
  sourceId: string | undefined, paths: string[], what: string, remains?: (origin: string) => boolean,
): Promise<{ slugs: Map<string, string>; refused: RefusedSlugResolution[]; kept: Set<string> }> {
  const sid = sourceId ?? DEFAULT_SOURCE_ID;
  const { slugs, refused, derived } = await resolveSlugsForRemovedPaths(engine, paths, sid, remains);
  const kept = new Set<string>();
  if (plan.company || !derived?.size) return { slugs, refused, kept };
  const gitPath = (path: string) => { const inScope = `${plan.syncScopeRelPath}/${path}`; return plan.syncScopeRelPath && plan.modePath(inScope) === path ? inScope : path; };
  const pages = [...derived].map(path => ({ slug: slugs.get(path)!, path, gitPath: gitPath(path), objects: [`${plan.lastCommit}:${gitPath(path)}`] }));
  const own = new Set(await pagesWithTextOf(engine, sid, plan.gitContextRoot, pages));
  const others = pages.filter(page => !own.has(page));
  for (const { path } of others) { kept.add(path); slugs.delete(path); }
  reportKeptPages(sid, others.map(({ slug }) => slug), `A file whose name leads to the same page ${what}, but the page records no file and has another text.`);
  return { slugs, refused, kept };
}

/** Those of `pages` whose text is the text of one of their Git `objects`: a blob, or `<commit>:<path>`. Two files can name one page. */
async function pagesWithTextOf<P extends { slug: string; path?: string; gitPath: string; objects: readonly string[] }>(
  engine: BrainEngine, sid: string, root: string, pages: readonly P[],
): Promise<P[]> {
  const same: P[] = [];
  const wanted = pages.filter(page => page.objects.length);
  for (let i = 0; i < wanted.length; i += 100) {
    const batch = wanted.slice(i, i + 100);
    const texts = readObjects(root, batch.flatMap(page => page.objects));
    const stored = await readPageTextIdentity(engine, sid, batch.map(page => page.slug));
    for (const file of batch) {
      const { slug, path, gitPath, objects } = file;
      const row = stored.get(slug);
      if (path !== undefined && row?.code_file === path) { same.push(file); continue; }
      if (row && objects.some(object => {
        const text = texts.get(object);
        if (text === undefined) return false;
        const page = { ...parseMarkdown(text, gitPath), type: row.type };
        return contentHash(page) === row.content_hash || contentHashLegacy(page) === row.content_hash;
      })) same.push(file);
    }
  }
  return same;
}

/** The text of every object Git has. */
function readObjects(root: string, objects: readonly string[]): Map<string, string> {
  const texts = new Map<string, string>();
  const names = [...new Set(objects)].filter(object => !object.includes('\n'));
  let out: Buffer;
  try {
    out = execFileSync('git', ['-C', root, 'cat-file', '--batch'],
      { env: gitChildEnv(), input: names.map(name => `${name}\n`).join(''), maxBuffer: 1024 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] }) as Buffer;
  } catch {
    return texts;
  }
  let at = 0;
  for (const name of names) {
    const end = out.indexOf(10, at);
    if (end < 0) break;
    const size = / blob (\d+)$/.exec(out.toString('utf8', at, end));
    const other = size ? null : / (?:tree|commit|tag) (\d+)$/.exec(out.toString('utf8', at, end));
    at = end + 1;
    if (size) texts.set(name, out.toString('utf8', at, at + Number(size[1])));
    if (size || other) at += Number((size ?? other)![1]) + 1;
  }
  return texts;
}

/** Every file renamed on the way from one of `commits` to HEAD, by its old path; null when Git can't say. */
function renamedSince(root: string, commits: readonly string[]): Set<string> | null {
  const renamed = new Set<string>();
  for (const commit of commits) for (const how of [['diff', commit, 'HEAD'], ['log', '--format=', `${commit}..HEAD`]]) {
    const out = gitRead(root, [how[0]!, '-M', '--diff-filter=R', '--name-status', '-z', ...how.slice(1)]);
    if (out === null) return null;
    const fields = out.split('\0');
    for (let i = 0; i < fields.length; i++) if (/^R\d+$/.test(fields[i]!)) { renamed.add(fields[i + 1]!); i += 2; }
  }
  return renamed;
}

/** Every file `commit` holds, by path from the repository's top. */
function filesAt(root: string, commit: string | undefined): Set<string> {
  if (!commit) return new Set();
  try {
    return new Set(execFileSync('git', ['-C', root, 'ls-tree', '-r', '-z', '--name-only', '--full-tree', commit],
      { env: gitChildEnv(), encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0'));
  } catch {
    return new Set();
  }
}

export function reportKeptPages(sid: string, slugs: string[], why: string,
  next = `If one was deleted or renamed upstream, remove it with gbrain delete <slug> --source ${shellQuote(sid)}. If it exists only in the brain, nothing needs to be done.`): void {
  if (!slugs.length) return;
  const named = slugs.sort().slice(0, 20).map(sanitizePathForDisplay).join(', ') + (slugs.length > 20 ? `, … (+${slugs.length - 20} more)` : '');
  serr(`\n  Kept ${slugs.length} page(s) of source '${sid}' whose file is gone: ${named}.\n  ${why} No file was written for these pages.\n  ${next}`);
}
