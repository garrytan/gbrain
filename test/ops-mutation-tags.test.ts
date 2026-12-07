/**
 * Agent operator contract v1 (A2) + GST-4935: every op declares `mutating`,
 * `idempotent`, and `destructive`. MCP annotations (`readOnlyHint`,
 * `destructiveHint`, `idempotentHint`), `--tools-json` and the safe-recovery
 * rule (`retryable` only for idempotent writes) all read these tags, so an
 * untagged op would silently fall back to "unknown effect".
 */
import { describe, expect, test } from 'bun:test';
import { operations } from '../src/core/operations.ts';
import { isPersistenceIpcMutation } from '../src/core/persistence/ipc.ts';
import { OP_DESTRUCTIVE } from '../src/core/ops/destructive.ts';

describe('op mutation tags', () => {
  test('every op sets mutating, idempotent, and destructive as booleans', () => {
    const missing = operations.filter(
      op => typeof op.mutating !== 'boolean' || typeof op.idempotent !== 'boolean' || typeof op.destructive !== 'boolean',
    ).map(op => op.name);
    expect(missing).toEqual([]);
  });

  test('a non-mutating op is idempotent and non-destructive by definition', () => {
    expect(operations.filter(op => op.mutating === false && op.idempotent !== true).map(op => op.name)).toEqual([]);
    expect(operations.filter(op => op.mutating === false && op.destructive !== false).map(op => op.name)).toEqual([]);
  });

  test('journaled persistence mutations are mutating and idempotent (same request_id, same effect)', () => {
    const wrong = operations.filter(op => isPersistenceIpcMutation(op.name) && 'request_id' in op.params && !(op.mutating && op.idempotent));
    expect(wrong.map(op => op.name)).toEqual([]);
  });

  test('OP_DESTRUCTIVE covers every mutating op with an explicit boolean and has no stale entries', () => {
    const mutatingNames = new Set(operations.filter(op => op.mutating === true).map(op => op.name));
    const stale = Object.keys(OP_DESTRUCTIVE).filter(name => !mutatingNames.has(name));
    const missing = [...mutatingNames].filter(name => typeof OP_DESTRUCTIVE[name] !== 'boolean');
    expect(stale).toEqual([]);
    expect(missing).toEqual([]);
  });

  test('GST-5199: routine versioned/additive memory writes are non-destructive; delete/purge/forget/unversioned-overwrite/reversal ops are destructive', () => {
    const nonDestructive = [
      'remember', 'put_page', 'put_pages', 'capture', 'edit_page', 'append_page',
      'request_tools', 'add_link', 'confirm_memory', 'extract_facts', 'extract_entities',
      'commit_page_upload', 'correct', 'think', 'restore_page', 'ontology_propose',
      'questions_pin', 'questions_refresh', 'sources_add', 'put_skill',
      'import_skill_proposal', 'propose_decide', 'connector_sync', 'chronicle_backfill',
      'submit_agent', 'run_onboard', 'takes_update', 'takes_supersede', 'run_skillopt',
      'entity_identity_link', 'sync_brain_skills',
    ];
    for (const name of nonDestructive) {
      const op = operations.find(o => o.name === name)!;
      expect({ name, destructive: op.destructive }).toEqual({ name, destructive: false });
    }

    const destructive = [
      'delete_page', 'purge_deleted_pages', 'forget', 'forget_fact', 'purge_fact',
      'unpurge_page', 'delete_skill', 'prune_skill_revisions', 'sources_remove',
      'remove_tag', 'remove_link', 'takes_remove', 'takes_rebuild',
      'entity_identity_unlink', 'extraction_review', 'cancel_write_request',
      'abort_page_upload', 'cancel_job', 'pause_job', 'unwatch', 'leave_brain',
      'join_brain', 'questions_unpin', 'loops_close', 'loops_mute', 'onboarding_off',
      'revert_version', 'learned_undo', 'log_action', 'put_raw_data', 'file_upload',
      'file_register', 'set_skill_policy', 'set_memory_writeback', 'storage_update',
      'household_add', 'household_mark', 'household_replace', 'sync_brain',
      'submit_job', 'retry_job', 'resume_job', 'replay_job',
      'code_traversal_cache_clear', 'migrate_embeddings', 'schema_apply_mutations',
    ];
    for (const name of destructive) {
      const op = operations.find(o => o.name === name)!;
      expect({ name, destructive: op.destructive }).toEqual({ name, destructive: true });
    }
  });

  test('ops that enqueue or spend are not idempotent', () => {
    for (const name of ['submit_job', 'submit_agent', 'think', 'sync_brain', 'migrate_embeddings']) {
      const op = operations.find(o => o.name === name)!;
      expect({ name, mutating: op.mutating, idempotent: op.idempotent }).toEqual({ name, mutating: true, idempotent: false });
    }
  });
});
