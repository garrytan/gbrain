/**
 * The segmented projector's and the segmented import's typed members (part 5b-06) over the store's journal, page_body,
 * pages and trust families: the projection claim (claimSegmentedProjection, renewSegmentedProjectionClaim,
 * releaseSegmentedProjectionClaim; journal.rs, the lease rule is projection_queue.rs `claimed`), the projector's page read
 * and stale-row retirement (readSegmentedProjectionPage, retireStaleSegmentChunks; page_body.rs), the contextual proof's
 * hash read (readChunkInputHashes), the splice's manifest seq lookup (readManifestSeqAt), the apply's staging lock
 * (lockBodyStagingState), the origin guard's holder read (listOriginClaims; the store serializes writes, so it takes no
 * origin lock) and the overlay's '*' purge lookup (listGlobalPurgeWithdrawals; trust.rs).
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves (see tags.ts):
 * index.ts spreads the whole module into STORE_MEMBERS, so every export is served.
 */
import type { ProjectionPageRef, SegmentedProjectionClaimOutcome } from '../../engine-sql/persistence-housekeeping.ts';
import type { SegmentedProjectionPage } from '../../engine-sql/segmented-writes.ts';
import type { ChunkInputHash } from '../../engine-sql/projection-rebuild.ts';
import type { OriginClaimRow } from '../../engine-sql/write-guards.ts';
import type { PageWithdrawal } from '../../page-state/types.ts';
import { storeCall, type StoreMember } from './common.ts';

export const claimSegmentedProjection: StoreMember<[ref: ProjectionPageRef, claim: string], SegmentedProjectionClaimOutcome> = (brain, ref, claim) =>
  storeCall({ member: 'claimSegmentedProjection', sourceId: ref.sourceId, slug: ref.slug }, () => brain.claimSegmentedProjection(ref.sourceId, ref.slug, claim));

export const renewSegmentedProjectionClaim: StoreMember<[ref: ProjectionPageRef, claim: string], boolean> = (brain, ref, claim) =>
  storeCall({ member: 'renewSegmentedProjectionClaim', sourceId: ref.sourceId, slug: ref.slug }, () => brain.renewSegmentedProjectionClaim(ref.sourceId, ref.slug, claim));

export const releaseSegmentedProjectionClaim: StoreMember<[ref: ProjectionPageRef, claim: string], void> = async (brain, ref, claim) => {
  await storeCall({ member: 'releaseSegmentedProjectionClaim', sourceId: ref.sourceId, slug: ref.slug }, () => brain.releaseSegmentedProjectionClaim(ref.sourceId, ref.slug, claim));
};

export const readChunkInputHashes: StoreMember<[pageId: number], ChunkInputHash[]> = (brain, pageId) =>
  storeCall({ member: 'readChunkInputHashes' }, () => brain.readChunkInputHashes(pageId));

export const listGlobalPurgeWithdrawals: StoreMember<[sourceId: string, hashes: readonly string[], worldOnly: boolean], PageWithdrawal[]> = (brain, sourceId, hashes, worldOnly) =>
  storeCall({ member: 'listGlobalPurgeWithdrawals', sourceId }, () => brain.listGlobalPurgeWithdrawals(sourceId, [...hashes], worldOnly));

export const listOriginClaims: StoreMember<[sourceId: string, spellings: readonly string[], opts: { lockKeys: readonly string[]; excludePageId?: number | null }], OriginClaimRow[]> =
  (brain, sourceId, spellings, opts) => storeCall({ member: 'listOriginClaims', sourceId },
    () => brain.listOriginClaims(sourceId, [...spellings], { lockKeys: [...opts.lockKeys], excludePageId: opts.excludePageId ?? null }));

export const lockBodyStagingState: StoreMember<[stagingId: string], string | null> = (brain, stagingId) =>
  storeCall({ member: 'lockBodyStagingState' }, () => brain.lockBodyStagingState(stagingId));

export const readManifestSeqAt: StoreMember<[pageId: number, generation: number, byteOffset: number], number | null> = async (brain, pageId, generation, byteOffset) =>
  (await storeCall({ member: 'readManifestSeqAt' }, () => brain.readManifestSeqAt(pageId, generation, byteOffset))) ?? null;

export const readSegmentedProjectionPage: StoreMember<[sourceId: string, slug: string], SegmentedProjectionPage | null> = (brain, sourceId, slug) =>
  storeCall({ member: 'readSegmentedProjectionPage', sourceId, slug }, () => brain.readSegmentedProjectionPage(sourceId, slug));

export const retireStaleSegmentChunks: StoreMember<[pageId: number, generation: number, live: readonly number[], maxRows: number], number> =
  (brain, pageId, generation, live, maxRows) =>
    storeCall({ member: 'retireStaleSegmentChunks' }, () => brain.retireStaleSegmentChunks(pageId, generation, [...live], maxRows));
