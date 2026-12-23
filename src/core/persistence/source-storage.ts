import { lstatSync, statSync } from 'node:fs';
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
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      let danglingLink = false;
      try { lstatSync(path); danglingLink = true; } catch { /* absent */ }
      if (!danglingLink) { loaded.delete(root); return null; }
    }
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
export function sourceDbOnlyVerdict(
  root: string,
  slug: string,
  expandDir?: (dir: string) => readonly string[],
): boolean | 'unknown' {
  try {
    const config = load(root);
    if (!config || !expandDir) return dbOnlyVerdict(slug, config);
    return dbOnlyVerdict(slug, {
      ...config,
      db_only: config.db_only.flatMap(expandDir),
      ...(config.ignored_db_only ? { ignored_db_only: config.ignored_db_only.flatMap(expandDir) } : {}),
    });
  } catch {
    return 'unknown';
  }
}

/**
 * #13034: evaluate `localSlug` (relative to a monorepo subfolder scope) against
 * `root/gbrain.yml` declarations rooted at one of `prefixes`. Matches scope
 * prefixes by exact NFC-lowercased folder spelling so `Notes Archive/meetings/`
 * never leaks to sibling `notes-archive`, while optionally expanding each
 * subfolder suffix below the scope (e.g. `Meeting Notes/` -> `meeting-notes/`).
 */
export function sourceDbOnlyVerdictInScope(
  root: string,
  localSlug: string,
  prefixes: readonly string[],
  options: {
    readonly allowExactScope: boolean;
    readonly allowAncestorScope?: boolean;
    readonly expandSubDir?: (dir: string) => readonly string[];
  },
): boolean | 'unknown' {
  const scopePrefixes = [...new Set(prefixes.filter(Boolean).map(p => `${p.normalize('NFC').replace(/^(?:\.\/|\/)+/, '').toLowerCase()}/`) )];
  if (scopePrefixes.length === 0) return false;
  const expand = options.expandSubDir ?? ((dir: string) => [dir]);
  const matchDirs = (dirs: readonly string[]): { exact: boolean; subDirs: string[] } => {
    let exact = false;
    const subDirs: string[] = [];
    for (const dir of dirs) {
      const cleaned = dir.normalize('NFC').replace(/^(?:\.\/|\/)+/, '');
      const lower = cleaned.toLowerCase();
      for (const sp of scopePrefixes) {
        if (lower === sp) {
          if (options.allowExactScope) exact = true;
          break;
        }
        if (options.allowAncestorScope && lower.length > 0 && sp.startsWith(lower)) {
          exact = true;
          break;
        }
        if (lower.startsWith(sp)) {
          const sub = lower.slice(sp.length);
          if (sub) subDirs.push(...expand(sub));
          break;
        }
      }
    }
    return { exact, subDirs };
  };
  try {
    const config = load(root);
    if (!config) return false;
    const db = matchDirs(config.db_only);
    if (db.exact && localSlug.length > 0) return true;
    const ignored = config.ignored_db_only ? matchDirs(config.ignored_db_only) : null;
    const subVerdict = dbOnlyVerdict(localSlug, {
      ...config,
      db_only: db.subDirs,
      ...(ignored ? { ignored_db_only: ignored.subDirs } : {}),
    });
    if (subVerdict === true) return true;
    if (ignored?.exact && localSlug.length > 0) return 'unknown';
    return subVerdict;
  } catch {
    return 'unknown';
  }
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
function matchesImportDbOnlyAtRoot(root: string, slug: string, sourcePath?: string): boolean {
  const nfcDir = (dir: string): string[] => [dir.normalize('NFC').replace(/^(?:\.\/|\/)+/, '')];
  const normSlug = slug.normalize('NFC').toLowerCase();
  if (sourceDbOnlyVerdict(root, normSlug, nfcDir) === true) return true;
  const rawPath = sourcePath?.trim().replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '') || '';
  if (rawPath) {
    if (sourceDbOnlyVerdict(root, rawPath.normalize('NFC').toLowerCase(), nfcDir) === true) return true;
    const isNonOverride = slug === resolveSlugForPath(rawPath) || !rawPath.toLowerCase().endsWith('.md');
    if (isNonOverride) return false;
  }
  const slugDirExpand = (dir: string): string[] => {
    const cleaned = dir.normalize('NFC').replace(/^(?:\.\/|\/)+/, '');
    const slugDir = slugifyPath(cleaned);
    return slugDir ? [cleaned, `${slugDir}/`] : [cleaned];
  };
  return sourceDbOnlyVerdict(root, normSlug, slugDirExpand) === true;
}

export async function isImportDbOnlySlug(
  engine: Pick<BrainEngine, 'getSource' | 'getConfig'>,
  sourceId: string,
  slug: string,
  sourceRoot?: string,
  sourcePath?: string,
): Promise<boolean> {
  const source = typeof engine.getSource === 'function' ? await engine.getSource(sourceId) : null;
  let configuredRoot = source?.local_path || null;
  if (!configuredRoot && sourceId === 'default' && typeof engine.getConfig === 'function') {
    configuredRoot = (await engine.getConfig('sync.repo_path')) || null;
  }
  if (configuredRoot) return matchesImportDbOnlyAtRoot(configuredRoot, slug, sourcePath);
  return !!sourceRoot && matchesImportDbOnlyAtRoot(sourceRoot, slug, sourcePath);
}
