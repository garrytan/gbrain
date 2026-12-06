
import type { BrainEngine } from '../../engine.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listActiveFactsForEntity: Member<'listActiveFactsForEntity'> = (brain, sourceId, entitySlug, limit) =>
  storeCall({ member: 'listActiveFactsForEntity' }, () => brain.listActiveFactsForEntity({ sourceId, entitySlug, limit }));

export const readPageFileOrigin: Member<'readPageFileOrigin'> = (brain, sourceId, slug, opts) =>
  storeCall({ member: 'readPageFileOrigin' }, () => brain.readPageFileOrigin({ sourceId, slug, includeDeleted: opts?.includeDeleted ?? false }));

export const countUnconsolidatedFactsBySource: Member<'countUnconsolidatedFactsBySource'> = (brain, opts) =>
  storeCall({ member: 'countUnconsolidatedFactsBySource' }, () => brain.countUnconsolidatedFactsBySource({
    sourceId: opts.sourceId ?? null, worldOnly: opts.worldOnly, minPerBucket: opts.minPerBucket,
  }));

export const maxFenceRowNum: Member<'maxFenceRowNum'> = (brain, sourceId, slug) =>
  storeCall({ member: 'maxFenceRowNum' }, () => brain.maxFenceRowNum({ sourceId, slug }));
