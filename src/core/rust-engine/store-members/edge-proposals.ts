/**
 * The edge-contradictions dream phase and its proposal ledger (src/core/engine-sql/contradictions-cycle.ts), served
 * from the Rust store (rust/crates/gbrain-store/src/edge_proposals.rs): listEdgeContradictionCandidates,
 * listKnownEdgeProposals, recordEdgeProposal, readEdgeProposal, edgeClosureLanded, readEdgeProposalEvidence,
 * readEdgeProposalHash, markEdgeProposalStale, setEdgeProposalStatus, rejectOpenEdgeProposal, markEdgeProposalUndone and
 * markRevertedEdgeProposals; and the six members of `gbrain edge-proposals` (listEdgeProposalCliRows,
 * deleteHeldEdgeProposalErrors, listAppliedEdgeProposalIds, deleteEdgeProposalError, readEdgeProposalSourceId and
 * markEdgeProposalDated, edge_proposals/cli.rs). See rust/docs/store/edge_proposals.md.
 */
import type { BrainEngine } from '../../engine.ts';


import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;


























/** `listEdgeProposalCliRows`: the store answers `created_at` as ISO text; PGLite returns a `Date`. */
