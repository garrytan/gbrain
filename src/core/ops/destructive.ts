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
 * - `true`: genuinely destructive, irreversible, unversioned-overwrite,
 *   removal, revocation, financial-reversal, or policy-override operations —
 *   deletes, purges, tombstone clears (`unpurge_page`), fact withdrawals/
 *   expirations, batch reject-deletes (`extraction_review`), removals/unlinks/
 *   unpins, cancellations/aborts, pausing/stopping active jobs or watches,
 *   leaving or epoch-resetting brain membership (`leave_brain`, `join_brain`),
 *   closing/muting loops, archiving or narrowing household records
 *   (`household_mark`, `household_add`, `household_replace`), turning
 *   onboarding off, reverting/undoing prior state, cancelling holds or
 *   reversing spend (`log_action`), overwriting unversioned sidecar/file data
 *   (`put_raw_data`, `file_upload`, `file_register`), rebuilding/pruning
 *   indexed take rows (`takes_rebuild`), running or replaying page-deleting
 *   sync/job dispatches (`sync_brain`, `submit_job`, `retry_job`,
 *   `resume_job`, `replay_job`), changing security/writeback/storage policies,
 *   clearing caches, embedding migrations, and schema pack mutations.
 * - `false`: routine additive, versioned, or reversible memory/knowledge
 *   writes, discovery/enrichment calls, and non-deleting ingestion/agent
 *   dispatch — writing or editing versioned pages (`put_page`, `put_pages`,
 *   `edit_page`, `capture`, `append_page`, `commit_page_upload`,
 *   `restore_page`), saving or extracting versioned/history-preserving facts,
 *   rules, entities, observations, takes, links, or tags (`remember`,
 *   `correct`, `extract_facts`, `extract_entities`, `ontology_propose`,
 *   `confirm_memory`, `add_link`, `takes_update`, `takes_supersede`,
 *   `entity_identity_link`), tool discovery (`request_tools`), synthesis
 *   (`think`), pinned question creation/refresh, proposal decisions, collision-
 *   checked source registration (`sources_add`), CAS-versioned skill
 *   publishing (`put_skill`, `import_skill_proposal`, `sync_brain_skills`),
 *   non-deleting ingestion/backfill (`connector_sync`, `chronicle_backfill`),
 *   and bounded agent/onboard/skillopt runs (`submit_agent`, `run_onboard`,
 *   `run_skillopt`).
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
  takes_rebuild: true,
  entity_identity_unlink: true,
  extraction_review: true,
  cancel_write_request: true,
  abort_page_upload: true,
  cancel_job: true,
  pause_job: true,
  unwatch: true,
  leave_brain: true,
  join_brain: true,
  questions_unpin: true,
  loops_close: true,
  loops_mute: true,
  onboarding_off: true,

  // --- Destructive: reverts/undos, spend reversals, unversioned overwrites, policy/audience overrides, destructive sync/jobs, migrations ---
  revert_version: true,
  learned_undo: true,
  log_action: true,
  put_raw_data: true,
  file_upload: true,
  file_register: true,
  set_skill_policy: true,
  set_memory_writeback: true,
  storage_update: true,
  household_add: true,
  household_mark: true,
  household_replace: true,
  sync_brain: true,
  submit_job: true,
  request_purchase: false, // writes a request down; only the owner's yes on their phone pays
  retry_job: true,
  resume_job: true,
  replay_job: true,
  code_traversal_cache_clear: true,
  migrate_embeddings: true,
  schema_apply_mutations: true,

  // --- Non-destructive: routine versioned/additive memory & page writes, discovery, enrichment, non-deleting workflows ---
  remember: false,
  put_page: false,
  run_maintenance: false, // external executor: bounded slice of a routine maintenance phase
  plan_maintenance: false,
  submit_maintenance_result: false, // additive, versioned derived pages under the item's prefixes
  put_pages: false,
  capture: false,
  edit_page: false,
  append_page: false,
  begin_page_upload: false,
  upload_page_part: false,
  commit_page_upload: false,
  restore_page: false,
  correct: false,
  save_scoped_correction: false,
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
  questions_pin: false,
  questions_refresh: false,
  propose_decide: false,
  policy_reserve: false,
  action_propose: false,
  log_ingest: false,
  sources_add: false,
  storage_register: false,
  put_skill: false,
  import_skill_proposal: false,
  retain_skill_revision: false,
  sync_brain_skills: false,
  connector_sync: false,
  chronicle_backfill: false,
  submit_agent: false,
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
