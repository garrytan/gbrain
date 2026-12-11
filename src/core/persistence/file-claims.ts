/**
 * The recorded-origin census: which other live pages of a source record the
 * same canonical file (by `source_path` in any spelling or by a `file:` URI,
 * realpath deciding). Reconcile refuses on any claimant (`reconcile-state.ts`
 * `assertSoleFileClaim`); a soft delete of a page whose file another live page
 * records keeps the file and publishes database-only (`page-prepare.ts`,
 * #6517), re-running this census under publication to revalidate the survivor.
 *
 * #6222/#6254: every page whose recorded path or file URI shares the file's
 * name is a candidate, and realpath decides each one. The census is paged
 * (100 rows per batch, keyset on id) below the source's highest page id read
 * once, so a common name like `2015-09.md` no longer refuses, and concurrent
 * imports cannot make it endless. Both name predicates match the expression
 * indexes of migration v219 (`pages_source_path_name_idx`,
 * `pages_file_uri_name_idx`): the path index normalizes backslashes, so on
 * POSIX the slash-only basename is rechecked on the rows it finds. Tombstones
 * are not claimants (#6517): a soft-deleted twin has given the file up.
 */
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrainEngine } from '../engine.ts';
import { resolveRecordedSourceFilePath, resolveSourceLocalFilePath } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { recordedPathFromFileUri } from '../write-through.ts';

export interface FileClaimTarget {
  sourceId: string; slug: string; pageId: number; root: string; mode: 'git-root' | 'source-root';
  path: string; canonicalPath: string; recordedUri: string | null;
  /** #6712 wave: the target file is gone (`absentCanonicalPath`), so a candidate whose recorded file is gone too claims it by path. */
  absent?: true;
  /** #11057: also resolve non-Markdown recorded paths (code/image files) when checking absent hold claimants. */
  includeNonMarkdown?: boolean;
}
export interface FileClaimant { id: number; slug: string }

/** A path that may not exist, canonicalized the way `isWriteTargetContained` does: its nearest existing ancestor's realpath plus the rest. */
export function absentCanonicalPath(path: string): string {
  const tail: string[] = [];
  let existing = path;
  while (!existsSync(existing) && dirname(existing) !== existing) { tail.unshift(basename(existing)); existing = dirname(existing); }
  return join(realpathSync(existing), ...tail);
}

export function recordedReconcilePath(root: string, page: { slug: string; source_path?: string | null; source_uri?: string | null },
  mode: 'git-root' | 'source-root', includeNonMarkdown = false): string | null {
  const path = includeNonMarkdown
    ? resolveRecordedSourceFilePath(root, page.source_path, page.slug, mode)
    : resolveSourceLocalFilePath(root, page.source_path, page.slug, mode);
  if (path) return path;
  const recorded = recordedPathFromFileUri(page.source_uri, root);
  return recorded ? join(root, recorded) : null;
}
export { fileClaimCandidatesQuery, type FileClaimCandidatesWindow } from '../engine-sql/file-claims.ts';
/** Every other live page of the source whose recorded origin resolves to the target's canonical file, in id order. */
export async function findLiveFileClaimants(engine: Pick<BrainEngine, 'readSourceMaxPageId' | 'listFileClaimCandidates'>, target: FileClaimTarget): Promise<FileClaimant[]> {
  const { sourceId, slug, root, mode, canonicalPath } = target;
  const fileName = basename(target.path), uriName = pathToFileURL(target.path).pathname.split('/').pop()!;
  const uriNames = [...new Set([fileName, uriName, ...(target.recordedUri ? [target.recordedUri.replace(/^.*\//s, '')] : [])])];
  const maxId = await engine.readSourceMaxPageId(sourceId);
  const claimants: FileClaimant[] = [];
  for (let afterId = 0; ;) {
    const candidates = await engine.listFileClaimCandidates({ sourceId, pageId: target.pageId, afterId, maxId, fileName, uriNames, win32: process.platform === 'win32' });
    for (const candidate of candidates) {
      const candidatePath = recordedReconcilePath(root, candidate, mode, target.includeNonMarkdown);
      if (!candidatePath || !isWriteTargetContained(candidatePath, root)) continue;
      let canonicalCandidate: string;
      try { canonicalCandidate = realpathSync(candidatePath); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || (target.absent && code === 'ENAMETOOLONG')) {
          const abs = target.absent ? absentCanonicalPath(candidatePath) : null;
          if (abs !== null && (abs === canonicalPath || ((process.platform === 'darwin' || process.platform === 'win32') && abs.normalize('NFC').toLowerCase() === canonicalPath.normalize('NFC').toLowerCase()))) {
            claimants.push({ id: Number(candidate.id), slug: candidate.slug });
          }
          continue;
        }
        throw opError('source_changed', 'A candidate canonical file origin could not be verified.',
          `Nothing changed. Page ${candidate.slug} in '${sourceId}' records a file that could not be resolved; check that the source checkout is readable, then preview ${slug} again.`);
      }
      if (canonicalCandidate === canonicalPath) claimants.push({ id: Number(candidate.id), slug: candidate.slug });
    }
    if (candidates.length < 100) return claimants;
    afterId = Number(candidates[candidates.length - 1]!.id);
  }
}

/** #11404: check live recorded claimants for an absent overlong path before allowing destructive owner purge. */
export async function findAbsentOverlongClaimants(
  engine: Pick<BrainEngine, 'readSourceMaxPageId' | 'listFileClaimCandidates'>,
  opts: Omit<FileClaimTarget, 'canonicalPath' | 'absent'>,
): Promise<{ target: FileClaimTarget; claimants: FileClaimant[] } | null> {
  const target: FileClaimTarget = { ...opts, canonicalPath: absentCanonicalPath(opts.path), absent: true };
  const claimants = await findLiveFileClaimants(engine, target);
  return claimants.length ? { target, claimants } : null;
}
