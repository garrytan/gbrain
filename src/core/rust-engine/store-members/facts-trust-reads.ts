/**
 * Group 5 facts members that read the stamped trust columns, served from the facts store
 * (rust/crates/gbrain-store/src/facts/trust_reads.rs): `listSingleFactMetadata` (src/core/engine-sql/facts-purge.ts) and
 * `listRestatedPrivateCopies` (src/core/engine-sql/facts-trust.ts).
 *
 * `listSingleFactMetadata` serves the remote provenance floor (`remoteProvenanceFloorSql`) through `storeFloorPolicy`, as
 * `findActiveSingleFact` does (a caller whose labelled-only grant or owner read changes the floor refuses), and refuses an
 * id that PGLite cannot bind as `int[]` (a fraction or a width past int4). Its SQL has no `ORDER BY`; the store answers in
 * id order.
 * `listFactProvenance` reads stored fact sources by id through listFactRowsByIds.
 */
import type { BrainEngine } from '../../engine.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { storeFloorPolicy } from './private-provenance.ts';
import { checkPgIntegerList } from './pg-integer.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const INT4_MIN = -2_147_483_648;
const INT4_MAX = 2_147_483_647;

export const listSingleFactMetadata: Member<'listSingleFactMetadata'> = (brain, opts) => {
  if (opts.ids.some((id) => !Number.isInteger(id) || id < INT4_MIN || id > INT4_MAX)) {
    refuseMember('listSingleFactMetadata', 'an id that is not an int4');
  }
  const remoteFloor = opts.remoteFloor ? storeFloorPolicy('listSingleFactMetadata') : undefined;
  return storeCall({ member: 'listSingleFactMetadata' },
    () => brain.listSingleFactMetadata({ sourceId: opts.sourceId, ids: opts.ids, remoteFloor }));
};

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
