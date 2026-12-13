/** A leaf of no imports, so statement-deadline.ts can name the members without pulling the facades. */
/**
 * The part 7b reads a doctor check reaches (`conversation_label_facts`, `agent_session_facts`, `captured_facts_active`,
 * `unwithdrawn_facts`, `lost_caller_writes`, `uncommitted_sync_deletions`, `git_held_files`, `fence_integrity`, `extract_health`,
 * `fact_take_vectors`, `fact_bulk_dates`, `strict_facts_outside_git`, `generations`); each replaced a statement the doctor bounded through its deadline-bound
 * executeRaw, and runs through `deadlineExecutorRead` (engine-sql/deadline-read.ts) so the server ends it at the deadline.
 */
export const PART7B_DOCTOR_FACT_MEMBERS: readonly string[] = [
  'countLabelFacts', 'listSessionFactsForClassification', 'listSessionFactTwins', 'listCapturedFactsForClassification', 'readPageInlineBody',
  'listRecordedFenceItemKeys', 'hasBodylessPageVersion', 'listFenceVersionBodies',
  'listLostCallerWrites', 'countCompactedCallerRefusals', 'listCommittedSlugSpans', 'listCommittedDigestSpans', 'listRequestStatesByIds',
  'listFileTombstones', 'readLastFinishedJobAt',
  'listFactsReconcileBacklog', 'listOversizedStaleFacts', 'countUnfencedFactGroups', 'listUnfencedFactRows',
  'findBulkFactDays', 'listHeldHomeRows', 'listOrphanedFenceRows', 'listFenceRowClaims', 'listHeldFenceFactRows', 'listOrphanedFenceHoldRows', 'readFenceHoldFiles',
  'listFenceHoldRows', 'listPageTruths', 'readFactsEmbeddingColumn',
];
