import {withDates} from '../store-codec.ts';
const FACT_DATES=['valid_from','valid_until','expired_at','consolidated_at','embedded_at','created_at'] as const;
const withVector=(row:Row):Row=>Array.isArray(row.embedding)?{...row,embedding:new Float32Array(row.embedding as number[])}:row;
import type {BrainEngine} from '../../engine.ts';
import type {FactPoolScope,FactPoolFilters} from '../../engine-sql/facts-trust.ts';
import {escapeLikePattern} from '../../cjk.ts';
import {privateProvenanceFilterUnderPolicy} from '../../search/private-visibility.ts';
import {refuseUnmodelledLineage,storePrivacyPolicy} from './private-provenance.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
type Member<K extends keyof BrainEngine>=BrainEngine[K] extends (...args:infer A)=>Promise<infer R>?StoreMember<A,R>:never;
type Row=Record<string,unknown>;
function poolArgs(member: string, scope: FactPoolScope, filters: FactPoolFilters | undefined): Row {
  // A world-only pool is widened per row for the caller's member page and private-facts grant, as the fact lists are.
  if(scope.worldOnly)refuseMember(member,'world-only policy not yet ported in this slice');const widen=undefined;
  const grep = filters?.grep?.trim();
  const excludePrivate = storePrivacyPolicy(member, scope.excludePrivate, () => privateProvenanceFilterUnderPolicy('facts'), { callerReaders: true });
  return {
    sourceIds: [...new Set(Array.isArray(scope.sourceIds) ? scope.sourceIds : [scope.sourceId ?? 'default'])],
    worldOnly: scope.worldOnly,
    ...(widen ? { widen } : {}),
    // A caller with a reader identity and a private-readable grant is served (`callerReaders`).
    excludePrivate,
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
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  return storeCall({ member }, () => brain.listPoolUnbackedKeys({ pool, keys: [...keys], limit }));
};

export const listPoolEntityPairs: Member<'listPoolEntityPairs'> = async (brain, scope, filters) => {
  const member = 'listPoolEntityPairs';
  const pool = poolArgs(member, scope, filters);
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  return storeCall({ member }, () => brain.listPoolEntityPairs({ pool }));
};

export const listPooledFactRows: Member<'listPooledFactRows'> = async (brain, scope, filters, ids) => {
  const member = 'listPooledFactRows';
  if (!ids.every(Number.isSafeInteger)) refuseMember(member, 'a fact id that is not an integer');
  const pool = poolArgs(member, scope, filters);
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  const found: Row[] = await storeCall({ member }, () => brain.listPooledFactRows({ pool, ids: [...ids] }));
  return found.map(row => withDates(withVector(row), FACT_DATES)) as never;
};

const POOL_DATES=['valid_from','valid_until','created_at'] as const;
const rows=<T>(list:Row[]):T[]=>list.map(row=>withDates(row,POOL_DATES)) as unknown as T[];
export const listCallOffCueFacts: Member<'listCallOffCueFacts'> = async (brain, scope, pairs) => {
  const member = 'listCallOffCueFacts';
  const pool = poolArgs(member, scope, undefined);
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  const found: Row[] = await storeCall({ member }, () => brain.listCallOffCueFacts({
    pool,
    pairs: pairs.map(p => ({ sourceId: p.source_id, entitySlug: p.entity_slug })),
  }));
  return rows(found);
};

export const listNearestFacts: Member<'listNearestFacts'> = async (brain, q) => {
  const member = 'listNearestFacts';
  refuseMember(member, 'fact embedding writes, which the store does not expose through this engine boundary');
  if (q.vector.type !== 'halfvec') refuseMember(member, 'a vector-typed facts embedding column');
  const pool = poolArgs(member, q.scope, q.filters);
  const found: Row[] = await storeCall({ member }, () => brain.listNearestFacts({
    pool,
    vector: { literal: q.vector.literal, model: q.vector.model, dims: q.vector.dims },
    declared: q.declared,
    limit: q.limit,
  }));
  return rows(found);
};
