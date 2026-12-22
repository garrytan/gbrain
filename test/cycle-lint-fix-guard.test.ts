/**
 * Regression tests for cycle.lint_fix fail-closed semantics across:
 *   1. resolveCycleLintFix / cycleLintFixEnabled (unset, truthy, off, unknown value, config read error)
 *   2. runPhaseLint (cycle lint phase)
 *   3. makeLintHandler (Minion 'lint' job with fix: true)
 *   4. makeLintFixHandler (Minion 'lint-fix' job, including remote agent submission via prepareRemoteJob + MinionWorker)
 *   5. Manual CLI `gbrain lint --fix` (runLint + runLintCore), which still repairs when cycle.lint_fix is off/unknown/unreadable.
 *
 * Runs on both PGLite and live PostgreSQL 16 (when DATABASE_URL is set).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runLint, runLintCore } from '../src/commands/lint.ts';
import { runPhaseLint } from '../src/core/cycle.ts';
import { cycleLintFixEnabled, resolveCycleLintFix } from '../src/core/cycle/lint-fix-setting.ts';
import { makeLintHandler } from '../src/core/minions/handlers/lint.ts';
import { makeLintFixHandler } from '../src/core/minions/handlers/lint-fix.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { prepareRemoteJob } from '../src/core/minions/submission-authority.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const FIXABLE_PAGE = [
  '---',
  'title: Example Note',
  'type: note',
  'created: 2026-01-01',
  '---',
  'Sure! Here is the note.',
  '',
  'Body text.',
  '',
].join('\n');

function initGitBrain(dir: string): string {
  const root = join(dir, 'brain');
  mkdirSync(join(root, 'notes'), { recursive: true });
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Example'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.email', 'example@example.invalid'], { stdio: 'ignore' });
  writeFileSync(join(root, 'notes', 'page.md'), FIXABLE_PAGE);
  return root;
}

function makeBrokenConfigEngine(base: BrainEngine, failKey = 'cycle.lint_fix'): BrainEngine {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'getConfig') {
        return async (key: string) => {
          if (key === failKey) throw new Error('simulated config read failure');
          return target.getConfig(key);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function makeFakeJob(data: Record<string, unknown>) {
  const logs: string[] = [];
  const job = {
    id: 1,
    name: 'lint',
    queue: 'default',
    data,
    attempt: 1,
    max_attempts: 3,
    progress: () => {},
    log: (msg: string) => { logs.push(msg); },
    heartbeat: async () => {},
    signal: new AbortController().signal,
  } as unknown as Parameters<ReturnType<typeof makeLintHandler>>[0];
  return { job, logs };
}

function defineSuite(label: 'PGLite' | 'PostgreSQL') {
  describe(`cycle.lint_fix fail-closed guard (${label})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (label === 'PGLite') {
        const pgLite = new PGLiteEngine();
        await pgLite.connect({});
        await pgLite.initSchema();
        engine = pgLite;
        close = () => pgLite.disconnect();
      } else {
        const ctx = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = ctx.engine;
        close = ctx.close;
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }, 60_000);

    afterAll(async () => {
      await close();
    }, 30_000);

    async function withTempBrain<T>(fn: (root: string, file: string, dir: string) => Promise<T>): Promise<T> {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-lint-fix-guard-'));
      try {
        const root = initGitBrain(dir);
        return await fn(root, join(root, 'notes', 'page.md'), dir);
      } finally {
        await engine.unsetConfig('cycle.lint_fix').catch(() => {});
        rmSync(dir, { recursive: true, force: true });
      }
    }

    test('resolveCycleLintFix & cycleLintFixEnabled handle unset, truthy, off, unknown value, and read error', async () => {
      await engine.unsetConfig('cycle.lint_fix');
      expect(await resolveCycleLintFix(engine)).toEqual({ enabled: true, reason: 'unset' });
      expect(await cycleLintFixEnabled(engine)).toBe(true);

      for (const raw of ['true', '1', 'on', 'yes', ' TRUE ']) {
        await engine.setConfig('cycle.lint_fix', raw);
        expect(await resolveCycleLintFix(engine)).toMatchObject({ enabled: true, reason: 'on', raw });
        expect(await cycleLintFixEnabled(engine)).toBe(true);
      }

      for (const raw of ['false', '0', 'off', 'no', ' False ']) {
        await engine.setConfig('cycle.lint_fix', raw);
        const setting = await resolveCycleLintFix(engine);
        expect(setting).toMatchObject({ enabled: false, reason: 'off', raw });
        expect(setting.message).toContain('report only, because cycle.lint_fix is off');
        expect(await cycleLintFixEnabled(engine)).toBe(false);
      }

      for (const raw of ['flase', 'maybe', 'report-only', '', '   ']) {
        await engine.setConfig('cycle.lint_fix', raw);
        const setting = await resolveCycleLintFix(engine);
        expect(setting).toMatchObject({ enabled: false, reason: 'unknown', raw });
        expect(setting.message).toContain('report only, because cycle.lint_fix is off');
        expect(await cycleLintFixEnabled(engine)).toBe(false);
      }

      const broken = makeBrokenConfigEngine(engine);
      const errSetting = await resolveCycleLintFix(broken);
      expect(errSetting).toMatchObject({ enabled: false, reason: 'read_error' });
      expect(errSetting.error).toContain('simulated config read failure');
      expect(errSetting.message).toContain('report only, because cycle.lint_fix is off');
      expect(await cycleLintFixEnabled(broken)).toBe(false);

      await engine.unsetConfig('cycle.lint_fix');
    });

    test('cycle runPhaseLint: unset fixes; off, unknown value, and failed read report only and say why', async () => {
      await withTempBrain(async (root, file) => {
        await engine.unsetConfig('cycle.lint_fix');
        const res = await runPhaseLint(root, false, engine);
        expect(res.status).toBe('ok');
        expect(res.details).toMatchObject({ lint_fix: true, lint_fix_reason: 'unset', fixed: 1 });
        expect(readFileSync(file, 'utf8')).not.toContain('Sure!');
      });

      await withTempBrain(async (root, file) => {
        await engine.setConfig('cycle.lint_fix', 'false');
        const res = await runPhaseLint(root, false, engine);
        expect(res.status).toBe('warn');
        expect(res.summary).toContain('cycle.lint_fix=false');
        expect(res.details).toMatchObject({ lint_fix: false, lint_fix_reason: 'off', fixed: 0, issues: 1, write_path: 'none' });
        expect(readFileSync(file, 'utf8')).toBe(FIXABLE_PAGE);
      });

      await withTempBrain(async (root, file) => {
        await engine.setConfig('cycle.lint_fix', 'flase');
        const res = await runPhaseLint(root, false, engine);
        expect(res.status).toBe('warn');
        expect(res.summary).toContain('report-only');
        expect(res.summary).toContain('flase');
        expect(res.details).toMatchObject({ lint_fix: false, lint_fix_reason: 'unknown', fixed: 0, issues: 1, write_path: 'none' });
        expect(readFileSync(file, 'utf8')).toBe(FIXABLE_PAGE);
      });

      await withTempBrain(async (root, file) => {
        const broken = makeBrokenConfigEngine(engine);
        const res = await runPhaseLint(root, false, broken);
        expect(res.status).toBe('warn');
        expect(res.summary).toContain('report-only');
        expect(res.summary).toContain('could not read cycle.lint_fix');
        expect(res.details).toMatchObject({ lint_fix: false, lint_fix_reason: 'read_error', fixed: 0, issues: 1, write_path: 'none' });
        expect((res.details as { lint_fix_error?: string }).lint_fix_error).toContain('simulated config read failure');
        expect(readFileSync(file, 'utf8')).toBe(FIXABLE_PAGE);
      });
    }, 60_000);

    test('lint (fix: true) and lint-fix handlers honor cycle.lint_fix across unset, off, unknown, and read error', async () => {
      await withTempBrain(async (root, file) => {
        await engine.unsetConfig('cycle.lint_fix');
        const { job } = makeFakeJob({ dir: root, fix: true });
        const lintRes = await makeLintHandler(engine)(job) as Record<string, unknown>;
        expect(lintRes).toMatchObject({ applied_fix: true, total_fixed: 1 });
        expect(lintRes.report_only).toBeUndefined();
        expect(readFileSync(file, 'utf8')).not.toContain('Sure!');

        writeFileSync(file, FIXABLE_PAGE);
        const { job: fixJob } = makeFakeJob({ dir: root });
        const fixRes = await makeLintFixHandler(engine)(fixJob) as Record<string, unknown>;
        expect(fixRes).toMatchObject({ applied_fix: true, total_fixed: 1 });
        expect(fixRes.report_only).toBeUndefined();
        expect(readFileSync(file, 'utf8')).not.toContain('Sure!');
      });

      const modes: Array<{ name: string; setup: () => Promise<BrainEngine>; expectedReason: string }> = [
        { name: 'off', setup: async () => { await engine.setConfig('cycle.lint_fix', 'false'); return engine; }, expectedReason: 'off' },
        { name: 'unknown', setup: async () => { await engine.setConfig('cycle.lint_fix', 'maybe'); return engine; }, expectedReason: 'unknown' },
        { name: 'read_error', setup: async () => makeBrokenConfigEngine(engine), expectedReason: 'read_error' },
      ];

      for (const mode of modes) {
        await withTempBrain(async (root, file) => {
          const eng = await mode.setup();

          const { job: lintJob, logs: lintLogs } = makeFakeJob({ dir: root, fix: true });
          const lintRes = await makeLintHandler(eng)(lintJob) as Record<string, unknown>;
          expect(lintRes).toMatchObject({
            applied_fix: false,
            total_fixed: 0,
            total_issues: 1,
            write_path: 'none',
            report_only: true,
            report_only_reason: mode.expectedReason,
          });
          expect(String(lintRes.message)).toContain('report only, because cycle.lint_fix is off');
          expect(lintLogs.some(l => l.includes('report only, because cycle.lint_fix is off'))).toBe(true);
          expect(readFileSync(file, 'utf8')).toBe(FIXABLE_PAGE);

          const { job: fixJob, logs: fixLogs } = makeFakeJob({ dir: root });
          const fixRes = await makeLintFixHandler(eng)(fixJob) as Record<string, unknown>;
          expect(fixRes).toMatchObject({
            applied_fix: false,
            total_fixed: 0,
            total_issues: 1,
            write_path: 'none',
            report_only: true,
            report_only_reason: mode.expectedReason,
          });
          expect(String(fixRes.message)).toContain('report only, because cycle.lint_fix is off');
          expect(fixLogs.some(l => l.includes('report only, because cycle.lint_fix is off'))).toBe(true);
          expect(readFileSync(file, 'utf8')).toBe(FIXABLE_PAGE);

          // Rejecting async job.log() must be awaited/contained and never crash or fail the report-only job
          const rejectingLintJob = { ...lintJob, log: async () => { throw new Error('simulated log write failure'); } };
          expect(await makeLintHandler(eng)(rejectingLintJob)).toMatchObject({ report_only: true, applied_fix: false, total_fixed: 0 });
          const rejectingFixJob = { ...fixJob, log: async () => { throw new Error('simulated log write failure'); } };
          expect(await makeLintFixHandler(eng)(rejectingFixJob)).toMatchObject({ report_only: true, applied_fix: false, total_fixed: 0 });

          const { job: reportJob } = makeFakeJob({ dir: root });
          const reportRes = await makeLintHandler(eng)(reportJob) as Record<string, unknown>;
          expect(reportRes).toMatchObject({ applied_fix: false, total_fixed: 0, total_issues: 1 });
          expect(reportRes.report_only).toBeUndefined();
        });
      }
    }, 60_000);

    test('remotely submitted lint-fix job completes without failing or retrying when cycle.lint_fix is off, unknown, or unreadable', async () => {
      await withTempBrain(async (root, file, dir) => {
        const srcId = `remote-lint-${randomUUID().slice(0, 8)}`;
        const clientId = `client-${randomUUID().slice(0, 8)}`;
        const queueName = `q-${randomUUID().slice(0, 8)}`;
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [srcId, root, { strategy: 'markdown' }]);
        await engine.executeRaw(
          "INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, scope, source_id) VALUES ($1, 'test-only', 'example-agent', 'admin', $2)",
          [clientId, srcId],
        );

        const remoteCtx: OperationContext = {
          engine,
          config: {} as OperationContext['config'],
          dryRun: false,
          remote: true,
          sourceId: srcId,
          logger: { info() {}, warn() {}, error() {} },
          auth: {
            token: 'test-only',
            clientId,
            principal: { kind: 'oauth_client', id: clientId },
            scopes: ['admin'],
            sourceId: srcId,
          },
        };

        const cases: Array<{ label: string; workerEngine: () => Promise<BrainEngine>; expectedReason: string }> = [
          { label: 'off', workerEngine: async () => { await engine.setConfig('cycle.lint_fix', 'false'); return engine; }, expectedReason: 'off' },
          { label: 'unknown', workerEngine: async () => { await engine.setConfig('cycle.lint_fix', 'nope'); return engine; }, expectedReason: 'unknown' },
          { label: 'read_error', workerEngine: async () => makeBrokenConfigEngine(engine), expectedReason: 'read_error' },
        ];

        try {
          await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
            const queue = new MinionQueue(engine);
            for (const c of cases) {
              const handlerEngine = await c.workerEngine();
              const prepared = await prepareRemoteJob(remoteCtx, 'lint-fix', {});
              const submitted = await queue.add('lint-fix', prepared.data, {
                queue: queueName,
                max_attempts: 3,
              }, { submissionAuthority: prepared.authority });

              const worker = new MinionWorker(engine, {
                queue: queueName,
                concurrency: 1,
                pollInterval: 20,
                healthCheckInterval: 0,
                stalledInterval: 60_000,
                maxRssMb: 0,
              });
              worker.register('lint-fix', makeLintFixHandler(handlerEngine));
              const loop = worker.start();
              try {
                const deadline = Date.now() + 15_000;
                let row = await queue.getJob(submitted.id);
                while (row && row.status !== 'completed' && row.status !== 'failed' && Date.now() < deadline) {
                  await new Promise(r => setTimeout(r, 40));
                  row = await queue.getJob(submitted.id);
                }
                expect(row).not.toBeNull();
                expect(row!.status).toBe('completed');
                expect(row!.attempts_started).toBe(1);
                expect(row!.attempts_made).toBe(0);
                expect(row!.error_text).toBeNull();
                const result = (typeof row!.result === 'string' ? JSON.parse(row!.result) : row!.result) as Record<string, unknown>;
                expect(result).toMatchObject({
                  applied_fix: false,
                  total_fixed: 0,
                  total_issues: 1,
                  report_only: true,
                  report_only_reason: c.expectedReason,
                });
                expect(String(result.message)).toContain('report only, because cycle.lint_fix is off');
                expect(readFileSync(file, 'utf8')).toBe(FIXABLE_PAGE);
              } finally {
                await worker.stop();
                await loop;
              }
            }
          });
        } finally {
          await engine.executeRaw('DELETE FROM minion_jobs WHERE queue = $1', [queueName]).catch(() => {});
          await engine.executeRaw('DELETE FROM oauth_clients WHERE client_id = $1', [clientId]).catch(() => {});
          await engine.executeRaw('DELETE FROM sources WHERE id = $1', [srcId]).catch(() => {});
        }
      });
    }, 60_000);

    test('manual gbrain lint --fix still repairs files even when cycle.lint_fix is off', async () => {
      await withTempBrain(async (root, file, dir) => {
        await engine.setConfig('cycle.lint_fix', 'false');
        await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
          const origLog = console.log;
          console.log = () => {};
          try {
            await runLint([root, '--fix', '--json']);
          } finally {
            console.log = origLog;
          }
        });
        expect(readFileSync(file, 'utf8')).not.toContain('Sure!');
        expect(readFileSync(file, 'utf8')).toContain('Body text.');

        writeFileSync(file, FIXABLE_PAGE);
        const direct = await runLintCore({ target: root, fix: true, engine });
        expect(direct).toMatchObject({ applied_fix: true, total_fixed: 1 });
        expect(readFileSync(file, 'utf8')).not.toContain('Sure!');
      });
    }, 60_000);
  });
}

defineSuite('PGLite');

describe.if(Boolean(process.env.DATABASE_URL))('PostgreSQL arm', () => {
  defineSuite('PostgreSQL');
});
