/** Part 8 (8.6 takes reads and take proposals): the BrainEngine members this area adds. */
import type {
  ProposeTakesCandidateScope, ProposeTakesPageRow, TakeProposalClaim, TakeProposalSupersedeSpec, TakeProposalInsert, TakeProposalPageKey, TakeProposalRow,
  TakeProposalTombstone,
} from '../engine-sql/take-proposals.ts';
import type {
  McpResolvedSpec, TakeGrade, TakeGradeFilter, TakeGradeKey, TakeGradeRow, TakeNudgeFilter, TakeNudgeInput, TakeNudgeRow, TakePreimage,
  TakePreimageRead,
} from '../engine-sql/takes-reads.ts';
import type { WriteRequest } from '../persistence/model.ts';

export interface Part886Members {
  /** `gbrain takes grades`: each live take's newest grade_takes verdict, filtered, newest first (engine-sql/takes-reads.ts). */
  listLatestTakeGrades(filter: TakeGradeFilter): Promise<TakeGradeRow[]>;
  /** grade_takes: the cached verdict at `key`, or null (engine-sql/takes-reads.ts). */
  readTakeGrade(key: TakeGradeKey): Promise<TakeGrade | null>;
  /** grade_takes: cache a verdict; a row already at its key stays (engine-sql/takes-reads.ts). */
  insertTakeGrade(row: TakeGradeKey & TakeGrade & { gradedAt?: string; waveVersion?: string }): Promise<void>;
  /** grade_takes: drop the cached verdict at `key` (engine-sql/takes-reads.ts). */
  deleteTakeGrade(key: TakeGradeKey): Promise<void>;
  /** grade_takes' managed resolve: the live page whose take at `rowNum` still holds `claim`, or null (engine-sql/takes-reads.ts). */
  readLiveTakePage(at: { pageId: number; rowNum: number; claim: string }): Promise<{ slug: string; source_id: string } | null>;
  /** `gbrain calibration --undo-wave` (SQL in engine-sql/takes-reads.ts): the takes a wave's verdicts applied to. */
  listWaveAppliedTakeIds(waveVersion: string): Promise<number[]>;
  /** Clear the resolutions `resolvedBy` wrote on the takes; their count (a dry run counts only). */
  revertWaveTakeResolutions(spec: { takeIds: readonly number[]; resolvedBy: string; dryRun: boolean }): Promise<number>;
  /** Mark a wave's applied verdicts unapplied; their count (a dry run counts only). */
  unapplyWaveTakeGrades(spec: { waveVersion: string; dryRun: boolean }): Promise<number>;
  /** Delete a wave's take_nudge_log rows; their count (a dry run counts only). */
  purgeTakeNudgesByWave(spec: { waveVersion: string; dryRun: boolean }): Promise<number>;
  /** Log a fired nudge at a take or a take proposal; its id. */
  insertTakeNudge(n: TakeNudgeInput): Promise<number>;
  /** A source's take_nudge_log rows, oldest first, narrowed by take, proposal, pattern and wave: what insertTakeNudge's confirming read lists. */
  listTakeNudges(f: TakeNudgeFilter): Promise<TakeNudgeRow[]>;
  /** The take proposal queue (SQL in engine-sql/take-proposals.ts): pending proposals, newest first (limit clamped to 1..500). */
  listPendingTakeProposals(opts: { sourceId?: string; limit: number }): Promise<TakeProposalRow[]>;
  /** One proposal by id, whatever its status; with `sourceId`, another source's proposal reads as null. */
  readTakeProposal(id: number, sourceId?: string): Promise<TakeProposalRow | null>;
  /** Claim a pending proposal for an accept (status accepted, acted now); null when it is not pending. */
  claimTakeProposal(id: number, actedBy: string): Promise<TakeProposalClaim | null>;
  /** The claim of an accepted proposal whose take is not recorded yet, or null. */
  readStrandedTakeProposalClaim(id: number): Promise<TakeProposalClaim | null>;
  /** Put a claimed, unrecorded proposal back to pending while it is still the claim made at `claimedAt` (ISO, ms). */
  releaseTakeProposalClaim(id: number, claimedAt: string | null): Promise<void>;
  /** Record the take row an accepted proposal became. */
  setTakeProposalPromotedRow(id: number, rowNum: number): Promise<void>;
  /** Reject a pending proposal; false when it is not pending. */
  rejectTakeProposal(id: number, actedBy: string): Promise<boolean>;
  /** #11181: a page's pending proposals of an older body become superseded, and on a revert the earlier auto-supersessions of the current body return; how many were superseded. */
  supersedeStaleTakeProposals(spec: TakeProposalSupersedeSpec): Promise<number>;
  /** Whether any proposal (tombstones too) is stored under the propose_takes page key: the page is a cache hit. */
  takeProposalCached(key: TakeProposalPageKey): Promise<boolean>;
  /** The claims an operator rejected on a page, at any content. */
  listRejectedTakeProposalClaims(sourceId: string, pageSlug: string): Promise<string[]>;
  /** Store a proposal or tombstone unless that claim is stored under its page key; the new id, or null. */
  insertTakeProposal(p: TakeProposalInsert): Promise<number | null>;
  /** A source's failure tombstones (claims starting with `prefix`, never acted on), by page slug. */
  listTakeProposalTombstones(sourceId: string, prefix: string): Promise<TakeProposalTombstone[]>;
  /** Delete a source's failure tombstones, of one page or all; the pages released, sorted, each once. */
  deleteTakeProposalTombstones(sourceId: string, prefix: string, slug?: string): Promise<string[]>;
  /** The pages propose_takes reads, newest first (live, not receipts, atoms, generated or guest pages). */
  listProposeTakesCandidatePages(scope: ProposeTakesCandidateScope): Promise<ProposeTakesPageRow[]>;
  /** Store one JSON document as an op checkpoint row (`completed_keys = [doc]`). */
  writeOpCheckpointDoc(op: string, fingerprint: string, doc: unknown): Promise<void>;
  /** Every write request admitted under `requestId`, whichever principal admitted it. */
  listWriteRequestsByRequestId(requestId: string): Promise<WriteRequest[]>;
  /** Resolved takes stamped `mcp:` by the MCP server, in the caller's source and holder scope. */
  countMcpResolvedTakes(spec: McpResolvedSpec): Promise<number>;
  /** The takes generation adapter's before-states: the takes a write deletes (`gone`) or replaces at their row number, by row number. */
  readTakePreimages(read: TakePreimageRead): Promise<Array<{ preimage: TakePreimage; gone: boolean }>>;
  /** Before-states by row number of the page's takes `ids` (`gone`) and of those an incoming row would overwrite. */
  listTakePreimages(pageId: number, ids: readonly number[], incoming: ReadonlyArray<{ row_num: number; claim: string; kind: string; holder: string }>): Promise<Array<{ preimage: TakePreimage; gone: boolean }>>;
}
