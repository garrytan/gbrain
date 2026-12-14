/**
 * The Rust store adapters for the persistence journal a local `remember` reaches before it admits a request (the
 * journal's limit config rows and its counter rows), a `put_pages` batch reads (its child requests), the release of a claim that never began to publish, and the checks
 * and locks a publication takes before it writes. Each native store member is in gbrain-store; these adapters
 * expose them. listHostConsumerRows is the one adapter here with no native member (see its comment).
 *
 * Export only BrainEngine members from this file, each named after the member it serves: index.ts spreads the whole
 * module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { BrainEngine } from '../../engine.ts';
import type { AdmissionRate, CounterRow } from '../../engine-sql/persistence-journal.ts';
import type { WriteRequest } from '../../persistence/model.ts';
import { refuseNulText, requestRow, uuidText } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/**
 * The journal's limit config rows by key, then the largest page stored in segments as text (key null; value null
 * when there is none), as JOURNAL_LIMITS_SQL reads them. The store keeps no size index that can be invalid, so the
 * last value is never 'unindexed'.
 */
export const readJournalLimitRows: Member<'readJournalLimitRows'> = async (brain) =>
  await storeCall({ member: 'readJournalLimitRows' }, () => brain.readJournalLimitRows()) as Array<{ key: string | null; value: string | null }>;


/** The existing counter rows of `keys` in key byte order (`COLLATE "C"`), unlocked; a missing key has no row. */
export const readCounterRows: Member<'readCounterRows'> = async (brain, keys) =>
  await storeCall({ member: 'readCounterRows' }, () => brain.readCounterRows([...keys])) as CounterRow[];

/**
 * The brain's first request id and the latest 1,000 admissions of one principal or of the brain, as ADMISSION_RATE_SQL
 * reads them. With `{ sample: false }` the answer keeps only the first request id, like FIRST_REQUEST_SQL.
 */
export const readAdmissionRate: Member<'readAdmissionRate'> = async (brain, principal, opts) => {
  const rate = await storeCall({ member: 'readAdmissionRate' },
    () => brain.readAdmissionRate(principal?.kind ?? null, principal?.id ?? null)) as AdmissionRate;
  if (opts?.sample === false) return { first_request_id: rate.first_request_id, admissions: 0, age_seconds: null, gross: null, net: null };
  return rate;
};

/**
 * The principal's requests admitted under any of `requestIds`, in no order. An id is read in any spelling `::uuid`
 * accepts (no hyphens, braces, upper case); other text refuses with 22P02, as the statement's `$3::uuid[]` cast does.
 * A NUL byte in any parameter refuses first, with 22021, even with no ids.
 */
export const readWriteRequestsByRequestIds: Member<'readWriteRequestsByRequestIds'> = async (brain, principalKind, principalId, requestIds) => {
  refuseNulText(principalKind, principalId, ...requestIds);
  const ids = requestIds.map(uuidText);
  const rows = await storeCall({ member: 'readWriteRequestsByRequestIds' },
    () => brain.readWriteRequestsByRequestIds({ kind: principalKind, id: principalId }, ids)) as unknown[];
  return rows.map(row => requestRow<WriteRequest>(row)!);
};

/**
 * Returns a claim that never began to publish (RELEASE_CLAIM_SQL): request `id`, still running under `token` with no
 * recovery record, goes back to queued with no token or lease and `reason` as its blocked reason. `charge` counts one
 * preparation attempt and keeps the claim phase; without it the phase is cleared. Answers nothing, as the statement
 * does, whether or not a row changed. A NUL byte refuses first (22021), then an id and then a token that `::uuid`
 * rejects (22P02), in bind order, so a bad id refuses even with no token. `direct` changes nothing: the store runs one
 * write at a time.
 */
export const releaseUnpublishedClaim: Member<'releaseUnpublishedClaim'> = async (brain, release) => {
  refuseNulText(release.id, release.reason, ...(release.token === null ? [] : [release.token]));
  const id = uuidText(release.id);
  const token = release.token === null ? null : uuidText(release.token);
  await storeCall({ member: 'releaseUnpublishedClaim' },
    () => brain.releaseUnpublishedClaim({ id, token, reason: release.reason, charge: release.charge }));
};

/**
 * Whether worktree `worktreeId` holds a recovery on a request other than `excludeId` or on an effect, as the
 * publication's recheck reads it. A NUL byte refuses first (22021), then text `::uuid` rejects (22P02), the worktree
 * before the excluded id, in bind order.
 */
export const worktreeRecoveryBlocked: Member<'worktreeRecoveryBlocked'> = async (brain, worktreeId, excludeId) => {
  refuseNulText(worktreeId, excludeId);
  const worktree = uuidText(worktreeId);
  const exclude = uuidText(excludeId);
  return await storeCall({ member: 'worktreeRecoveryBlocked' },
    () => brain.publicationJournalRows({ kind: 'recovery_blocker', worktreeId: worktree, excludeId: exclude })) as boolean;
};

/** Takes no lock: the store runs one write transaction at a time. A NUL byte still refuses (22021), as the statement does. */
export const lockPublicationSource: Member<'lockPublicationSource'> = async (_brain, sourceId) => {
  refuseNulText(sourceId);
};

/**
 * Request `id`, or null. FOR UPDATE changes nothing: the store runs one write transaction at a time. A NUL byte
 * refuses first (22021), then text `::uuid` rejects (22P02).
 */
export const lockWriteRequestForPublication: Member<'lockWriteRequestForPublication'> = async (brain, id) => {
  refuseNulText(id);
  const key = uuidText(id);
  return requestRow<WriteRequest>(await storeCall({ member: 'lockWriteRequestForPublication' }, () => brain.readWriteRequestById(key)));
};

/**
 * Marks request `id` publication_started and returns the stamped row with its timestamps as Dates (requestRow), as
 * the SQL arms return it; null for an unknown id. A NUL byte refuses first (22021), then text `::uuid` rejects (22P02).
 */
export const startWriteRequestPublication: Member<'startWriteRequestPublication'> = async (brain, id) => {
  refuseNulText(id);
  const key = uuidText(id);
  return requestRow<WriteRequest>(await storeCall({ member: 'startWriteRequestPublication' },
    () => brain.publicationJournalWrite({ kind: 'publication_started', id: key })));
};

/**
 * `[]` with no store or native call: the Rust store never writes a `persistence_consumers` row. `renewConsumerRow`
 * writes nothing there (rust/crates/gbrain-store/src/persistence/housekeeping.rs:6) and the table stays empty
 * (rust/crates/gbrain-store/src/persistence/worktree_admission.rs:12), so no host has a consumer row to list.
 */
export const listHostConsumerRows: Member<'listHostConsumerRows'> = () => Promise.resolve([]);
