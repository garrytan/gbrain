import type { BrainEngine } from '../../engine.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { mapStoreError } from '../store-errors.ts';
import { refuseMember } from './common.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';



type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;


function requireInteger(member: string, name: string, value: number): void {
  if (!Number.isSafeInteger(value)) refuseMember(member, `a ${name} that is not an integer`);
}


export const listVersionTrustTiers: Member<'listVersionTrustTiers'> = (brain, ids, opts) => {
  const member = 'listVersionTrustTiers';
  for (const id of ids) requireInteger(member, 'version id', id);
  return storeCall({ member }, () => brain.listVersionTrustTiers({ ids: [...ids], writeOrigin: opts?.writeOrigin === true }));
};


export const listVersionReasonWriters: Member<'listVersionReasonWriters'> = (brain, ids) => {
  const member = 'listVersionReasonWriters';
  for (const id of ids) requireInteger(member, 'version id', id);
  return storeCall({ member }, () => brain.listVersionReasonWriters({ ids: [...ids] }));
};


export const listPageQuoteTiers: Member<'listPageQuoteTiers'> = async (brain, spec) => {
  const member = 'listPageQuoteTiers';
  let args: { ids: number[] } | { slug: string; sourceIds: string[] };
  if ('ids' in spec) {
    if (spec.ids.length === 0) return [];
    for (const id of spec.ids) requireInteger(member, 'page id', id);
    args = { ids: [...spec.ids] };
  } else {
    if (spec.sourceIds.length === 0) return [];
    args = { slug: spec.slug, sourceIds: [...spec.sourceIds] };
  }
  const rows: Array<{ id: number; type: string | null; trust_tier: string | null }> =
    await storeCall({ member }, () => brain.listPageQuoteTiers(args));
  return rows.map(r => ({ id: Number(r.id), type: r.type ?? null, trust_tier: r.trust_tier ?? null }));
};


/** Whether a purge marked the page in `needs_rederive` (generations/needs_rederive.rs); false for a missing page. */
export const pageAwaitsRederive: Member<'pageAwaitsRederive'> = async (brain, pageId) => {
  requireInteger('pageAwaitsRederive', 'page id', pageId);
  return storeCall({ member: 'pageAwaitsRederive' }, () => brain.pageAwaitsRederive(pageId));
};


/**
 * `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ [READ ONLY]`. A store transaction holds the store's one writer
 * from its start, so its reads already see one state and there is no isolation level to set. `READ ONLY` makes the
 * store refuse every later write in the transaction with `read_only_transaction`, which `mapStoreError` turns into
 * Postgres's SQLSTATE 25006 refusal. Outside a transaction it does nothing, as `SET TRANSACTION` there only warns on
 * Postgres. Refuses on a transaction that has ended, as the other transaction members do.
 */
export const beginSnapshotRead = async function beginSnapshotRead(this: RustEngine, _brain: StoreBrain, opts?: { readOnly?: boolean }): Promise<void> {
  const scope = this._txScope;
  if (scope?.ended) throw mapStoreError({ code: 'store_closed' }, { member: 'beginSnapshotRead' });
  if (!scope || opts?.readOnly !== true) return;
  try {
    await scope.brain.setTransactionReadOnly();
  } catch (error) {
    throw mapStoreError(error, { member: 'beginSnapshotRead' });
  }
};
