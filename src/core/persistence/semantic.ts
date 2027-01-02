import type { WriteRequest } from './model.ts';
import { isUnpinnedSectionAdd } from './page-edit.ts';
import { largePageFailureDetail, readLargePageRefusalDetail } from './publication-failure.ts';
export const SEMANTIC_PAGE_OPERATIONS: ReadonlySet<string> = new Set([
  'add_tag', 'remove_tag', 'add_timeline_entry', 'add_link', 'remove_link', 'takes_add', 'takes_update', 'takes_supersede', 'takes_resolve', 'takes_remove', 'remember', 'forget', 'forget_fact',
]);
/**
 * Recompute only supported merges; caller-supplied stale replacements remain conflicts. #5385 [R13]: a merge submitted
 * without `expected_revision` meets the page as it is, so the missing-precondition code `revision_required` is as
 * recomputable as the mid-preparation `revision_conflict`; a stale supplied revision is neither. A large-page refusal
 * (`large_page_refusal`) is terminal because `force: true` does not satisfy the large-page guard.
 */
export function mayReprepare(row: WriteRequest, error: { code?: string; detail?: unknown }): boolean {
  // An append moved under by another write prepares again against the new tail; its own preconditions decide there.
  if (row.operation === 'append_page' || (row.operation === 'edit_page' && isUnpinnedSectionAdd(row.intent))) return error.code === 'revision_conflict';
  if (error.code === 'revision_required' && (readLargePageRefusalDetail(error.detail) || readLargePageRefusalDetail(row.error_detail)
    || (typeof error.detail === 'string' && largePageFailureDetail({ code: error.code, detail: error.detail })))) return false;
  return (error.code === 'revision_conflict' || error.code === 'revision_required') && row.intent?.expected_revision === undefined
    && (SEMANTIC_PAGE_OPERATIONS.has(row.operation) || row.intent?.force === true);
}
