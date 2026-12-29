import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { dbOnlyVerdict, hasUnresolvedDbOnlyDeclaration, isDeclaredDbOnlySlug, loadStorageConfig, type StorageConfig } from '../storage-config.ts';
import { resolveSlugForPath, slugifyPath } from '../sync.ts';

type Loaded = { version: string; config: StorageConfig | null } | { version: string; cause: unknown };
// One parse per gbrain.yml version per source root: bulk scans and migrations
// ask once per page, and a rejected file is logged once rather than per page.
const loaded = new Map<string, Loaded>();

function load(root: string): StorageConfig | null {
  const path = join(root, 'gbrain.yml');
  let version: string;
  let statError: unknown;
  try {
    const stat = statSync(path);
    // On 1s-granularity filesystems a same-size rewrite within one second keeps this key.
    version = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { loaded.delete(root); return null; }
    version = 'unreadable'; statError = error;
  }
  let entry = loaded.get(root);
  if (entry?.version !== version) {
    try {
      if (statError) throw statError;
      const config = loadStorageConfig(root);
      if (hasUnresolvedDbOnlyDeclaration(root, config)) throw new Error('storage.db_only is declared but no directory resolved from it');
      entry = { version, config };
    } catch (cause) {
      console.warn(`[persistence] Rejected ${path}: ${cause instanceof Error ? cause.message : String(cause)}`);
      entry = { version, cause };
    }
    loaded.set(root, entry);
  }
  // A fresh error per throw: callers may annotate the instance they receive.
  if ('cause' in entry) throw Object.assign(new OperationError('storage_error', 'The source storage configuration in gbrain.yml is invalid.',
    'Run `gbrain storage status` for the exact problem, then fix gbrain.yml at the source root before writing to this source.'), { cause: entry.cause });
  return entry.config;
}

/**
 * #8007: whether a page slug is database-only at this source root, or `unknown` when gbrain.yml cannot be read, its tiers
 * overlap, it declares db_only in syntax resolving nothing, or a deprecated `supabase_only` list was ignored next to canonical keys. A caller deciding whether a missing file deletes its page
 * holds the page on `unknown` instead of guessing.
 */
export function sourceDbOnlyVerdict(root: string, slug: string): boolean | 'unknown' {
  try {
    return dbOnlyVerdict(slug, load(root));
  } catch {
    return 'unknown';
  }
}

/**
 * #13034: `sourceDbOnlyVerdict` for a classic sync, whose `.gitignore` lines come from the gbrain.yml of the source's folder and from
 * the one at its Git root: a page under a folder that either declares is database-only. `scope` is the source's folder below the Git
 * root; page paths and slugs carry it when `gitRooted`. The file's path counts too, since a page can have another slug than its file.
 */
export function classicDbOnlyVerdict(gitRoot: string, sourceRoot: string, scope: string, gitRooted: boolean): (path: string, slug?: string) => boolean | 'unknown' {
  const below = (name: string, folder: string) => name.startsWith(`${folder}/`) ? name.slice(folder.length + 1) : name;
  return (path, slug) => {
    const names: Array<[name: string, folder: string]> = [[path.toLowerCase(), scope.toLowerCase()], [resolveSlugForPath(path), slugifyPath(scope)], ...(slug ? [[slug, slugifyPath(scope)] as [string, string]] : [])];
    const answers = names.flatMap(([name, folder]) => [
      sourceDbOnlyVerdict(sourceRoot, scope && gitRooted ? below(name, folder) : name),
      ...(scope ? [sourceDbOnlyVerdict(gitRoot, gitRooted ? name : `${folder}/${name}`)] : []),
    ]);
    return answers.includes(true) || (answers.includes('unknown') && 'unknown');
  };
}

/** #7423: the declared `storage.db_only` dir this page slug falls under at this source root, or null; an invalid gbrain.yml refuses (`storage_error`). */
export function sourceDbOnlyDir(root: string, slug: string): string | null {
  const config = load(root);
  return config?.db_only.find(dir => isDeclaredDbOnlySlug(slug, { ...config, db_only: [dir] })) ?? null;
}

/**
 * Whether a page slug falls under a `storage.db_only` dir declared in the
 * gbrain.yml at this source root. A gbrain.yml that cannot be read, whose
 * tiers overlap, or that declares db_only in syntax resolving nothing is
 * logged once per version; `refuse` then throws `storage_error`, while
 * `not_db_only` answers false so the caller keeps its non-db_only behavior.
 */
export function isSourceDbOnlySlug(root: string, slug: string, onInvalid: 'refuse' | 'not_db_only'): boolean {
  try {
    return isDeclaredDbOnlySlug(slug, load(root));
  } catch (error) {
    if (onInvalid === 'refuse') throw error;
    return false;
  }
}

/**
 * #11182: whether a file import targets a declared `storage.db_only` slug.
 * The destination source's configured checkout root is authoritative; an
 * external import directory's `gbrain.yml` is consulted only when the
 * destination source has no configured root.
 */
export async function isImportDbOnlySlug(
  engine: Pick<BrainEngine, 'getSource' | 'getConfig'>,
  sourceId: string,
  slug: string,
  sourceRoot?: string,
): Promise<boolean> {
  const source = typeof engine.getSource === 'function' ? await engine.getSource(sourceId) : null;
  let configuredRoot = source?.local_path || null;
  if (!configuredRoot && sourceId === 'default' && typeof engine.getConfig === 'function') {
    configuredRoot = (await engine.getConfig('sync.repo_path')) || null;
  }
  if (configuredRoot) return isSourceDbOnlySlug(configuredRoot, slug, 'not_db_only');
  return !!sourceRoot && isSourceDbOnlySlug(sourceRoot, slug, 'not_db_only');
}
