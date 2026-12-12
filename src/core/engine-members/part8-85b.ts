/** The part 8.5 edge-contradictions members: the dream phase's reads and writes of `link_edge_proposals` and the `gbrain edge-proposals` command's own (engine-sql/contradictions-cycle.ts). */
import type * as C from '../engine-sql/contradictions-cycle.ts';

export interface Part885bMembers {
  /** Marks an edge proposal the user dated as rejected. Writes link_edge_proposals. */
  markEdgeProposalDated(id: number): Promise<void>;
  /** Deletes a proposal while it is a judge error (`gbrain edge-proposals retry <id>`); the deleted id. Writes link_edge_proposals. */
  deleteEdgeProposalError(id: number): Promise<Array<{ id: number }>>;
  /** Deletes the judge errors held after their attempts (`retry --all-held`); the deleted ids. Writes link_edge_proposals. */
  deleteHeldEdgeProposalErrors(): Promise<Array<{ id: number }>>;
  /** Whether a dream transition ends this relationship on `closeDate`. Reads link_transitions. */
  edgeClosureLanded(fromPageId: number, endingToPageId: number | null, linkType: string, closeDate: string | null): Promise<boolean>;
  /** The applied proposals in id order (`undo --all-applied`). Reads link_edge_proposals. */
  listAppliedEdgeProposalIds(): Promise<Array<{ id: number }>>;
  /** The live state relationships of subjects with two or more targets of one type, newest groups first. Reads link_relationships, pages. */
  listEdgeContradictionCandidates(query: C.EdgeCandidateQuery): Promise<C.EdgeCandidateRow[]>;
  /** The proposals `gbrain edge-proposals` lists, newest first, at most `limit` (1 to 1000). Reads link_edge_proposals, pages. */
  listEdgeProposalCliRows(filter: C.EdgeProposalCliFilter, limit: number): Promise<C.EdgeProposalCliRow[]>;
  /** The proposals of one subject and link type whose evidence hash is among these, with whether each was touched in the last 24 hours. Reads link_edge_proposals. */
  listKnownEdgeProposals(fromPageId: number, linkType: string, evidenceHashes: string[]): Promise<C.KnownEdgeProposalRow[]>;
  /** Up to three distinct non-empty contexts of one link, in byte order. Reads links. */
  listLinkContexts(fromPageId: number, toPageId: number, linkType: string): Promise<string[]>;
  /** Marks an applied proposal undone. Writes link_edge_proposals. */
  markEdgeProposalUndone(id: number): Promise<void>;
  /** Marks a proposal stale. Writes link_edge_proposals. */
  markEdgeProposalStale(id: number): Promise<void>;
  /** Applied proposals whose closure transition is gone become reverted_by_user; returns how many. Writes link_edge_proposals. */
  markRevertedEdgeProposals(): Promise<number>;
  /** One edge proposal with its subject and ending slugs, null when none. Reads link_edge_proposals, pages. */
  readEdgeProposal(id: number): Promise<C.EdgeProposalRow | null>;
  /** The evidence hashes the two relationships of a proposal carry now, null when either is gone. Reads link_edge_proposals, link_relationships. */
  readEdgeProposalEvidence(id: number): Promise<{ a: string; b: string } | null>;
  /** The evidence hash a proposal was judged on, null when none. Reads link_edge_proposals. */
  readEdgeProposalHash(id: number): Promise<{ evidence_hash: string } | null>;
  /** The source of an edge proposal, null when none. Reads link_edge_proposals. */
  readEdgeProposalSourceId(id: number): Promise<string | null>;
  /** The prompt version of the most recent persisted contradiction run, null when none ran. Reads eval_contradictions_runs. */
  readLastContradictionsPromptVersion(): Promise<string | null>;
  /** Records an edge proposal; an existing row of the same evidence is replaced only while it is an error row. Returns the row id, null when the existing row stood. Writes link_edge_proposals. */
  recordEdgeProposal(proposal: C.EdgeProposalInput): Promise<number | null>;
  /** Rejects a proposal that is still open; true when it was. Writes link_edge_proposals. */
  rejectOpenEdgeProposal(id: number): Promise<boolean>;
  /** Sets a proposal's status. Writes link_edge_proposals. */
  setEdgeProposalStatus(id: number, status: string): Promise<void>;
}
