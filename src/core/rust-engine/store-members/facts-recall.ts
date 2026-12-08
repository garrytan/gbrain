/**
 * Group 5 facts members, recall's candidate-pool reads (src/core/engine-sql/facts-recall.ts), served from the facts store
 * (rust/crates/gbrain-store/src/facts/recall.rs). A member not exported here refuses with `engine_capability_missing`.
 *
 * Served: `readFactsEmbeddingColumn`, `listNearestFacts`, `listTypedClaimFactsAtPages`, `listSlotRows`, `listPoolUnbackedKeys`, `listCallOffCueFacts`,
 * `listPoolEntityPairs` and `listPooledFactRows` (recall's second read of its ranked ids, #10225), `readFactWrittenDates` (memory_recall's date column, a
 * plain read by fact id) and `readOwnMemberFactIds` (its `own_page` flag, judged under the caller's member-page policy). Each of the pool reads reads under
 * the pool's read policy, which `poolArgs` (fact-pool.ts) resolves as it does for
 * `listFactsForRelevance`: the store answers it exactly when the visibility and privacy policies are ones it serves;
 * anything else refuses. `listNearestFacts` also refuses a vector-typed
 * column (the store keeps `halfvec`); its `hnswIterativeScan` only changes the plan, so the store ignores it.
 * `listFactRowsByIds` is served by facts-remember.ts.
 */
import type { BrainEngine } from '../../engine.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { poolArgs } from './fact-pool.ts';
import { SCOPED_SLOT_BASES } from '../../facts/slots.ts';
import { FACT_DATES, withVector } from './fact-codec.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
type Row = Record<string, unknown>;

const POOL_DATES = ['valid_from', 'valid_until', 'created_at'] as const;
const rows = <T>(list: Row[]): T[] => list.map(row => withDates(row, POOL_DATES)) as unknown as T[];

export const readFactsEmbeddingColumn: Member<'readFactsEmbeddingColumn'> = async brain =>
  storeCall({ member: 'readFactsEmbeddingColumn' }, () => brain.readFactsEmbeddingColumn());

export const listNearestFacts: Member<'listNearestFacts'> = async (brain, q) => {
  const member = 'listNearestFacts';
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

export const listSlotRows: Member<'listSlotRows'> = async (brain, scope, slots, opts) => {
  const member = 'listSlotRows';
  const pool = poolArgs(member, scope, { includeExpired: true });
  const includeScoped = opts?.includeScoped === true && slots.some(s => SCOPED_SLOT_BASES.has(s.dimension));
  const found: Row[] = await storeCall({ member }, () => brain.listSlotRows({
    pool,
    slots: slots.map(s => ({ sourceId: s.source_id, entitySlug: s.entity_slug, dimension: s.dimension })),
    ...(includeScoped ? { scopedBases: [...SCOPED_SLOT_BASES] } : {}),
  }));
  return rows(found);
};

export const listPoolUnbackedKeys: Member<'listPoolUnbackedKeys'> = async (brain, scope, keys, limit) => {
  const member = 'listPoolUnbackedKeys';
  const pool = poolArgs(member, scope, undefined);
  return storeCall({ member }, () => brain.listPoolUnbackedKeys({ pool, keys: [...keys], limit }));
};

export const listCallOffCueFacts: Member<'listCallOffCueFacts'> = async (brain, scope, pairs) => {
  const member = 'listCallOffCueFacts';
  const pool = poolArgs(member, scope, undefined);
  const found: Row[] = await storeCall({ member }, () => brain.listCallOffCueFacts({
    pool,
    pairs: pairs.map(p => ({ sourceId: p.source_id, entitySlug: p.entity_slug })),
  }));
  return rows(found);
};

export const listPoolEntityPairs: Member<'listPoolEntityPairs'> = async (brain, scope, filters) => {
  const member = 'listPoolEntityPairs';
  const pool = poolArgs(member, scope, filters);
  return storeCall({ member }, () => brain.listPoolEntityPairs({ pool }));
};

/** Recall's second read (#10225): the whole rows of `ids` the pool still admits, from the store's facts (facts/recall.rs). */
export const listPooledFactRows: Member<'listPooledFactRows'> = async (brain, scope, filters, ids) => {
  const member = 'listPooledFactRows';
  if (!ids.every(Number.isSafeInteger)) refuseMember(member, 'a fact id that is not an integer');
  const pool = poolArgs(member, scope, filters);
  const found: Row[] = await storeCall({ member }, () => brain.listPooledFactRows({ pool, ids: [...ids] }));
  return found.map(row => withDates(withVector(row), FACT_DATES)) as never;
};
