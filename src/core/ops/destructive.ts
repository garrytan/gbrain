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
 * - `true`: may delete, purge, expire/withdraw/supersede, remove, unlink, unpin,
 *   cancel, reverse, abort, revoke, archive, clear, prune, revert/undo,
 *   pause/stop active work, discard live reservations/receipts, detach source
 *   links, narrow policies/surfaces/readers, re-run/dispatch destructive jobs,
 *   or overwrite/replace existing page, fact, link, ledger, skill, take,
 *   source, policy, config, or schema content/fields in place (including when
 *   destructive in any input mode).
 * - `false`: strictly additive or non-destructive across every input mode
 *   (appending text/timeline entries, adding tags/takes without superseding,
 *   resolving immutable takes, staging upload chunks, creating
 *   collision-checked records, promoting guest copies without modifying the
 *   source note, recording feedback/watches/holds/confirmations, or notice
 *   toggles).
 *
 * No silent default: any new mutating op missing from this map (and without an
 * inline `destructive` field) fails test/ops-mutation-tags.test.ts and omits
 * `destructiveHint` at runtime (falling back to MCP's conservative `true`).
 */
export const OP_DESTRUCTIVE: Readonly<Record<string, boolean>> = {
  // --- Destructive: deletes, purges, expirations, withdrawals, supersessions ---
  delete_page: true,
  purge_deleted_pages: true,
  forget: true,
  forget_fact: true,
  purge_fact: true,
  unpurge_page: true,
  delete_skill: true,
  prune_skill_revisions: true,
  sources_remove: true,
  remember: true,
  confirm_memory: true,
  extract_facts: true,
  loops_close: true,
  ontology_propose: true,

  // --- Destructive: removals, unlinks, unpins, cancels, reversals, aborts, revocations, archives, detaches ---
  remove_tag: true,
  remove_link: true,
  takes_remove: true,
  entity_identity_unlink: true,
  entity_identity_link: true,
  cancel_write_request: true,
  abort_page_upload: true,
  cancel_job: true,
  pause_job: true,
  unwatch: true,
  leave_brain: true,
  join_brain: true,
  sync_brain_skills: true,
  questions_unpin: true,
  loops_mute: true,
  extraction_review: true,
  log_action: true,
  household_mark: true,
  restore_page: true,
  onboarding_off: true,

  // --- Destructive: whole-page or in-place content, field, policy, config, or schema overwrites ---
  put_page: true,
  put_pages: true,
  capture: true,
  edit_page: true,
  commit_page_upload: true,
  revert_version: true,
  correct: true,
  learned_undo: true,
  add_link: true,
  extract_entities: true,
  put_skill: true,
  import_skill_proposal: true,
  set_skill_policy: true,
  set_memory_writeback: true,
  request_tools: true,
  propose_decide: true,
  storage_update: true,
  sources_add: true,
  takes_update: true,
  takes_supersede: true,
  takes_rebuild: true,
  think: true,
  household_add: true,
  household_replace: true,
  questions_pin: true,
  questions_refresh: true,
  run_skillopt: true,
  put_raw_data: true,
  file_upload: true,
  file_register: true,

  // --- Destructive: sync/job dispatch/replay with destructive modes, cache wipe, embedding migration, schema mutations ---
  sync_brain: true,
  connector_sync: true,
  chronicle_backfill: true,
  submit_job: true,
  submit_agent: true,
  retry_job: true,
  resume_job: true,
  replay_job: true,
  run_onboard: true,
  code_traversal_cache_clear: true,
  migrate_embeddings: true,
  schema_apply_mutations: true,

  // --- Non-destructive / strictly additive across every input mode ---
  append_page: false,
  begin_page_upload: false,
  upload_page_part: false,
  add_tag: false,
  add_timeline_entry: false,
  promote_guest_note: false,
  memory_write: false,
  memory_propose: false,
  memory_conversation_mode: false,
  rate_answer: false,
  takes_add: false,
  takes_resolve: false,
  log_ingest: false,
  storage_register: false,
  retain_skill_revision: false,
  policy_reserve: false,
  send_job_message: false,
  watch_job: false,
  watch_write_request: false,
  watch_cron: false,
  accept_wakeshift_terms: false,
  loops_unmute: false,
  mute_notice: false,
  learned_keep: false,
};
