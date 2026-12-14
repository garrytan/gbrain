/**
 * The write journal's upkeep statements (BrainEngine persistenceUpkeepStore; SQL in engine-sql/persistence-upkeep.ts),
 * served from the store's request, effect and counter records: each statement is one
 * `persistenceUpkeep(op, args)` call (gbrain-store `persistence/upkeep.rs`), answering what the SQL it replaces answers.
 *
 * - `limitCompactionWaits` changes nothing: the lock and statement waits are Postgres settings, and the store runs one
 *   write transaction at a time, so no compaction waits behind another write.
 * - The locked receipt comes back as the SQL engines return `r.*`: its timestamps as Dates.
 * - The managed_persistence hold covers every statement but the re-arm pair (`lockRearmableEffects`, `rearmEffect`) and
 *   the preparation-attempt floor (`floorPreparationAttempts`). None of them is managed-mode state: an effect parked
 *   behind a withdrawal mirror is re-armed by the effect pass of a remember or put_pages write on any brain
 *   (persistence/effect-journal.ts `rearmWithheldTargets`), and any brain's consumer floors a preparation that outlived
 *   its ceiling so the next claim ends it preparation_stalled (persistence/consumer.ts `abandonedRootBlock`). The hold
 *   also skips the source-scan cursor (`nextScanSlug`), the recovery check (`effectRecovering`) and the skipped-target
 *   write (`recordSkippedTarget`): the effect pass (persistence/effects.ts `selectedEffectPage`, `recordSkippedTarget`)
 *   and its failure path (`recordFailure`) run them on journal-owned effect rows on any brain. The store has one
 *   connection, so `direct` changes nothing here.
 *
 * What each statement answers and why: rust/docs/store/persistence.md ("Upkeep").
 */
import type { RustEngine } from '../../rust-engine.ts';
import { heldStore } from './managed-hold.ts';
import type { PersistenceUpkeepStore } from '../../engine-sql/persistence-upkeep.ts';
import { requestRow, withDates } from '../store-codec.ts';
import type { StoreBrain } from '../store.ts';
import { storeCall } from './common.ts';

const MEMBER = 'persistenceUpkeepStore';

export const persistenceUpkeepStore = async function(this: RustEngine, brain: StoreBrain): Promise<PersistenceUpkeepStore> {
  const call = <T>(op: string, ...args: unknown[]) => storeCall({ member: MEMBER }, () => brain.persistenceUpkeep(op, args)) as Promise<T>;
  const store: PersistenceUpkeepStore = {
    limitCompactionWaits: async () => {},
    lockCompactionReceipt: async (id, completedBefore) => requestRow(await call('lockCompactionReceipt', id, completedBefore)) as never,
    hasUnfinishedEffect: (requestId) => call<boolean>('hasUnfinishedEffect', requestId),
    newestSyncReceiptId: (worktreeId) => call<string | null>('newestSyncReceiptId', worktreeId),
    requestEffectBytes: (requestId) => call<string>('requestEffectBytes', requestId),
    markReceiptCompacted: async (id, retained) => { await call('markReceiptCompacted', id, retained); },
    releaseTerminalBytes: async (keys, freed) => { await call('releaseTerminalBytes', [...keys], freed); },
    async lockRearmableEffects<R = Record<string, unknown>>(requestIds: readonly string[], code: string): Promise<R[]> {
      return (await call<Record<string, unknown>[]>('lockRearmableEffects', [...requestIds], code)).map(row =>
        withDates(row, ['updated_at', 'claim_expires_at', 'next_attempt_at']) as R);
    },
    rearmEffect: async (id, dataJson) => { await call('rearmEffect', id, dataJson); },
    renewHeldEffectClaim: (id, token) => call<boolean>('renewHeldEffectClaim', id, token),
    floorPreparationAttempts: async (id, limit) => { await call('floorPreparationAttempts', id, limit); },
    chargePreparationAttempt: async (id, token) => {
      const charged = await call<number | string | null>('chargePreparationAttempt', id, token);
      return charged === null ? null : Number(charged);
    },
    readHealthFacts: (roots) => call('readHealthFacts', [...roots]),
    nextScanSlug: (sourceId, afterSlug) => call<string | null>('nextScanSlug', sourceId, afterSlug),
    effectRecovering: (id) => call<boolean | null>('effectRecovering', id),
    recordSkippedTarget: async (id, token, targetJson, limit) => { await call('recordSkippedTarget', id, token, targetJson, limit); },
    listOwnedBoundSources: (hostId) => call<string[]>('listOwnedBoundSources', hostId),
  };
  return { ...heldStore(this, store), lockRearmableEffects: store.lockRearmableEffects, rearmEffect: store.rearmEffect,
    floorPreparationAttempts: store.floorPreparationAttempts, nextScanSlug: store.nextScanSlug,
    effectRecovering: store.effectRecovering, recordSkippedTarget: store.recordSkippedTarget };
};
