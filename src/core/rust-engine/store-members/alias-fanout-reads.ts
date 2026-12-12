/** Alias fan-out's exact-title read (engine-sql/alias-fanout-reads.ts). */
import type { TitleHitRow } from '../../engine-sql/alias-fanout-reads.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

/** Live pages of the sources with a listed type whose lower-cased title is asked, by source then slug. */
export const findPagesByTitles: StoreMember<
  [titleNorms: readonly string[], sourceIds: readonly string[], types: readonly string[], opts?: { excludePrivate?: boolean }],
  TitleHitRow[]
> = async (brain, titleNorms, sourceIds, types, opts) => {
  const o = takeOptions('findPagesByTitles', opts, ['excludePrivate']);
  if (!titleNorms.length || !sourceIds.length || !types.length) return [];
  const excludePrivate = await storePagePolicy(brain, 'findPagesByTitles', o.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'findPagesByTitles', excludePrivate);
  return storeCall({ member: 'findPagesByTitles' }, () => brain.findPagesByTitles({
    title_norms: [...titleNorms], source_ids: [...sourceIds], types: [...types], exclude_private: excludePrivate ?? null,
  })) as Promise<TitleHitRow[]>;
};
