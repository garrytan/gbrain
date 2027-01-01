/**
 * #14213: files that only their name keeps out of the brain (`Offer [final].md`, hasMalformedPathSegment). A page whose file
 * was renamed to such a name still has its file, so its page stays as it was last imported, and the sync names the file.
 */
import { hasMalformedPathSegment } from '../sync.ts';
import { syncGitAsync } from './sync-discovery.ts';
import { classifySyncPath } from './sync-classify.ts';
import { isCompactMatched, type ShadowPath } from './sync-pass.ts';
import { filterYielding, type LoopYield } from './sync-yield.ts';

const FILES_PER_LOG = 400;
const COMMITS_PER_LOG = 400;
const chunks = <T>(items: T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
const unnamed = (path: string) => path.replace(/[[\]\x00-\x1f]/g, '_');

/** Whether only its name keeps the file out: with other characters in those places `eligible` takes it. */
export const onlyNameKeepsOut = (path: string, eligible: (path: string) => boolean): boolean => hasMalformedPathSegment(path) && eligible(unnamed(path));

/**
 * Which of `gone` (Git paths) Git says was renamed, in one step or several, to one of `files` in `head`'s history. A merge
 * counts as one step against its first parent. Null when Git could not list the history.
 */
export async function renamedTo(gitRoot: string, head: string, files: readonly string[], gone: ReadonlySet<string>): Promise<Map<string, string> | null> {
  const found = new Map<string, string>(), fileOf = new Map(files.map(file => [file, file])), read = new Set<string>();
  const log = (args: string[], tail: string[]) => syncGitAsync(gitRoot, ['log', '--no-show-signature', '--no-ext-diff', '--no-textconv', '-m', '--first-parent', ...args, ...tail]);
  try {
    for (let wanted = [...files]; wanted.length && gone.size > found.size;) {
      const commits = new Set<string>();
      for (const some of chunks(wanted, FILES_PER_LOG)) {
        for (const commit of (await log(['--no-renames', '--no-patch', '--diff-filter=A', '--format=%H'], [head, '--', ...some.map(path => `:(top,literal)${path}`)])).split('\n')) if (commit && !read.has(commit)) commits.add(commit);
      }
      const pairs: Array<[string, string]> = [];
      for (const some of chunks([...commits], COMMITS_PER_LOG)) {
        const tokens = (await log(['--no-walk=unsorted', '-M', '--diff-filter=R', '--name-status', '-z', '--format='], some)).split('\0');
        for (let i = 0; i < tokens.length; i++) if (/^\s*R\d+$/.test(tokens[i]!)) { pairs.push([tokens[i + 1]!, tokens[i + 2]!]); i += 2; }
      }
      wanted = [];
      for (const [from, to] of pairs) {
        const file = fileOf.get(to);
        if (file === undefined || fileOf.has(from)) continue;
        fileOf.set(from, file);
        wanted.push(from);
        if (gone.has(from)) found.set(from, file);
      }
    }
    return found;
  } catch { return null; }
}

/** What the result of a pass says about these files: how many there are, their names and the pages kept for them. */
export function unimportableNames(level: { unimportable: string[]; paths: ShadowPath[] } | null | undefined): { malformedSkipped?: number; malformedFiles?: string[]; malformedKept?: string[] } {
  if (!level?.unimportable.length) return {};
  const kept = level.paths.flatMap(entry => entry.keptForName !== undefined && entry.result.cls === 'kept' && entry.slug ? [entry.slug] : []);
  return { malformedSkipped: level.unimportable.length, malformedFiles: level.unimportable, ...(kept.length ? { malformedKept: kept } : {}) };
}

export const blobsOf = (probes: ReadonlyMap<string, { rawOid: string | null }>): Map<string, string> => new Map([...probes].flatMap(([path, { rawOid }]) => rawOid ? [[path, rawOid]] : []));

/**
 * Keeps each page the level would delete whose file now stands under such a name: in the commit by Git's renames, in the
 * working tree (`uncommitted`, file to blob) by the exact bytes the page was imported from. When Git cannot list the history, every
 * such deletion waits for a sync that can.
 */
export async function keepPagesOfUnimportableNames(level: { gitRoot: string; head: string; strict: boolean }, paths: ShadowPath[],
  files: { committed: string[]; uncommitted: ReadonlyMap<string, string> }, step: LoopYield): Promise<void> {
  if (!files.committed.length && !files.uncommitted.size) return;
  const leaving = await filterYielding(paths, entry => !isCompactMatched(entry) && (entry.result.cls === 'delete' || entry.result.cls === 'delete_drift'), step);
  if (!leaving.length) return;
  const renamed = files.committed.length ? await renamedTo(level.gitRoot, level.head, files.committed, new Set(leaving.map(entry => entry.path))) : new Map<string, string>();
  const byBlob = new Map([...files.uncommitted].map(([path, blob]) => [blob, path]));
  for (const entry of leaving) {
    const file = renamed === null ? files.committed[0]! : renamed.get(entry.path) ?? entry.state.record?.blobOids.map(blob => byBlob.get(blob)).find(path => path !== undefined);
    if (file === undefined) continue;
    const state = { ...entry.state, present: true };
    Object.assign(entry, { state, result: classifySyncPath(state, { strict: level.strict }), keptForName: renamed === null ? null : file });
  }
}

/** The same for a classic full sync: the stale pages without those whose file Git renamed to such a name; `kept` is told each one. */
export async function withoutUnimportableRenames(slugs: string[], input: { gitRoot: string; head: string; eligible: (gitPath: string) => boolean;
  gitPathOf: (slug: string) => string; kept: (slug: string, file: string) => void }): Promise<string[]> {
  const files = (await syncGitAsync(input.gitRoot, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', input.head])).split('\0').filter(path => onlyNameKeepsOut(path, input.eligible));
  if (!files.length) return slugs;
  const renamed = await renamedTo(input.gitRoot, input.head, files, new Set(slugs.map(input.gitPathOf)));
  return slugs.filter(slug => {
    const file = renamed === null ? files[0] : renamed.get(input.gitPathOf(slug));
    if (file !== undefined) input.kept(slug, file);
    return file === undefined;
  });
}
