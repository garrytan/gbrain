import type { BrainEngine } from '../engine.ts';
import { resolveRecordedSourceFilePath } from '../markdown.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import type { Action } from '../agent-output.ts';
import { assertPageRevision, type PageMutationPrecondition, type PageSnapshot } from '../page-state/types.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { observeShadowDriftReason } from './drift-classify.ts';
import { existsAt } from './large-file.ts';
import type { WriteRequest } from './model.ts';
import { pageIdentityError } from './page-identity.ts';
import { CANONICAL_FILE_MISSING } from './publication-failure.ts';

export const pageFix = (sourceId: string, slug: string): Action => readFix(`Shows page ${slug} in source ${sourceId} as it is now, with its revision.`,
  { argv: ['gbrain', 'get', '--source', sourceId, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: sourceId } } });

/** These importers own the page body, content hash and chunks. A tag has no representation in their file. */
export async function indexedFromSourceFile(engine: BrainEngine, pageId: number): Promise<boolean> {
  const state = await engine.readPageIndexingState(pageId);
  return state?.page_kind === 'code' || state?.page_kind === 'image';
}

function sourceFileMarkdownRefusal(row: Pick<WriteRequest, 'slug' | 'source_id'>): OperationError {
  return opError('invalid_params', 'This page is indexed from a source file and cannot accept Markdown content.',
    'Edit the source file and sync it, or write the annotation on a linked note.', { fix: pageFix(row.source_id, row.slug) });
}

export function isTombstoneReplacement(operation: string | undefined, snapshot: PageSnapshot | null): boolean {
  return snapshot?.page.deleted_at != null && (operation === 'put_page' || operation === 'capture');
}

export async function checkMutationBase(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot | null, precondition: PageMutationPrecondition) {
  assertPageRevision(snapshot, precondition);
  if ((snapshot?.page.id ?? null) !== row.page_id) throw pageIdentityError(snapshot != null || row.page_id === null, 'The accepted page identity changed.');
  if (snapshot && row.operation !== 'delete_page' && !isTombstoneReplacement(row.operation, snapshot) && await indexedFromSourceFile(engine, snapshot.page.id)) {
    throw sourceFileMarkdownRefusal(row);
  }
  return snapshot?.revision ?? null;
}

/** Classify a recorded non-Markdown target before falling back to a file derived from the slug. */
export async function sourceFileDeleteIsDatabaseOnly(engine: BrainEngine,
  row: Pick<WriteRequest, 'slug' | 'source_id' | 'worktree_id'> & { operation?: string }, snapshot: PageSnapshot, root: string,
  recordedPath: string, mode: 'git-root' | 'source-root' | undefined, options: { deleting?: boolean; allowMissing?: boolean; canonicalGit?: boolean | null }): Promise<boolean> {
  const deletingPage = row.operation === 'delete_page' && options.deleting;
  if (isTombstoneReplacement(row.operation, snapshot)) return false;
  // A purge or repair checks its own removal target, including files restored after preparation.
  if (deletingPage && options.allowMissing || !await indexedFromSourceFile(engine, snapshot.page.id)) return false;
  const original = resolveRecordedSourceFilePath(root, recordedPath, row.slug, mode);
  if (!original || !isWriteTargetContained(original, root)) {
    throw opError('source_changed', 'The recorded source file is unavailable in this checkout.',
      'Check the recorded path and the registered source root.');
  }
  if (!existsAt(original)) {
    await observeShadowDriftReason(engine, { row, reason: 'canonical_file_missing' });
    throw opError('source_changed', 'The recorded source file is missing from this checkout.',
      'Sync the source to import the removal or restore the source file.', { detail: CANONICAL_FILE_MISSING });
  }
  if (!deletingPage) throw sourceFileMarkdownRefusal(row);
  if (options.canonicalGit) throw opError('source_changed', 'Git owns deletion of this source file.',
    'Sync a committed removal of the file to retire its index entry.');
  // A soft delete hides the index entry. Only the source owns the original file.
  return true;
}
