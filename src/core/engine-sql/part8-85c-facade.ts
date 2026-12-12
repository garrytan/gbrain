/**
 * Part 8 (8.5): the pinned-question SQL members installed on both SQL engines (engine-sql/part8-facades.ts). Each member
 * runs the statement its caller ran on master, through the engine's executor, in the caller's transaction.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as questionReads from './question-reads.ts';
import * as pinnedQuestions from './pinned-questions.ts';

export class Part885cSqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part885cSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  private get _part885cRaw(): EngineRawRead { const exec = this._part885cSql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  hasNewQuestionFacts(sourceId: string, factId: number, entitySlug: string | null) { return questionReads.hasNewQuestionFacts(this._part885cRaw, sourceId, factId, entitySlug); }
  hasNewQuestionPages(sourceId: string, generation: number, prefix: string | null) { return questionReads.hasNewQuestionPages(this._part885cRaw, sourceId, generation, prefix); }
  insertPinnedQuestion(row: pinnedQuestions.PinnedQuestionInsert) { return pinnedQuestions.insertPinnedQuestion(this._part885cRaw, row); }
  listPinnedQuestions(filter: pinnedQuestions.PinnedQuestionFilter) { return pinnedQuestions.listPinnedQuestions(this._part885cRaw, filter); }
  listPublishedQuestionAnswers(sourceId: string) { return questionReads.listPublishedQuestionAnswers(this._part885cRaw, sourceId); }
  listQuestionCandidatePages(sourceId: string, slugs: readonly string[]) { return questionReads.listQuestionCandidatePages(this._part885cRaw, sourceId, slugs); }
  listQuestionEvidenceFacts(sourceId: string, entitySlugs: readonly string[]) { return questionReads.listQuestionEvidenceFacts(this._part885cRaw, sourceId, entitySlugs); }
  listQuestionEvidenceJoin(questionId: number, answerRevision: number) { return questionReads.listQuestionEvidenceJoin(this._part885cRaw, questionId, answerRevision); }
  listQuestionEvidenceTakes(pageIds: readonly number[]) { return questionReads.listQuestionEvidenceTakes(this._part885cRaw, pageIds); }
  listQuestionEvidenceTimeline(pageIds: readonly number[]) { return questionReads.listQuestionEvidenceTimeline(this._part885cRaw, pageIds); }
  lockQuestionEvidenceRows(kind: questionReads.QuestionEvidenceLockKind, ids: readonly number[]) { return questionReads.lockQuestionEvidenceRows(this._part885cRaw, kind, ids); }
  readPinnedQuestion(sourceId: string, slug: string) { return pinnedQuestions.readPinnedQuestion(this._part885cRaw, sourceId, slug); }
  readQuestionEvidenceClock(sourceId: string) { return questionReads.readQuestionEvidenceClock(this._part885cRaw, sourceId); }
  readQuestionPageRow(sourceId: string, slug: string) { return questionReads.readQuestionPageRow(this._part885cRaw, sourceId, slug); }
}
