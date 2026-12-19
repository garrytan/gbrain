/**
 * Group 5 facts members that read the stamped trust columns, served from the facts store
 * (rust/crates/gbrain-store/src/facts/trust_reads.rs): `listRestatedPrivateCopies`
 * (src/core/engine-sql/facts-trust.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { withoutCallerAccess } from '../../search/private-visibility.ts';
import { storeCall, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storeFloorPolicy } from './private-provenance.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listRestatedPrivateCopies: Member<'listRestatedPrivateCopies'> = async (brain, opts) => {
  const policy = withoutCallerAccess(() => storeFloorPolicy('listRestatedPrivateCopies'));
  await refuseUnmodelledLineage(brain, 'listRestatedPrivateCopies', policy);
  return storeCall({ member: 'listRestatedPrivateCopies', sourceId: opts.sourceId },
    () => brain.listRestatedPrivateCopies({ sourceId: opts.sourceId, claim: opts.claim, entity: opts.entity, writer: opts.writer, policy }));
};
