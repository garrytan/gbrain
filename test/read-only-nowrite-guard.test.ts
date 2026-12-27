/**
 * Shared read-only / preview / dry-run no-write guard regression proof.
 *
 * Verifies:
 * 1. createReadOnlyEngine fails closed on every write, delete, lock, schema/migration,
 *    raw SQL mutation/DDL/CTE/lock, raw handle escape, nested transaction write, and
 *    unknown member, while allowing read-only operations.
 * 2. OP_DRY_RUN_POLICY covers every mutating operation with zero stale entries and
 *    fails closed on unlisted operations.
 * 3. Every mutating operation called with dry_run=true against a throwing-store
 *    wrapper produces zero store mutations (refusing unsupported previews with
 *    invalid_params and guarding supported previews with createReadOnlyEngine).
 * 4. Read-only operations and read-only CLI preview/dry-run commands leave behind-schema
 *    databases untouched (no migrations applied, no rows mutated, no catalog drift).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { operations, operationsByName } from '../src/core/operations.ts';
import { finalizeOperation } from '../src/core/operation-load.ts';
import type { Operation } from '../src/core/ops/contract.ts';
import {
  dryRunPolicyFor,
  OP_DRY_RUN_POLICY,
  withDryRunGuard,
} from '../src/core/ops/dry-run.ts';
import {
  allowsPreviewApprovalWrite,
  assertReadOnlySql,
  classifyReadOnlyEngineMember,
  createReadOnlyEngine,
  isReadOnlyEngine,
  ReadOnlyEngineViolationError,
  unwrapReadOnlyEngine,
  wasPreviewApprovalSuppressed,
} from '../src/core/read-only-engine.ts';
import { hasCliPreviewOrDryRunFlag, isCliReadOnlyConnect, withCliReadOnlyConnectOpts } from '../src/core/cli-read-only.ts';
import { hasDryRunFlag } from '../src/core/op-flag-tokens.ts';
import { selectPurgeCandidates } from '../src/core/persistence/purge-deleted.ts';
import { writeLastKnown } from '../src/commands/doctor/last-known.ts';
import { drainWakes, startWakeDrain } from '../src/core/wakeshift/drain.ts';
import { recordSoakEvent } from '../src/core/persistence/soak-counters.ts';
import { createFileSharedCapacityCache } from '../src/cli/capacity-shared-cache.ts';
import { deadlineBoundEngine, RAW_ENGINE, withStatementDeadline } from '../src/core/statement-deadline.ts';
import { readProjectionSnapshot } from '../src/core/page-state/projections.ts';
import { createDegradedEngine } from '../src/core/degraded-engine.ts';
import { captureEvalCandidate } from '../src/core/eval-capture.ts';
import { isReadOnlyPersistenceAdmin } from '../src/core/persistence/admin-contract.ts';
import { viewedEngine } from '../src/core/persistence/switches.ts';
import { writerAdminTransaction } from '../src/core/engine-sql/writer-admin.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { runDecide } from '../src/core/ai/decide/index.ts';
import { DecideError } from '../src/core/ai/decide/types.ts';
import { WRITE_MEMBERS } from '../src/core/rust-engine/member-access.ts';
import { runFenceCensus } from '../src/core/fence-repair/census.ts';
import { clearCandidateParts, readCandidateRecords, upsertCandidatePart, withReadOnlyCensusScope } from '../src/core/fence-repair/census-store.ts';
import { __resetMountedBrainForTests, BrainRegistry } from '../src/core/brain-registry.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { loadApprovedSet, saveApprovedSet } from '../src/core/persistence/preview-approval.ts';
import { runCorrect } from '../src/core/rules/correct.ts';
import { submitPurgeFactMutation } from '../src/core/facts/purge.ts';
import { hasPendingMigrations, LATEST_VERSION } from '../src/core/migrate.ts';
import { flushAccessReadLog, recordAccessRead } from '../src/core/access/read-log.ts';
import { makeEngineChatUsageSink, recordChatUsage, registerChatUsageSink } from '../src/core/ai/chat-usage.ts';
import { __resetDecideStoreForTests, flushDecideWrites, receiptSalt, recordReceipts, recordSpend } from '../src/core/ai/decide/store.ts';
import { gcSessionContextState, upsertSessionContextState } from '../src/core/context/session-state.ts';
import { processHasEmbeddedEngines } from '../src/core/embedded-engine.ts';
import { needsEngineScope, withEngineScope } from '../src/core/engine-scope.ts';
import {
  IGNORED_WRITE_MEMBERS,
  SCHEMA_MEMBERS,
  UNMAPPED_WRITE_MEMBERS,
  WRITE_MAP,
} from '../src/core/engine-write-map.ts';
import { buildOperationContext, dispatchToolCall } from '../src/mcp/dispatch.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { awaitPendingLastRetrievedWrites } from '../src/core/last-retrieved.ts';
import { drainFeedbackQueue } from '../src/core/feedback/record.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';
import { diffCatalogSnapshots, snapshotCatalog } from './helpers/schema-diff.ts';
import { makeDoctorHome, runGbrain } from './helpers/doctor-json-golden.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { withEnv } from './helpers/with-env.ts';

const SKIP_SUBPROCESS = process.env.GBRAIN_TEST_SKIP_SUBPROCESS === '1';

/** Build a throwing-store wrapper that records and throws on any disallowed mutation. */
function makeThrowingStore(engine: BrainEngine, reason = 'test:throwing-store') {
  const violations: ReadOnlyEngineViolationError[] = [];
  const guarded = createReadOnlyEngine(engine, reason, {
    onViolation: err => violations.push(err),
  });
  return { guarded, violations };
}

/** Minimal schema-valid inputs per mutating op so dispatch passes schema validation and reaches dry-run enforcement. */
function sampleParamsForOp(op: Operation): Record<string, unknown> {
  const overrides: Record<string, Record<string, unknown>> = {
    remember: { fact: 'Alice example works at Acme example.', entity: 'people/alice-example', provenance: 'test', content_origin: 'user_said' },
    forget: { fact_id: 1, reason: 'test' },
    put_page: { slug: 'notes/dry-run-probe', content: '# Dry Run Probe\n\nSynthetic body.' },
    delete_page: { slug: 'notes/seed-sample' },
    restore_page: { slug: 'notes/seed-sample' },
    purge_deleted_pages: {},
    capture: { slug: 'notes/capture-probe', content: 'Synthetic capture text.' },
    edit_page: { slug: 'notes/seed-sample', expected_revision: 'rev-1', edits: [{ old_text: 'Seed', new_text: 'Edited' }] },
    append_page: { slug: 'notes/seed-sample', text: 'Appended line.', request_id: '00000000-0000-0000-0000-000000000010' },
    put_pages: { request_id: '00000000-0000-0000-0000-000000000011', pages: [{ slug: 'notes/batch-probe', content: '# Batch\n\nBody' }] },
    begin_page_upload: { slug: 'notes/upload-probe', mode: 'create', total_bytes: 12, sha256: '0'.repeat(64), request_id: '00000000-0000-0000-0000-000000000012' },
    upload_page_part: { upload_id: '00000000-0000-0000-0000-000000000000', part: 1, text: 'hello', part_sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' },
    commit_page_upload: { upload_id: '00000000-0000-0000-0000-000000000000' },
    abort_page_upload: { upload_id: '00000000-0000-0000-0000-000000000000' },
    cancel_write_request: { request_id: '00000000-0000-0000-0000-000000000000' },
    rate_answer: { answer_id: 'ans_01J00000000000000000000000', rating: 5 },
    add_tag: { slug: 'notes/seed-sample', tag: 'probe' },
    remove_tag: { slug: 'notes/seed-sample', tag: 'probe' },
    add_link: { from: 'notes/seed-sample', to: 'notes/seed-sample', link_type: 'related' },
    remove_link: { from: 'notes/seed-sample', to: 'notes/seed-sample', link_type: 'related' },
    add_timeline_entry: { slug: 'notes/seed-sample', date: '2026-01-01', summary: 'Synthetic event' },
    revert_version: { slug: 'notes/seed-sample', version_id: 1 },
    confirm_memory: { ref: 'p1' },
    promote_guest_note: { slug: 'notes/guest-probe' },
    put_skill: { source_id: 'default', pack_id: 'pack', name: 'skill-a', request_id: '00000000-0000-0000-0000-000000000001', files: [{ path: 'SKILL.md', content: '# Skill' }] },
    delete_skill: { source_id: 'default', pack_id: 'pack', name: 'skill-a', request_id: '00000000-0000-0000-0000-000000000002' },
    import_skill_proposal: { source_id: 'default', pack_id: 'pack', name: 'skill-a', request_id: '00000000-0000-0000-0000-000000000003', files: [{ path: 'SKILL.md', content: '# Skill' }], expected_hashes: { 'SKILL.md': null } },
    set_skill_policy: { source_id: 'default', policy: { mode: 'disabled' } },
    prune_skill_revisions: { source_id: 'default' },
    retain_skill_revision: { source_id: 'default', source_incarnation: 'inc-1', pack_id: 'pack', name: 'skill-a', revision: 'rev-1' },
    join_brain: { adapter: 'claude-code', follow_policy: { approved: true } },
    sync_brain_skills: { installation_id: '00000000-0000-0000-0000-000000000004', enrollment_epoch: 1 },
    leave_brain: { installation_id: '00000000-0000-0000-0000-000000000004', enrollment_epoch: 1 },
    sync_brain: { source_id: 'default' },
    put_raw_data: { slug: 'notes/seed-sample', source: 'test', data: { ok: true } },
    log_ingest: { source_type: 'test', source_ref: 'ref-1', pages_updated: ['notes/seed-sample'], summary: 'dry-run probe' },
    file_upload: { path: '/tmp/nonexistent-file.txt' },
    file_register: { storage_path: 'bucket/file.txt', filename: 'file.txt', content_hash: '0'.repeat(64), size_bytes: 12 },
    storage_register: { card: { id: 'card-probe', title: 'Probe Card', kind: 'backup', status: 'archived', locations: [{ store: 's3', bucket: 'b', path: 'p', verified_at: '2026-01-01T00:00:00Z' }] } },
    storage_update: { id: 'card-probe', expected_revision: 'rev-1', patch: { title: 'Updated' } },
    correct: { rule: 'Never abbreviate Acme example.', scope: 'me' },
    save_scoped_correction: { correction: 'Prepare the Acme example digest as a draft only.', provenance: 'dry-run probe' },
    request_purchase: { url: 'https://shop.example/checkout', item: 'Paper lamp', total: '20.00', currency: 'USD', pay_button: 'Pay now' },
    policy_reserve: { verb: 'send', amount: 1, currency: 'USD', summary: 'test' },
    log_action: { verb: 'send', summary: 'test' },
    action_propose: { task_id: 'tsk_dry_run_probe', op_id: 'op_dry_run_probe', channel: 'email', intent_kind: 'send_email', audience: ['internal-review@acme-example.com'], payload: { subject: 'Probe', body: 'Dry run' } },
    submit_job: { name: 'sync' },
    cancel_job: { id: 1 },
    retry_job: { id: 1 },
    pause_job: { id: 1 },
    resume_job: { id: 1 },
    replay_job: { id: 1 },
    send_job_message: { id: 1, payload: { text: 'ping' } },
    submit_agent: { prompt: 'Check status' },
    watch_job: { id: 1 },
    watch_write_request: { request_id: '00000000-0000-0000-0000-000000000005' },
    watch_cron: { name: 'probe' },
    accept_wakeshift_terms: { terms_version: '2026-01-01' },
    unwatch: { watch: 'w-1' },
    think: { question: 'What is in the seed note?', save: true },
    takes_add: { slug: 'notes/seed-sample', claim: 'Synthetic claim', kind: 'take', holder: 'people/alice-example' },
    takes_update: { slug: 'notes/seed-sample', row_num: 1, weight: 0.8 },
    takes_supersede: { slug: 'notes/seed-sample', row_num: 1, claim: 'New synthetic claim' },
    takes_resolve: { slug: 'notes/seed-sample', row_num: 1, quality: 'correct' },
    takes_remove: { slug: 'notes/seed-sample', row_num: 1 },
    takes_rebuild: { slug: 'notes/seed-sample' },
    sources_add: { id: 'probe-source', url: 'https://github.com/example/probe.git' },
    sources_remove: { id: 'default' },
    request_tools: {},
    connector_sync: { provider: 'slack' },
    chronicle_backfill: {},
    ontology_propose: { entity: 'people/alice-example', dimension: 'role', value: 'engineer' },
    extract_entities: { text: 'Alice example works at Acme example.', source_slug: 'notes/seed-sample' },
    extraction_review: { action: 'approve', slugs: ['notes/seed-sample'] },
    entity_identity_link: { entity_id: 'ent-1', slug: 'people/alice-example' },
    entity_identity_unlink: { entity_id: 'ent-1', slug: 'people/alice-example' },
    extract_facts: { turn_text: 'Alice example works at Acme example.' },
    forget_fact: { id: 1, reason: 'test' },
    purge_fact: { id: 1, reason: 'test' },
    unpurge_page: { slug: 'notes/seed-sample' },
    memory_write: { idempotency_key: 'idem-1', facts: [{ fact: 'Synthetic fact', entity: 'people/alice-example', provenance: 'test', content_origin: 'user_said' }] },
    memory_propose: { kind: 'timeline', target: 'people/alice-example', idempotency_key: 'idem-2', summary: 'Synthetic proposal' },
    set_memory_writeback: { mode: 'off' },
    memory_conversation_mode: { mode: 'off' },
    code_traversal_cache_clear: {},
    migrate_embeddings: { to: 'openai:text-embedding-3-small' },
    schema_apply_mutations: { pack: 'custom-probe', mutations: [{ op: 'add_type', name: 'widget', label: 'Widget' }] },
    run_onboard: { mode: 'auto', max_usd: 1 },
    run_skillopt: { skill_name: 'probe-skill' },
    loops_close: { id: 1, status: 'done' },
    loops_mute: { kind: 'sender', value: 'alice@example.com' },
    loops_unmute: { kind: 'sender', value: 'alice@example.com' },
    household_add: { kind: 'bill', title: 'Probe Bill', about: ['people/alice-example'], due: '2028-04-09' },
    household_mark: { slug: 'household/money/bill/probe-bill', event: 'paid', on: '2028-04-09' },
    household_replace: { source_id: 'default', about: ['people/alice-example'] },
    questions_pin: { question: 'Where is the synthetic office?' },
    questions_refresh: { id: 'q-probe' },
    questions_unpin: { id: 'q-probe' },
    mute_notice: { code: 'backup_coverage' },
    learned_keep: { ids: '1' },
    learned_undo: { ids: '1', reason: 'test' },
    onboarding_off: {},
    propose_decide: { signal: 'waiting_on_you', decision: 'declined' },
  };
  return overrides[op.name] ?? {};
}

describe('shared read-only engine member & SQL classification', () => {
  test('OP_DRY_RUN_POLICY covers every mutating op with no stale entries and fails closed on unknown ops', () => {
    const mutatingNames = new Set(operations.filter(o => o.mutating === true).map(o => o.name));
    const policyNames = new Set(Object.keys(OP_DRY_RUN_POLICY));
    const missing = [...mutatingNames].filter(n => !policyNames.has(n));
    const stale = [...policyNames].filter(n => !mutatingNames.has(n));
    expect(missing).toEqual([]);
    expect(stale).toEqual([]);
    expect(dryRunPolicyFor('brand_new_unlisted_mutating_op')).toBe('refuse');
  });

  test('classifyReadOnlyEngineMember blocks every write, migration, lock, raw-handle, and unknown member', () => {
    for (const member of Object.keys(WRITE_MAP)) {
      expect([member, classifyReadOnlyEngineMember(member)]).toEqual([member, 'blocked']);
    }
    const safeTxReadHelpers = new Set(['beginSnapshotRead', 'setLocalStatementTimeout', 'setPurgeProbeTimeout']);
    for (const member of UNMAPPED_WRITE_MEMBERS) {
      if (safeTxReadHelpers.has(member)) continue;
      expect([member, classifyReadOnlyEngineMember(member)]).toEqual([member, 'blocked']);
    }
    for (const member of IGNORED_WRITE_MEMBERS) {
      expect([member, classifyReadOnlyEngineMember(member)]).toEqual([member, 'blocked']);
    }
    for (const member of SCHEMA_MEMBERS) {
      expect([member, classifyReadOnlyEngineMember(member)]).toEqual([member, 'blocked']);
    }
    const readOnlyRustWriteExceptions = new Set(['readWriteWatermarkRow', 'readLedgerSource', 'setLocalStatementTimeout']);
    for (const member of WRITE_MEMBERS) {
      if (readOnlyRustWriteExceptions.has(member)) continue;
      expect([member, classifyReadOnlyEngineMember(member)]).toEqual([member, 'blocked']);
    }
    for (const member of [
      'issueOauthTokens',
      'readSharedSkillCatalogIdentity',
      'readNoopEmbeddingCandidates',
      'searchRead',
      'readTransaction',
      'readSourceArchivedForShare',
      'readWorktreeAdmission',
      'listFenceFactRows',
      'listHeldRows',
      'listGuardedTakeRows',
      'listPageGitEffectsForStrip',
      'listHostConsumerRows',
      'initSchema',
      'applyForwardReferenceBootstrap',
      'lockPageKeys',
      'lockRegisteredSourceIds',
      'rewriteLinks',
      'expireMemoryProposals',
      'purgeMemoryProposals',
      'purgeStaleAppliedCaptures',
      'connectForRestore',
      'connectWithHeldLock',
      'setWriteContext',
      'selectClaimableEffect',
      'selectClaimableLaneHead',
      'selectClaimableWrite',
      'lockNoopEmbeddingWindow',
      'lockLivePagesByKey',
      'readCredentialBindingForUpdate',
      'readOauthClientForUpdate',
      'readOauthCodeForUpdate',
      'readOauthRefreshTokenForUpdate',
      'withScopedReadTransaction',
      'db',
      'sql',
      'engineSql',
      'autocommitSql',
      'directEngineSql',
      'directRawSql',
      'rawTransaction',
      'runUnsafe',
      'futureUnclassifiedMutationMethod',
    ]) {
      expect([member, classifyReadOnlyEngineMember(member)]).toEqual([member, 'blocked']);
    }
    expect(classifyReadOnlyEngineMember('getPage')).toBe('read');
    expect(classifyReadOnlyEngineMember('searchKeyword')).toBe('read');
    expect(classifyReadOnlyEngineMember('executeRaw')).toBe('raw');
    expect(classifyReadOnlyEngineMember('executeRawDirect')).toBe('raw');
    expect(classifyReadOnlyEngineMember('transaction')).toBe('transaction');
    expect(classifyReadOnlyEngineMember('transactionDirect')).toBe('transaction');
    expect(classifyReadOnlyEngineMember('withReservedConnection')).toBe('reserved');
    expect(classifyReadOnlyEngineMember('keywordBoundedRead')).toBe('keyword_read');
  });

  test('assertReadOnlySql blocks DML, DDL, CTEs, locks, SET mutations, smuggling, and unparsable SQL', () => {
    const blocked = [
      "INSERT INTO pages (slug, source_id) VALUES ('a', 'default')",
      "UPDATE config SET value = '1' WHERE key = 'version'",
      "DELETE FROM pages WHERE slug = 'a'",
      'TRUNCATE pages',
      'CREATE TABLE evil (id int)',
      'ALTER TABLE pages ADD COLUMN x text',
      'DROP TABLE pages',
      'VACUUM pages',
      'REINDEX TABLE pages',
      'WITH d AS (DELETE FROM pages RETURNING id) SELECT * FROM d',
      'SELECT * INTO temp_copy FROM pages',
      "DO $$ BEGIN DELETE FROM pages; END $$",
      'CALL my_proc()',
      'COPY pages TO STDOUT',
      'EXECUTE stmt',
      'LOCK TABLE pages IN EXCLUSIVE MODE',
      'ANALYZE pages',
      "NOTIFY gbrain_ch, 'x'",
      'SET default_transaction_read_only = off',
      'SET TRANSACTION READ WRITE',
      'SET TRANSACTION READ ONLY, READ WRITE',
      'SELECT "a\'b"; SET default_transaction_read_only = off',
      'SELECT "a\'b" FROM pages FOR UPDATE',
      "SELECT E'foo\\''; LOCK TABLE pages IN EXCLUSIVE MODE",
      'BEGIN READ WRITE',
      'START TRANSACTION READ WRITE',
      'COMMIT; BEGIN READ WRITE',
      'ROLLBACK; BEGIN READ WRITE',
      'SAVEPOINT sp1',
      'EXPLAIN ANALYZE SELECT 1',
      'EXPLAIN ANALYSE SELECT 1',
      'EXPLAIN (ANALYSE) SELECT 1',
      'EXPLAIN (ANALYSE true) SELECT 1',
      'SELECT * FROM pages FOR UPDATE',
      'SELECT * FROM pages FOR SHARE',
      'SELECT pg_advisory_lock(1)',
      'SELECT pg_try_advisory_xact_lock(1)',
      "SELECT nextval('pages_id_seq')",
      "SELECT setval('pages_id_seq', 1)",
      "SELECT set_config('default_transaction_read_only', 'off', false)",
      "SELECT set_config('gbrain.topology_change', 'on', true)",
      "SELECT set_config('statement_timeout', '5s', false)",
      "SELECT set_config('statement_timeout', '5s', $1)",
      'SELECT lo_create(0)',
      'SELECT pg_terminate_backend(1)',
      "SELECT pg_notify('ch', 'payload')",
      'SELECT txid_current()',
      'SELECT pg_current_xact_id()',
      "SELECT pg_logical_slot_get_changes('slot', NULL, NULL)",
      "SELECT currval('pages_id_seq')",
      'SELECT lastval()',
      "SELECT 1; DELETE FROM pages WHERE slug = 'a'", 'SELECT 1 /* unterminated',
      'DECLARE c CURSOR WITH HOLD FOR SELECT 1', 'DECLARE c NO SCROLL CURSOR FOR SELECT 1 FROM pages FOR UPDATE', 'FETCH 1 FROM c; DELETE FROM pages',
    ];
    for (const sql of blocked) {
      expect(() => assertReadOnlySql(sql, 'executeRaw', 'unit')).toThrow(ReadOnlyEngineViolationError);
    }
    expect(() => assertReadOnlySql(
      'SELECT set_config(name, value, true) FROM unnest($1::text[], $2::text[]) AS settings(name, value)',
      'executeRaw',
      'unit',
      [['gbrain.topology_change'], ['on']],
    )).toThrow(ReadOnlyEngineViolationError);
    expect(() => assertReadOnlySql(
      'SELECT set_config(name, value, true) FROM arbitrary_table',
      'executeRaw',
      'unit',
      [['statement_timeout'], ['5s']],
    )).toThrow(ReadOnlyEngineViolationError);
    expect(() => assertReadOnlySql(
      'SELECT set_config(name, value, true) FROM unnest($10::text[], $2::text[]) AS settings(name, value)',
      'executeRaw',
      'unit',
      [['statement_timeout'], ['5s']],
    )).toThrow(ReadOnlyEngineViolationError);

    const allowed = [
      'SELECT 1',
      "SELECT slug FROM pages WHERE compiled_truth = 'DELETE FROM pages'",
      '/* INSERT INTO pages */ SELECT count(*) FROM pages',
      'SET LOCAL statement_timeout = 5000',
      'SET LOCAL jit = off',
      "SELECT set_config('statement_timeout', '5000ms', true)",
      "SELECT set_config('plan_cache_mode', 'force_generic_plan', true)",
      'SHOW server_version', 'DECLARE sync_pass_pages NO SCROLL CURSOR FOR SELECT 1', 'FETCH 2000 FROM sync_pass_pages', 'CLOSE sync_pass_pages',
    ];
    for (const sql of allowed) {
      expect(() => assertReadOnlySql(sql, 'executeRaw', 'unit')).not.toThrow();
    }
    expect(() => assertReadOnlySql(
      'SELECT set_config(name, value, true) FROM unnest($1::text[], $2::text[]) AS settings(name, value)',
      'executeRaw',
      'unit',
      [['hnsw.ef_search', 'enable_sort'], ['100', 'off']],
    )).not.toThrow();
  });

  test('CLI read-only / preview / dry-run detector covers flags, end-of-options, and preview-by-default commands', () => {
    expect(hasCliPreviewOrDryRunFlag(['--dry-run'])).toBe(true);
    expect(hasCliPreviewOrDryRunFlag(['--dry-run=true'])).toBe(true);
    expect(hasCliPreviewOrDryRunFlag(['--dry-run=false'])).toBe(false);
    expect(hasCliPreviewOrDryRunFlag(['--dry-run', 'false'])).toBe(false);
    expect(hasCliPreviewOrDryRunFlag(['--preview'])).toBe(true);
    expect(hasCliPreviewOrDryRunFlag(['--remediation-plan'])).toBe(true);
    expect(hasCliPreviewOrDryRunFlag(['--no-migrate'])).toBe(true);
    expect(hasCliPreviewOrDryRunFlag(['--', '--dry-run'])).toBe(false);
    expect(hasCliPreviewOrDryRunFlag(['put', 'notes/a', '--', '--dry-run'])).toBe(false);
    expect(hasDryRunFlag(['put_page', '{}', '--', '--dry-run'])).toBe(true);
    expect(hasDryRunFlag(['put', '--dry-run=0'])).toBe(false);
    expect(hasDryRunFlag(['put', '--dry-run=FALSE'])).toBe(false);
    expect(hasDryRunFlag(['put', '--dry-run'])).toBe(true);

    expect(isCliReadOnlyConnect('sync', ['--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('embed', ['--stale', '--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('repair', [])).toBe(true);
    expect(isCliReadOnlyConnect('repair', ['--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('repair', ['safe-chunks'])).toBe(true);
    expect(isCliReadOnlyConnect('repair', ['safe-chunks', '--apply'])).toBe(false);
    expect(isCliReadOnlyConnect('repair', ['safe-chunks', '--apply', '--dry-run'])).toBe(true);
    expect(withCliReadOnlyConnectOpts(undefined, 'repair', ['stale-atoms'])).toEqual({ readOnly: true, probeOnly: true, allowPreviewApprovalWrite: true });
    expect(withCliReadOnlyConnectOpts(undefined, 'repair', ['stale-atoms', '--dry-run'])).toEqual({ readOnly: true, probeOnly: true });
    expect(isCliReadOnlyConnect('migrate', ['--to', 'postgres', '--plan'])).toBe(true);
    expect(isCliReadOnlyConnect('migrate', ['--to', 'postgres', '--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('doctor', ['--fix', '--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('doctor', ['--fix'])).toBe(false);
    expect(isCliReadOnlyConnect('doctor', ['--fix', '--no-migrate'])).toBe(false);
    expect(withCliReadOnlyConnectOpts(undefined, 'doctor', ['--fix', '--no-migrate'])).toEqual({ probeOnly: true });
    expect(isCliReadOnlyConnect('doctor', ['--no-migrate'])).toBe(true);
    expect(isCliReadOnlyConnect('profile', ['import', 'notes.json'])).toBe(true);
    expect(isCliReadOnlyConnect('profile', ['import', '--status', 'rec-1'])).toBe(true);
    expect(isCliReadOnlyConnect('profile', ['import', 'notes.json', '--yes', '--preview', 'abc123'])).toBe(false);
    expect(isCliReadOnlyConnect('profile', ['import', '--resume', 'rec-1'])).toBe(false);
    expect(isCliReadOnlyConnect('profile', ['import', 'notes.json', '--yes', '--preview', 'abc123', '--dry-run'])).toBe(true);

    expect(isReadOnlyPersistenceAdmin('writer_status', {})).toBe(true);
    expect(isReadOnlyPersistenceAdmin('writer_reconcile_preview', {})).toBe(true);
    expect(isReadOnlyPersistenceAdmin('company_brain_preview', {})).toBe(true);
    expect(isReadOnlyPersistenceAdmin('trust_preview', {})).toBe(true);
    expect(isReadOnlyPersistenceAdmin('trust_read', {})).toBe(true);
    expect(isReadOnlyPersistenceAdmin('writer_settle_effects', {})).toBe(true);
    expect(isReadOnlyPersistenceAdmin('writer_settle_effects', { apply: true })).toBe(false);
    expect(isReadOnlyPersistenceAdmin('writer_sync', { options: { dryRun: true } })).toBe(true);
    expect(isReadOnlyPersistenceAdmin('writer_reindex_code', { options: { dryRun: true } })).toBe(true);
    expect(isReadOnlyPersistenceAdmin('writer_embed_facts', { options: { dryRun: true } })).toBe(true);
    expect(isReadOnlyPersistenceAdmin('writer_activate', { dry_run: true })).toBe(true);
    expect(isReadOnlyPersistenceAdmin('writer_activate', {})).toBe(false);
    expect(isReadOnlyPersistenceAdmin('writer_reconcile_backups', { action: 'list' })).toBe(true);
    expect(isReadOnlyPersistenceAdmin('writer_reconcile_backups', { action: 'remove' })).toBe(false);
    expect(isCliReadOnlyConnect('trust', ['backfill', '--label-lowerings'])).toBe(true);
    expect(isCliReadOnlyConnect('serve', ['--access', 'read-only'], { engineKind: 'postgres' })).toBe(true);
    expect(isCliReadOnlyConnect('serve', ['--access', 'read-only'], { engineKind: 'pglite' })).toBe(false);
  });

  test('tripwire catches a buggy dry_run handler attempting a direct or raw write', async () => {
    const fakeEngine = {
      kind: 'pglite',
      getPage: async () => null,
      putPage: async () => { throw new Error('underlying putPage must never be reached'); },
      executeRaw: async () => [],
      disconnect: async () => {},
    } as unknown as BrainEngine;

    const buggyPutOp: Operation = {
      name: 'put_page',
      description: 'synthetic buggy op',
      scope: 'write',
      mutating: true,
      idempotent: true,
      destructive: false,
      outputRedaction: 'no_stored_text',
      params: {},
      handler: async (ctx) => {
        await ctx.engine.putPage('notes/leaked', { type: 'note', title: 'Leaked', compiled_truth: 'x', timeline: '' });
        return { leaked: true };
      },
    };
    const wrappedPut = withDryRunGuard(buggyPutOp, buggyPutOp.handler);
    const ctx = buildOperationContext(fakeEngine, { dry_run: true }, { remote: false, sourceId: 'default' });
    await expect(wrappedPut(ctx, { dry_run: true })).rejects.toThrow(ReadOnlyEngineViolationError);

    const buggySqlOp: Operation = {
      ...buggyPutOp,
      handler: async (ctx) => {
        await ctx.engine.executeRaw("DELETE FROM pages WHERE slug = 'x'");
        return { leaked: true };
      },
    };
    const wrappedSql = withDryRunGuard(buggySqlOp, buggySqlOp.handler);
    await expect(wrappedSql(ctx, { dry_run: true })).rejects.toThrow(ReadOnlyEngineViolationError);
  });
});

for (const kind of testBackends()) {
  describe(`${kind} throwing-store proof across engine guard, all 100 mutating ops, and read-only ops`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let wire: Tripwire;

    beforeAll(async () => {
      wire = installTripwire();
      if (kind === 'postgres' && process.env.DATABASE_URL) assertSafeE2eDatabaseUrl(process.env.DATABASE_URL);
      ({ engine, close } = await isolatedSharedSkillsEngine(kind === 'postgres' ? process.env.DATABASE_URL : undefined));
      await engine.putPage('notes/seed-sample', {
        type: 'note',
        title: 'Seed Sample',
        compiled_truth: 'Seed content for read-only verification.',
        timeline: '',
      });
    }, 120_000);

    afterAll(async () => {
      wire.dispose();
      await close?.();
      expect(wire.egress).toEqual([]);
      expect(wire.generative()).toEqual([]);
    });

    test('createReadOnlyEngine blocks writes, migrations, raw handle escapes, and transaction writes while serving reads', async () => {
      const { guarded, violations } = makeThrowingStore(engine, `${kind}:direct`);
      expect(isReadOnlyEngine(guarded)).toBe(true);
      expect(unwrapReadOnlyEngine(guarded)).toBe(engine);
      // Async return safety (must not look like a thenable)
      expect(await Promise.resolve(guarded)).toBe(guarded);

      // Reads succeed cleanly
      const seeded = await guarded.getPage('notes/seed-sample');
      expect(seeded?.slug).toBe('notes/seed-sample');
      const rows = await guarded.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages');
      expect(Number(rows[0]?.n)).toBeGreaterThanOrEqual(1);

      // Typed writes, deletes, and schema/migrations throw
      expect(() => (guarded as any).putPage('notes/nope', { type: 'note', title: 'No', compiled_truth: 'x', timeline: '' })).toThrow(ReadOnlyEngineViolationError);
      expect(() => (guarded as any).deletePage('notes/seed-sample')).toThrow(ReadOnlyEngineViolationError);
      expect(() => (guarded as any).setConfig('version', '1')).toThrow(ReadOnlyEngineViolationError);
      expect(() => (guarded as any).initSchema()).toThrow(ReadOnlyEngineViolationError);
      expect(() => (guarded as any).runMigration({ version: 9999 })).toThrow(ReadOnlyEngineViolationError);
      expect(() => (guarded as any).nonexistentMutation()).toThrow(ReadOnlyEngineViolationError);

      // Raw handle escape getters throw immediately on access
      expect(() => (guarded as any).engineSql).toThrow(ReadOnlyEngineViolationError);
      if (engine instanceof PGLiteEngine) {
        expect(() => (guarded as any).db).toThrow(ReadOnlyEngineViolationError);
      }
      if (engine instanceof PostgresEngine) {
        expect(() => (guarded as any).sql).toThrow(ReadOnlyEngineViolationError);
      }

      // Raw SQL mutations throw before reaching DB
      expect(() => guarded.executeRaw("DELETE FROM pages WHERE slug = 'notes/seed-sample'")).toThrow(ReadOnlyEngineViolationError);
      expect(() => guarded.executeRaw("UPDATE config SET value = '0' WHERE key = 'version'")).toThrow(ReadOnlyEngineViolationError);
      expect(() => guarded.executeRaw('DROP TABLE IF EXISTS nope_table')).toThrow(ReadOnlyEngineViolationError);

      // Nested transaction forces readOnly=true and wraps tx
      await expect(
        guarded.transaction(async tx => {
          expect(isReadOnlyEngine(tx)).toBe(true);
          await tx.putPage('notes/inside-tx', { type: 'note', title: 'No', compiled_truth: 'x', timeline: '' });
        }),
      ).rejects.toThrow(ReadOnlyEngineViolationError);

      await expect(
        guarded.transaction(async tx => {
          await tx.executeRaw("INSERT INTO config(key, value) VALUES ('evil', '1')");
        }),
      ).rejects.toThrow(ReadOnlyEngineViolationError);

      // ddl transactions are refused immediately
      expect(() => guarded.transaction(async () => {}, { ddl: true })).toThrow(ReadOnlyEngineViolationError);

      // Reserved connection and keywordBoundedRead also block SQL writes
      await expect(
        guarded.withReservedConnection(async conn => {
          await conn.executeRaw("DELETE FROM pages WHERE slug = 'notes/seed-sample'");
        }),
      ).rejects.toThrow(ReadOnlyEngineViolationError);

      await expect(
        guarded.keywordBoundedRead(async db => {
          await db.executeRaw("DELETE FROM pages WHERE slug = 'notes/seed-sample'");
        }),
      ).rejects.toThrow(ReadOnlyEngineViolationError);

      expect(violations.length).toBeGreaterThanOrEqual(12);
      // Seed page is intact
      expect((await engine.getPage('notes/seed-sample'))?.slug).toBe('notes/seed-sample');
    });

    test('every mutating operation (100/100) with dry_run=true produces zero store violations', async () => {
      const snapshot = async () => ({
        pages: await engine.executeRaw('SELECT id, slug, source_id, compiled_truth, deleted_at FROM pages ORDER BY id'),
        facts: await engine.executeRaw('SELECT * FROM facts ORDER BY id'),
        config: await engine.executeRaw('SELECT key, value FROM config ORDER BY key'),
        sources: await engine.executeRaw('SELECT id, archived FROM sources ORDER BY id'),
      });
      const before = await snapshot();

      const mutatingOps = operations.filter(o => o.mutating === true);
      expect(mutatingOps.length).toBe(Object.keys(OP_DRY_RUN_POLICY).length);

      for (const op of mutatingOps) {
        const { guarded, violations } = makeThrowingStore(engine, `${kind}:op:${op.name}`);
        const policy = dryRunPolicyFor(op.name);
        const params = { ...sampleParamsForOp(op), dry_run: true };

        // Ensure finalizeOperation has wrapped the op
        finalizeOperation(op);

        const result = await dispatchToolCall(guarded, op.name, params, {
          sourceId: 'default',
          transport: 'stdio',
          remote: false,
          auth: {
            token: '',
            clientId: 'test-local-admin',
            scopes: ['read', 'write', 'admin', 'sources_admin', 'skill_publisher', 'skill_editor', 'skill_member_self', 'skills_member_self', 'skills_admin', 'skills_editor', 'skills_publisher'],
            sourceId: 'default',
          },
        });

        if (policy === 'refuse') {
          expect(result.isError).toBe(true);
          const body = JSON.parse(result.content[0]!.text);
          expect(body.code).toBe('invalid_params');
          expect(body.message).toContain('dry_run');
          // Also prove direct handleToolCall refuses identically
          await expect(handleToolCall(guarded, op.name, params)).rejects.toMatchObject({
            code: 'invalid_params',
          });
        } else if (policy === 'handler_refuses') {
          expect({ op: op.name, isError: result.isError }).toEqual({ op: op.name, isError: true });
          const body = JSON.parse(result.content[0]!.text);
          expect({ op: op.name, code: body.code }).toEqual({ op: op.name, code: 'invalid_params' });
          expect({ op: op.name, msg: String(body.message ?? '') }).toEqual({
            op: op.name,
            msg: expect.stringMatching(/dry_run|preview/i),
          });
        } else if (policy === 'supported' && result.isError) {
          const body = JSON.parse(result.content[0]!.text);
          expect({ op: op.name, msg: String(body.message ?? '') }).toEqual({
            op: op.name,
            msg: expect.not.stringMatching(/Missing required parameter|unknown parameter|Read-only engine refused/i),
          });
        }

        // The throwing-store wrapper MUST have recorded ZERO write/delete/migration violations!
        expect({ op: op.name, violations: violations.map(v => v.message) }).toEqual({
          op: op.name,
          violations: [],
        });
      }

      expect(await snapshot()).toEqual(before);
    }, 120_000);

    test('read-only operations against createReadOnlyEngine execute with zero store or background write violations', async () => {
      const { guarded, violations } = makeThrowingStore(engine, `${kind}:read-ops`);
      const readCalls: Array<[string, Record<string, unknown>]> = [
        ['get_page', { slug: 'notes/seed-sample' }],
        ['list_pages', { limit: 10 }],
        ['find_pages', { pattern: 'seed' }],
        ['search', { query: 'Seed', match: 'keyword' }],
        ['query', { query: 'Seed' }],
        ['get_stats', {}],
        ['get_health', {}],
        ['recall', { q: 'Seed' }],
        ['entity', { name: 'Seed Sample' }],
        ['sources_list', {}],
        ['open_loops', {}],
      ];

      for (const [name, args] of readCalls) {
        const res = await dispatchToolCall(guarded, name, args, {
          sourceId: 'default',
          transport: 'stdio',
          remote: false,
        });
        expect({ name, isError: res.isError ?? false }).toEqual({ name, isError: false });
      }

      // Delta with session_id must not trip session_context_state writes
      const deltaRes = await dispatchToolCall(guarded, 'delta', { session_id: 'ro-sess-1' }, {
        sourceId: 'default',
        transport: 'stdio',
        remote: false,
      });
      expect(deltaRes.isError ?? false).toBe(false);
      expect(await upsertSessionContextState(guarded, 'default', 'cli', 'ro-sess-2', { standingEntities: [] })).toEqual({ ok: false, error: 'read_only' });
      await gcSessionContextState(guarded);

      // Access read-log must skip writes on read-only engine even though engineKey unwraps to base
      const readLogBefore = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM access_read_log');
      recordAccessRead(guarded, {
        member: 'alice-example',
        audience: null,
        operation: 'get_page',
        transport: 'stdio',
        result_code: 'ok',
        page_ids: [1],
      });
      await flushAccessReadLog();
      const readLogAfter = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM access_read_log');
      expect(Number(readLogAfter[0]?.n)).toBe(Number(readLogBefore[0]?.n));

      // Chat-usage sink must skip DB writes when currentEngineScope() is read-only
      const chatBefore = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM chat_usage_log');
      const sink = makeEngineChatUsageSink(engine);
      const deregister = registerChatUsageSink(sink, engine);
      try {
        withEngineScope(guarded, () => {
          recordChatUsage({
            model: 'gpt-4o-mini',
            provider: 'openai',
            phase: 'test',
            usage: { input_tokens: 10, output_tokens: 5 },
          });
        });
        await sink.drain();
      } finally {
        deregister();
      }
      const chatAfter = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM chat_usage_log');
      expect(Number(chatAfter[0]?.n)).toBe(Number(chatBefore[0]?.n));

      // Decide store must drop read-only receipts/spend and never call ensureDecideState in receiptSalt
      __resetDecideStoreForTests();
      const spendBefore = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM decide_spend');
      const receiptsBefore = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM decision_receipts');
      recordSpend(guarded, {
        request_id: 'ro-req-1',
        slot: 'intent',
        provider: 'openai',
        model_resolved: 'gpt-4o-mini',
        lane: 'hot',
        remote: false,
        input_tokens: 10,
        cost_usd: 0.001,
        outcome: 'ok',
      });
      recordReceipts(guarded, [{
        decision_id: 'ro-dec-1',
        slot: 'intent',
        mode: 'on',
        outcome: 'override',
        provider: 'openai',
        model_resolved: 'gpt-4o-mini',
        call_site: 'test',
        lane: 'hot',
        remote: false,
      }]);
      await flushDecideWrites();
      const spendAfter = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM decide_spend');
      const receiptsAfter = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM decision_receipts');
      expect(Number(spendAfter[0]?.n)).toBe(Number(spendBefore[0]?.n));
      expect(Number(receiptsAfter[0]?.n)).toBe(Number(receiptsBefore[0]?.n));
      const salt = await receiptSalt(guarded);
      expect(typeof salt).toBe('string');
      expect(salt.length).toBeGreaterThan(0);

      // needsEngineScope must re-enter when read-only polarity flips on the same underlying engine,
      // stay false when already scoped to the same engine/polarity, and match the process embedded-engine latch when unscoped or on another engine
      const hasEmbedded = processHasEmbeddedEngines();
      const otherEngine = {};
      const guardedSibling = createReadOnlyEngine(engine, kind + ':scope-sibling');
      expect(needsEngineScope(guarded)).toBe(true);
      expect(needsEngineScope(engine)).toBe(hasEmbedded);
      expect(withEngineScope(engine, () => needsEngineScope(engine))).toBe(false);
      expect(withEngineScope(guarded, () => needsEngineScope(guarded))).toBe(false);
      expect(withEngineScope(guarded, () => needsEngineScope(guardedSibling))).toBe(false);
      expect(withEngineScope(engine, () => needsEngineScope(otherEngine))).toBe(hasEmbedded);
      expect(withEngineScope(engine, () => needsEngineScope(guarded))).toBe(true);
      expect(withEngineScope(guarded, () => needsEngineScope(engine))).toBe(true);

      // createReadOnlyEngine must be monotonic: re-wrapping a strict proxy cannot escalate to allowPreviewApprovalWrite
      const escalated = createReadOnlyEngine(guarded, kind + ':escalate-attempt', { allowPreviewApprovalWrite: true });
      expect(allowsPreviewApprovalWrite(escalated)).toBe(false);
      const escHash = 'c'.repeat(64);
      await saveApprovedSet(escalated, { command: 'stale-atoms', hash: escHash }, [{ slug: 'z' }]);
      await expect(loadApprovedSet(engine, { command: 'stale-atoms', hash: escHash, previewCommand: 'gbrain repair stale-atoms' })).rejects.toThrow(/preview changed/i);

      // beginSnapshotRead on a read-only engine must force readOnly: true even when passed { readOnly: false }
      const snapRo = await guarded.transaction(async tx => {
        await tx.beginSnapshotRead({ readOnly: false });
        const [row] = await tx.executeRaw<{ ro: string }>("SELECT current_setting('transaction_read_only') AS ro");
        return row?.ro;
      });
      expect(snapRo).toBe('on');

      // Lock-option, default-locking, raw-getter, and write-classified reads must fail closed
      const lockProbe = createReadOnlyEngine(engine, kind + ':lock-probe');
      expect(() => (lockProbe as unknown as { searchRead: unknown }).searchRead).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.issueOauthTokens([])).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readSharedSkillCatalogIdentity()).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readNoopEmbeddingCandidates({} as never)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readSourceArchivedForShare('default')).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readWorktreeAdmission({} as never)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.listFenceFactRows({} as never)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.listHeldRows({} as never)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.listGuardedTakeRows({} as never)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.listPageGitEffectsForStrip('default', 'a')).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readAccessTokenMemberGrant('00000000-0000-0000-0000-000000000001')).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readAccessTokenMemberGrant('00000000-0000-0000-0000-000000000001', {})).toThrow(ReadOnlyEngineViolationError);
      await expect(guarded.readAccessTokenMemberGrant('00000000-0000-0000-0000-000000000001', { lock: false })).resolves.toBeUndefined();
      expect(() => lockProbe.readLocalWriterRow('missing', { lock: true })).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.getDecideProposal(1, true)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.getTrustProposal(1, true)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readLiveStoredBody('default', 'notes/seed-sample', true)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readFactWithdrawalClaim({ lock: true } as never)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readReplacementTarget({ lock: true } as never)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readWriterAdminState({ lock: true })).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readLedgerSource('default', { batch: true })).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readSourceState('default', { lock: 'share' })).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readSourceMembership('default', { lock: 'update' })).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.readScopeSourceConfigs(['default'], 'update')).toThrow(ReadOnlyEngineViolationError);
      await expect(guarded.readSourceMembership('default')).resolves.toBeDefined();
      await expect(guarded.readLiveStoredBody('default', 'notes/seed-sample')).resolves.toBeDefined();
      await expect(guarded.readLedgerSource('default')).resolves.toBeDefined();
      expect(() => lockProbe.ownerOnlyMarkTriggers({ ensure: true })).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.ownerOnlyMarkTriggers({ installing: true })).toThrow(ReadOnlyEngineViolationError);
      await expect(guarded.ownerOnlyMarkTriggers()).resolves.toBeDefined();
      await expect(guarded.purgeDeletedPages(72, { dryRun: true })).resolves.toMatchObject({ count: expect.any(Number) });
      await expect(selectPurgeCandidates(guarded, 72)).resolves.toMatchObject({ count: expect.any(Number) });
      expect(() => lockProbe.purgeDeletedPages(72)).toThrow(ReadOnlyEngineViolationError);
      expect(() => lockProbe.purgeDeletedPages(72, { dryRun: false })).toThrow(ReadOnlyEngineViolationError);

      // Fence census on a read-only engine keeps in-memory findings without mutating op_checkpoints
      const malformedSlug = 'notes/ro-broken-fence-probe';
      await engine.putPage(malformedSlug, {
        type: 'note',
        title: 'Broken Fence Probe',
        compiled_truth: ['## Facts', '', '<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |', '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|', '| 1 | Synthetic fact | fact | 1.0 | private | medium | 2026-01-01 |  | call |  |', '', ''].join('\n'),
        timeline: '',
      });
      const ckptBefore = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM op_checkpoints');
      const candidates = await withReadOnlyCensusScope(guarded, async scoped => {
        const censusRes = await runFenceCensus(scoped, { sourceIds: ['default'], deadline: Date.now() + 10_000 });
        expect(censusRes.length).toBeGreaterThan(0);
        expect(censusRes.every(r => r.complete)).toBe(true);
        return readCandidateRecords(scoped, ['default']);
      });
      expect(candidates.some(c => c.key === malformedSlug)).toBe(true);
      // Overlay is per-scope: outside the completed scope, live DB has zero leaked candidate rows
      expect((await readCandidateRecords(guarded, ['default'])).some(c => c.key === malformedSlug)).toBe(false);
      // Overlay clearCandidateParts hides DB part in memory without mutating op_checkpoints, and stays isolated per scope
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'");
      const testIds = { sourceId: 'default', incarnation: srcRow!.incarnation, key: 'notes/ro-clear-probe' };
      const samplePage = { tier: 'llm' as const, reasons: ['no_header'], location: null, sha256: '1'.repeat(64), checked_at: new Date().toISOString(), page_id: 1, updated_at: new Date().toISOString(), content_hash: null, source_path: null };
      const sampleFile = { tier: 'llm' as const, reasons: ['no_header'], location: null, sha256: '2'.repeat(64), checked_at: new Date().toISOString(), path: 'notes/ro-clear-probe.md', mtime_ms: 1 };
      await upsertCandidatePart(engine, testIds, 'page', samplePage);
      await upsertCandidatePart(engine, testIds, 'file', sampleFile);
      try {
        await withReadOnlyCensusScope(guarded, async scoped => {
          await clearCandidateParts(scoped, { sourceId: testIds.sourceId, incarnation: testIds.incarnation }, 'page', [testIds.key]);
          const roRows = await readCandidateRecords(scoped, ['default']);
          const hit = roRows.find(r => r.key === testIds.key);
          expect(hit?.page).toBeUndefined();
          expect(hit?.file).toBeDefined();
        });
        const freshScopeRows = await withReadOnlyCensusScope(guarded, scoped => readCandidateRecords(scoped, ['default']));
        expect(freshScopeRows.find(r => r.key === testIds.key)?.page).toBeDefined();
      } finally {
        await clearCandidateParts(engine, { sourceId: testIds.sourceId, incarnation: testIds.incarnation }, 'page', [testIds.key]);
        await clearCandidateParts(engine, { sourceId: testIds.sourceId, incarnation: testIds.incarnation }, 'file', [testIds.key]);
      }
      const ckptAfterCensus = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM op_checkpoints');
      expect(Number(ckptAfterCensus[0]?.n)).toBe(Number(ckptBefore[0]?.n));

      // runRepairCommand on a strict read-only engine reports approval_persisted: false and approval_note in JSON output
      const origLog = console.log;
      const repairOut: string[] = [];
      console.log = (...a: unknown[]) => { repairOut.push(a.map(String).join(' ')); };
      try {
        await runRepairCommand(guarded, ['fences', '--source', 'default', '--json']);
      } finally {
        console.log = origLog;
      }
      const repairJson = JSON.parse(repairOut.join('\n')) as { approval_persisted?: boolean; approval_note?: string };
      expect(repairJson.approval_persisted).toBe(false);
      expect(repairJson.approval_note).toContain('read-only/dry-run');

      // Strict read-only engine suppresses saveApprovedSet and marks suppression; repair-preview boundary allows only saveApprovedSet
      const strictHash = 'a'.repeat(64);
      await saveApprovedSet(guarded, { command: 'stale-atoms', hash: strictHash }, [{ slug: 'x' }]);
      expect(wasPreviewApprovalSuppressed(guarded)).toBe(true);
      await expect(loadApprovedSet(engine, { command: 'stale-atoms', hash: strictHash, previewCommand: 'gbrain repair stale-atoms' })).rejects.toThrow(/preview changed/i);
      const repairPreviewRo = createReadOnlyEngine(engine, kind + ':repair-preview', { allowPreviewApprovalWrite: true });
      expect(isReadOnlyEngine(repairPreviewRo)).toBe(true);
      expect(allowsPreviewApprovalWrite(repairPreviewRo)).toBe(true);
      expect(() => repairPreviewRo.putPage('notes/blocked-in-repair-preview', { type: 'note', title: 'X', compiled_truth: 'x', timeline: '' })).toThrow(ReadOnlyEngineViolationError);
      const previewHashOk = 'b'.repeat(64);
      await saveApprovedSet(repairPreviewRo, { command: 'stale-atoms', hash: previewHashOk }, [{ slug: 'y' }]);
      const loaded = await loadApprovedSet(engine, { command: 'stale-atoms', hash: previewHashOk, previewCommand: 'gbrain repair stale-atoms' });
      expect(loaded.items).toEqual([{ slug: 'y' }]);
      await engine.executeRaw("DELETE FROM op_checkpoints WHERE op = 'repair-approval' AND fingerprint = $1", ['stale-atoms:' + previewHashOk]);
      await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [malformedSlug]);

      // correct dry_run must still refuse guest sources when ctx.auth is absent
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('guest-ro-probe', 'Guest Probe') ON CONFLICT (id) DO NOTHING");
      await engine.executeRaw("INSERT INTO guest_sources (source_id, writers) VALUES ('guest-ro-probe', ARRAY[]::text[]) ON CONFLICT (source_id) DO NOTHING");
      try {
        const stdioDryCtx = buildOperationContext(guarded, { dry_run: true }, { remote: true, sourceId: 'guest-ro-probe' });
        await expect(runCorrect(stdioDryCtx, { rule: 'Always verify.', scope: 'team', source_id: 'guest-ro-probe' })).rejects.toMatchObject({ code: 'correct_guest_refused' });
      } finally {
        await engine.executeRaw("DELETE FROM guest_sources WHERE source_id = 'guest-ro-probe'");
        await engine.executeRaw("DELETE FROM sources WHERE id = 'guest-ro-probe'");
      }

      // purge_fact { id, reason, dry_run: true } against a real seeded fact succeeds (including setPurgeProbeTimeout) with zero store writes
      const insertedFact = await engine.insertFact(
        { fact: 'Synthetic purge preview fact.', kind: 'fact', entity_slug: 'people/alice-example', visibility: 'private', source: 'test' },
        { source_id: 'default' },
      );
      try {
        const realPurgeDryRes = await dispatchToolCall(guarded, 'purge_fact', {
          id: insertedFact.id,
          reason: 'Synthetic dry-run probe',
          dry_run: true,
        }, { sourceId: 'default', remote: false });
        expect(realPurgeDryRes.isError ?? false).toBe(false);
        expect(JSON.parse(realPurgeDryRes.content[0]!.text)).toMatchObject({ dry_run: true, action: 'purge_fact' });
      } finally {
        await engine.executeRaw('DELETE FROM facts WHERE id = $1', [insertedFact.id]);
      }

      // edit_page dry_run with valid expected_revision + old_text/new_text reaches its dry_run preview return cleanly
      const pageForEdit = JSON.parse((await dispatchToolCall(guarded, 'get_page', { slug: 'notes/seed-sample' }, { sourceId: 'default', remote: false })).content[0]!.text);
      const editDryRes = await dispatchToolCall(guarded, 'edit_page', {
        slug: 'notes/seed-sample',
        expected_revision: pageForEdit.revision,
        edits: [{ old_text: 'Seed content', new_text: 'Edited content' }],
        dry_run: true,
      }, { sourceId: 'default', remote: false });
      expect(editDryRes.isError ?? false).toBe(false);
      expect(JSON.parse(editDryRes.content[0]!.text)).toMatchObject({ dry_run: true });

      // writeLastKnown, recordSoakEvent, wakeshift drain, and capacity file cache skip writes on read-only engines
      await writeLastKnown(guarded, [{ entry: { name: 'probe', emits: ['probe'] } as never, state: 'done', checks: [{ name: 'probe', status: 'ok', message: 'ok' }], elapsed_ms: 1 }]);
      await recordSoakEvent(guarded, 'sync_non_plain', 1);
      const wakeReport = await drainWakes(guarded);
      expect(wakeReport).toMatchObject({ delivered: 0, retried: 0, dead: 0, ended: 0, skipped: 'off' });
      const wakeHandle = startWakeDrain(guarded, { intervalMs: 10 });
      wakeHandle.stop();

      // RAW_ENGINE on a wrapped deadlineBoundEngine never escapes read-only confinement
      const deadlineWrapped = createReadOnlyEngine(deadlineBoundEngine(engine), 'test:deadline-raw');
      expect((deadlineWrapped as unknown as Record<symbol, unknown>)[RAW_ENGINE]).toBe(deadlineWrapped);
      expect(() => ((deadlineWrapped as unknown as Record<symbol, unknown>)[RAW_ENGINE] as BrainEngine).putPage('notes/escaped', { type: 'note', title: 'No', compiled_truth: 'x', timeline: '' })).toThrow(ReadOnlyEngineViolationError);

      // deadlineBoundEngine(createReadOnlyEngine(pg)) preserves timeoutMs + signal on executeRaw-backed doctor reads
      const capturedOpts: Array<{ timeoutMs?: number; signal?: AbortSignal } | undefined> = [];
      const fakePg = {
        kind: 'postgres',
        async executeRaw(_sql: string, _params?: unknown[], opts?: { timeoutMs?: number; signal?: AbortSignal }) {
          capturedOpts.push(opts);
          return [];
        },
        async readDoctorSources(this: { executeRaw: (s: string, p?: unknown[], o?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<unknown[]> }) {
          return this.executeRaw('SELECT id FROM sources');
        },
      } as unknown as BrainEngine;
      const roFakePg = createReadOnlyEngine(fakePg, 'test:pg-deadline');
      const boundRoPg = deadlineBoundEngine(roFakePg);
      expect(isReadOnlyEngine(boundRoPg)).toBe(true);
      expect(deadlineBoundEngine(roFakePg)).toBe(boundRoPg);
      await withStatementDeadline({ startedAt: Date.now(), deadlineAt: Date.now() + 5000, expired: false }, async () => {
        await boundRoPg.readDoctorSources('guest_marked_ids');
      });
      expect(capturedOpts.length).toBe(1);
      expect(typeof capturedOpts[0]?.timeoutMs).toBe('number');
      expect(capturedOpts[0]?.signal).toBeDefined();
      expect(() => boundRoPg.putPage('notes/nope', { type: 'note', title: 'No', compiled_truth: 'x', timeline: '' })).toThrow(ReadOnlyEngineViolationError);

      // readProjectionSnapshot on a read-only RustEngine skips beginSnapshotRead (which RustEngine does not implement)
      let rustSnapCalled = false;
      const fakeRust = {
        kind: 'rust',
        async beginSnapshotRead() { throw new Error('engine_capability_missing'); },
        async lockPageKeys() { throw new Error('must not lock in read-only mode'); },
        async readPageSnapshot() { rustSnapCalled = true; return null; },
        async transaction<T>(fn: (tx: BrainEngine) => Promise<T>) { return fn(fakeRust); },
      } as unknown as BrainEngine;
      const rustProj = await readProjectionSnapshot(createReadOnlyEngine(fakeRust, 'test:rust-proj'), 'notes/seed-sample', 'default');
      expect(rustProj).toBeNull();
      expect(rustSnapCalled).toBe(true);

      // deadlineBoundEngine on a recovered read-only degraded engine never stack-overflows
      const roLive = createReadOnlyEngine({ kind: 'postgres', executeRaw: async () => [], disconnect: async () => {} } as unknown as BrainEngine, 'test:degraded-ro');
      const degradedRo = createDegradedEngine({ initialError: new Error('down'), reconnect: async () => roLive, minIntervalMs: 0 });
      await expect(degradedRo.executeRaw('SELECT 1')).rejects.toMatchObject({ code: 'GBRAIN_RECOVERED_RETRY' });
      expect(isReadOnlyEngine(degradedRo)).toBe(true);
      const boundedDegraded = deadlineBoundEngine(degradedRo);
      expect(isReadOnlyEngine(boundedDegraded)).toBe(true);
      await expect(boundedDegraded.executeRaw('SELECT 1')).resolves.toEqual([]);

      // deadlineBoundEngine preserves noDisconnect + allowPreviewApprovalWrite + monotonicity on shared-RW BrainRegistry handles
      let sharedDisconnected = false;
      const fakeSharedRw = { kind: 'postgres', executeRaw: async () => [], disconnect: async () => { sharedDisconnected = true; } } as unknown as BrainEngine;
      const roShared = createReadOnlyEngine(fakeSharedRw, 'registry:read_only', { allowPreviewApprovalWrite: true, noDisconnect: true });
      const boundedShared = deadlineBoundEngine(roShared);
      expect(allowsPreviewApprovalWrite(boundedShared)).toBe(true);
      await boundedShared.disconnect();
      expect(sharedDisconnected).toBe(false);
      const strictWrapped = createReadOnlyEngine(fakeSharedRw, 'strict');
      const nestedStrict = createReadOnlyEngine(strictWrapped, 'nested', { allowPreviewApprovalWrite: true, onViolation: () => {} });
      expect(allowsPreviewApprovalWrite(nestedStrict)).toBe(false);
      expect(allowsPreviewApprovalWrite(deadlineBoundEngine(nestedStrict))).toBe(false);

      // captureEvalCandidate short-circuits cleanly on read-only engines without touching the store
      await captureEvalCandidate(guarded, { query: 'seed', mode: 'keyword', results: [] } as never);

      // File shared capacity cache never writes or invalidates on disk for a read-only engine
      const capTmp = mkdtempSync(join(tmpdir(), 'gbrain-cap-ro-'));
      try {
        const capPath = join(capTmp, 'capacity-snapshot.json');
        const capCache = createFileSharedCapacityCache({ path: capPath, ttlMs: 60_000 });
        capCache.write(guarded, Date.now(), { status: 'ok', measuredAt: Date.now(), bytes: 1, limitBytes: 10, pct: 10, level: 'ok' } as never);
        capCache.invalidate?.(guarded, Date.now());
        expect(existsSync(capPath)).toBe(false);
      } finally {
        rmSync(capTmp, { recursive: true, force: true });
      }

      // dispatchToolCall with dry_run: true on a WRITABLE engine wraps dispatch-level writes (no config/notice DB writes)
      const beforeCfg = await engine.executeRaw<{ key: string; value: string }>('SELECT key, value FROM config ORDER BY key');
      const httpDryRes = await dispatchToolCall(engine, 'put_page', {
        slug: 'notes/http-dry-probe',
        content: '# Dry\n\nBody',
        dry_run: true,
      }, { sourceId: 'default', remote: true, transport: 'http' });
      expect(httpDryRes.isError ?? false).toBe(false);
      const afterCfg = await engine.executeRaw<{ key: string; value: string }>('SELECT key, value FROM config ORDER BY key');
      expect(afterCfg).toEqual(beforeCfg);

      // Read op with dry_run: true on a WRITABLE engine MUST NOT suppress member access_read_log audit trail
      const beforeLogCount = Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM access_read_log'))[0]?.n ?? 0);
      const memberReadDry = await dispatchToolCall(engine, 'get_page', {
        slug: 'notes/seed-sample',
        dry_run: true,
      }, {
        sourceId: 'default',
        remote: true,
        transport: 'http',
        enforcedMember: true,
      });
      expect(memberReadDry.isError ?? false).toBe(false);
      await flushAccessReadLog();
      const afterLogCount = Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM access_read_log'))[0]?.n ?? 0);
      expect(afterLogCount).toBeGreaterThan(beforeLogCount);

      // Paid decide calls fail closed on read-only engines before invoking any external model transport
      await expect(
        runDecide({
          slot: 'rerank',
          callSite: 'search',
          provider: 'typesafe:default',
          consent: 'reranker',
          state: { query: { text: 'seed', class: 'query' } as never },
          questions: [{ id: 'q1', prompt: 'Relevant?', choices: ['yes', 'no'], class: 'candidates', source_id: 'default' } as never],
        }, {
          engine: guarded,
          config: {
            enabled: true,
            dailyUsd: 5,
            remoteShare: 0.5,
            timeoutMs: 1000,
            egressFallback: 'none',
            consent: { query: true, candidates: true },
            pricingOverrides: {},
            slots: { rerank: { provider: 'typesafe:default', enabled: true } },
          } as never,
        }),
      ).rejects.toBeInstanceOf(DecideError);

      // purge_fact { status: true, dry_run: true, continue: true } must not initialize local persistence or write credentials
      const purgeDryCtx = buildOperationContext(guarded, { dry_run: true }, { remote: false, sourceId: 'default' });
      const purgeStatusRes = await submitPurgeFactMutation(purgeDryCtx, {
        status: true,
        continue: true,
        request_id: '00000000-0000-0000-0000-000000000009',
        dry_run: true,
      });
      expect(purgeStatusRes).toMatchObject({ dry_run: true, action: 'purge_fact', status: true, request_id: '00000000-0000-0000-0000-000000000009' });

      // delta with session_id on a read-only engine reports cursor_persisted: false without false session_state degradation
      const deltaSessionRes = await dispatchToolCall(guarded, 'delta', { session_id: 'ro-delta-sess-1' }, { sourceId: 'default', remote: false });
      expect(deltaSessionRes.isError ?? false).toBe(false);
      const deltaSessionBody = JSON.parse(deltaSessionRes.content[0]!.text);
      expect(deltaSessionBody.degraded_reason).toBeUndefined();
      expect(deltaSessionBody.cursor_persisted).toBe(false);
      expect(JSON.stringify(deltaSessionRes)).toContain('read-only');

      // BrainRegistry.getBrain({ readOnly: true }) returns a fail-closed read-only engine without registering a chat-usage sink
      if (kind === 'pglite') {
        const mountTmp = mkdtempSync(join(tmpdir(), 'gbrain-ro-mount-'));
        const reg = new BrainRegistry([{ id: 'ro-mount', path: mountTmp, engine: 'pglite', database_path: join(mountTmp, 'db'), enabled: true }]);
        try {
          const handle = await reg.getBrain('ro-mount', { readOnly: true });
          expect(isReadOnlyEngine(handle.engine)).toBe(true);
          expect(() => handle.engine.putPage('notes/blocked-mount', { type: 'note', title: 'X', compiled_truth: 'x', timeline: '' })).toThrow(ReadOnlyEngineViolationError);
          await reg.disconnectAll();
          // Transitioning read-only -> writable without disconnectAll() cleanly closes RO handle (zero lock contention)
          const rwAfterRo = await reg.getBrain('ro-mount');
          expect(isReadOnlyEngine(rwAfterRo.engine)).toBe(false);
          const roFromRw = await reg.getBrain('ro-mount', { readOnly: true });
          expect(isReadOnlyEngine(roFromRw.engine)).toBe(true);
          expect(() => roFromRw.engine.putPage('notes/blocked-mount-2', { type: 'note', title: 'X', compiled_truth: 'x', timeline: '' })).toThrow(ReadOnlyEngineViolationError);
          // Disconnecting a borrowed RO view of a shared RW handle must not close the shared RW handle
          // and must preserve viewedEngine() identity for WeakMap lookups
          expect(viewedEngine(roFromRw.engine)).toBe(viewedEngine(rwAfterRo.engine));
          await roFromRw.engine.disconnect();
          expect(await rwAfterRo.engine.executeRaw('SELECT 1 AS ok')).toHaveLength(1);
          await reg.disconnectAll();
          // Concurrent RW + RO lookups share the in-flight connect without lock contention
          const [rwConc, roConc] = await Promise.all([reg.getBrain('ro-mount'), reg.getBrain('ro-mount', { readOnly: true })]);
          expect(isReadOnlyEngine(rwConc.engine)).toBe(false);
          expect(isReadOnlyEngine(roConc.engine)).toBe(true);
          expect(() => roConc.engine.putPage('notes/blocked-mount-3', { type: 'note', title: 'X', compiled_truth: 'x', timeline: '' })).toThrow(ReadOnlyEngineViolationError);
        } finally {
          await reg.disconnectAll();
          __resetMountedBrainForTests();
          rmSync(mountTmp, { recursive: true, force: true });
        }
      }

      // connectionManager proxy allows metadata methods and blocks raw pool escapes
      const fakeCm = {
        isDualPoolActive: () => false,
        hasDirectDdlRoute: () => false,
        isSupabase: () => false,
        isKillSwitchActive: () => false,
        describeMode: () => ({ mode: 'single' }),
        ddl: () => 'RAW_DDL_POOL',
        read: () => 'RAW_READ_POOL',
        bulk: () => 'RAW_BULK_POOL',
        disconnect: () => 'DISCONNECT',
      };
      const fakeEngineWithCm = Object.assign(Object.create(engine), { connectionManager: fakeCm }) as BrainEngine;
      const guardedCm = createReadOnlyEngine(fakeEngineWithCm, kind + ':cm-test');
      const cmProxy = (guardedCm as unknown as { connectionManager: typeof fakeCm }).connectionManager;
      expect(cmProxy.isDualPoolActive()).toBe(false);
      expect(cmProxy.describeMode()).toEqual({ mode: 'single' });
      expect(() => cmProxy.ddl()).toThrow(ReadOnlyEngineViolationError);
      expect(() => cmProxy.read()).toThrow(ReadOnlyEngineViolationError);
      expect(() => cmProxy.bulk()).toThrow(ReadOnlyEngineViolationError);
      expect(() => cmProxy.disconnect()).toThrow(ReadOnlyEngineViolationError);

      // DB-enforced READ ONLY transaction on both PGLite and Postgres
      const txRo = await guarded.transaction(async tx => {
        const rows = await tx.executeRaw<{ ro: string }>("SELECT current_setting('transaction_read_only') AS ro");
        return rows[0]?.ro;
      });
      expect(txRo).toBe('on');
      if (kind === 'pglite') {
        await engine.executeRaw('CREATE SEQUENCE IF NOT EXISTS ro_guard_probe_seq');
        try {
          // Layer 1: SQL proxy blocks nextval before reaching the DB
          const seqProbe = createReadOnlyEngine(engine, 'test:seq-probe');
          await expect(
            seqProbe.transaction(async tx => tx.executeRaw("SELECT nextval('ro_guard_probe_seq')")),
          ).rejects.toThrow(ReadOnlyEngineViolationError);
          // Layer 2: even bypassing the SQL proxy, PGLite itself enforces READ ONLY transaction
          await expect(
            guarded.transaction(async tx => unwrapReadOnlyEngine(tx).executeRaw("SELECT nextval('ro_guard_probe_seq')")),
          ).rejects.toThrow(/read-only transaction/i);
        } finally {
          await engine.executeRaw('DROP SEQUENCE IF EXISTS ro_guard_probe_seq');
        }
      }

      // Safe RustEngine scalar getters (connected, disconnecting, ownerRole) pass on read-only proxy
      const rustLike = Object.defineProperties({ kind: 'rust' }, {
        connected: { get: () => true, enumerable: true },
        disconnecting: { get: () => false, enumerable: true },
        ownerRole: { get: () => 'reader', enumerable: true },
      }) as unknown as BrainEngine;
      const rustRo = createReadOnlyEngine(rustLike, 'test:rust-getters') as unknown as { connected: boolean; disconnecting: boolean; ownerRole: string };
      expect(rustRo.connected).toBe(true);
      expect(rustRo.disconnecting).toBe(false);
      expect(rustRo.ownerRole).toBe('reader');

      // Read-only persistence administration + writerAdminTransaction run lock-free and block writes
      const adminStatus = await runPersistenceAdministration(guarded, 'writer_status', {});
      expect(adminStatus).toBeDefined();
      const adminWriters = await runPersistenceAdministration(guarded, 'local_writer_list', {});
      expect(adminWriters).toBeDefined();
      const adminTxRead = await writerAdminTransaction(guarded, async store => ({
        locked: await store.adminLockValue(),
        brainId: await store.brainId(),
      }));
      expect(adminTxRead).toBeDefined();
      await expect(
        writerAdminTransaction(createReadOnlyEngine(engine, 'test:admin-tx-write'), async store => {
          await store.setAdminLockValue('{}');
        }),
      ).rejects.toThrow(ReadOnlyEngineViolationError);

      // Drain background read sinks to prove none attempted a write on the read-only engine
      await awaitPendingLastRetrievedWrites(5_000);
      await drainFeedbackQueue(5_000);
      expect(violations.map(v => v.message)).toEqual([]);
    }, 60_000);

    test('remote=true HTTP callers with dry_run=true fail closed with zero DB or external side effects', async () => {
      const { guarded, violations } = makeThrowingStore(engine, `${kind}:remote-dry-run`);
      const remoteAuth = {
        token: '',
        clientId: 'remote-test-client',
        scopes: ['read', 'write', 'admin', 'sources_admin', 'skill_publisher', 'skill_editor', 'skill_member_self', 'skills_member_self', 'skills_admin', 'skills_editor', 'skills_publisher'],
        sourceId: 'default',
      };

      const remoteRefused: Array<[string, Record<string, unknown>]> = [
        ['rate_answer', { answer_id: 'ans_01J00000000000000000000000', rating: 5, dry_run: true }],
        ['learned_keep', { ids: '1', dry_run: true }],
        ['learned_undo', { ids: '1', reason: 'test', dry_run: true }],
        ['questions_refresh', { id: 'q-probe', dry_run: true }],
        ['set_skill_policy', { source_id: 'default', policy: { mode: 'disabled' }, dry_run: true }],
        ['schema_apply_mutations', { pack: 'custom-probe', mutations: [{ op: 'add_type', name: 'widget', label: 'Widget' }], dry_run: true }],
        ['run_onboard', { mode: 'auto', max_usd: 1, dry_run: true }],
        ['join_brain', { adapter: 'claude-code', follow_policy: { approved: true }, dry_run: true }],
        ['sync_brain_skills', { installation_id: '00000000-0000-0000-0000-000000000004', enrollment_epoch: 1, dry_run: true }],
        ['leave_brain', { installation_id: '00000000-0000-0000-0000-000000000004', enrollment_epoch: 1, dry_run: true }],
        ['think', { question: 'What is in the seed note?', save: true, dry_run: true }],
      ];

      for (const [name, args] of remoteRefused) {
        const res = await dispatchToolCall(guarded, name, args, {
          sourceId: 'default',
          transport: 'http',
          remote: true,
          auth: remoteAuth,
        });
        expect({ name, isError: res.isError }).toEqual({ name, isError: true });
        const body = JSON.parse(res.content[0]!.text);
        expect({ name, code: body.code }).toEqual({ name, code: 'invalid_params' });
      }

      const remoteSupported: Array<[string, Record<string, unknown>]> = [
        ['put_page', { slug: 'notes/remote-dry', content: '# Remote Dry\n\nBody', dry_run: true }],
        ['delete_page', { slug: 'notes/seed-sample', dry_run: true }],
        ['remember', { fact: 'Synthetic remote dry fact.', entity: 'people/alice-example', provenance: 'test', content_origin: 'user_said', dry_run: true }],
      ];
      for (const [name, args] of remoteSupported) {
        const res = await dispatchToolCall(guarded, name, args, {
          sourceId: 'default',
          transport: 'http',
          remote: true,
          auth: remoteAuth,
        });
        expect({ name, isError: res.isError ?? false }).toEqual({ name, isError: false });
      }

      expect(violations.map(v => v.message)).toEqual([]);
    }, 60_000);
  });
}

describe.skipIf(SKIP_SUBPROCESS)('CLI behind-schema preview / dry-run no-migration & no-write proof (PGLite)', () => {
  const PENDING = String(LATEST_VERSION - 1);
  let home: ReturnType<typeof makeDoctorHome>;
  let dataDir: string;
  let notesDir: string;
  let env: Record<string, string | undefined>;

  async function readRawState() {
    const db = await PGlite.create({ dataDir, extensions: { vector, pg_trgm } });
    try {
      const verRes = await db.query<{ value: string }>("SELECT value FROM config WHERE key = 'version'");
      const version = verRes.rows[0]?.value ?? null;
      const catalog = await snapshotCatalog(async <T>(sql: string) => (await db.query<T>(sql)).rows);
      const pages = (await db.query('SELECT id, slug, source_id, compiled_truth FROM pages ORDER BY id')).rows;
      const config = (await db.query('SELECT key, value FROM config ORDER BY key')).rows;
      return { version, catalog, pages, config };
    } finally {
      await db.close();
    }
  }

  beforeAll(async () => {
    home = makeDoctorHome('shared-nowrite-cli');
    dataDir = join(home.home, '.gbrain', 'brain.pglite');
    notesDir = join(home.home, 'notes');
    mkdirSync(dirname(dataDir), { recursive: true });
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(join(notesDir, 'seed.md'), '---\ntitle: Seed Note\n---\n\n# Seed Note\n\nSynthetic note body.\n');
    writeFileSync(
      join(home.home, '.gbrain', 'config.json'),
      JSON.stringify({ engine: 'pglite', database_path: dataDir, embedding_disabled: true, ...LEGACY_EMBEDDING_CONFIG }),
      { mode: 0o600 },
    );
    env = {
      GBRAIN_NON_INTERACTIVE: '1',
      GBRAIN_BRAIN_ID: 'host',
      DATABASE_URL: undefined,
      GBRAIN_DATABASE_URL: undefined,
      GBRAIN_DIRECT_DATABASE_URL: undefined,
    };

    await withEnv({ HOME: home.home, GBRAIN_HOME: home.home, ...env }, async () => {
      const e = new PGLiteEngine();
      try {
        await e.connect({ database_path: dataDir });
        await e.initSchema();
        await e.putPage('notes/seed', { type: 'note', title: 'Seed Note', compiled_truth: 'Synthetic note body.', timeline: '' });
        await e.setConfig('version', PENDING);
        expect(await hasPendingMigrations(e)).toBe(true);
      } finally {
        await e.disconnect();
      }
    });
  }, 120_000);

  afterAll(() => home?.cleanup());

  test('preview and dry-run CLI commands leave behind-schema PGLite version, catalog, rows, filesystem, and git state untouched', async () => {
    // Initialize a real git repo in notesDir + create a retired managed marker to verify zero external filesystem/git side effects.
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    execFileSync('git', ['init', '-q'], { cwd: notesDir, env: gitEnv });
    execFileSync('git', ['add', 'seed.md'], { cwd: notesDir, env: gitEnv });
    execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: notesDir, env: gitEnv });
    const markerPath = join(notesDir, '.gbrain-managed-root');
    writeFileSync(markerPath, 'retired-marker-probe\n');
    const gitHeadBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: notesDir, encoding: 'utf8' }).trim();
    const gitStatusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: notesDir, encoding: 'utf8' });
    const seedBytesBefore = readFileSync(join(notesDir, 'seed.md'), 'utf8');
    const filesBefore = readdirSync(notesDir).sort();

    const before = await readRawState();
    expect(before.version).toBe(PENDING);

    const persistenceDir = join(home.home, '.gbrain', 'persistence');
    const invocations: Array<{ label: string; args: string[]; allowedExits: number[] }> = [
      { label: 'dream --dry-run', args: ['dream', '--dry-run', '--json'], allowedExits: [0] },
      { label: 'sync --dry-run', args: ['sync', '--dry-run', '--json'], allowedExits: [0, 1] },
      { label: 'repair --dry-run', args: ['repair', '--dry-run', '--json'], allowedExits: [0] },
      { label: 'embed --stale --dry-run', args: ['embed', '--stale', '--dry-run', '--json'], allowedExits: [0] },
      { label: 'doctor --fix --dry-run', args: ['doctor', '--fix', '--dry-run', '--json'], allowedExits: [0, 1] },
      { label: 'projections drain --dry-run', args: ['projections', 'drain', '--dry-run', '--json'], allowedExits: [0] },
      { label: 'put --dry-run', args: ['put', 'notes/should-not-write', '--content', '# No Write\n\nBody', '--dry-run', '--json'], allowedExits: [0] },
      { label: 'call put_page dry_run', args: ['call', 'put_page', JSON.stringify({ slug: 'notes/call-no-write', content: '# No\n\nBody', dry_run: true })], allowedExits: [0] },
      { label: 'call correct dry_run', args: ['call', 'correct', JSON.stringify({ rule: 'Always keep dry runs read-only.', scope: 'me', dry_run: true })], allowedExits: [0] },
      { label: 'call rate_answer dry_run refused', args: ['call', 'rate_answer', JSON.stringify({ answer_id: 'ans_01J00000000000000000000000', rating: 5, dry_run: true })], allowedExits: [2] },
    ];

    for (const item of invocations) {
      const run = await runGbrain(home, item.args, env);
      expect({ label: item.label, ok: item.allowedExits.includes(run.exitCode), exitCode: run.exitCode, stderr: run.stderr.slice(0, 300) }).toEqual({
        label: item.label,
        ok: true,
        exitCode: run.exitCode,
        stderr: run.stderr.slice(0, 300),
      });
      expect({ label: item.label, combined: run.stdout + run.stderr }).toEqual({
        label: item.label,
        combined: expect.not.stringContaining('Read-only engine refused'),
      });
      const writerCredFiles = existsSync(persistenceDir)
        ? readdirSync(persistenceDir).filter(f => f !== 'host.json')
        : [];
      expect({ label: item.label, writerCredFiles }).toEqual({
        label: item.label,
        writerCredFiles: [],
      });
      const after = await readRawState();
      expect({ label: item.label, version: after.version }).toEqual({ label: item.label, version: PENDING });
      expect({ label: item.label, pages: after.pages }).toEqual({ label: item.label, pages: before.pages });
      expect({ label: item.label, config: after.config }).toEqual({ label: item.label, config: before.config });
      expect({ label: item.label, catalogDiff: diffCatalogSnapshots(before.catalog, after.catalog, { compareOrdinals: true }) }).toEqual({
        label: item.label,
        catalogDiff: [],
      });
      // Surface 3: zero external filesystem, marker, or git side effects.
      expect({ label: item.label, markerExists: existsSync(markerPath) }).toEqual({ label: item.label, markerExists: true });
      expect({ label: item.label, seedBytes: readFileSync(join(notesDir, 'seed.md'), 'utf8') }).toEqual({ label: item.label, seedBytes: seedBytesBefore });
      expect({ label: item.label, files: readdirSync(notesDir).sort() }).toEqual({ label: item.label, files: filesBefore });
      expect({ label: item.label, gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: notesDir, encoding: 'utf8' }).trim() }).toEqual({ label: item.label, gitHead: gitHeadBefore });
      expect({ label: item.label, gitStatus: execFileSync('git', ['status', '--porcelain'], { cwd: notesDir, encoding: 'utf8' }) }).toEqual({ label: item.label, gitStatus: gitStatusBefore });
    }
  }, 240_000);

  test('CLI --dry-run does not bypass enforced-member access_read_log, literal flag values still write, and reserved conn/query cache honor read-only', async () => {
    // 1. withReservedConnection.executeRaw forwards execOpts (signal / prepare).
    let capturedExecOpts: unknown;
    const fakeBase = {
      withReservedConnection: async <T>(fn: (c: { executeRaw: (s: string, p?: unknown[], o?: { signal?: AbortSignal; prepare?: boolean }) => Promise<unknown[]> }) => Promise<T>) =>
        fn({ executeRaw: async (_s, _p, o) => { capturedExecOpts = o; return []; } }),
    } as unknown as BrainEngine;
    const ac = new AbortController();
    await createReadOnlyEngine(fakeBase, 'test:reserved-opts').withReservedConnection(c => c.executeRaw('SELECT 1', [], { signal: ac.signal, prepare: false }));
    expect(capturedExecOpts).toEqual({ signal: ac.signal, prepare: false });

    // 2. SemanticQueryCache.store() and bumpHit() short-circuit on read-only engines without triggering violations.
    const { SemanticQueryCache } = await import('../src/core/search/query-cache.ts');
    const qcViolations: string[] = [];
    const fakeQcEngine = {
      executeRaw: async (sql: string) => {
        if (sql.includes('FROM query_cache qc') && sql.includes('LIMIT 5')) return [{ id: 'row1', query_text: 'hello', distance: 0.01, age_seconds: 5 }];
        if (sql.includes('SELECT results, meta FROM query_cache')) return [{ results: [], meta: {} }];
        return [];
      },
    } as unknown as BrainEngine;
    const roQc = createReadOnlyEngine(fakeQcEngine, 'test:query-cache', { onViolation: e => qcViolations.push(e.member) });
    const cache = new SemanticQueryCache(roQc, { enabled: true });
    const vec = new Float32Array([0.1, 0.2, 0.3]);
    await cache.store('hello', vec, [], {} as never);
    const hit = await cache.lookup(vec);
    expect(hit.hit).toBe(true);
    await new Promise(r => setTimeout(r, 20));
    expect(qcViolations).toEqual([]);

    // 3. Explicit readOnly:false from parsed shared-op caller is respected by withCliReadOnlyConnectOpts.
    expect(withCliReadOnlyConnectOpts({ oneShotRead: true, readOnly: false }, 'get', ['notes/seed', '--dry-run'], true, 'pglite')).toEqual({ oneShotRead: true, readOnly: false });
    expect(withCliReadOnlyConnectOpts({ oneShotRead: false, readOnly: false }, 'put', ['notes/x', '--content', '--preview'], false, 'pglite')).toEqual({ oneShotRead: false, readOnly: false });

    // 4-9. Isolated PGLite home so this test never mutates the behind-schema test's DB (order-independent).
    const isoHome = makeDoctorHome('shared-nowrite-cli-enforced');
    const isoDataDir = join(isoHome.home, '.gbrain', 'pglite');
    mkdirSync(dirname(isoDataDir), { recursive: true });
    writeFileSync(join(isoHome.home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: isoDataDir, embedding_disabled: true, ...LEGACY_EMBEDDING_CONFIG }), { mode: 0o600 });
    const { createEngine } = await import('../src/core/engine-factory.ts');
    const { addMember } = await import('../src/core/access/members.ts');
    const { setOwner } = await import('../src/core/access/owner.ts');
    const { runCall } = await import('../src/commands/call.ts');
    const { allowsAuditLog } = await import('../src/core/read-only-engine.ts');
    const { recordAccessRead, flushAccessReadLog } = await import('../src/core/access/read-log.ts');
    const { createDegradedEngine } = await import('../src/core/degraded-engine.ts');
    const { deadlineBoundEngine } = await import('../src/core/statement-deadline.ts');
    const { consumerConnectionRoute } = await import('../src/core/persistence/consumer-lane.ts');
    const { drainConcurrency } = await import('../src/core/page-state/rebuild-estimate.ts');
    const { readProjectionSnapshot } = await import('../src/core/page-state/projections.ts');
    const { settleEmbeddingEffect } = await import('../src/core/persistence/embedding-settlement.ts');
    const withDb = <T>(fn: (e: BrainEngine) => Promise<T>) => withEnv({ HOME: isoHome.home, GBRAIN_HOME: isoHome.home, ...env }, async () => {
      const e = await createEngine({ engine: 'pglite', database_path: isoDataDir });
      try { await e.connect({ database_path: isoDataDir }); return await fn(e); } finally { await e.disconnect(); }
    });
    try {
      const auditBefore = await withDb(async e => {
        await e.initSchema();
        await e.putPage('notes/seed', { type: 'note', title: 'Seed Note', compiled_truth: 'Synthetic note body.', timeline: '' });
        await addMember(e, 'owner-example');
        await addMember(e, 'alice-example');
        await setOwner(e, 'owner-example');
        return Number((await e.executeRaw<{ n: string }>('SELECT COUNT(*)::text AS n FROM access_read_log'))[0]?.n ?? 0);
      });
      const enforcedRun = await runGbrain(isoHome, ['get', 'notes/seed', '--dry-run', '--json'], { ...env, GBRAIN_ENFORCED_MEMBER: 'alice-example' });
      expect({ exitCode: enforcedRun.exitCode, stderr: enforcedRun.stderr.slice(0, 300) }).toEqual({ exitCode: 0, stderr: enforcedRun.stderr.slice(0, 300) });
      const auditAfter = await withDb(async e => Number((await e.executeRaw<{ n: string }>('SELECT COUNT(*)::text AS n FROM access_read_log'))[0]?.n ?? 0));
      expect(auditAfter).toBeGreaterThan(auditBefore);

      // Literal '--preview' value in a mutating shared op is not misclassified as read-only.
      const literalRun = await runGbrain(isoHome, ['put', 'notes/literal-preview-flag', '--content', '--preview', '--json'], env);
      expect({ exitCode: literalRun.exitCode, stderr: literalRun.stderr.slice(0, 300) }).toEqual({ exitCode: 0, stderr: literalRun.stderr.slice(0, 300) });
      expect((await withDb(e => e.getPage('notes/literal-preview-flag')))?.compiled_truth).toContain('--preview');

      // runCall passes readOnly:false for non-mutating get_page even with dry_run:true, and readOnly:true for mutating put_page.
      const seenCallOpts: Array<Record<string, unknown> | undefined> = [];
      await withDb(async e => {
        await runCall(async opts => { seenCallOpts.push(opts as Record<string, unknown>); return e; }, ['get_page', JSON.stringify({ slug: 'notes/seed', dry_run: true })], async () => {});
        await runCall(async opts => { seenCallOpts.push(opts as Record<string, unknown>); return createReadOnlyEngine(e, 'test:call'); }, ['put_page', JSON.stringify({ slug: 'notes/nope', content: 'x', dry_run: true })], async () => {});
      });
      expect(seenCallOpts[0]).toEqual({ oneShotRead: true });
      expect(seenCallOpts[1]).toEqual({ oneShotRead: true, readOnly: true });

      // Live read-only serve connects carry allowAuditLog:true (without oneShotRead), recordAccessRead writes through it, and strict read-only stays monotonic.
      expect(withCliReadOnlyConnectOpts(undefined, 'serve', ['--access', 'read-only'], false, 'postgres')).toEqual({ readOnly: true, probeOnly: true, allowAuditLog: true });
      const outerHits: string[] = [];
      const strictRo = createReadOnlyEngine({ ...fakeBase, reconnect: async () => {}, closeRetainingLock: async () => null } as unknown as BrainEngine, 'test:strict', { noDisconnect: true, allowAuditLog: true, onViolation: e => outerHits.push(e.member) });
      const narrowed = createReadOnlyEngine(strictRo, 'test:narrow');
      expect([allowsAuditLog(narrowed), allowsAuditLog(createReadOnlyEngine(narrowed, 'test:rewrap', { allowAuditLog: true })), classifyReadOnlyEngineMember('closeRetainingLock')]).toEqual([false, false, 'blocked']);
      expect(() => (narrowed as unknown as { reconnect(): unknown }).reconnect()).toThrow(ReadOnlyEngineViolationError);
      expect(() => (narrowed as unknown as { closeRetainingLock(): unknown }).closeRetainingLock()).toThrow(ReadOnlyEngineViolationError);
      expect(outerHits).toEqual(['reconnect', 'closeRetainingLock']);
      const auditServeCount = await withDb(async e => {
        const roServe = createReadOnlyEngine(e, 'mcp:stdio:read-only', { allowAuditLog: true });
        recordAccessRead(roServe, { member: 'alice-example', transport: 'stdio', operation: 'get_page', page_ids: [1], audience: null, result_code: 'ok' });
        await flushAccessReadLog();
        return Number((await e.executeRaw<{ n: string }>('SELECT COUNT(*)::text AS n FROM access_read_log'))[0]?.n ?? 0);
      });
      expect(auditServeCount).toBeGreaterThan(auditAfter);

      // Recovered createDegradedEngine forwards all READ_ONLY_* symbols; metadata helpers, nested readProjectionSnapshot, and dryRun settleEmbeddingEffect work on read-only wrappers.
      const innerBase = { kind: 'postgres', executeRaw: async () => [], disconnect: async () => {} } as unknown as BrainEngine;
      const deg = createDegradedEngine({ initialError: new Error('boot'), reconnect: async () => createReadOnlyEngine(innerBase, 'connect:read_only', { allowAuditLog: true }), kind: 'postgres' });
      await deg.executeRaw('SELECT 1').catch(() => {});
      expect([isReadOnlyEngine(deg), allowsAuditLog(deg), unwrapReadOnlyEngine(deg) === innerBase, allowsAuditLog(createReadOnlyEngine(deg, 'mcp:stdio:read-only', { allowAuditLog: true })), isReadOnlyEngine(deadlineBoundEngine(deg))]).toEqual([true, true, true, true, true]);
      const roFakePg = createReadOnlyEngine({ kind: 'postgres', sql: { options: { max: 8, prepare: false } } } as unknown as BrainEngine, 'test:meta');
      expect((roFakePg as unknown as { _pageTransaction?: boolean })._pageTransaction).toBeUndefined();
      expect(consumerConnectionRoute(roFakePg).pooler_mode).toBe('transaction');
      expect(drainConcurrency(unwrapReadOnlyEngine(roFakePg))).toEqual({ default: 4, max: 6 });
      await withDb(async e => {
        const ro = createReadOnlyEngine(e, 'test:nested-tx');
        await ro.transaction(async tx => {
          expect((tx as unknown as { _pageTransaction?: boolean })._pageTransaction).toBe(true);
          await tx.executeRaw('SELECT 1');
          expect((await readProjectionSnapshot(tx, 'notes/seed', 'default'))?.snapshot.page.slug).toBe('notes/seed');
        });
        expect(await settleEmbeddingEffect(ro, { effect_id: '999999', state: 'failed', attempts: 1 }, { dryRun: true, config: null, hostId: 'host-example' })).toEqual({ outcome: 'changed_since_preview' });
      });
    } finally { isoHome.cleanup(); }
  }, 120_000);
});
