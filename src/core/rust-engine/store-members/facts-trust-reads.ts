/**
 * Group 5 facts members that read the stamped trust columns, served from the facts store
 * (rust/crates/gbrain-store/src/facts/trust_reads.rs): `listRestatedPrivateCopies`
 * (src/core/engine-sql/facts-trust.ts). `listFactProvenance` reads the stored `source` of facts by id through the
 * store's `listFactRowsByIds` (rust/crates/gbrain-store/src/facts/remember_reads.rs).
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
import { checkPgIntegerList } from './pg-integer.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listRestatedPrivateCopies: Member<'listRestatedPrivateCopies'> = (brain, opts) =>
  storeCall({ member: 'listRestatedPrivateCopies', sourceId: opts.sourceId },
    () => brain.listRestatedPrivateCopies({ sourceId: opts.sourceId, claim: opts.claim, entity: opts.entity, writer: opts.writer }));

/**
 * `listFactProvenance` (engine-sql/facts-trust.ts): `SELECT id, source FROM facts WHERE source_id = $1 AND id =
 * ANY($2::bigint[])`, each fact of the source once, whatever the ids repeat or miss. An empty id list reads nothing.
 */
export const listFactProvenance: Member<'listFactProvenance'> = async (brain, sourceId, ids) => {
  checkPgIntegerList('int8', ids); // `facts.id` is a bigint: the whole error the cast gives, past 2^53 too
  if (ids.length === 0) return [];
  const rows: Array<Record<string, unknown>> = await storeCall({ member: 'listFactProvenance', sourceId },
    () => brain.listFactRowsByIds({ sourceIds: [sourceId], ids: [...ids] }));
  return rows.map(row => ({ id: row.id as number, source: (row.source as string | null | undefined) ?? null }));
};
