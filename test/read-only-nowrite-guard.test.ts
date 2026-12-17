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
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
  assertReadOnlySql,
  classifyReadOnlyEngineMember,
  createReadOnlyEngine,
  isReadOnlyEngine,
  ReadOnlyEngineViolationError,
  unwrapReadOnlyEngine,
} from '../src/core/read-only-engine.ts';
import { hasCliPreviewOrDryRunFlag, isCliReadOnlyConnect } from '../src/core/cli-read-only.ts';
import { hasPendingMigrations, LATEST_VERSION } from '../src/core/migrate.ts';
import {
  IGNORED_WRITE_MEMBERS,
  SCHEMA_MEMBERS,
  UNMAPPED_WRITE_MEMBERS,
  WRITE_MAP,
} from '../src/shadow/write-map.ts';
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

/** Minimal syntactically valid inputs per mutating op so dispatch reaches the op handler. */
function sampleParamsForOp(op: Operation): Record<string, unknown> {
  const overrides: Record<string, Record<string, unknown>> = {
    remember: { fact: 'Alice example works at Acme example.', entity: 'people/alice-example', provenance: 'test', content_origin: 'user_said' },
    forget: { fact_id: '1', reason: 'test' },
    put_page: { slug: 'notes/dry-run-probe', title: 'Dry Run Probe', content: '# Probe\n\nSynthetic body.' },
    delete_page: { slug: 'notes/seed-sample' },
    restore_page: { slug: 'notes/seed-sample' },
    purge_deleted_pages: { older_than_hours: 72 },
    capture: { slug: 'notes/capture-probe', content: 'Synthetic capture text.' },
    edit_page: { slug: 'notes/seed-sample', edits: [{ old_str: 'Seed', new_str: 'Edited' }] },
    append_page: { slug: 'notes/seed-sample', text: 'Appended line.' },
    put_pages: { pages: [{ slug: 'notes/batch-probe', title: 'Batch', content: 'Body' }] },
    begin_page_upload: { slug: 'notes/upload-probe', total_bytes: 12, sha256: '0'.repeat(64) },
    upload_page_part: { upload_id: '00000000-0000-0000-0000-000000000000', part_index: 0, data: 'aGVsbG8=' },
    commit_page_upload: { upload_id: '00000000-0000-0000-0000-000000000000' },
    abort_page_upload: { upload_id: '00000000-0000-0000-0000-000000000000' },
    cancel_write_request: { request_id: '00000000-0000-0000-0000-000000000000' },
    rate_answer: { answer_id: 'ans_01J00000000000000000000000', rating: 5 },
    add_tag: { slug: 'notes/seed-sample', tag: 'probe' },
    remove_tag: { slug: 'notes/seed-sample', tag: 'probe' },
    add_link: { from_slug: 'notes/seed-sample', to_slug: 'notes/seed-sample', link_type: 'mentions' },
    remove_link: { from_slug: 'notes/seed-sample', to_slug: 'notes/seed-sample', link_type: 'mentions' },
    add_timeline_entry: { slug: 'notes/seed-sample', date: '2026-01-01', source: 'test', summary: 'Synthetic event' },
    revert_version: { slug: 'notes/seed-sample', version: 1 },
    confirm_memory: { ref: 'p1' },
    promote_guest_note: { slug: 'notes/guest-probe' },
    put_skill: { source_id: 'default', source_incarnation: 'inc-1', pack_id: 'pack', name: 'skill-a', request_id: '00000000-0000-0000-0000-000000000001', expected_revision: null, files: [{ path: 'SKILL.md', content: '# Skill' }] },
    delete_skill: { source_id: 'default', source_incarnation: 'inc-1', pack_id: 'pack', name: 'skill-a', request_id: '00000000-0000-0000-0000-000000000002', expected_revision: 'rev-1' },
    import_skill_proposal: { source_id: 'default', source_incarnation: 'inc-1', pack_id: 'pack', name: 'skill-a', request_id: '00000000-0000-0000-0000-000000000003', expected_revision: null, proposal_path: '/tmp/nonexistent-proposal' },
    set_skill_policy: { source_id: 'default', policy: { mode: 'disabled' } },
    prune_skill_revisions: { source_id: 'default' },
    retain_skill_revision: { source_id: 'default', source_incarnation: 'inc-1', pack_id: 'pack', name: 'skill-a', revision: 'rev-1' },
    join_brain: { adapter: 'claude-code', follow_policy: { approved: true } },
    sync_brain_skills: { installation_id: '00000000-0000-0000-0000-000000000004', enrollment_epoch: 1 },
    leave_brain: { installation_id: '00000000-0000-0000-0000-000000000004', enrollment_epoch: 1 },
    sync_brain: { source_id: 'default' },
    put_raw_data: { slug: 'notes/seed-sample', source: 'test', data: { ok: true } },
    log_ingest: { source: 'test', status: 'ok', summary: 'dry-run probe' },
    file_upload: { local_path: '/tmp/nonexistent-file.txt', slug: 'notes/seed-sample' },
    file_register: { storage_path: 'bucket/file.txt', slug: 'notes/seed-sample' },
    storage_register: { card: { id: 'card-probe', title: 'Probe Card', kind: 'backup', status: 'archived', locations: [{ store: 's3', bucket: 'b', path: 'p', verified_at: '2026-01-01T00:00:00Z' }] } },
    storage_update: { id: 'card-probe', expected_revision: 'rev-1', patch: { title: 'Updated' } },
    correct: { rule: 'Never abbreviate Acme example.', fact_id: '1', corrected_fact: 'Acme example', entity: 'companies/acme-example', content_origin: 'user_said' },
    policy_reserve: { action: 'send_email', target: 'alice@example.com', summary: 'test' },
    log_action: { action: 'send_email', target: 'alice@example.com', status: 'completed', summary: 'test' },
    submit_job: { job: 'sync' },
    cancel_job: { id: 1 },
    retry_job: { id: 1 },
    pause_job: { id: 1 },
    resume_job: { id: 1 },
    replay_job: { id: 1 },
    send_job_message: { id: 1, message: 'ping' },
    submit_agent: { prompt: 'Check status' },
    watch_job: { job_id: 1, callback_url: 'https://example.com/hook' },
    watch_write_request: { request_id: '00000000-0000-0000-0000-000000000005', callback_url: 'https://example.com/hook' },
    watch_cron: { name: 'probe', schedule: '0 9 * * *', callback_url: 'https://example.com/hook' },
    accept_wakeshift_terms: { accepted: true },
    unwatch: { watch_id: 'w-1' },
    think: { question: 'What is in the seed note?', save: true },
    takes_add: { slug: 'notes/seed-sample', claim: 'Synthetic claim', confidence: 0.7 },
    takes_update: { slug: 'notes/seed-sample', row_num: 1, confidence: 0.8 },
    takes_supersede: { slug: 'notes/seed-sample', row_num: 1, claim: 'New synthetic claim', confidence: 0.9 },
    takes_resolve: { slug: 'notes/seed-sample', row_num: 1, outcome: 'correct' },
    takes_remove: { slug: 'notes/seed-sample', row_num: 1 },
    takes_rebuild: { slug: 'notes/seed-sample' },
    sources_add: { id: 'probe-source', url: 'https://github.com/example/probe.git' },
    sources_remove: { id: 'default' },
    request_tools: { area: 'pages' },
    connector_sync: { source_id: 'default' },
    chronicle_backfill: { days: 1 },
    ontology_propose: { entity_slug: 'people/alice-example', dimension: 'role', value: 'engineer' },
    extract_entities: { slug: 'notes/seed-sample' },
    extraction_review: { action: 'approve', ids: [1] },
    entity_identity_link: { source_slug: 'people/alice-example', target_slug: 'people/alice-alt' },
    entity_identity_unlink: { source_slug: 'people/alice-example', target_slug: 'people/alice-alt' },
    extract_facts: { slug: 'notes/seed-sample' },
    forget_fact: { fact_id: 1, reason: 'test' },
    purge_fact: { fact_id: 1, reason: 'test' },
    unpurge_page: { slug: 'notes/seed-sample' },
    memory_write: { facts: [{ fact: 'Synthetic fact', entity: 'people/alice-example', kind: 'fact', provenance: 'test' }] },
    memory_propose: { kind: 'fact', target: 'people/alice-example', value: 'Synthetic proposal' },
    set_memory_writeback: { mode: 'off' },
    memory_conversation_mode: { mode: 'off' },
    code_traversal_cache_clear: {},
    migrate_embeddings: { to: 'openai:text-embedding-3-small' },
    schema_apply_mutations: { pack: 'custom-probe', mutations: [{ op: 'add_type', name: 'widget', label: 'Widget' }] },
    run_onboard: { mode: 'auto', max_usd: 1 },
    run_skillopt: { skill: 'probe-skill' },
    loops_close: { id: '1' },
    loops_mute: { id: '1' },
    loops_unmute: { id: '1' },
    household_add: { kind: 'bill', title: 'Probe Bill', about: ['people/alice-example'], due_date: '2028-04-09' },
    household_mark: { slug: 'household/money/bill/probe-bill', event: 'paid', on: '2028-04-09' },
    household_replace: { slug: 'household/money/bill/probe-bill', title: 'Probe Bill 2', about: ['people/alice-example'] },
    questions_pin: { question: 'Where is the synthetic office?' },
    questions_refresh: { id: 'q-probe' },
    questions_unpin: { slug: 'questions/probe' },
    mute_notice: { code: 'backup_coverage', muted: true },
    learned_keep: { ids: '1' },
    learned_undo: { ids: '1', reason: 'test' },
    onboarding_off: {},
    propose_decide: { proposal_id: 'prop-1', decision: 'dismiss' },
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
    const safeTxReadHelpers = new Set(['beginSnapshotRead', 'setLocalStatementTimeout']);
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
    for (const member of [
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
      'SELECT * FROM pages FOR UPDATE',
      'SELECT * FROM pages FOR SHARE',
      "SELECT 1; DELETE FROM pages WHERE slug = 'a'",
      'SELECT 1 /* unterminated',
    ];
    for (const sql of blocked) {
      expect(() => assertReadOnlySql(sql, 'executeRaw', 'unit')).toThrow(ReadOnlyEngineViolationError);
    }

    const allowed = [
      'SELECT 1',
      "SELECT slug FROM pages WHERE compiled_truth = 'DELETE FROM pages'",
      '/* INSERT INTO pages */ SELECT count(*) FROM pages',
      'SET LOCAL statement_timeout = 5000',
      'SET LOCAL jit = off',
      'SHOW server_version',
    ];
    for (const sql of allowed) {
      expect(() => assertReadOnlySql(sql, 'executeRaw', 'unit')).not.toThrow();
    }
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

    expect(isCliReadOnlyConnect('sync', ['--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('embed', ['--stale', '--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('repair', [])).toBe(true);
    expect(isCliReadOnlyConnect('repair', ['safe-chunks'])).toBe(true);
    expect(isCliReadOnlyConnect('repair', ['safe-chunks', '--apply'])).toBe(false);
    expect(isCliReadOnlyConnect('repair', ['safe-chunks', '--apply', '--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('migrate', ['--to', 'postgres', '--plan'])).toBe(true);
    expect(isCliReadOnlyConnect('migrate', ['--to', 'postgres', '--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('doctor', ['--fix', '--dry-run'])).toBe(true);
    expect(isCliReadOnlyConnect('doctor', ['--fix'])).toBe(false);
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
          expect(result.isError).toBe(true);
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

    const invocations: Array<{ label: string; args: string[]; expectExit?: number }> = [
      { label: 'sync --dry-run', args: ['sync', '--dry-run', '--json'] },
      { label: 'repair preview (default)', args: ['repair', '--json'] },
      { label: 'embed --stale --dry-run', args: ['embed', '--stale', '--dry-run', '--json'] },
      { label: 'doctor --fix --dry-run', args: ['doctor', '--fix', '--dry-run', '--json'] },
      { label: 'projections drain --dry-run', args: ['projections', 'drain', '--dry-run', '--json'] },
      { label: 'put --dry-run', args: ['put', 'notes/should-not-write', '--title', 'No Write', '--content', 'Body', '--dry-run', '--json'] },
      { label: 'call put_page dry_run', args: ['call', 'put_page', JSON.stringify({ slug: 'notes/call-no-write', title: 'No', content: 'Body', dry_run: true })] },
      { label: 'call rate_answer dry_run refused', args: ['call', 'rate_answer', JSON.stringify({ answer_id: 'ans_01J00000000000000000000000', rating: 5, dry_run: true })], expectExit: 2 },
    ];

    for (const item of invocations) {
      const run = await runGbrain(home, item.args, env);
      if (item.expectExit !== undefined) {
        expect({ label: item.label, exitCode: run.exitCode }).toEqual({ label: item.label, exitCode: item.expectExit });
      }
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
});
