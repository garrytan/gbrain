/** The part 8.6 members (engine-members/part8-86.ts): takes reads, the grade cache and the take proposal queue. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PART886_MEMBERS = {
  // The grade_takes verdict cache and `gbrain takes grades` (store A 0x05, takes/grades.rs).
  listLatestTakeGrades: 'takes',
  readTakeGrade: 'takes',
  insertTakeGrade: 'takes',
  deleteTakeGrade: 'takes',
  readLiveTakePage: 'takes',
  // `gbrain calibration --undo-wave`: a wave's verdicts, resolutions and nudges (take_nudge_log: store A 0x07, takes/nudges.rs).
  listWaveAppliedTakeIds: 'takes',
  revertWaveTakeResolutions: 'takes',
  unapplyWaveTakeGrades: 'takes',
  purgeTakeNudgesByWave: 'takes',
  insertTakeNudge: 'takes',
  listTakeNudges: 'takes',
  // take_proposals: the propose_takes cycle step and `gbrain takes propose` (store A 0x08/0x09, takes/proposals.rs), with the
  // op checkpoint document of its failure ledger and the accept's write requests under one request id.
  listPendingTakeProposals: 'takes',
  readTakeProposal: 'takes',
  claimTakeProposal: 'takes',
  readStrandedTakeProposalClaim: 'takes',
  releaseTakeProposalClaim: 'takes',
  setTakeProposalPromotedRow: 'takes',
  rejectTakeProposal: 'takes',
  supersedeStaleTakeProposals: 'takes',
  takeProposalCached: 'takes',
  listRejectedTakeProposalClaims: 'takes',
  insertTakeProposal: 'takes',
  listTakeProposalTombstones: 'takes',
  deleteTakeProposalTombstones: 'takes',
  listProposeTakesCandidatePages: 'takes',
  writeOpCheckpointDoc: 'takes',
  listWriteRequestsByRequestId: 'takes',
  countMcpResolvedTakes: 'takes',
  readTakePreimages: 'takes',
  listTakePreimages: 'takes',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
