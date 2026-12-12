/**
 * Part 8 (8.5): the edge-contradictions SQL members installed on both SQL engines (engine-sql/part8-facades.ts). Each
 * member runs the statement its caller ran on master, through the engine's executor, in the caller's transaction.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as contradictionsCycle from './contradictions-cycle.ts';

export class Part885bSqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part885bSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  private get _part885bRaw(): EngineRawRead { const exec = this._part885bSql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  deleteEdgeProposalError(id: number) { return contradictionsCycle.deleteEdgeProposalError(this._part885bRaw, id); }
  deleteHeldEdgeProposalErrors() { return contradictionsCycle.deleteHeldEdgeProposalErrors(this._part885bRaw); }
  edgeClosureLanded(fromPageId: number, endingToPageId: number | null, linkType: string, closeDate: string | null) { return contradictionsCycle.edgeClosureLanded(this._part885bRaw, fromPageId, endingToPageId, linkType, closeDate); }
  listAppliedEdgeProposalIds() { return contradictionsCycle.listAppliedEdgeProposalIds(this._part885bRaw); }
  listEdgeContradictionCandidates(query: contradictionsCycle.EdgeCandidateQuery) { return contradictionsCycle.listEdgeContradictionCandidates(this._part885bRaw, query); }
  listEdgeProposalCliRows(filter: contradictionsCycle.EdgeProposalCliFilter, limit: number) { return contradictionsCycle.listEdgeProposalCliRows(this._part885bRaw, filter, limit); }
  listKnownEdgeProposals(fromPageId: number, linkType: string, evidenceHashes: string[]) { return contradictionsCycle.listKnownEdgeProposals(this._part885bRaw, fromPageId, linkType, evidenceHashes); }
  listLinkContexts(fromPageId: number, toPageId: number, linkType: string) { return contradictionsCycle.listLinkContexts(this._part885bRaw, fromPageId, toPageId, linkType); }
  markEdgeProposalDated(id: number) { return contradictionsCycle.markEdgeProposalDated(this._part885bRaw, id); }
  markEdgeProposalStale(id: number) { return contradictionsCycle.markEdgeProposalStale(this._part885bRaw, id); }
  markEdgeProposalUndone(id: number) { return contradictionsCycle.markEdgeProposalUndone(this._part885bRaw, id); }
  markRevertedEdgeProposals() { return contradictionsCycle.markRevertedEdgeProposals(this._part885bRaw); }
  readEdgeProposal(id: number) { return contradictionsCycle.readEdgeProposal(this._part885bRaw, id); }
  readEdgeProposalEvidence(id: number) { return contradictionsCycle.readEdgeProposalEvidence(this._part885bRaw, id); }
  readEdgeProposalHash(id: number) { return contradictionsCycle.readEdgeProposalHash(this._part885bRaw, id); }
  readEdgeProposalSourceId(id: number) { return contradictionsCycle.readEdgeProposalSourceId(this._part885bRaw, id); }
  readLastContradictionsPromptVersion() { return contradictionsCycle.readLastContradictionsPromptVersion(this._part885bRaw); }
  recordEdgeProposal(proposal: contradictionsCycle.EdgeProposalInput) { return contradictionsCycle.recordEdgeProposal(this._part885bRaw, proposal); }
  rejectOpenEdgeProposal(id: number) { return contradictionsCycle.rejectOpenEdgeProposal(this._part885bRaw, id); }
  setEdgeProposalStatus(id: number, status: string) { return contradictionsCycle.setEdgeProposalStatus(this._part885bRaw, id, status); }
}
