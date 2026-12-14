import type { StoreBrain } from '../store.ts';
import {withDates} from '../store-codec.ts';
const FACT_DATES=['valid_from','valid_until','expired_at','consolidated_at','embedded_at','created_at'] as const;
const withVector=(row:Row):Row=>Array.isArray(row.embedding)?{...row,embedding:new Float32Array(row.embedding as number[])}:row;
import type {BrainEngine} from '../../engine.ts';
import type {FactPoolScope,FactPoolFilters} from '../../engine-sql/facts-trust.ts';
import {escapeLikePattern} from '../../cjk.ts';
import {SCOPED_SLOT_BASES} from '../../facts/slots.ts';
import {UNSLOTTED_TRANSITION_STEMS,unslottedTransitionBounds} from '../../engine-sql/facts-recall.ts';
import {privateProvenanceFilterUnderPolicy} from '../../search/private-visibility.ts';
import {factVisibilitySql} from '../../access/member-facts.ts';
import {refuseUnmodelledLineage,storePrivacyPolicy} from './private-provenance.ts';
import {refuseMember,storeCall,type StoreMember} from './common.ts';
type Member<K extends keyof BrainEngine>=BrainEngine[K] extends (...args:infer A)=>Promise<infer R>?StoreMember<A,R>:never;
type Row=Record<string,unknown>;
async function poolArgs(brain: StoreBrain, member: string, scope: FactPoolScope, filters: FactPoolFilters | undefined): Promise<Row> {
  // A world-only pool is served when the caller's fact visibility is the plain world rule. SQL widens it per row for
  // the caller's member page and private-facts grant; the store has no widening rule yet (trunk storeVisibility is not
  // ported), so a widened caller refuses by name instead of reading the narrower world rows.
  if (scope.worldOnly) {
    if (factVisibilitySql('facts', ['world']) !== "facts.visibility IN ('world')") {
      refuseMember(member, 'visibility widened by member pages or grants');
    }
  }
  const widen=undefined;
  const grep = filters?.grep?.trim();
  const excludePrivate = await storePrivacyPolicy(brain, member, scope.excludePrivate, () => privateProvenanceFilterUnderPolicy('facts'), { callerReaders: true });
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

export const listPoolUnbackedKeys: Member<'listPoolUnbackedKeys'> = async (brain, scope, keys, limit, filters, history) => {
  const member = 'listPoolUnbackedKeys';
  // A history read also counts keys held only by ended facts, under the withdrawal ledger policy the store has not ported.
  if (history === true && !filters?.includeExpired) refuseMember(member, 'the history read of ended facts under the withdrawal ledger policy not yet ported');
  const pool = await poolArgs(brain, member, scope, filters);
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  return storeCall({ member }, () => brain.listPoolUnbackedKeys({ pool, keys: [...keys], limit }));
};

export const listPoolEntityPairs: Member<'listPoolEntityPairs'> = async (brain, scope, filters) => {
  const member = 'listPoolEntityPairs';
  const pool = await poolArgs(brain, member, scope, filters);
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  return storeCall({ member }, () => brain.listPoolEntityPairs({ pool }));
};

export const listPooledFactRows: Member<'listPooledFactRows'> = async (brain, scope, filters, ids) => {
  const member = 'listPooledFactRows';
  if (!ids.every(Number.isSafeInteger)) refuseMember(member, 'a fact id that is not an integer');
  const pool = await poolArgs(brain, member, scope, filters);
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  const found: Row[] = await storeCall({ member }, () => brain.listPooledFactRows({ pool, ids: [...ids] }));
  return found.map(row => withDates(withVector(row), FACT_DATES)) as never;
};

const POOL_DATES=['valid_from','valid_until','created_at'] as const;
const rows=<T>(list:Row[]):T[]=>list.map(row=>withDates(row,POOL_DATES)) as unknown as T[];
export const listCallOffCueFacts: Member<'listCallOffCueFacts'> = async (brain, scope, pairs) => {
  const member = 'listCallOffCueFacts';
  const pool = await poolArgs(brain, member, scope, undefined);
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  const found: Row[] = await storeCall({ member }, () => brain.listCallOffCueFacts({
    pool,
    pairs: pairs.map(p => ({ sourceId: p.source_id, entitySlug: p.entity_slug })),
  }));
  return rows(found);
};

/** The slot reader's active conversation slot rows (BrainEngine listSlotRows), from the store's facts (facts/recall.rs). */
export const listSlotRows: Member<'listSlotRows'> = async (brain, scope, slots, opts) => {
  const member = 'listSlotRows';
  const pool = await poolArgs(brain, member, scope, { includeExpired: true });
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  const includeScoped = opts?.includeScoped === true && slots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
  const found: Row[] = await storeCall({ member }, () => brain.listSlotRows({
    pool,
    slots: slots.map(s => ({ sourceId: s.source_id, entitySlug: s.entity_slug, dimension: s.dimension })),
    ...(includeScoped ? { scopedBases: [...SCOPED_SLOT_BASES] } : {}),
  }));
  return rows(found);
};

/** The unslotted transition read that ends a slot (BrainEngine readUnslottedTransitionRows): the same scoped bounds and cue stems as the SQL engines. */
export const readUnslottedTransitionRows: Member<'readUnslottedTransitionRows'> = async (brain, q) => {
  const member = 'readUnslottedTransitionRows';
  const { entities, floor, limit } = unslottedTransitionBounds(q);
  if (!entities.length) return [];
  const pool = await poolArgs(brain, member, q.scope, { includeExpired: true });
  await refuseUnmodelledLineage(brain, member, pool.excludePrivate as never);
  const found: Row[] = await storeCall({ member }, () => brain.readUnslottedTransitionRows({
    pool,
    entities: entities.map(e => ({ sourceId: e.source_id, entitySlug: e.entity_slug })),
    minValidFrom: floor, limit, cues: [...UNSLOTTED_TRANSITION_STEMS],
  }));
  return found.map(row => withDates(row, ['valid_from'])) as never;
};
