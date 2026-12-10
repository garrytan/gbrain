/**
 * The recorded-origin census reads of persistence/file-claims.ts `findLiveFileClaimants` (BrainEngine readSourceMaxPageId and
 * listFileClaimCandidates; SQL in engine-sql/file-claims.ts), served by gbrain-store `file_claims`. The store reads the page
 * records in id order and applies the same name predicates as the SQL text; the decision stays in the caller.
 */
import type { FileClaimCandidateRow, FileClaimCandidatesRead } from '../../engine-sql/file-claims.ts';
import { storeCall, type StoreMember } from './common.ts';

export const readSourceMaxPageId: StoreMember<[sourceId: string], number> = async (brain, sourceId) =>
  Number(await storeCall({ member: 'readSourceMaxPageId', sourceId }, () => brain.readSourceMaxPageId(sourceId)));

export const listFileClaimCandidates: StoreMember<[read: FileClaimCandidatesRead], FileClaimCandidateRow[]> = async (brain, read) =>
  ((await storeCall({ member: 'listFileClaimCandidates', sourceId: read.sourceId }, () => brain.listFileClaimCandidates({
    sourceId: read.sourceId, pageId: read.pageId, afterId: read.afterId, maxId: read.maxId,
    fileName: read.fileName, uriNames: [...read.uriNames], win32: read.win32,
  }))) as FileClaimCandidateRow[]).map(row => ({ ...row, id: Number(row.id) }));
