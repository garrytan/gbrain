/**
 * Recursive filesystem walk into a slug → Stats map.
 *
 * Replaces per-page `existsSync` + `statSync` syscall storms (Issue #14 of
 * the v0.22.3 eng review). On a 200K-page brain the per-page approach was
 * 400K syscalls in a synchronous loop; this walk is one syscall per directory
 * plus one stat per file, then O(1) Map lookups for everything downstream.
 *
 * The slug key is the on-disk path relative to the brain repo, with the
 * trailing `.md` stripped, matching how pages are stored: `people/alice.md`
 * on disk becomes `people/alice` as a slug.
 *
 * Skipped entries:
 *   - `.git/`, `node_modules/`, and dot-directories generally — not part of
 *     the brain's page namespace. Speeds up walks significantly on dirty
 *     working copies.
 *   - Files that don't end in `.md`. Sidecar JSON, raw binary attachments,
 *     etc. are tracked by the brain but not via slugs.
 */

import { existsSync, promises, readdirSync, statSync, type Stats, type Dirent } from 'fs';
import { join, relative, sep } from 'path';
import { getCode } from './retry-matcher.ts';

export interface DiskFileEntry {
  size: number;
  mtimeMs: number;
}

/**
 * Walk `repoPath` and return a Map of slug → file metadata for every `.md`
 * file. Skips dot-directories. Synchronous (matches the call-site shape and
 * the io pattern of stat-heavy scans).
 *
 * @param repoPath  Absolute path to the brain repo root.
 * @returns  Map keyed by slug (no `.md` suffix). Empty map if repoPath
 *           doesn't exist or contains no markdown files.
 */
export function walkBrainRepo(repoPath: string): Map<string, DiskFileEntry> {
  const result = new Map<string, DiskFileEntry>();

  function recurse(dirPath: string, slugPrefix: string): void {
    // Annotate as Dirent[] explicitly: ReturnType<typeof readdirSync> with
    // withFileTypes:true picks an overload union that includes
    // Dirent<Buffer<ArrayBufferLike>>, which makes entry.name a Buffer in
    // strict tsc mode. Cast to the string-based Dirent[] (same shape sync.ts
    // uses for its own filesystem walk).
    let entries: Dirent[];
    try {
      entries = readdirSync(dirPath, { withFileTypes: true }) as unknown as Dirent[];
    } catch {
      return; // unreadable directory — skip silently
    }

    for (const entry of entries) {
      // Skip dot-directories (.git, .gbrain, .vscode, etc) and node_modules.
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const childPath = join(dirPath, entry.name);

      if (entry.isDirectory()) {
        recurse(childPath, slugPrefix ? `${slugPrefix}/${entry.name}` : entry.name);
        continue;
      }

      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.md')) continue;

      let stats: Stats;
      try {
        stats = statSync(childPath);
      } catch {
        continue; // race: file deleted between readdir and stat
      }

      const slug = slugPrefix
        ? `${slugPrefix}/${entry.name.slice(0, -3)}`
        : entry.name.slice(0, -3);
      result.set(slug, { size: stats.size, mtimeMs: stats.mtimeMs });
    }
  }

  recurse(repoPath, '');
  return result;
}

/** A file's bytes, null when it is gone. Any other failure throws. */
export const readFileIfThere = (path: string): Promise<Buffer | null> =>
  promises.readFile(path).catch((error: unknown) => { if (getCode(error) === 'ENOENT') return null; throw error; });

export const isOnThisHost = (root: string): boolean => existsSync(root);

/**
 * Every Markdown file under `root` with its bytes, for a search that must not miss one: unlike `walkBrainRepo` it
 * enters dot-directories (all but `.git`), follows links (each folder once), takes every Markdown extension, and throws
 * on what it cannot read.
 */
export async function* readEveryMarkdownFile(root: string, dir = root, seen = new Set<string>()): AsyncGenerator<{ path: string; bytes: Buffer }> {
  const real = await promises.realpath(dir);
  if (seen.has(real)) return;
  seen.add(real);
  for (const entry of await promises.readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- `dir` starts at the operator-written page folder and `entry.name` is a name readdir returned from it; the one caller only tests the bytes for a purged fact's words
    const file = join(dir, entry.name);
    const at = entry.isSymbolicLink() ? await promises.stat(file).catch((error: unknown) => { if (getCode(error) === 'ENOENT') return null; throw error; }) : entry;
    if (at?.isDirectory()) yield* readEveryMarkdownFile(root, file, seen);
    else if (at?.isFile() && /\.(md|mdx|markdown)$/i.test(entry.name)) {
      const bytes = await readFileIfThere(file);
      if (bytes) yield { path: relative(root, file).split(sep).join('/'), bytes };
    }
  }
}
