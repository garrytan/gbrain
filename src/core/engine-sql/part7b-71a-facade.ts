/**
 * Part 7b (7.1 conversation facts): the SQL members installed on both SQL engines (engine-sql/part7b-facades.ts).
 * Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import * as sql from './part7b-71a.ts';
import type { ClearedRelinkedFactsOpts, ConversationRelinkPagesQuery, FactRelinkAttempt, PurgeTombstoneClaims } from '../engine-members/part7b-71a.ts';

export class Part7b71aSqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  /** Postgres only (postgres-engine.ts): the claim-clock-bounded read; PGLite has none. */
  declare private readonly preparationRead?: <U>(run: (exec: SqlExecutor) => Promise<U>) => Promise<U>;
  protected get _part7bSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  /** A preparer's read: on Postgres it ends at the claim clock's deadline as master's raw statement did (TYPED_PREPARATION_READS); PGLite has no other session to wait on. */
  protected _part7bPrepared<T>(fn: (exec: SqlExecutor) => Promise<T>): Promise<T> {
    return this.preparationRead ? this.preparationRead(fn) : fn(this._part7bSql);
  }
  protected _part7bRun<T>(fn: (exec: SqlExecutor) => Promise<T>): Promise<T> { return fn(this._part7bSql); }
  countActiveConversationFacts(sourceId: string, slug: string) { return this._part7bRun(exec => sql.countActiveConversationFacts(exec, sourceId, slug)); }
  countConversationFactsOutsideWindows(sourceId: string, slug: string, keys: readonly string[]) { return this._part7bRun(exec => sql.countConversationFactsOutsideWindows(exec, sourceId, slug, keys)); }
  countConversationPagesToExtract(sourceId: string, pageTypes: string[], force: boolean, excludeCron?: boolean, allowJobs?: readonly string[]) { return this._part7bRun(exec => sql.countConversationPagesToExtract(exec, sourceId, pageTypes, force, excludeCron, allowJobs)); }
  countConversationWindowFacts(sourceId: string, slug: string, key: string) { return this._part7bRun(exec => sql.countConversationWindowFacts(exec, sourceId, slug, key)); }
  countEmbeddedFactsAmong(sourceId: string, ids: number[]) { return this._part7bRun(exec => sql.countEmbeddedFactsAmong(exec, sourceId, ids)); }
  countPageConversationFacts(sourceId: string, slug: string) { return this._part7bRun(exec => sql.countPageConversationFacts(exec, sourceId, slug)); }
  findOntologyTwin(sourceId: string, slug: string, factId: number) { return this._part7bPrepared(exec => sql.findOntologyTwin(exec, sourceId, slug, factId)); }
  findSameClaimFenceRow(sourceId: string, slug: string, fact: string, source: string | null) { return this._part7bPrepared(exec => sql.findSameClaimFenceRow(exec, sourceId, slug, fact, source)); }
  findSpentConversationRequest(principalKind: string, principalId: string, requestId: string, digest: string) { return this._part7bRun(exec => sql.findSpentConversationRequest(exec, principalKind, principalId, requestId, digest)); }
  listClearedRelinkedFacts(sourceId: string, slug: string, opts: ClearedRelinkedFactsOpts) { return this._part7bRun(exec => sql.listClearedRelinkedFacts(exec, sourceId, slug, opts)); }
  listConversationBatchRequests(principalKind: string, principalId: string, sourceId: string, anchorSlug: string) { return this._part7bRun(exec => sql.listConversationBatchRequests(exec, principalKind, principalId, sourceId, anchorSlug)); }
  listConversationRelinkPages(sourceId: string, q: ConversationRelinkPagesQuery) { return this._part7bRun(exec => sql.listConversationRelinkPages(exec, sourceId, q)); }
  listEntityHintPages(sourceId: string, slugs: string[]) { return this._part7bRun(exec => sql.listEntityHintPages(exec, sourceId, slugs)); }
  listHeldFactSlots(sourceId: string, slug: string) { return this._part7bRun(exec => sql.listHeldFactSlots(exec, sourceId, slug)); }
  listMergedEntityAliases(sourceId: string, slugs: string[]) { return this._part7bRun(exec => sql.listMergedEntityAliases(exec, sourceId, slugs)); }
  listPurgeTombstoneMatches(sourceId: string, slug: string, claims: PurgeTombstoneClaims) { return this._part7bRun(exec => sql.listPurgeTombstoneMatches(exec, sourceId, slug, claims)); }
  listUnbackedConversationRows(sourceId: string, slugs: string[]) { return this._part7bRun(exec => sql.listUnbackedConversationRows(exec, sourceId, slugs)); }
  listUnlinkedConversationRows(sourceId: string, slugs: string[]) { return this._part7bRun(exec => sql.listUnlinkedConversationRows(exec, sourceId, slugs)); }
  readConversationSlotValueHash(sourceId: string, entitySlug: string, dimension: string, validFrom: Date | string) { return this._part7bRun(exec => sql.readConversationSlotValueHash(exec, sourceId, entitySlug, dimension, validFrom)); }
  readPrincipalCounters(key: string) { return this._part7bRun(exec => sql.readPrincipalCounters(exec, key)); }
  readRelinkSource(sourceId: string) { return this._part7bRun(exec => sql.readRelinkSource(exec, sourceId)); }
  readStoredConversationEntry(id: string, generation: string) { return this._part7bRun(exec => sql.readStoredConversationEntry(exec, id, generation)); }
  readNewestConversationFactId(sourceId: string, slug: string) { return this._part7bRun(exec => sql.readNewestConversationFactId(exec, sourceId, slug)); }
  readReextractOutcomeRow(sourceId: string, slug: string) { return this._part7bRun(exec => sql.readReextractOutcomeRow(exec, sourceId, slug)); }
  readFactContext(sourceId: string, id: number) { return this._part7bRun(exec => sql.readFactContext(exec, sourceId, id)); }
  factRelinkAttemptsTableExists() { return this._part7bRun(exec => sql.factRelinkAttemptsTableExists(exec)); }
  upsertFactRelinkAttempt(sourceId: string, attempt: FactRelinkAttempt, opts?: { keepModelAndRun?: boolean }) { return this._part7bRun(exec => sql.upsertFactRelinkAttempt(exec, sourceId, attempt, opts)); }
  listFactRelinkOutcomes(sourceId: string, factIds: number[], outcomes: string[]) { return this._part7bRun(exec => sql.listFactRelinkOutcomes(exec, sourceId, factIds, outcomes)); }
  deleteFactRelinkMemos(sourceId: string, tier: string, targetSlug: string) { return this._part7bRun(exec => sql.deleteFactRelinkMemos(exec, sourceId, tier, targetSlug)); }
}
