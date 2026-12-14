/**
 * The page reads that import runs on a Rust brain right after it writes pages: automatic link resolution's batched page
 * metadata read (`readReflexPages` with privacy `none`, link-target-metadata.ts) and timeline projection's page tier
 * and live-page reads (`listPageTrustTiersByKey`, `lockLivePagesByKey`, trust/timeline-projection.ts). Served by
 * gbrain-store `cli_reads::reflex_reads` and `trust::tier_reads`; the SQL is engine-sql/reflex-reads.ts and
 * engine-sql/trust-tier-reads.ts.
 */
import type { BrainEngine } from '../../engine.ts';
import type { PageKeyRef } from '../../engine-sql/trust-tier-reads.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const keyArgs = (refs: readonly PageKeyRef[]): PageKeyRef[] => refs.map(ref => ({ source_id: ref.source_id, slug: ref.slug }));

/**
 * The live pages of the scope that the match names, with the bounded body prefix. Only a trusted local read (privacy
 * `none`, the store's null policy) is served: the caller page policy and the remote read floor render from the caller's
 * access context, which this member does not map to a store policy, so those refuse by name.
 */
export const readReflexPages: Member<'readReflexPages'> = async (brain, scope, match) => {
  if (scope.privacy !== 'none') refuseMember('readReflexPages', `privacy '${scope.privacy}' (only a trusted local read is served)`);
  if (scope.sourceIds.length === 0) return [];
  return storeCall({ member: 'readReflexPages' }, () => brain.readReflexPages([...scope.sourceIds], match, null));
};

/** The id and stored trust tier of each named page, deleted or not; a key no page has answers nothing. */
export const listPageTrustTiersByKey: Member<'listPageTrustTiersByKey'> = async (brain, refs) =>
  refs.length === 0 ? [] : storeCall({ member: 'listPageTrustTiersByKey' }, () => brain.listPageTrustTiersByKey(keyArgs(refs)));

/**
 * The named pages that are live. The SQL holds them `FOR SHARE` until its transaction ends; the store has one writer,
 * so a page the caller's transaction read live stays live until that transaction ends.
 */
export const lockLivePagesByKey: Member<'lockLivePagesByKey'> = async (brain, refs) =>
  refs.length === 0 ? [] : storeCall({ member: 'lockLivePagesByKey' }, () => brain.lockLivePagesByKey(keyArgs(refs)));
