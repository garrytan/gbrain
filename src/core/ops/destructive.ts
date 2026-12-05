/**
 * Explicit destructive classification for every mutating operation (GST-4935,
 * refined in GST-5199).
 *
 * One central reviewable map (matching OP_AREAS in operation-load.ts and
 * OP_WRITE_INFERENCE in ops/write-inference.ts) rather than 100 scattered
 * flags. Stamped onto each operation by finalizeOperation (and serialized into
 * operation-manifest.generated.ts) so MCP toolAnnotations() emits an explicit
 * boolean `destructiveHint` for every mutating tool without loading handlers.
 *
 * Classification rule (MCP ToolAnnotations spec, aligned with GBrain's
 * git-backed, versioned, and history-preserving semantics):
 * - `true`: genuinely destructive, irreversible, removal, revocation, or
 *   policy-downgrade operations — deletes, purges, tombstone clears
 *   (`unpurge_page`), fact withdrawals/expirations, batch reject-deletes
 *   (`extraction_review`), removals/unlinks/unpins, cancellations/aborts,
 *   pausing/stopping active jobs or watches, leaving a brain, closing/muting
 *   loops, turning onboarding off, reverting/undoing prior state, changing
 *   security/writeback/storage/household-audience policies, clearing caches,
 *   embedding migrations, and schema pack mutations.
 * - `false`: routine additive, versioned, or reversible memory/knowledge
 *   writes, discovery/enrichment calls, and workflow/job dispatch — writing or
 *   editing versioned pages (`put_page`, `put_pages`, `edit_page`, `capture`,
 *   `append_page`, `commit_page_upload`, `restore_page`), saving or extracting
 *   versioned/history-preserving facts, rules, entities, observations, takes,
 *   links, tags, or household events (`remember`, `correct`, `extract_facts`,
 *   `extract_entities`, `ontology_propose`, `confirm_memory`, `add_link`,
 *   `household_add`, `household_mark`, `takes_update`, `takes_supersede`,
 *   `takes_rebuild`), tool discovery (`request_tools`), synthesis (`think`),
 *   pinned question creation/refresh, ledger/proposal recording, source/file/
 *   raw-data/skill publishing, and syncing or enqueuing/resuming jobs.
 *
 * No silent default: any new mutating op missing from this map (and without an
 * inline `destructive` field) fails test/ops-mutation-tags.test.ts and omits
 * `destructiveHint` at runtime (falling back to MCP's conservative `true`).
 * Ops with curated inline `annotations` must keep `annotations.destructiveHint`
 * identical to their entry here (pinned by test/mcp-tool-defs.test.ts).
 */
export const OP_DESTRUCTIVE: Readonly<Record<string, boolean>> = {
  // --- Destructive: deletes, purges, tombstone removal, fact withdrawals/expirations ---
  delete_page: true,
  purge_deleted_pages: true,
  forget: true,
  forget_fact: true,
  purge_fact: true,
  unpurge_page: true,
  delete_skill: true,
  prune_skill_revisions: true,
  sources_remove: true,

  // --- Destructive: removals, unlinks, unpins, cancels, aborts, revocations, stops, closes/mutes ---
  remove_tag: true,
  remove_link: true,
  takes_remove: true,
  entity_identity_unlink: true,
  extraction_review: true,
  cancel_write_request: true,
  abort_page_upload: true,
  cancel_job: true,
  pause_job: true,
  unwatch: true,
  leave_brain: true,
  questions_unpin: true,
  loops_close: true,
  loops_mute: true,
  onboarding_off: true,

  // --- Destructive: reverts/undos, policy/audience/storage overrides, cache wipe, migrations, schema mutations ---
  revert_version: true,
  learned_undo: true,
  set_skill_policy: true,
  set_memory_writeback: true,
  storage_update: true,
  household_replace: true,
  code_traversal_cache_clear: true,
  migrate_embeddings: true,
  schema_apply_mutations: true,

  // --- Non-destructive: routine versioned/additive memory & page writes, discovery, enrichment, workflow ---
  remember: false,
  put_page: false,
  put_pages: false,
  capture: false,
  edit_page: false,
  append_page: false,
  begin_page_upload: false,
  upload_page_part: false,
  commit_page_upload: false,
  restore_page: false,
  correct: false,
  request_tools: false,
  add_tag: false,
  add_link: false,
  add_timeline_entry: false,
  confirm_memory: false,
  promote_guest_note: false,
  extract_facts: false,
  extract_entities: false,
  ontology_propose: false,
  entity_identity_link: false,
  memory_write: false,
  memory_propose: false,
  memory_conversation_mode: false,
  think: false,
  rate_answer: false,
  takes_add: false,
  takes_update: false,
  takes_resolve: false,
  takes_supersede: false,
  takes_rebuild: false,
  questions_pin: false,
  questions_refresh: false,
  household_add: false,
  household_mark: false,
  propose_decide: false,
  log_action: false,
  policy_reserve: false,
  log_ingest: false,
  sources_add: false,
  put_raw_data: false,
  file_upload: false,
  file_register: false,
  storage_register: false,
  put_skill: false,
  import_skill_proposal: false,
  retain_skill_revision: false,
  join_brain: false,
  sync_brain_skills: false,
  sync_brain: false,
  connector_sync: false,
  chronicle_backfill: false,
  submit_job: false,
  submit_agent: false,
  retry_job: false,
  resume_job: false,
  replay_job: false,
  send_job_message: false,
  run_onboard: false,
  run_skillopt: false,
  watch_job: false,
  watch_write_request: false,
  watch_cron: false,
  accept_wakeshift_terms: false,
  loops_unmute: false,
  mute_notice: false,
  learned_keep: false,
};
