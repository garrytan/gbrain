/** The dream cycle and contradiction members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const CYCLE_MEMBERS = {
  // part8-85b: the edge-contradictions phase and `gbrain edge-proposals` (engine-members/part8-85b.ts)
  listLinkContexts: 'links',
  deleteEdgeProposalError: 'contradictions',
  deleteHeldEdgeProposalErrors: 'contradictions',
  edgeClosureLanded: 'contradictions',
  listAppliedEdgeProposalIds: 'contradictions',
  listEdgeContradictionCandidates: 'contradictions',
  listEdgeProposalCliRows: 'contradictions',
  listKnownEdgeProposals: 'contradictions',
  markEdgeProposalDated: 'contradictions',
  markEdgeProposalStale: 'contradictions',
  markEdgeProposalUndone: 'contradictions',
  markRevertedEdgeProposals: 'contradictions',
  readEdgeProposal: 'contradictions',
  readEdgeProposalEvidence: 'contradictions',
  readEdgeProposalHash: 'contradictions',
  readEdgeProposalSourceId: 'contradictions',
  readLastContradictionsPromptVersion: 'contradictions',
  recordEdgeProposal: 'contradictions',
  rejectOpenEdgeProposal: 'contradictions',
  setEdgeProposalStatus: 'contradictions',
  listLiveChunksByIds: 'chunks',
  listLiveTakesByIds: 'takes',
  readDreamJobStatus: 'minion_queue',
  ensureDreamMapConfigRow: 'config',
  lockDreamMapConfigRow: 'config',
  writeDreamMapConfigRow: 'config',
  listDreamAtomPages: 'pages',
  listSynthesisPageBodies: 'pages',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
