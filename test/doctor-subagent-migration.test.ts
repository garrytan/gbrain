/**
 * GST-6681 Stage 1 tests for the read-only `subagent_runner_migration` doctor check:
 *   - fresh brain -> status ok
 *   - 30d completed history ONLY -> status ok (info detail only, NEVER warn)
 *   - all 5 nonterminal states across multiple queues -> status warn + exact counts
 *   - Dream (dream-inline-*, dream:*) and book-mirror (book-mirror:*) exclusions across active & released keys
 *   - GBRAIN_PLUGIN_PATH skillpack-only silent vs subagents.length > 0 warn (zero stderr notice during doctor)
 *   - live vs soft-deleted agent-scoped OAuth clients (admin-without-agent stays silent)
 *   - independent missing-table degradation (minion_jobs / oauth_clients) & unexpected-error propagation
 *   - full doctor registry selection via --only subagent_runner_migration
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { checkSubagentRunnerMigration } from '../src/commands/doctor/checks/subagent-migration.ts';
import { runRemoteDoctorTier } from '../src/commands/doctor/remote-tier.ts';
import { readSubagentMigrationSnapshot } from '../src/core/engine-sql/doctor-subagent-migration.ts';
import { SUBAGENT_RUNNER_DEPRECATED_CODE, resetSubagentDeprecationNoticeForTests } from '../src/core/minions/subagent-deprecation.ts';
import { categorizeCheck } from '../src/core/doctor-categories.ts';
import { checkPriority } from '../src/commands/doctor/priority.ts';
import { queueHealthEntry } from '../src/commands/doctor/checks/queue-assets.ts';

describe('doctor subagent_runner_migration (GST-6681 Stage 1)', () => {
  let sandbox: string;
  let engine: PGLiteEngine;

  beforeAll(async () => {
    sandbox = mkdtempSync(join(tmpdir(), 'gbrain-doctor-subagent-mig-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    const q = new MinionQueue(engine);
    await q.ensureSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
    rmSync(sandbox, { recursive: true, force: true });
  });

  beforeEach(async () => {
    resetSubagentDeprecationNoticeForTests();
    await engine.executeRaw('DELETE FROM minion_jobs');
    await engine.executeRaw('DELETE FROM oauth_clients');
  });

  test('classified as ops category and hygiene priority, emitted by queueHealthEntry', () => {
    expect(categorizeCheck('subagent_runner_migration')).toBe('ops');
    expect(checkPriority('subagent_runner_migration')).toBe('hygiene');
    expect(queueHealthEntry.emits).toContain('subagent_runner_migration');
  });

  test('fresh empty brain reports ok with zero counts', async () => {
    const check = await checkSubagentRunnerMigration(engine, { envPluginPath: '' });
    expect(check.name).toBe('subagent_runner_migration');
    expect(check.status).toBe('ok');
    expect(check.details).toMatchObject({
      nonterminal_jobs: {
        total: 0,
        by_status: { waiting: 0, active: 0, delayed: 0, paused: 0, 'waiting-children': 0 },
        queues: [],
      },
      completed_30d: 0,
      subagent_plugins: [],
      agent_scope_clients: { count: 0, client_ids: [] },
    });
  });

  test('30d completed public subagent history alone stays status ok with info detail (NEVER warn)', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, queue, status, data, finished_at, submission_authority) VALUES
         ('subagent', 'default', 'completed', '{}'::jsonb, now() - interval '2 days', '{}'::jsonb),
         ('subagent_aggregator', 'batch', 'completed', '{}'::jsonb, now() - interval '10 days', '{}'::jsonb),
         ('subagent', 'default', 'completed', '{}'::jsonb, now() - interval '45 days', '{}'::jsonb)`,
    );
    const check = await checkSubagentRunnerMigration(engine, { envPluginPath: '' });
    expect(check.status).toBe('ok');
    expect(check.message).toContain('2 completed public subagent job(s) in the last 30d; info only');
    expect((check.details as { completed_30d: number }).completed_30d).toBe(2);
  });

  test('excludes Dream (dream-inline-*, dream:*), book-mirror:*, released keys, and non-subagent jobs', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, queue, status, idempotency_key, data, submission_authority) VALUES
         ('subagent', 'dream-inline-42', 'waiting', NULL, '{}'::jsonb, '{}'::jsonb),
         ('subagent', 'default', 'active', 'dream:synth-v2:1', '{}'::jsonb, '{}'::jsonb),
         ('subagent', 'default', 'delayed', 'book-mirror:ch1', '{}'::jsonb, '{}'::jsonb),
         ('subagent', 'default', 'paused', NULL, '{"__released_idempotency_key":"dream:old"}'::jsonb, '{}'::jsonb),
         ('subagent_aggregator', 'default', 'waiting-children', NULL, '{"__released_idempotency_key":"book-mirror:old"}'::jsonb, '{}'::jsonb),
         ('shell', 'default', 'waiting', NULL, '{}'::jsonb, '{}'::jsonb),
         ('sync', 'default', 'active', NULL, '{}'::jsonb, '{}'::jsonb)`,
    );
    const check = await checkSubagentRunnerMigration(engine, { envPluginPath: '' });
    expect(check.status).toBe('ok');
    expect((check.details as { nonterminal_jobs: { total: number } }).nonterminal_jobs.total).toBe(0);
  });

  test('reports warn with exact counts across ALL 5 nonterminal states and distinct queues', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, queue, status, data, submission_authority) VALUES
         ('subagent', 'default', 'waiting', '{}'::jsonb, '{}'::jsonb),
         ('subagent', 'default', 'active', '{}'::jsonb, '{}'::jsonb),
         ('subagent', 'custom-q', 'delayed', '{}'::jsonb, '{}'::jsonb),
         ('subagent', 'custom-q', 'paused', '{}'::jsonb, '{}'::jsonb),
         ('subagent_aggregator', 'fanout-q', 'waiting-children', '{}'::jsonb, '{}'::jsonb)`,
    );
    const check = await checkSubagentRunnerMigration(engine, { envPluginPath: '' });
    expect(check.status).toBe('warn');
    expect(check.message).toContain('5 nonterminal public subagent job(s)');
    expect(check.message).toContain('gbrain jobs list --name subagent --status waiting --queue custom-q --limit 500 --json');
    expect(check.message).toContain('gbrain agent logs <id>');
    expect(check.message).not.toContain('gbrain agent logs <id> --json');
    expect(check.details).toMatchObject({
      nonterminal_jobs: {
        total: 5,
        by_status: { waiting: 1, active: 1, delayed: 1, paused: 1, 'waiting-children': 1 },
        queues: ['custom-q', 'default', 'fanout-q'],
      },
    });
  });

  test('flags only GBRAIN_PLUGIN_PATH plugins with subagents.length > 0 without emitting stderr notice', async () => {
    const skillOnly = join(sandbox, 'doc-skill-only');
    mkdirSync(skillOnly, { recursive: true });
    writeFileSync(join(skillOnly, 'gbrain.plugin.json'), JSON.stringify({ name: 'skill-only', version: '1.0.0', plugin_version: 'gbrain-plugin-v1' }));

    const withSub = join(sandbox, 'doc-with-sub');
    mkdirSync(join(withSub, 'subagents'), { recursive: true });
    writeFileSync(join(withSub, 'gbrain.plugin.json'), JSON.stringify({ name: 'legacy-agents', version: '1.0.0', plugin_version: 'gbrain-plugin-v1' }));
    writeFileSync(join(withSub, 'subagents', 'alpha.md'), '---\nname: alpha\nallowed_tools:\n  - brain_search\n---\nPrompt');

    const invalidTools = join(sandbox, 'doc-invalid-tools');
    mkdirSync(join(invalidTools, 'subagents'), { recursive: true });
    writeFileSync(join(invalidTools, 'gbrain.plugin.json'), JSON.stringify({ name: 'bad-tools-pack', version: '1.0.0', plugin_version: 'gbrain-plugin-v1' }));
    writeFileSync(join(invalidTools, 'subagents', 'bad.md'), '---\nname: bad\nallowed_tools:\n  - brain_nonexistent_tool\n---\nPrompt');

    let stderr = '';
    const origErr = process.stderr.write.bind(process.stderr);
    (process.stderr.write as unknown) = (c: string | Uint8Array) => { stderr += String(c); return true; };
    try {
      const okCheck = await checkSubagentRunnerMigration(engine, { envPluginPath: skillOnly });
      expect(okCheck.status).toBe('ok');

      const invalidOnlyCheck = await checkSubagentRunnerMigration(engine, { envPluginPath: invalidTools });
      expect(invalidOnlyCheck.status).toBe('ok');

      const warnCheck = await checkSubagentRunnerMigration(engine, { envPluginPath: `${skillOnly}:${withSub}:${invalidTools}` });
      expect(warnCheck.status).toBe('warn');
      expect(warnCheck.details).toMatchObject({
        subagent_plugins: [{ name: 'legacy-agents', subagent_count: 1 }],
      });
      expect(stderr).not.toContain(SUBAGENT_RUNNER_DEPRECATED_CODE);
    } finally {
      process.stderr.write = origErr;
    }
  });

  test('counts only live (non-deleted) oauth_clients carrying explicit agent scope', async () => {
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const liveAgent = await provider.registerClientManual('live-agent', ['client_credentials'], 'read write', [], 'default');
    const revokedAgent = await provider.registerClientManual('revoked-agent', ['client_credentials'], 'read write', [], 'default');
    await provider.registerClientManual('live-admin', ['client_credentials'], 'read write admin', [], 'default');
    await provider.registerClientManual('live-coder', ['client_credentials'], 'read write', [], 'default');
    await engine.executeRaw(
      "UPDATE oauth_clients SET scope = 'read write agent', bound_tools = ARRAY['search'], bound_source_id = 'default', delegated_namespace = 'job', delegated_slug_prefixes = NULL WHERE client_id = $1",
      [liveAgent.clientId],
    );
    await engine.executeRaw(
      "UPDATE oauth_clients SET scope = 'read agent', bound_tools = ARRAY['search'], bound_source_id = 'default', delegated_namespace = 'job', delegated_slug_prefixes = NULL, deleted_at = now() WHERE client_id = $1",
      [revokedAgent.clientId],
    );
    const check = await checkSubagentRunnerMigration(engine, { envPluginPath: '' });
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({
      agent_scope_clients: { count: 1, client_ids: [liveAgent.clientId] },
    });
  });

  test('degrades independently when minion_jobs or oauth_clients table is missing, and rethrows unexpected errors', async () => {
    const missingMinion = await readSubagentMigrationSnapshot(async (sql) => {
      if (sql.includes('FROM minion_jobs')) {
        const e = Object.assign(new Error('relation "minion_jobs" does not exist'), { code: '42P01' });
        throw e;
      }
      return [{ client_id: 'c-1', scope: 'read agent' }] as never;
    });
    expect(missingMinion.minionJobsTablePresent).toBe(false);
    expect(missingMinion.oauthClientsTablePresent).toBe(true);
    expect(missingMinion.agentScopeClientIds).toEqual(['c-1']);

    const missingOauth = await readSubagentMigrationSnapshot(async (sql) => {
      if (sql.includes('FROM oauth_clients')) {
        const e = Object.assign(new Error('relation "oauth_clients" does not exist'), { code: '42P01' });
        throw e;
      }
      return [] as never;
    });
    expect(missingOauth.minionJobsTablePresent).toBe(true);
    expect(missingOauth.oauthClientsTablePresent).toBe(false);

    await expect(
      readSubagentMigrationSnapshot(async () => {
        throw new Error('connection reset by peer');
      }),
    ).rejects.toThrow('connection reset by peer');
  });

  test('remote run_doctor rejects subagent_runner_migration as host-only instead of returning empty healthy', async () => {
    const ctx = { engine, remote: true, transport: 'http', sourceId: 'default' } as never;
    await expect(runRemoteDoctorTier(ctx, { only: ['subagent_runner_migration'] })).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('subagent_runner_migration runs only on the brain host'),
    });
  });

  test('delegated subagent jobs carrying __owner_client_id are never excluded even on dream-inline-* queues', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, queue, status, idempotency_key, data, submission_authority) VALUES
         ('subagent', 'dream-inline-spoof', 'waiting', 'dream:spoof', '{"__owner_client_id":"gbrain_cl_remote_1"}'::jsonb, '{}'::jsonb)`,
    );
    const check = await checkSubagentRunnerMigration(engine, { envPluginPath: '' });
    expect(check.status).toBe('warn');
    expect(check.details).toMatchObject({
      nonterminal_jobs: {
        total: 1,
        by_status: { waiting: 1 },
        queues: ['dream-inline-spoof'],
      },
    });
  });
});
