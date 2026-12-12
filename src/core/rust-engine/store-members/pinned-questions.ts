/**
 * The pinned-question members (BrainEngine insertPinnedQuestion, readPinnedQuestion, listPinnedQuestions; SQL in
 * engine-sql/pinned-questions.ts), served from the store's pin records (rust/crates/gbrain-store/src/jobs/pinned_questions.rs,
 * rust/docs/store/pinned-questions.md). The pin's state changes, refresh lease and answer publish stay raw SQL, so they
 * refuse on a Rust brain.
 */
import type { PinnedQuestionFilter, PinnedQuestionInsert, PinnedQuestionRow } from '../../engine-sql/pinned-questions.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

/** The instants of a pin row: PGLite and Postgres return them as `Date`, the store as text. */
const PIN_DATES = ['last_refresh_at', 'last_attempt_at', 'watermark_at', 'lease_expires_at', 'created_at', 'archived_at'] as const;
const dated = (row: PinnedQuestionRow): PinnedQuestionRow => withDates(row, PIN_DATES);

export const insertPinnedQuestion: StoreMember<[row: PinnedQuestionInsert], PinnedQuestionRow | null> = async (brain, row) => {
  const inserted = await storeCall({ member: 'insertPinnedQuestion' }, () => brain.insertPinnedQuestion({
    sourceId: row.sourceId, slug: row.slug, question: row.question, scopeSlugPrefix: row.scopeSlugPrefix, scopeEntity: row.scopeEntity,
    state: row.state, inactiveReason: row.inactiveReason, publishMode: row.publishMode, createdBy: row.createdBy,
  })) as PinnedQuestionRow | null;
  return inserted && dated(inserted);
};

export const readPinnedQuestion: StoreMember<[sourceId: string, slug: string], PinnedQuestionRow | null> = async (brain, sourceId, slug) => {
  const row = await storeCall({ member: 'readPinnedQuestion' }, () => brain.readPinnedQuestion(sourceId, slug)) as PinnedQuestionRow | null;
  return row && dated(row);
};

export const listPinnedQuestions: StoreMember<[filter: PinnedQuestionFilter], PinnedQuestionRow[]> = async (brain, filter) =>
  (await storeCall({ member: 'listPinnedQuestions' }, () => brain.listPinnedQuestions({
    ...(filter.sourceIds ? { sourceIds: [...filter.sourceIds] } : {}), ...(filter.states ? { states: [...filter.states] } : {}),
    includeArchived: filter.includeArchived === true,
  })) as PinnedQuestionRow[]).map(dated);
