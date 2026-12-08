import { GRADUATION_INVENTORY } from '../../persistence/graduation-inventory.ts';
import { RECEIPT_ABSENT_SLUG_STORES, STORE_ABSENT_PROBE_TABLES } from './purge-absent-stores.ts';
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
export const readDerivationPurgeState: Member<'readDerivationPurgeState'> = (brain, requestId) =>
  storeCall({ member: 'readDerivationPurgeState' }, () => brain.readDerivationPurgeState({ requestId })) as ReturnType<Member<'readDerivationPurgeState'>>;

export const recordDerivationPurgeRow: Member<'recordDerivationPurgeRow'> = async (brain, row) => {
  await storeCall({ member: 'recordDerivationPurgeRow' }, () => brain.recordDerivationPurgeRow({
    requestId: row.requestId, sourceId: row.sourceId, needles: [...row.needles], patterns: [...row.patterns], pageIds: [...row.pageIds] }));
};

const ABSENT_REBUILDABLE_CACHES: ReadonlySet<string> = new Set(['page_view_digests']);

let relations: ReadonlySet<string> | null = null;

function keptRelations(): ReadonlySet<string> {
  relations ??= new Set(GRADUATION_INVENTORY.entries.map(e => e.relation)
    .filter(r => !STORE_ABSENT_PROBE_TABLES.has(r) && !RECEIPT_ABSENT_SLUG_STORES.has(r) && !ABSENT_REBUILDABLE_CACHES.has(r)));
  return relations;
}

function foldRelationName(table: string): string | null {
  const bare = table.startsWith('public.') ? table.slice('public.'.length) : table;
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(bare) ? bare.toLowerCase() : null;
}

export const relationExists: Member<'relationExists'> = async (_brain, table) => {
  const name = foldRelationName(table);
  return name !== null && keptRelations().has(name);
};

export const continueDerivationSweep: Member<'continueDerivationSweep'> = (brain, sourceId, opts, limits) =>
  storeCall({ member: 'continueDerivationSweep' }, () => brain.continueDerivationSweep({
    sourceId, first: opts.first ?? null, retry: opts.retry ?? null, inline: opts.inline === true,
    batchRows: limits.batchRows, totalMs: limits.totalMs, inlineMs: limits.inlineMs })) as ReturnType<Member<'continueDerivationSweep'>>;
