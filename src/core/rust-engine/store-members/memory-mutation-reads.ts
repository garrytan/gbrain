/**
 * The reads `remember` and `forget` make before admission (src/core/engine-sql/memory-mutation-reads.ts), served from
 * the store (rust/crates/gbrain-store/src/memory_mutation_reads.rs): `readSourceWriteRow` and `readSourceLocalPath`
 * over the source record, `readFactEntitySlug`, `factReadableUnder`, `readRemoteForgetTier` and `readForgetTarget`
 * over the fact rows, and `hasLiveFileBackedPage` over the page records. `readForgetTarget`'s `lock` (FOR UPDATE)
 * changes nothing here: one store call reads under the store's own lock. `isFactEntityUnbacked`, `readLinkedFactCopies`,
 * `hasHiddenFactCopy` and `ownerReachesFact` (what a forget's withdrawal reaches) read the fact and page records.
 * `readFactWithdrawalClaim` (the claim a withdrawal changes) reads the fact record and, for its subject, the page records.
 *
 * Refused (`engine_capability_missing`):
 *  - a fact id that is not an integer, rather than guess at Postgres's bind error;
 *  - `factReadableUnder` for a caller whose world visibility rule a member page or a private-facts grant widens in a way
 *    `storeVisibility` does not model (an audience, a folder rule, a relaxed read), and under `excludePrivate` for a
 *    caller whose policy `storePrivacyPolicy` refuses;
 *  - `readRemoteForgetTier` under `remoteFloor` for a caller whose remote provenance floor (remoteProvenanceFloorSql)
 *    is none of the forms the store models: the floor with no caller record, or a caller record on a brain with or
 *    without member-access restrictions, for the owner or not, at the caller's schema version, and the floor of a labelled-only
 *    caller or of a caller whose record holds pending folder prefixes (`matchFloorRecord`: the store reads the labelled-only
 *    terms and the prefixes). A labelled-only audience or a relaxed privacy setting renders other text. `readForgetTarget`, `readLinkedFactCopies`
 *    and `readFactWithdrawalClaim` under `remoteFloor`, and `hasHiddenFactCopy` (always under the floor), refuse the same;
 *  - `ownerReachesFact` for an owner bound to a member (ownerReadPolicyFragment renders GST-2490's owner read rule rather
 *    than FALSE) whose rule text, or the member read rule's, is not the canonical rendering `storeOwnerReachPolicy`
 *    compares (a caller context that changes it, or an identity or satisfied rule the text dropped as invalid).
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const readSourceWriteRow: Member<'readSourceWriteRow'> = (brain, sourceId) =>
  storeCall({ member: 'readSourceWriteRow' }, () => brain.readSourceWriteRow(sourceId));

export const readSourceLocalPath: Member<'readSourceLocalPath'> = (brain, sourceId) =>
  storeCall({ member: 'readSourceLocalPath' }, () => brain.readSourceLocalPath(sourceId));
