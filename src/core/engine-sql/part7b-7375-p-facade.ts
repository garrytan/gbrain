/** Part 7b (7.3 purge reads): the SQL facade of group p, merged into Part7b7375SqlMembers (part7b-7375-facade.ts). */
import { Part7b7375Base } from './part7b-7375-base.ts';
import * as factsPurge from './facts-purge.ts';
import * as repairApplies from './repair-applies.ts';
import * as purge from './part7b-7375-p.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { readDeadline, readDeadlineSignal } from '../read-deadline.ts';
import type { FileTombstoneQuery } from '../engine-members/part7b-7375-p.ts';

/** The raw read master's `executeRaw` calls ran on, still guarded for abort refusal (a wrapper keeps the generic `<R>` that a plain `.bind` erases). */
const rawOf = (exec: SqlExecutor): EngineRawRead => (<R = Record<string, unknown>>(sql: string, params?: unknown[]) => exec.executeRaw<R>(sql, params)) as EngineRawRead;

export class Part7b7375PurgeSqlMembers extends Part7b7375Base {
  /** Postgres only (postgres-engine.ts): the deadline-bounded read; PGLite has none. */
  declare private readonly preparationRead?: <U>(fn: (exec: SqlExecutor) => Promise<U>) => Promise<U>;
  /** True on a page transaction's engine view (engine-key.ts), whose reads stay on the transaction. */
  declare private readonly _pageTransaction?: unknown;
  /** On Postgres under a read deadline (the doctor's statement deadline), the read runs through `preparationRead`, so the server ends it at the deadline as master's bounded executeRaw did. */
  private _part7bDeadlineRead<T>(read: (raw: EngineRawRead) => Promise<T>): Promise<T> {
    return this.preparationRead && !this._pageTransaction && (readDeadline() !== undefined || readDeadlineSignal())
      ? this.preparationRead(exec => read(rawOf(refuseAborted(exec)))) : read(rawOf(this._part7bSql));
  }
  listWithdrawalSlugs(sourceId: string, visibility: string, factHash: string, subject: string) { return factsPurge.listWithdrawalSlugs(rawOf(this._part7bSql), sourceId, visibility, factHash, subject); }
  countPurgedPageFacts(sourceIds: string[], cap: number) { return this._part7bDeadlineRead(raw => purge.countPurgedPageFacts(raw, sourceIds, cap)); }
  listPurgedPageFactCandidates(sourceIds: string[], ids: number[] | null) { return purge.listPurgedPageFactCandidates(rawOf(this._part7bSql), sourceIds, ids); }
  listVersionsByChangeReason(sourceId: string, reasons: readonly string[]) { return purge.listVersionsByChangeReason(rawOf(this._part7bSql), sourceId, reasons); }
  readPurgeReplaySchema(stores: readonly string[]) { return purge.readPurgeReplaySchema(rawOf(this._part7bSql), stores); }
  listActivePositionedFactIds(factIds: readonly number[]) { return repairApplies.listActivePositionedFactIds(rawOf(this._part7bSql), factIds); }
  listExpiredArchivedSources() { return purge.listExpiredArchivedSources(rawOf(this._part7bSql)); }
  listUnverifiedArchivedSourceIds() { return purge.listUnverifiedArchivedSourceIds(rawOf(this._part7bSql)); }
  listSourceOAuthClients(sourceId: string) { return purge.listSourceOAuthClients(rawOf(this._part7bSql), sourceId); }
  readSourceDeleteImpact(sourceId: string) { return purge.readSourceDeleteImpact(rawOf(this._part7bSql), sourceId); }
  listFileTombstones(sourceId: string, q: FileTombstoneQuery) { return purge.listFileTombstones(rawOf(this._part7bSql), sourceId, q); }
}
