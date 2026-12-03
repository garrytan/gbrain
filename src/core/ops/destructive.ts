/**
 * GST-4935: explicit destructive classification for every mutating operation.
 *
 * One central reviewable map (matching OP_AREAS in operation-load.ts and
 * OP_WRITE_INFERENCE in ops/write-inference.ts) rather than 100 scattered
 * flags. Stamped onto each operation by finalizeOperation (and serialized into
 * operation-manifest.generated.ts) so MCP toolAnnotations() emits an explicit
 * boolean `destructiveHint` for every mutating tool without loading handlers.
 *
 * Classification rule (MCP ToolAnnotations spec):
 * - `true`: may delete, purge, expire/withdraw, remove, unlink, unpin, cancel,
 *   abort, revoke, clear, prune, revert/undo, pause/stop active work, or
 *   overwrite/replace existing page, skill, take, policy, config, or schema
 *   content/fields in place (including if destructive in any input mode).
 * - `false`: strictly additive, restorative, or non-destructive (creating or
 *   appending notes, facts, tags, links, timeline entries, takes, observations,
 *   logs, ledger entries, holds, watches, uploads, memberships, confirmations,
 *   restores, resumes, retries, replays, unmutes, discovery, or notice toggles).
 *
 * No silent default: any new mutating op missing from this map (and without an
 * inline `destructive` field) fails test/ops-mutation-tags.test.ts and omits
 * `destructiveHint` at runtime (falling back to MCP's conservative `true`).
 */
export const OP_DESTRUCTIVE: Readonly<Record<string, boolean>> = {
  // --- Destructive: deletes, purges, expirations, withdrawals ---
  delete_page: true,
  purge_deleted_pages: true,
  forget: true,
  forget_fact: true,
  purge_fact: true,
  unpurge_page: true,
  delete_skill: true,
  prune_skill_revisions: true,
  sources_remove: true,

  // --- Destructive: removals, unlinks, unpins, cancels, aborts, revocations ---
  remove_tag: true,
  remove_link: true,
  takes_remove: true,
  entity_identity_unlink: true,
  cancel_write_request: true,
  abort_page_upload: true,
  cancel_job: true,
  pause_job: true,
  unwatch: true,
  leave_brain: true,
  questions_unpin: true,
  loops_mute: true,
  extraction_review: true,

  // --- Destructive: whole-page or in-place content, field, policy, config, or schema overwrites ---
  put_page: true,
  put_pages: true,
  edit_page: true,
  commit_page_upload: true,
  revert_version: true,
  correct: true,
  learned_undo: true,
  put_skill: true,
  import_skill_proposal: true,
  set_skill_policy: true,
  set_memory_writeback: true,
  storage_update: true,
  takes_update: true,
  takes_supersede: true,
  takes_rebuild: true,
  household_replace: true,
  questions_refresh: true,
  run_skillopt: true,

  // --- Destructive: sync/job dispatch with destructive modes, cache wipe, embedding migration, schema mutations ---
  sync_brain: true,
  submit_job: true,
  code_traversal_cache_clear: true,
  migrate_embeddings: true,
  schema_apply_mutations: true,

  // --- Non-destructive / additive: memory, notes, facts, timeline, tags, links, entities ---
  remember: false,
  capture: false,
  append_page: false,
  restore_page: false,
  begin_page_upload: false,
  upload_page_part: false,
  add_tag: false,
  add_link: false,
  add_timeline_entry: false,
  confirm_memory: false,
  promote_guest_note: false,
  extract_facts: false,
  extract_entities: false,
  entity_identity_link: false,
  memory_write: false,
  memory_propose: false,
  memory_conversation_mode: false,

  // --- Non-destructive / additive: takes, chronicle, ontology, feedback, ingest, files, storage, sources ---
  rate_answer: false,
  takes_add: false,
  takes_resolve: false,
  ontology_propose: false,
  chronicle_backfill: false,
  put_raw_data: false,
  log_ingest: false,
  file_upload: false,
  file_register: false,
  storage_register: false,
  sources_add: false,
  connector_sync: false,

  // --- Non-destructive / additive: skills enrollment, ledger/holds, job recovery/watches, loops, household, questions, onboarding ---
  retain_skill_revision: false,
  join_brain: false,
  sync_brain_skills: false,
  log_action: false,
  policy_reserve: false,
  retry_job: false,
  resume_job: false,
  replay_job: false,
  send_job_message: false,
  submit_agent: false,
  watch_job: false,
  watch_write_request: false,
  watch_cron: false,
  accept_wakeshift_terms: false,
  think: false,
  request_tools: false,
  run_onboard: false,
  loops_close: false,
  loops_unmute: false,
  household_add: false,
  household_mark: false,
  questions_pin: false,
  mute_notice: false,
  learned_keep: false,
  onboarding_off: false,
  propose_decide: false,
};
