/**
 * The typed reads of stamped trust tiers (src/core/engine-sql/trust-tier-reads.ts), served from the trust store
 * (rust/crates/gbrain-store/src/trust/tier_reads.rs): `listCorePageRows`, `listTrustScanRows` and
 * `countUnscannedTrustRows` over pages, facts, takes and timeline entries, `listVersionTrustTiers`, `listVersionReasonWriters` and
 * `listPageRefsByIds`, `listPageQuoteTiers`, `listPageTrustTiersByKey` and `lockLivePagesByKey`; the belief history reads `readBeliefHistoryRows`
 * and `listVisibleBeliefLifetimes` (trust/belief_history.rs); and the valid-time reads (trust/valid_time.rs) `listValidTimeIdentities` and `pickValidTimeEdition`, and
 * `listAmendmentsNotApplied` (link_queries/link_temporal.rs), `readPageVersionEdition` and
 * `readCursorEdition` (trust/valid_time.rs). `pageAwaitsRederive` reads the store's `needs_rederive` queue
 * (generations/needs_rederive.rs, written by `markNeedsRederive`). `beginSnapshotRead` sets no isolation level: a store transaction is one
 * snapshot already. Its `READ ONLY` is enforced: every later write in the transaction refuses as Postgres refuses it.
 *
 * Refused (`engine_capability_missing`); the members this file does not export refuse as every unserved member does:
 *  - `listCorePageRows` under `excludePrivate` for a caller whose page policy is neither the no-caller one nor the
 *    canonical one for its reader identity and private-readable sources (the remote floor: for no readers), such as
 *    a lineage read or a labelled-only, owner or audience caller;
 *  - `readBeliefHistoryRows` and `listVisibleBeliefLifetimes` for a caller whose remote read floor is not the page
 *    policy of no readers (a labelled-only caller);
 *  - `listValidTimeIdentities` under `excludePrivate`, and `pickValidTimeEdition` always, for a caller whose page or
 *    snapshot policy is neither the no-caller one, the canonical one for its reader identity and private-readable
 *    sources, nor a labelled-only caller's (an owner, audience or lineage caller; the pick reports every row's visibility);
 *  - `pickValidTimeEdition` on a date that is not `YYYY-MM-DD`, rather than guess at Postgres's text order, and over
 *    a history PGLite would have pruned (more large inline versions than it keeps, a segmented version, a long
 *    holding page): the store never prunes, so its answer would count editions PGLite no longer has and miss the gap
 *    it records (TODOS.md `rust-version-prune`). `reason`, `introduced_because` and `gap_at` read what
 *    `createVersion` stamped (a sync's Git reason and history gap); the raw-SQL reason writers are still refused
 *    (TODOS.md `rust-version-change-reason`);
 *  - `listAmendmentsNotApplied` under `excludePrivate` for a caller whose remote read floor is not the page policy of
 *    no readers (a labelled-only caller), and on dates that are not `YYYY-MM-DD`;
 *  - a limit, cursor or id that is not an integer, rather than guess at PGLite's bind error.
 */
import type { BrainEngine } from '../../engine.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { mapStoreError } from '../store-errors.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function requireInteger(member: string, name: string, value: number): void {
  if (!Number.isSafeInteger(value)) refuseMember(member, `a ${name} that is not an integer`);
}

/**
 * `listPendingCoreEditNotices`: the store keeps no core edit notices (their only writer, the core guard in
 * persistence/core-guard.ts, goes through `executeRaw`, which this engine refuses), so none is pending.
 */
export const listPendingCoreEditNotices: Member<'listPendingCoreEditNotices'> = async () => [];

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
  if (scope && scope.statements > 0) {
    throw Object.assign(new Error('SET TRANSACTION ISOLATION LEVEL must be called before any query'), { code: '25001' });
  }
  if (!scope || opts?.readOnly !== true) return;
  try {
    await scope.brain.setTransactionReadOnly();
  } catch (error) {
    throw mapStoreError(error, { member: 'beginSnapshotRead' });
  }
};
