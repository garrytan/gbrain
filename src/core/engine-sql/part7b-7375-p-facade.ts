/** Part 7b (7.3 purge reads): the SQL facade of group p, merged into Part7b7375SqlMembers (part7b-7375-facade.ts). */
import { Part7b7375Base } from './part7b-7375-base.ts';
import * as factsPurge from './facts-purge.ts';
import * as repairApplies from './repair-applies.ts';
import * as purge from './part7b-7375-p.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import type { SqlExecutor } from './executor.ts';
import { deadlineRead } from './deadline-read.ts';
import type { FileTombstoneQuery } from '../engine-members/part7b-7375-p.ts';

/** The raw read master's `executeRaw` calls ran on, still guarded for abort refusal (a wrapper keeps the generic `<R>` that a plain `.bind` erases). */
const rawOf = (exec: SqlExecutor): EngineRawRead => (<R = Record<string, unknown>>(sql: string, params?: unknown[]) => exec.executeRaw<R>(sql, params)) as EngineRawRead;

export class Part7b7375PurgeSqlMembers extends Part7b7375Base {
  listWithdrawalSlugs(sourceId: string, visibility: string, factHash: string, subject: string) { return factsPurge.listWithdrawalSlugs(rawOf(this._part7bSql), sourceId, visibility, factHash, subject); }
  countPurgedPageFacts(sourceIds: string[], cap: number) { return deadlineRead(this, () => this._part7bSql, exec => purge.countPurgedPageFacts(rawOf(exec), sourceIds, cap)); }
  listPurgedPageFactCandidates(sourceIds: string[], ids: number[] | null) { return purge.listPurgedPageFactCandidates(rawOf(this._part7bSql), sourceIds, ids); }
  listVersionsByChangeReason(sourceId: string, reasons: readonly string[]) { return purge.listVersionsByChangeReason(rawOf(this._part7bSql), sourceId, reasons); }
  readPurgeReplaySchema(stores: readonly string[]) { return purge.readPurgeReplaySchema(rawOf(this._part7bSql), stores); }
  listActivePositionedFactIds(factIds: readonly number[]) { return repairApplies.listActivePositionedFactIds(rawOf(this._part7bSql), factIds); }
  listExpiredArchivedSources() { return purge.listExpiredArchivedSources(rawOf(this._part7bSql)); }
  listUnverifiedArchivedSourceIds() { return purge.listUnverifiedArchivedSourceIds(rawOf(this._part7bSql)); }
  listSourceOAuthClients(sourceId: string) { return purge.listSourceOAuthClients(rawOf(this._part7bSql), sourceId); }
  readSourceDeleteImpact(sourceId: string) { return purge.readSourceDeleteImpact(rawOf(this._part7bSql), sourceId); }
  listFileTombstones(sourceId: string, q: FileTombstoneQuery) { return deadlineRead(this, () => this._part7bSql, exec => purge.listFileTombstones(rawOf(exec), sourceId, q)); }
}
