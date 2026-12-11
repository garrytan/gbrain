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
import { lacksRawSql } from '../engine-capabilities.ts';
import { listAbsentAliasClaimCandidates, type FileClaimCandidateRow } from '../engine-sql/file-claims.ts';
import { resolveRecordedSourceFilePath, resolveSourceLocalFilePath } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { recordedPathFromFileUri } from '../write-through.ts';

export interface FileClaimTarget {
  sourceId: string; slug: string; pageId: number; root: string; mode: 'git-root' | 'source-root';
  path: string; canonicalPath: string; recordedUri: string | null;
  /** #6712 wave: the target file is gone (`absentCanonicalPath`), so a candidate whose recorded file is gone too claims it by path. */
  absent?: true;
  /** #11404: match case and Unicode NFC/NFD aliases on absent overlong targets (APFS safety). */
  matchAliases?: true;
  /** #11057: also resolve non-Markdown recorded paths (code/image files) when checking absent hold claimants. */
  includeNonMarkdown?: boolean;
}

function claimPathsEqual(a: string, b: string, matchAliases?: boolean): boolean {
  if (a === b) return true;
  return matchAliases === true && a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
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
async function readAliasFallbackCandidates(
  engine: Pick<BrainEngine, 'readSourceMaxPageId' | 'listFileClaimCandidates'> & Partial<Pick<BrainEngine, 'listPagesByOriginPath'>>,
  target: FileClaimTarget,
  maxId: number,
  fileName: string,
  uriNames: string[],
): Promise<FileClaimCandidateRow[]> {
  const normName = fileName.normalize('NFC').toLowerCase();
  const byId = new Map<number, FileClaimCandidateRow>();
  if (typeof engine.listPagesByOriginPath === 'function') {
    for (const row of await engine.listPagesByOriginPath(target.sourceId)) {
      if (row.id === target.pageId || row.id > maxId) continue;
      const base = row.source_path.trim().replace(/\\/g, '/').replace(/^.*\//, '');
      if (base.normalize('NFC').toLowerCase() === normName) {
        byId.set(row.id, { id: row.id, slug: row.slug, source_path: row.source_path, source_uri: null });
      }
    }
  }
  const nfcName = fileName.normalize('NFC'), nfdName = fileName.normalize('NFD');
  const expandedUriNames = [...new Set([...uriNames, nfcName, nfdName, encodeURIComponent(nfcName), encodeURIComponent(nfdName)])];
  for (let afterId = 0; ;) {
    const batch = await engine.listFileClaimCandidates({ sourceId: target.sourceId, pageId: target.pageId, afterId, maxId, fileName, uriNames: expandedUriNames, win32: process.platform === 'win32' });
    for (const row of batch) byId.set(row.id, row);
    if (batch.length < 100) break;
    afterId = Number(batch[batch.length - 1]!.id);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

export async function findLiveFileClaimants(
  engine: Pick<BrainEngine, 'readSourceMaxPageId' | 'listFileClaimCandidates'> & Partial<Pick<BrainEngine, 'executeRaw' | 'listPagesByOriginPath'>>,
  target: FileClaimTarget,
): Promise<FileClaimant[]> {
  const { sourceId, slug, root, mode, canonicalPath } = target;
  const fileName = basename(target.path), uriName = pathToFileURL(target.path).pathname.split('/').pop()!;
  const uriNames = [...new Set([fileName, uriName, ...(target.recordedUri ? [target.recordedUri.replace(/^.*\//s, '')] : [])])];
  const maxId = await engine.readSourceMaxPageId(sourceId);
  const claimants: FileClaimant[] = [];
  const evalBatch = (candidates: FileClaimCandidateRow[]) => {
    for (const candidate of candidates) {
      const candidatePath = recordedReconcilePath(root, candidate, mode, target.includeNonMarkdown);
      if (!candidatePath || !isWriteTargetContained(candidatePath, root)) continue;
      let canonicalCandidate: string;
      try { canonicalCandidate = realpathSync(candidatePath); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || (target.absent && code === 'ENAMETOOLONG')) {
          if (target.absent && claimPathsEqual(absentCanonicalPath(candidatePath), canonicalPath, target.matchAliases)) {
            claimants.push({ id: Number(candidate.id), slug: candidate.slug });
          }
          continue;
        }
        throw opError('source_changed', 'A candidate canonical file origin could not be verified.',
          `Nothing changed. Page ${candidate.slug} in '${sourceId}' records a file that could not be resolved; check that the source checkout is readable, then preview ${slug} again.`);
      }
      if (claimPathsEqual(canonicalCandidate, canonicalPath, target.matchAliases)) claimants.push({ id: Number(candidate.id), slug: candidate.slug });
    }
  };
  if (target.matchAliases) {
    if (typeof engine.executeRaw === 'function' && !lacksRawSql(engine as BrainEngine)) {
      const normalizedFileName = fileName.normalize('NFC').toLowerCase();
      for (let afterId = 0; ;) {
        const candidates = await listAbsentAliasClaimCandidates({ executeRaw: engine.executeRaw.bind(engine) }, { sourceId, pageId: target.pageId, afterId, maxId, normalizedFileName });
        evalBatch(candidates);
        if (candidates.length < 100) return claimants;
        afterId = Number(candidates[candidates.length - 1]!.id);
      }
    }
    evalBatch(await readAliasFallbackCandidates(engine, target, maxId, fileName, uriNames));
    return claimants;
  }
  for (let afterId = 0; ;) {
    const candidates = await engine.listFileClaimCandidates({ sourceId, pageId: target.pageId, afterId, maxId, fileName, uriNames, win32: process.platform === 'win32' });
    evalBatch(candidates);
    if (candidates.length < 100) return claimants;
    afterId = Number(candidates[candidates.length - 1]!.id);
  }
}

/** #11404: check live recorded claimants for an absent overlong path (including APFS case/NFC aliases) before allowing destructive owner purge. */
export async function findAbsentOverlongClaimants(
  engine: Pick<BrainEngine, 'readSourceMaxPageId' | 'listFileClaimCandidates'> & Partial<Pick<BrainEngine, 'executeRaw' | 'listPagesByOriginPath'>>,
  opts: Omit<FileClaimTarget, 'canonicalPath' | 'absent' | 'matchAliases'>,
): Promise<{ target: FileClaimTarget; claimants: FileClaimant[] } | null> {
  const target: FileClaimTarget = { ...opts, canonicalPath: absentCanonicalPath(opts.path), absent: true, matchAliases: true };
  const claimants = await findLiveFileClaimants(engine, target);
  return claimants.length ? { target, claimants } : null;
}
