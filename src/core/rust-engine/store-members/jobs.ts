/**
 * The cycle-lock members the import path takes (BrainEngine acquireCycleLock, refreshCycleLock, releaseCycleLock) and the page
 * embedding lease (take, renew, releasePageEmbeddingLease), served from the store's `gbrain_cycle_locks` rows, and job admission
 * (BrainEngine admitJob) from its `minion_jobs` rows (rust/docs/store/jobs.md).
 * Timestamps cross the binding as ISO strings and come back as `Date`s, as PGLite returns them.
 */
import type { BrainEngine } from '../../engine.ts';
import type { AdmitJobPolicy, AdmitJobResult, AdmitJobSpec, JobRow } from '../../engine-sql/jobs.ts';
import { QueueQuotaExceededError } from '../../minions/admission.ts';
import type { RustEngine } from '../../rust-engine.ts';
import { withDates } from '../store-codec.ts';
import type { StoreBrain } from '../store.ts';
import { isAbortedTransaction, storeErrorCode } from '../store-errors.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type AcquireOpts = Parameters<BrainEngine['acquireCycleLock']>[1];

type HolderOpts = { holderPid: number; acquisitionToken: string };

export const acquireCycleLock: StoreMember<[lockId: string, opts: AcquireOpts], { id: string; fence: string } | null> = (brain, lockId, opts) =>
  storeCall({ member: 'acquireCycleLock' }, () => brain.acquireCycleLock(lockId, opts));

/** A signal is ignored, as PGLite ignores it. */
export const refreshCycleLock: StoreMember<[lockId: string, opts: HolderOpts & { ttlMinutes: number }, queryOpts?: { signal?: AbortSignal }], boolean> =
  (brain, lockId, opts) => storeCall({ member: 'refreshCycleLock' }, () => brain.refreshCycleLock(lockId, opts));

export const releaseCycleLock: StoreMember<[lockId: string, opts: HolderOpts], boolean> = (brain, lockId, opts) =>
  storeCall({ member: 'releaseCycleLock' }, () => brain.releaseCycleLock(lockId, opts));

type LeaseTake = Parameters<BrainEngine['takePageEmbeddingLease']>[1];
type LeaseRenew = Parameters<BrainEngine['renewPageEmbeddingLease']>[1];
type LeaseRelease = Parameters<BrainEngine['releasePageEmbeddingLease']>[1];

/**
 * The page embedding lease (page-embedding-lease.ts): an `embed-page:<page id>` row the store fences on its token alone,
 * taking over an expired row with no steal grace. Inside a transaction the clone hands the transaction's store, so a
 * renew there is one statement of that transaction, on its clock, dropped on rollback.
 */
export const takePageEmbeddingLease: StoreMember<[leaseId: string, opts: LeaseTake], boolean> = (brain, leaseId, opts) =>
  storeCall({ member: 'takePageEmbeddingLease' }, () => brain.takePageEmbeddingLease(leaseId, opts));

export const renewPageEmbeddingLease: StoreMember<[leaseId: string, opts: LeaseRenew], boolean> = (brain, leaseId, opts) =>
  storeCall({ member: 'renewPageEmbeddingLease' }, () => brain.renewPageEmbeddingLease(leaseId, opts));

/** Void, as on PGLite and Postgres: the store's unit answer (null) is not passed on. */
export const releasePageEmbeddingLease: StoreMember<[leaseId: string, opts: LeaseRelease], void> = async (brain, leaseId, opts) => {
  await storeCall({ member: 'releasePageEmbeddingLease' }, () => brain.releasePageEmbeddingLease(leaseId, opts));
};

export const countOauthAccessTokens: StoreMember<[from: number, to: number | null], number> = async (brain, from, to) =>
  Number(await storeCall({ member: 'countOauthAccessTokens' }, () => brain.countOauthAccessTokens(from, to)));

/** The `timestamptz` columns of `minion_jobs`. */
const JOB_DATES = ['lock_until', 'delay_until', 'timeout_at', 'private_queue_lease_until', 'created_at', 'started_at', 'finished_at', 'updated_at'] as const;

const jobRow = (row: JobRow | null | undefined): JobRow | null => (row ? withDates(row, JOB_DATES) : null);

/**
 * A coalesced row is the one PGLite read with `submission_authority IS NULL AS legacy_authority_is_null`; the store
 * refuses an insert without an authority (the protocol trigger), so the column is whether the row's authority is null.
 */
const keyedRow = (row: JobRow): JobRow => ({ ...jobRow(row)!, legacy_authority_is_null: row.submission_authority == null });

/** A transaction handle for a `decide` callback that must not reach the database: any use refuses. */
function noDatabase(member: string): BrainEngine {
  return new Proxy({}, { get: () => refuseMember(member, 'the coalesce policy read the database') }) as BrainEngine;
}

/** Store rejections of admitJob that PGLite raises as other errors. */
function admitError(error: unknown, spec: AdmitJobSpec): unknown {
  const code = storeErrorCode(error);
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'admission_refused') {
    // `queue_quota_exceeded:<name>:<waiting>:<max>`; the name may hold ':', so read the counts from the end.
    const parts = message.split(':');
    if (parts[0] === 'queue_quota_exceeded' && parts.length >= 4) {
      const max = Number(parts.pop()), waiting = Number(parts.pop());
      return new QueueQuotaExceededError(parts.slice(1).join(':') || spec.insert.name, waiting, max);
    }
  }
  // The parent refusals (not found, remote parent, finished parent, depth, max_children) are plain errors on PGLite. A
  // transaction left rollback-only rejects with its own `invalid_state`, which passes through.
  if (code === 'invalid_state' && !isAbortedTransaction(error)) return new Error(message);
  return error;
}

type StoreAdmit = { outcome: 'inserted' | 'coalesced' | 'conflict' | 'capacity'; row: JobRow; audit: AdmitJobResult['audit'] };

/** One store admission (`capacityCheck`: stop where the capacity check runs and answer `capacity`, writing nothing). */
function storeAdmit(brain: StoreBrain, spec: AdmitJobSpec & { capacityCheck?: boolean }): Promise<StoreAdmit> {
  return storeCall({ member: 'admitJob' }, async () => {
    try {
      return await brain.admitJob(spec);
    } catch (error) {
      throw admitError(error, spec);
    }
  });
}

/** The result of a store admission that answered: an insert, a coalesce, or a conflict the policy refuses. */
async function settled(out: StoreAdmit, policy: AdmitJobPolicy): Promise<AdmitJobResult> {
  if (out.outcome === 'inserted') return { row: jobRow(out.row)!, coalesced: false, audit: null };
  const row = keyedRow(out.row);
  if (out.outcome === 'coalesced') return { row, coalesced: true, audit: out.audit ?? null };
  await policy.decide(noDatabase('admitJob'), row);
  return refuseMember('admitJob', 'a coalesce the store and the policy decide differently');
}

/**
 * The store runs the whole admission in one write and decides coalesce or release itself (same authority: coalesce a
 * live row, release a dead or cancelled one). A row held under another authority comes back as `conflict`, and the
 * caller's `decide` then throws the refusal PGLite throws.
 *
 * A delegated client's admission (a `lock` or a `checkCapacity` policy) runs in one engine transaction, in the SQL
 * order: the lock, then a store probe that answers a coalesce or stops where the capacity check runs, then the
 * policy's capacity check on the transaction, then the store admission. The policy's reads see the transaction's state,
 * and the store admits one write transaction at a time, so the check and the insert are one admission.
 */
export const admitJob = async function admitJob(this: RustEngine, brain: StoreBrain, spec: AdmitJobSpec, policy: AdmitJobPolicy): Promise<AdmitJobResult> {
  if (!policy.lock && !policy.checkCapacity) return settled(await storeAdmit(brain, spec), policy);
  return this.transaction(async (tx) => {
    const txBrain = (await (tx as unknown as RustEngine).storeFor('admitJob')).brain;
    const limit = policy.lock ? await policy.lock(tx) : null;
    if (policy.checkCapacity) {
      const probe = await storeAdmit(txBrain, { ...spec, capacityCheck: true });
      if (probe.outcome !== 'capacity') return settled(probe, policy);
      await policy.checkCapacity(tx, limit);
    }
    return settled(await storeAdmit(txBrain, spec), policy);
  });
};
