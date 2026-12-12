/**
 * Part 8 (8.6): the SQL members installed on both SQL engines (engine-sql/part8-86-facades.ts). Each member runs the
 * statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import * as takeProposals from './take-proposals.ts';
import * as takesReads from './takes-reads.ts';

export class Part886SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part886Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  listLatestTakeGrades(filter: takesReads.TakeGradeFilter) { return takesReads.listLatestTakeGrades(this._part886Sql, filter); }
  readTakeGrade(key: takesReads.TakeGradeKey) { return takesReads.readTakeGrade(this._part886Sql, key); }
  insertTakeGrade(row: Parameters<typeof takesReads.insertTakeGrade>[1]) { return takesReads.insertTakeGrade(this._part886Sql, row); }
  deleteTakeGrade(key: takesReads.TakeGradeKey) { return takesReads.deleteTakeGrade(this._part886Sql, key); }
  readLiveTakePage(at: Parameters<typeof takesReads.readLiveTakePage>[1]) { return takesReads.readLiveTakePage(this._part886Sql, at); }
  listWaveAppliedTakeIds(waveVersion: string) { return takesReads.listWaveAppliedTakeIds(this._part886Sql, waveVersion); }
  revertWaveTakeResolutions(spec: Parameters<typeof takesReads.revertWaveTakeResolutions>[1]) { return takesReads.revertWaveTakeResolutions(this._part886Sql, spec); }
  unapplyWaveTakeGrades(spec: Parameters<typeof takesReads.unapplyWaveTakeGrades>[1]) { return takesReads.unapplyWaveTakeGrades(this._part886Sql, spec); }
  purgeTakeNudgesByWave(spec: Parameters<typeof takesReads.purgeTakeNudgesByWave>[1]) { return takesReads.purgeTakeNudgesByWave(this._part886Sql, spec); }
  insertTakeNudge(n: takesReads.TakeNudgeInput) { return takesReads.insertTakeNudge(this._part886Sql, n); }
  listTakeNudges(f: takesReads.TakeNudgeFilter) { return takesReads.listTakeNudges(this._part886Sql, f); }
  listPendingTakeProposals(opts: { sourceId?: string; limit: number }) { return takeProposals.listPendingTakeProposals(this._part886Sql, opts); }
  readTakeProposal(id: number, sourceId?: string) { return takeProposals.readTakeProposal(this._part886Sql, id, sourceId); }
  claimTakeProposal(id: number, actedBy: string) { return takeProposals.claimTakeProposal(this._part886Sql, id, actedBy); }
  readStrandedTakeProposalClaim(id: number) { return takeProposals.readStrandedTakeProposalClaim(this._part886Sql, id); }
  releaseTakeProposalClaim(id: number, claimedAt: string | null) { return takeProposals.releaseTakeProposalClaim(this._part886Sql, id, claimedAt); }
  setTakeProposalPromotedRow(id: number, rowNum: number) { return takeProposals.setTakeProposalPromotedRow(this._part886Sql, id, rowNum); }
  rejectTakeProposal(id: number, actedBy: string) { return takeProposals.rejectTakeProposal(this._part886Sql, id, actedBy); }
  supersedeStaleTakeProposals(spec: takeProposals.TakeProposalSupersedeSpec) { return takeProposals.supersedeStaleTakeProposals(this._part886Sql, spec); }
  takeProposalCached(key: takeProposals.TakeProposalPageKey) { return takeProposals.takeProposalCached(this._part886Sql, key); }
  listRejectedTakeProposalClaims(sourceId: string, pageSlug: string) { return takeProposals.listRejectedTakeProposalClaims(this._part886Sql, sourceId, pageSlug); }
  insertTakeProposal(p: takeProposals.TakeProposalInsert) { return takeProposals.insertTakeProposal(this._part886Sql, p); }
  listTakeProposalTombstones(sourceId: string, prefix: string) { return takeProposals.listTakeProposalTombstones(this._part886Sql, sourceId, prefix); }
  deleteTakeProposalTombstones(sourceId: string, prefix: string, slug?: string) { return takeProposals.deleteTakeProposalTombstones(this._part886Sql, sourceId, prefix, slug); }
  listProposeTakesCandidatePages(scope: takeProposals.ProposeTakesCandidateScope) { return takeProposals.listProposeTakesCandidatePages(this._part886Sql, scope); }
  writeOpCheckpointDoc(op: string, fingerprint: string, doc: unknown) { return takeProposals.writeOpCheckpointDoc(this._part886Sql, op, fingerprint, doc); }
  listWriteRequestsByRequestId(requestId: string) { return takeProposals.listWriteRequestsByRequestId(this._part886Sql, requestId); }
  countMcpResolvedTakes(spec: takesReads.McpResolvedSpec) { return takesReads.countMcpResolvedTakes(this._part886Sql, spec); }
  readTakePreimages(read: takesReads.TakePreimageRead) { return takesReads.readTakePreimages(this._part886Sql, read); }
  listTakePreimages(pageId: number, ids: readonly number[], incoming: Parameters<typeof takesReads.listTakePreimages>[3]) { return takesReads.listTakePreimages(this._part886Sql, pageId, ids, incoming); }
}
