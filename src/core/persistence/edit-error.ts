/** The structured refusal every edit_page guard throws (page-edit.ts, citation-budget.ts): one code, one message, one
 * suggestion, the partial-page-edits docs, and an optional bounded detail. */
import { OperationError } from '../ops/contract.ts';

export const EDIT_PAGE_DOCS = 'docs/protocol/MEMORY_VERBS_v1.md#partial-page-edits-edit_page';

export function editError(code: string, message: string, suggestion: string, detail?: string): OperationError {
  const error = new OperationError(code, message, suggestion, EDIT_PAGE_DOCS);
  if (detail !== undefined) error.detail = detail;
  return error;
}
