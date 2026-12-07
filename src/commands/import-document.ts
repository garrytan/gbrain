import { lstatSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import type { ImportResult } from '../core/import-file.ts';
import {
  admitConvertedDocumentFile,
  isConvertibleDocumentPath,
} from './import-admission.ts';
import { hasMalformedPathSegment, isPathPruned, pruneDir } from '../core/sync.ts';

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

/**
 * Walks `dir` for opt-in `--convert-documents` files (.docx, .xlsx, .pptx, .csv,
 * .tsv, .svg) using the same symlink and directory-pruning rules as `collectSyncableFiles`.
 */
export function collectConvertibleDocumentFiles(
  dir: string,
  includeHidden?: string[],
): string[] {
  const out: string[] = [];
  const visited = new Set<string>();

  function walk(current: string, depth: number): void {
    if (depth > 32) return;
    let entries: string[];
    try {
      entries = readdirSync(current);
    // silent-read-ok: unreadable or vanished directory during opt-in document walk is skipped
    } catch {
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
      } catch {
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
): string[] {
  if (singleFile || !convertDocuments) return baseFiles;
  const extra = collectConvertibleDocumentFiles(dir, includeHidden);
  if (extra.length === 0) return baseFiles;
  const merged = new Set(baseFiles);
  for (const f of extra) merged.add(f);
  return [...merged].sort();
}

export function maybeImportConvertibleDocument(
  engine: BrainEngine,
  filePath: string,
  importRelPath: string,
  opts: { sourceId?: string; noEmbed?: boolean; slug?: string },
): Promise<ImportResult> | null {
  if (!isConvertibleDocumentPath(filePath)) return null;
  return admitConvertedDocumentFile(engine, filePath, importRelPath, opts);
}

export function batchContainsConvertibleDocument(batch: readonly string[]): boolean {
  return batch.some((f) => isConvertibleDocumentPath(f));
}
