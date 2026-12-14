import type { WriteRequest } from './model.ts';
export const SEMANTIC_PAGE_OPERATIONS: ReadonlySet<string> = new Set([
  'add_tag', 'remove_tag', 'add_timeline_entry', 'add_link', 'remove_link', 'takes_add', 'takes_update', 'takes_supersede', 'takes_resolve', 'takes_remove', 'remember', 'forget', 'forget_fact',
]);
export const FORCED_FACTS_CONFLICT = 'The stored facts differ from the facts fence in this forced put_page. Nothing was written. '
  + 'Read the page with get_page (include_content: true) and resubmit with expected_revision to edit facts, or omit the ## Facts fence to update prose while keeping the stored facts.';
/**
 * Recompute only supported merges; caller-supplied stale replacements remain conflicts. #5385 [R13]: a merge submitted
 * without `expected_revision` meets the page as it is, so the missing-precondition code `revision_required` is as
 * recomputable as the mid-preparation `revision_conflict`; a stale supplied revision is neither.
 */
export function mayReprepare(row: WriteRequest, error: { code?: string; message?: string }): boolean {
  if (row.operation === 'put_page' && error.code === 'revision_conflict' && error.message === FORCED_FACTS_CONFLICT) return false;
  // An append moved under by another write prepares again against the new tail; its own preconditions decide there.
  if (row.operation === 'append_page') return error.code === 'revision_conflict';
  return (error.code === 'revision_conflict' || error.code === 'revision_required') && row.intent?.expected_revision === undefined
    && (SEMANTIC_PAGE_OPERATIONS.has(row.operation) || row.intent?.force === true);
}
