/**
 * Exhaustive dry-run / preview policy for every mutating operation and the
 * shared fail-closed enforcement wrapper wired in finalizeOperation().
 *
 * Every mutating operation MUST appear in OP_DRY_RUN_POLICY (pinned by CI test):
 * - 'supported': the handler implements a genuine read-only preview and runs
 *   against a fail-closed read-only engine wrapper (createReadOnlyEngine).
 * - 'handler_refuses': the handler runs its own auth/param pre-checks and
 *   custom refusal message before refusing dry_run; it still receives a
 *   read-only engine wrapper and fails closed if the handler ever forgets to throw.
 * - 'refuse': no preview exists; refused with invalid_params BEFORE invoking
 *   the handler (preventing both DB writes and non-DB side effects).
 *
 * Any unlisted mutating operation defaults to 'refuse' (fail-closed).
 */
import { opError, type Operation, type OperationContext, type OperationError } from './contract.ts';
import { withEngineScope } from '../engine-scope.ts';
import { createReadOnlyEngine } from '../read-only-engine.ts';

export type DryRunPolicy = 'supported' | 'refuse' | 'handler_refuses';

export const OP_DRY_RUN_POLICY: Readonly<Record<string, DryRunPolicy>> = {
  remember: 'supported',
  forget: 'supported',
  put_page: 'supported',
  delete_page: 'supported',
  restore_page: 'supported',
  purge_deleted_pages: 'supported',
  capture: 'supported',
  edit_page: 'supported',
  append_page: 'supported',
  put_pages: 'supported',
  begin_page_upload: 'supported',
  upload_page_part: 'supported',
  commit_page_upload: 'supported',
  abort_page_upload: 'supported',
  cancel_write_request: 'supported',
  add_tag: 'supported',
  remove_tag: 'supported',
  add_link: 'supported',
  remove_link: 'supported',
  add_timeline_entry: 'supported',
  revert_version: 'supported',
  confirm_memory: 'supported',
  promote_guest_note: 'supported',
  correct: 'supported',
  save_scoped_correction: 'supported',
  sync_brain: 'supported',
  put_raw_data: 'supported',
  log_ingest: 'supported',
  file_upload: 'supported',
  file_register: 'supported',
  log_action: 'supported',
  policy_reserve: 'supported',
  run_maintenance: 'supported',
  plan_maintenance: 'refuse',
  submit_maintenance_result: 'supported',
  submit_job: 'supported',
  cancel_job: 'supported',
  retry_job: 'supported',
  pause_job: 'supported',
  resume_job: 'supported',
  replay_job: 'supported',
  send_job_message: 'supported',
  submit_agent: 'supported',
  watch_job: 'supported',
  watch_write_request: 'supported',
  watch_cron: 'supported',
  accept_wakeshift_terms: 'supported',
  request_purchase: 'supported',
  unwatch: 'supported',
  takes_add: 'supported',
  takes_update: 'supported',
  takes_resolve: 'supported',
  takes_supersede: 'supported',
  takes_remove: 'supported',
  takes_rebuild: 'supported',
  sources_remove: 'supported',
  request_tools: 'supported',
  connector_sync: 'supported',
  chronicle_backfill: 'supported',
  extract_entities: 'supported',
  extraction_review: 'supported',
  entity_identity_link: 'supported',
  entity_identity_unlink: 'supported',
  extract_facts: 'supported',
  forget_fact: 'supported',
  purge_fact: 'supported',
  memory_write: 'supported',
  memory_propose: 'supported',
  memory_conversation_mode: 'supported',
  set_memory_writeback: 'supported',
  code_traversal_cache_clear: 'supported',
  migrate_embeddings: 'supported',
  run_skillopt: 'supported',
  loops_close: 'supported',
  loops_mute: 'supported',
  loops_unmute: 'supported',

  put_skill: 'handler_refuses',
  delete_skill: 'handler_refuses',
  import_skill_proposal: 'handler_refuses',
  prune_skill_revisions: 'handler_refuses',
  sources_add: 'handler_refuses',
  ontology_propose: 'handler_refuses',
  household_add: 'handler_refuses',
  household_mark: 'handler_refuses',
  household_replace: 'handler_refuses',
  questions_pin: 'handler_refuses',
  questions_unpin: 'handler_refuses',
  mute_notice: 'handler_refuses',
  onboarding_off: 'handler_refuses',
  propose_decide: 'handler_refuses',

  rate_answer: 'refuse',
  set_skill_policy: 'refuse',
  retain_skill_revision: 'refuse',
  questions_refresh: 'refuse',
  learned_keep: 'refuse',
  learned_undo: 'refuse',
  unpurge_page: 'refuse',
  storage_register: 'refuse',
  storage_update: 'refuse',
  schema_apply_mutations: 'refuse',
  run_onboard: 'refuse',
  join_brain: 'refuse',
  sync_brain_skills: 'refuse',
  leave_brain: 'refuse',
  think: 'refuse',
  action_propose: 'refuse',
};

const REFUSAL_SUGGESTIONS: Readonly<Record<string, string>> = {
  rate_answer: 'Verify the answer_id and rating before calling rate_answer without dry_run.',
  set_skill_policy: 'Use get_skill_policy to inspect the current policy without changing it.',
  retain_skill_revision: 'Use get_skill_retention to inspect retained revisions without changing them.',
  questions_refresh: 'Use questions_status or questions_list to inspect current answers without refreshing.',
  learned_keep: 'Use learned to inspect pending items before keeping them.',
  learned_undo: 'Use learned to inspect pending items before undoing them.',
  unpurge_page: 'Use list_page_purges to inspect recorded purge tombstones without clearing them.',
  storage_register: 'Use storage_list or storage_get to inspect existing cards before registering one.',
  storage_update: 'Use storage_get to inspect the current card and revision before updating.',
  schema_apply_mutations: 'Use get_active_schema_pack or schema_lint to inspect the pack without mutating it.',
  run_onboard: "Use mode: 'check' to preview the onboarding plan without submitting remediations.",
  join_brain: 'Use list_skills to inspect available skills without modifying brain membership.',
  sync_brain_skills: 'Use list_skills to inspect skills without recording an acknowledgment.',
  leave_brain: 'Confirm you want to leave before calling leave_brain without dry_run.',
  think: 'Omit save and take (and dry_run) to run think without persisting a synthesis page or take row.',
  action_propose: 'Use task_context to inspect active constraints and pending intents without proposing an action.',
};

export function dryRunPolicyFor(opName: string): DryRunPolicy {
  return OP_DRY_RUN_POLICY[opName] ?? 'refuse';
}

export function dryRunRefusalError(opName: string): OperationError {
  const suggestion = REFUSAL_SUGGESTIONS[opName]
    ?? ('Call ' + opName + ' without dry_run only after confirming you want to apply the change.');
  return opError('invalid_params', opName + ' does not support dry_run. No changes were made.', suggestion);
}

/**
 * Shared fail-closed dry-run wrapper applied in finalizeOperation().
 * Covers MCP stdio, MCP HTTP, gbrain call, direct CLI shared ops, and direct
 * handler invocations from a single choke point.
 */
export function withDryRunGuard(op: Operation, handler: Operation['handler']): Operation['handler'] {
  return async (ctx: OperationContext, params: Record<string, unknown>) => {
    const isDryRun = ctx.dryRun === true || params?.dry_run === true;
    if (!isDryRun || op.mutating !== true) return handler(ctx, params);

    const readOnlyCtx: OperationContext = ctx.engine
      ? { ...ctx, dryRun: true, engine: createReadOnlyEngine(ctx.engine, 'op:' + op.name + ':dry_run') }
      : { ...ctx, dryRun: true };

    const runGuarded = () =>
      readOnlyCtx.engine
        ? withEngineScope(readOnlyCtx.engine, () => handler(readOnlyCtx, params))
        : handler(readOnlyCtx, params);

    const policy = dryRunPolicyFor(op.name);
    if (policy === 'refuse') {
      throw dryRunRefusalError(op.name);
    }
    if (policy === 'handler_refuses') {
      await runGuarded();
      throw dryRunRefusalError(op.name);
    }
    return runGuarded();
  };
}
