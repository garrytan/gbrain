import type { BrainEngine } from '../../engine.ts';
import { withDates } from '../store-codec.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';
import { poolArgs } from './fact-pool.ts';
import { SCOPED_SLOT_BASES } from '../../facts/slots.ts';



type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

type Row = Record<string, unknown>;


const POOL_DATES = ['valid_from', 'valid_until', 'created_at'] as const;

const rows = <T>(list: Row[]): T[] => list.map(row => withDates(row, POOL_DATES)) as unknown as T[];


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
