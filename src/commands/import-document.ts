import { lstatSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { gitLsFiles } from '../core/git-visible-files.ts';
import type { ImportResult } from '../core/import-file.ts';
import {
  admitConvertedDocumentFile,
  folderOfDocument,
  isConvertibleDocumentPath,
} from './import-admission.ts';
import { createSymlinkAncestorGuard, gitIgnoresDir } from './import-reserved-paths.ts';
import { hasMalformedPathSegment, isPathPruned, pruneDir } from '../core/sync.ts';
import { errnoCodeOf, errorMessageOf, isConfirmedMissingError, type UncheckablePath } from './sync/uncheckable.ts';

export interface DocumentImportCliFlags {
  readonly convertDocuments: boolean;
  readonly explicitSlug?: string;
}

export function parseDocumentImportFlags(args: readonly string[]): DocumentImportCliFlags {
  const convertDocuments = args.includes('--convert-documents');
  const slugIdx = args.indexOf('--slug');
  const explicitSlug =
    slugIdx !== -1 && typeof args[slugIdx + 1] === 'string' && !args[slugIdx + 1]!.startsWith('--')
      ? args[slugIdx + 1]!.trim()
      : undefined;
  return {
    convertDocuments,
    ...(explicitSlug ? { explicitSlug } : {}),
  };
}

type OnUnreadable = (entry: UncheckablePath) => void;

/** Reports a path the walk could not read; one that is simply gone is no failure. */
function reportUnreadable(onUnreadable: OnUnreadable | undefined, dir: string, full: string, err: unknown, isDir?: true): void {
  if (isConfirmedMissingError(err)) return;
  onUnreadable?.({ path: relative(dir, full).split(sep).join('/'), code: errnoCodeOf(err), message: errorMessageOf(err), ...(isDir ? { isDir } : {}) });
}

/**
 * Walks `dir` for opt-in `--convert-documents` files (.docx, .xlsx, .pptx, .csv,
 * .tsv, .svg) using the same symlink and directory-pruning rules as `collectSyncableFiles`.
 */
function gitListConvertibleDocumentFiles(
  dir: string,
  includeHidden?: string[],
  onUnreadable?: OnUnreadable,
): string[] | null {
  const stdout = gitLsFiles(dir, ['--cached', '--others', '--exclude-standard', '-z']);
  if (stdout === null) return null;
  if (stdout === '' && gitIgnoresDir(dir)) return null;
  const out: string[] = [];
  const throughSymlink = createSymlinkAncestorGuard(dir, onUnreadable);
  for (const rel of stdout.split('\0')) {
    if (!rel) continue;
    if (hasMalformedPathSegment(rel)) continue;
    if (isPathPruned(rel.split(sep).join('/'), includeHidden)) continue;
    if (!isConvertibleDocumentPath(rel)) continue;
    if (throughSymlink(dirname(rel))) continue;
    const full = join(dir, rel);
    let st;
    try {
      st = lstatSync(full);
    } catch (err) {
      reportUnreadable(onUnreadable, dir, full, err);
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    out.push(full);
  }
  return out.sort();
}

export function collectConvertibleDocumentFiles(
  dir: string,
  includeHidden?: string[],
  includeGitignored?: boolean,
  onUnreadable?: OnUnreadable,
): string[] {
  if (!includeGitignored) {
    const gitFiles = gitListConvertibleDocumentFiles(dir, includeHidden, onUnreadable);
    if (gitFiles) return gitFiles;
  }
  const out: string[] = [];
  const visited = new Set<string>();

  function walk(current: string, depth: number): void {
    if (depth > 32) return;
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch (err) {
      reportUnreadable(onUnreadable, dir, current, err, true);
      return;
    }
    for (const entry of entries) {
      if (!pruneDir(entry, current)) continue;
      // eslint-disable-next-line no-control-regex
      if (/[\x00-\x1f]/.test(entry)) continue;
      const full = join(current, entry);
      let st;
      try {
        st = lstatSync(full, { bigint: true });
      } catch (err) {
        reportUnreadable(onUnreadable, dir, full, err);
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        const key = `${st.dev}:${st.ino}`;
        if (visited.has(key)) continue;
        visited.add(key);
        walk(full, depth + 1);
      } else if (st.isFile()) {
        const rel = relative(dir, full);
        if (hasMalformedPathSegment(rel)) continue;
        if (isPathPruned(rel.split(sep).join('/'), includeHidden)) continue;
        if (isConvertibleDocumentPath(entry)) {
          out.push(full);
        }
      }
    }
  }

  walk(dir, 0);
  return out.sort();
}

export function mergeConvertibleDocuments(
  baseFiles: string[],
  dir: string,
  singleFile: boolean,
  convertDocuments: boolean,
  includeHidden?: string[],
  includeGitignored?: boolean,
  onUnreadable?: OnUnreadable,
): string[] {
  if (singleFile || !convertDocuments) return baseFiles;
  const extra = collectConvertibleDocumentFiles(dir, includeHidden, includeGitignored, onUnreadable);
  if (extra.length === 0) return baseFiles;
  const merged = new Set(baseFiles);
  for (const f of extra) merged.add(f);
  return [...merged].sort();
}

export async function maybeImportConvertibleDocument(
  engine: BrainEngine,
  filePath: string,
  importRelPath: string,
  opts: { sourceId?: string; noEmbed?: boolean; slug?: string; isDirectoryImport?: boolean; keepOtherFolders?: boolean },
): Promise<ImportResult | null> {
  if (!isConvertibleDocumentPath(filePath)) return null;
  const result = await admitConvertedDocumentFile(engine, filePath, importRelPath, opts);
  // A managed import that timed out was published later, and no import log names its folder yet.
  const unlogged = result.status === 'skipped' && opts.isDirectoryImport && await folderOfDocument(engine, opts.sourceId ?? 'default', result.slug) === null;
  return unlogged ? { ...result, unlogged } : result;
}

export function batchContainsConvertibleDocument(batch: readonly string[]): boolean {
  return batch.some((f) => isConvertibleDocumentPath(f));
}
