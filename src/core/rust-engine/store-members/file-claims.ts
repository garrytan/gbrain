/**
 * The recorded-origin census reads (BrainEngine readSourceMaxPageId, listFileClaimCandidates): which other live pages of a
 * source name a file by its file name (engine-sql/file-claims.ts on the SQL engines). `persistence/file-claims.ts
 * findLiveFileClaimants` lets realpath decide each candidate. Called on a transaction's engine, the store reads that
 * transaction's own view (its writes included).
 *
 * What each member answers and why: rust/docs/store/file-claims.md.
 */
import type { FileClaimCandidateRow, FileClaimCandidatesRead } from '../../engine-sql/file-claims.ts';
import { storeCall, type StoreMember } from './common.ts';

/** The source's highest page id, soft-deleted pages included, or 0 for a source with no page. */
export const readSourceMaxPageId: StoreMember<[sourceId: string], number> = async (brain, sourceId) =>
  Number(await storeCall({ member: 'readSourceMaxPageId', sourceId }, () => brain.readSourceMaxPageId(sourceId)));

/** Up to 100 live pages of the source in the id window, other than the asking page, that name the file by name, in id order. */
export const listFileClaimCandidates: StoreMember<[read: FileClaimCandidatesRead], FileClaimCandidateRow[]> = async (brain, read) =>
  ((await storeCall({ member: 'listFileClaimCandidates', sourceId: read.sourceId }, () => brain.listFileClaimCandidates({ ...read, uriNames: [...read.uriNames] }))) as FileClaimCandidateRow[])
    .map(row => ({ id: Number(row.id), slug: row.slug, source_path: row.source_path, source_uri: row.source_uri }));
