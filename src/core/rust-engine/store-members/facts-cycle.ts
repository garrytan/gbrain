import { privateFactFilterForReader } from '../../search/private-visibility.ts';
import { storePrivacyPolicy } from './private-provenance.ts';
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listActiveFactsForEntity: Member<'listActiveFactsForEntity'> = (brain, sourceId, entitySlug, limit) =>
  storeCall({ member: 'listActiveFactsForEntity' }, () => brain.listActiveFactsForEntity({ sourceId, entitySlug, limit }));

export const readFactSubject: Member<'readFactSubject'> = (brain, id) =>
  storeCall({ member: 'readFactSubject' }, () => brain.readFactSubject(id));



export const countWorldFacts: Member<'countWorldFacts'> = async (brain, opts) => {
  const member = 'countWorldFacts';
  return storeCall({ member }, () => brain.countWorldFacts({
    sourceId: opts.sourceId, entitySlugs: opts.entitySlugs, worldOnly: opts.worldOnly,
    // entity-card.ts: `privateFactFilterForReader('facts')`. A caller with a reader identity and a private-readable
    // grant is served (`callerReaders`).
    excludePrivate: storePrivacyPolicy(member, opts.excludePrivate, () => privateFactFilterForReader('facts'), { callerReaders: true }),
    minTrust: opts.eligibility?.floor || null,
    suppressFlagged: opts.eligibility?.suppressFlagged === true,
  }));
};
