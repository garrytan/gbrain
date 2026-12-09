import { describe, expect, test } from 'bun:test';
import { OWNER_IPC_CONFIRMING_READS, OWNER_IPC_CONFIRMING_NOTES, OWNER_IPC_WHOLE_OP_CONFIRMING_READS, membersWaitingFor } from '../src/core/rust-engine/owner-ipc/confirming-reads.ts';
import { ownerMemberOnlyReads, confirmingReadAdvice, ownerCallCancelled, ownerCallTimeout, ownerGone, OWNER_IPC_REMOTE_READS } from '../src/core/rust-engine/owner-ipc/routes.ts';

const reads = [
  "readJobInsight",
  "readJobStats",
  "readPrivateQueueState",
  "countDeadDreamSubmissionRows",
  "readJobSpendTree",
  "readGlobalMaintenanceDeaths",
  "readWaitingScopeState",
  "getJob",
  "readLiveJobIds",
  "readNotifierLease",
  "holdsNotifierLease",
  "listNotifierHostSourceRows",
  "readNotifierSources",
  "readDueWantedMarkers",
  "readSourceSyncShape",
  "listSourceWantedMarkers",
  "readJobPrincipal",
  "readJobSourceState",
  "countOpenJobsByOwner",
  "readSourceLastCommit",
  "listJobs",
  "listSubagentMessages",
  "listSubagentToolExecutions",
  "readWantedMarkers",
  "readWriteRequestsByRequestId"
] as const;
const rows = {
  "admitJob": "inspect: listJobs for the original queue and name, with every page inspected",
  "claimNextJob": "inspect: listJobs for the original queue and name, with every page inspected",
  "reclaimStalledJobs": "inspect: listJobs across the original sweep or prune predicate, with every relevant page inspected; do not assume a single affected job",
  "killWallClockJobs": "inspect: listJobs across the original sweep or prune predicate, with every relevant page inspected; do not assume a single affected job",
  "failJob": "inspect: getJob for each original job id and known parent or descendant",
  "failSubagentToolExecution": "inspect: listSubagentToolExecutions for the original job with replay order; match the stable id or original position",
  "killTimedOutJobs": "inspect: listJobs across the original sweep or prune predicate, with every relevant page inspected; do not assume a single affected job",
  "completeJob": "inspect: getJob for each original job id and known parent or descendant",
  "cancelJobs": "inspect: getJob for each original job id and known parent or descendant",
  "pruneJobs": "inspect: listJobs across the original sweep or prune predicate, with every relevant page inspected; do not assume a single affected job",
  "completeSubagentToolExecution": "inspect: listSubagentToolExecutions for the original job with replay order; match the stable id or original position",
  "insertSubagentMessage": "inspect: listSubagentMessages for the original job; match the message index",
  "startSubagentToolExecution": "inspect: listSubagentToolExecutions for the original job with replay order; match the stable id or original position",
  "claimNotifierLease": "inspect: readNotifierLease for the original host",
  "releaseNotifierLease": "inspect: readNotifierLease for the original host",
  "writeNotifierState": "inspect: readNotifierSources with only the original source id",
  "writeNotifierCoverage": "inspect: readNotifierSources with only the original source id",
  "upsertWantedMarker": "inspect: readWantedMarkers with one original source id at a time; match intent, generation, head and job id",
  "pruneSatisfiedWantedMarkers": "inspect: readWantedMarkers with one original source id at a time; match intent, generation, head and job id",
  "clearWantedMarker": "inspect: readWantedMarkers with one original source id at a time; match intent, generation, head and job id",
  "settleFreshnessMarker": "inspect: readWantedMarkers with one original source id at a time; match intent, generation, head and job id",
  "recordNotifierSyncerHost": "inspect: readNotifierSources with only the original source id",
  "attachWantedMarkerJob": "inspect: readWantedMarkers with one original source id at a time; match intent, generation, head and job id",
  "lockOAuthClient": "nothing: the lock is released when the call ends, so running it again repeats no write",
  "ageOutSessionState": "unknown: this maintenance call sweeps sessions across every source and client; no existing single-session read proves its result. Do not infer failure from a missing session or retry solely to recover the lost result.",
  "capSessionStatePerClient": "unknown: this maintenance call sweeps sessions across every source and client; no existing single-session read proves its result. Do not infer failure from a missing session or retry solely to recover the lost result."
} as const;
const notes: Record<string, string> = {
  "admitJob": "The inserted or claimed id can be unknown after a lost reply; list filters do not include an idempotency key or lock token, rows may later move or be pruned. A batch sweep has no per-call affected-id receipt.",
  "claimNextJob": "The inserted or claimed id can be unknown after a lost reply; list filters do not include an idempotency key or lock token, rows may later move or be pruned. A batch sweep has no per-call affected-id receipt.",
  "reclaimStalledJobs": "The inserted or claimed id can be unknown after a lost reply; list filters do not include an idempotency key or lock token, rows may later move or be pruned. A batch sweep has no per-call affected-id receipt.",
  "killWallClockJobs": "The inserted or claimed id can be unknown after a lost reply; list filters do not include an idempotency key or lock token, rows may later move or be pruned. A batch sweep has no per-call affected-id receipt.",
  "failJob": "A missing row can mean never existed, removal on completion or failure, or a later prune. Cancellation also changes descendants and completion/failure can change parents. Current state does not identify this exact call.",
  "failSubagentToolExecution": "An aggregate cannot identify the target. A stable-id target argument alone does not contain a job id; use the original handler job context, else the existing reader cannot locate it. A later settle can overwrite the same row.",
  "killTimedOutJobs": "The inserted or claimed id can be unknown after a lost reply; list filters do not include an idempotency key or lock token, rows may later move or be pruned. A batch sweep has no per-call affected-id receipt.",
  "completeJob": "A missing row can mean never existed, removal on completion or failure, or a later prune. Cancellation also changes descendants and completion/failure can change parents. Current state does not identify this exact call.",
  "cancelJobs": "A missing row can mean never existed, removal on completion or failure, or a later prune. Cancellation also changes descendants and completion/failure can change parents. Current state does not identify this exact call.",
  "pruneJobs": "The inserted or claimed id can be unknown after a lost reply; list filters do not include an idempotency key or lock token, rows may later move or be pruned. A batch sweep has no per-call affected-id receipt.",
  "completeSubagentToolExecution": "An aggregate cannot identify the target. A stable-id target argument alone does not contain a job id; use the original handler job context, else the existing reader cannot locate it. A later settle can overwrite the same row.",
  "insertSubagentMessage": "The insert ignores an existing job/message-index conflict, so a present row may predate this call. Reuse the same job and message index only; no proof of historical commit is claimed.",
  "startSubagentToolExecution": "An aggregate cannot identify the target. A stable-id target argument alone does not contain a job id; use the original handler job context, else the existing reader cannot locate it. A later settle can overwrite the same row.",
  "claimNotifierLease": "Compare owner and fence and liveness; a lease may expire or be taken over after this call. A timeout read must wait for the earlier claim/release. Do not blindly claim again.",
  "releaseNotifierLease": "Compare owner and fence and liveness; a lease may expire or be taken over after this call. A timeout read must wait for the earlier claim/release. Do not blindly claim again.",
  "writeNotifierState": "Compare supplied state or coverage or syncer host. Subsequent transitions, source recreation, and generated clocks can obscure the call; the returned shape omits some stored timestamp/incarnation fields.",
  "writeNotifierCoverage": "Compare supplied state or coverage or syncer host. Subsequent transitions, source recreation, and generated clocks can obscure the call; the returned shape omits some stored timestamp/incarnation fields.",
  "upsertWantedMarker": "A single source has at most the three intent classes, avoiding the global 1000-row cap. Upsert increments generation (not repeat-safe); deletes/attachment are generation guarded but later writers can replace the marker. Absence/current equality is not a durable per-call receipt.",
  "pruneSatisfiedWantedMarkers": "A single source has at most the three intent classes, avoiding the global 1000-row cap. Upsert increments generation (not repeat-safe); deletes/attachment are generation guarded but later writers can replace the marker. Absence/current equality is not a durable per-call receipt.",
  "clearWantedMarker": "A single source has at most the three intent classes, avoiding the global 1000-row cap. Upsert increments generation (not repeat-safe); deletes/attachment are generation guarded but later writers can replace the marker. Absence/current equality is not a durable per-call receipt.",
  "settleFreshnessMarker": "A single source has at most the three intent classes, avoiding the global 1000-row cap. Upsert increments generation (not repeat-safe); deletes/attachment are generation guarded but later writers can replace the marker. Absence/current equality is not a durable per-call receipt.",
  "recordNotifierSyncerHost": "Compare supplied state or coverage or syncer host. Subsequent transitions, source recreation, and generated clocks can obscure the call; the returned shape omits some stored timestamp/incarnation fields.",
  "attachWantedMarkerJob": "A single source has at most the three intent classes, avoiding the global 1000-row cap. Upsert increments generation (not repeat-safe); deletes/attachment are generation guarded but later writers can replace the marker. Absence/current equality is not a durable per-call receipt.",
  "lockOAuthClient": "SQL takes a row lock, Rust adapter is intentionally a no-op; preserve existing dormant owner-write/nothing classification, do not change local READ_MEMBERS. This does not make delegated transaction callbacks serializable.",
  "ageOutSessionState": "No source, client or session key is in the call. A cursor for one chosen session cannot confirm a global age or per-client LRU sweep. Do not promote readSessionCursor. A future policy may permit repeated best-effort GC, but that is not exact confirmation and needs a deliberate contract decision.",
  "capSessionStatePerClient": "No source, client or session key is in the call. A cursor for one chosen session cannot confirm a global age or per-client LRU sweep. Do not promote readSessionCursor. A future policy may permit repeated best-effort GC, but that is not exact confirmation and needs a deliberate contract decision."
};
const wholeOperation = "runOperation and getPage, readPageSnapshot, getTags, listFactsByEntity, readWriteRequestsByRequestId, readWriteRequest and readWriteRequestById for the original request; only a rerun with the same request id replays its durable receipt";

describe('jobs owner recovery uses bounded inspection, not an exact-call receipt', () => {
  test('all selected readers are local read-only and remain outside remote permission', () => {
    for (const member of reads) {
      expect({ member, onlyReads: ownerMemberOnlyReads(member), remote: OWNER_IPC_REMOTE_READS.has(member) }).toEqual({ member, onlyReads: true, remote: false });
      for (const error of [ownerCallCancelled(member, true), ownerCallTimeout(member, 100, 'sent'), ownerGone(member, 42, true)]) {
        expect(error.retryable).toBe(true);
      }
    }
  });
  test('each selected write names exactly its bounded wait members and limitations', () => {
    for (const [member, entry] of Object.entries(rows)) {
      expect(OWNER_IPC_CONFIRMING_READS[member]).toBe(entry);
      const expected = entry.startsWith('nothing:') ? [] : entry.match(/\b[a-z]+[A-Z]\w*\b/g) ?? [member];
      expect([...membersWaitingFor(member)]).toEqual([...new Set(expected)]);
      if (notes[member]) expect(OWNER_IPC_CONFIRMING_NOTES[member]).toBe(notes[member]);
      for (const error of [ownerCallCancelled(member, true), ownerCallTimeout(member, 100, 'sent'), ownerGone(member, 42, true)]) {
        expect(error).toMatchObject({ code: 'owner_unavailable', reason: 'outcome_unknown', retryable: false });
      }
    }
  });
  test('inspection never recommends replay based on current absence', () => {
    for (const [member, entry] of Object.entries(rows)) {
      if (!entry.startsWith('inspect:') && !entry.startsWith('unknown:')) continue;
      const advice = confirmingReadAdvice(member);
      expect(advice).not.toContain('rerun it only if it did not');
      expect(advice).toContain('Do not retry');
      expect(advice).toContain(notes[member]!);
      if (entry.startsWith('inspect:')) expect(advice).toContain('current state');
      else expect(advice).toContain('cannot establish');
    }
  });
  test('whole-operation receipt readers and the same-request retry wait for the original write', () => {
    expect(OWNER_IPC_WHOLE_OP_CONFIRMING_READS.runOperation).toBe(wholeOperation);
    expect([...membersWaitingFor('runOperation')]).toEqual(['runOperation', 'getPage', 'readPageSnapshot', 'getTags', 'listFactsByEntity', 'readWriteRequestsByRequestId', 'readWriteRequest', 'readWriteRequestById']);
  });
});
