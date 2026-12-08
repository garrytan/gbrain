import type {BrainEngine} from '../../engine.ts';
import type {FactPoolScope,FactPoolFilters} from '../../engine-sql/facts-trust.ts';
import {escapeLikePattern} from '../../cjk.ts';
import {privateProvenanceFilterUnderPolicy} from '../../search/private-visibility.ts';
import {storePrivacyPolicy} from './private-provenance.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
type Member<K extends keyof BrainEngine>=BrainEngine[K] extends (...args:infer A)=>Promise<infer R>?StoreMember<A,R>:never;
type Row=Record<string,unknown>;
function poolArgs(member: string, scope: FactPoolScope, filters: FactPoolFilters | undefined): Row {
  // A world-only pool is widened per row for the caller's member page and private-facts grant, as the fact lists are.
  if(scope.worldOnly)refuseMember(member,'world-only policy not yet ported in this slice');const widen=undefined;
  const grep = filters?.grep?.trim();
  return {
    sourceIds: [...new Set(scope.sourceIds?.length ? scope.sourceIds : [scope.sourceId ?? 'default'])],
    worldOnly: scope.worldOnly,
    ...(widen ? { widen } : {}),
    // A caller with a reader identity and a private-readable grant is served (`callerReaders`).
    excludePrivate: storePrivacyPolicy(member, scope.excludePrivate, () => privateProvenanceFilterUnderPolicy('facts'), { callerReaders: true }),
    minTrust: scope.minTrust || null,
    suppressFlagged: scope.suppressFlagged === true,
    ...(filters?.entities ? { entities: filters.entities.map(e => ({ sourceId: e.sourceId, slug: e.slug })) } : {}),
    ...(filters?.sessionId ? { sessionId: filters.sessionId } : {}),
    ...(filters?.since ? { since: filters.since.toISOString(), ...(filters.includeUndated ? { includeUndated: true } : {}) } : {}),
    ...(grep ? { grep: `%${escapeLikePattern(grep)}%` } : {}),
    includeExpired: filters?.includeExpired === true,
  };
}
export const readFactsEmbeddingColumn: Member<'readFactsEmbeddingColumn'> = async brain =>
  storeCall({ member: 'readFactsEmbeddingColumn' }, () => brain.readFactsEmbeddingColumn());

export const listPoolUnbackedKeys: Member<'listPoolUnbackedKeys'> = async (brain, scope, keys, limit) => {
  const member = 'listPoolUnbackedKeys';
  const pool = poolArgs(member, scope, undefined);
  return storeCall({ member }, () => brain.listPoolUnbackedKeys({ pool, keys: [...keys], limit }));
};

export const listPoolEntityPairs: Member<'listPoolEntityPairs'> = async (brain, scope, filters) => {
  const member = 'listPoolEntityPairs';
  const pool = poolArgs(member, scope, filters);
  return storeCall({ member }, () => brain.listPoolEntityPairs({ pool }));
};
