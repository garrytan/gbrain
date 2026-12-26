/**
 * #13874: filling thin pages is gone (`gbrain enrich`, the enrich_thin step and the enrich job). It could replace what
 * the owner wrote with whatever the model answered.
 *
 * 1. Protects: a brain that used it keeps every page and fact after the upgrade, also with the old settings still saved
 *    and a job still queued: that job finishes without a model call and without writing, and a dream cycle runs no such
 *    step. `gbrain enrich` answers with one line and writes nothing.
 * 2. Fails when: the queued job waits forever, dies or writes; the step comes back; or the upgrade touches a page an
 *    older version filled.
 * 3. Existing coverage: test/learning-decide.test.ts undoes a page an older version filled.
 * 4. Real seams: PGLite (and Postgres when DATABASE_URL is set), the worker with its built-in handlers, runCycle, the CLI.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
import { __setChatTransportForTests, resetGateway } from '../src/core/ai/gateway.ts';
import { ALL_PHASES, runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const OLD_SETTINGS = {
  'cycle.enrich_thin.enabled': 'true', 'cycle.enrich_thin.max_cost_usd': '1', 'cycle.enrich_thin.types': '["person"]',
  'enrich_thin.daily_spend': '{"day":"2026-12-22","spent_usd":0.02,"pages":2}',
};

for (const backend of testBackends()) {
  describe(`a brain that filled thin pages (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const pg = new PGLiteEngine(); await pg.connect({}); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
      await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Alice runs the pottery studio.', timeline: '',
        frontmatter: { enriched_at: '2026-12-22T03:00:00.000Z', enriched_by: 'cli:enrich' } });
      await engine.putPage('people/bob-example', { type: 'person', title: 'Bob Example', compiled_truth: 'Met at the fair. Call back in May.', timeline: '' });
      await engine.insertFacts([{ entity_slug: 'people/bob-example', fact: 'Bob leads the harbor project.', kind: 'fact', confidence: 0.9, notability: 'high',
        source: 'test:seed', visibility: 'world', row_num: 1, source_markdown_slug: 'people/bob-example' }], { source_id: 'default' });
      for (const [key, value] of Object.entries(OLD_SETTINGS)) await engine.setConfig(key, value);
      __setChatTransportForTests(async () => { throw new Error('no chat call expected'); });
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); }, 60_000);

    const saved = async () => ({
      pages: await engine.executeRaw('SELECT source_id, slug, title, compiled_truth, frontmatter, deleted_at FROM pages ORDER BY source_id, slug'),
      facts: await engine.executeRaw('SELECT entity_slug, fact, source, expired_at FROM facts ORDER BY id'),
    });

    test('a job an older version queued finishes without a model call or a write', async () => {
      const before = await saved();
      const queue = new MinionQueue(engine);
      const added = await queue.add('enrich', { sourceId: 'default', types: ['person'], limit: 5 }, { idempotency_key: 'cli:enrich:default:feedbeef' });
      const worker = new MinionWorker(engine, { pollInterval: 30, healthCheckInterval: 0 });
      await registerBuiltinHandlers(worker, engine);
      const running = worker.start();
      try {
        for (let i = 0; i < 400 && !['completed', 'failed', 'dead'].includes((await queue.getJob(added.id))!.status); i++) await Bun.sleep(50);
      } finally { worker.stop(); await running; }
      const job = await queue.getJob(added.id);
      expect({ status: job!.status, result: job!.result as unknown, error: job!.error_text }).toEqual({ status: 'completed', result: { status: 'skipped', reason: 'feature_removed' }, error: null });
      expect(await saved()).toEqual(before);
    }, 60_000);

    test('a dream cycle with the old settings still saved has no such step and changes no page or fact', async () => {
      expect(ALL_PHASES).not.toContain('enrich_thin' as never);
      const before = await saved();
      const report = await runCycle(engine, { brainDir: null, phases: ALL_PHASES.filter(p => p !== 'embed') });
      expect(report.phases.map(p => String(p.phase))).not.toContain('enrich_thin');
      expect(await saved()).toEqual(before);
    }, 120_000);
  });
}

test('an old gbrain enrich call gets one line that says why it is gone and what to do instead, without a brain', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-enrich-removed-'));
  try {
    for (const args of [['enrich', '--thin', '--yes'], ['enrich', '--help']]) {
      const r = await runCli(args, { home, timeoutMs: 60_000 });
      expect(r.exitCode).toBe(2);
      expect(r.stdout + r.stderr).toContain('gbrain enrich was removed because it could replace what you wrote on a page. Ask your agent to fill in thin pages from your notes; gbrain learned names them.');
      expect(r.stdout + r.stderr).not.toMatch(/unknown command/i);
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 90_000);
