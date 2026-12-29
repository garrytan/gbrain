/**
 * Agent operator wave H4: upgrade fixtures (2) and (5), split from test/agent-journey-upgrade.serial.test.ts, whose header
 * lists every row. Cron and autopilot invocations keep running without a terminal, and jobs queued before the upgrade run
 * under the configured budget. Row (5) points the embedding provider at a local stub (no network, no key).
 *
 * Serial: subprocess CLIs over temp PGLite brains.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DoctorHome } from './helpers/doctor-json-golden.ts';
import { MARKER, changelogSection, cleanUp, run, runNet, upgradedBrain, upgradeHome } from './helpers/agent-journey-upgrade.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';

const CHANGELOG = readFileSync(join(import.meta.dir, '..', 'CHANGELOG.md'), 'utf8');

afterAll(cleanUp);

describe('(2) scheduled jobs: cron and autopilot invocations, non-TTY', () => {
  let h: DoctorHome;
  beforeAll(async () => {
    h = await upgradedBrain('upgrade-cron');
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: join(h.home, '.gbrain', 'brain.pglite') });
    try {
      await engine.executeRaw('UPDATE pages SET links_extracted_at = NULL');
    } finally {
      await engine.disconnect();
    }
  }, 180_000);

  test('the one listed flip: doctor --remediate with runnable work now stops for consent (exit 3, nothing submitted)', async () => {
    const table = changelogSection(CHANGELOG, '### Behavior changes for scripts and agents');
    expect(table).toContain('| `gbrain doctor --remediate` without a terminal | ran paid and mutating work');
    const r = await run(h, ['doctor', '--remediate', '--target-score', '30', '--json']);
    expect(r.exitCode, r.stdout + r.stderr).toBe(3);
    expect(r.json).toMatchObject({ code: 'confirmation_required', fix: { next: 'ask_user' } });
    const stats = (await run(h, ['jobs', 'stats', '--json'])).json as { by_status: Record<string, number> };
    expect(stats.by_status.waiting ?? 0).toBe(0);
  }, 180_000);

  const CRON: Array<{ args: string[]; json?: true }> = [
    { args: ['dream', '--json'], json: true },
    { args: ['jobs', 'submit', 'autopilot-cycle', '--follow'] },
    { args: ['extract', 'all'] },
    { args: ['embed', '--stale', '--json'], json: true },
    { args: ['jobs', 'work'] },
    { args: ['doctor', '--json'], json: true },
  ];
  for (const row of CRON) {
    test(`gbrain ${row.args.join(' ')} still runs unattended (exit 0, no consent stop)`, async () => {
      const r = await run(h, row.args, {}, 180_000);
      expect(r.exitCode, `${r.stdout.slice(-1500)}\n${r.stderr.slice(-1500)}`).toBe(0);
      expect(r.stdout).not.toContain('confirmation_required');
      expect(r.stderr).not.toContain('[SHOW USER]');
      if (row.json) expect(r.json).not.toBeNull();
    }, 200_000);
  }

  test('dream --json is still the CycleReport a cron log parses', async () => {
    const report = (await run(h, ['dream', '--json'], {}, 180_000)).json as Record<string, unknown>;
    expect(report).toMatchObject({ schema_version: '1' });
    expect(Array.isArray(report.phases)).toBe(true);
    expect(typeof report.status).toBe('string');
  }, 200_000);

});

describe('(5) jobs queued before the upgrade run under the configured budget', () => {
  let h: DoctorHome;
  let provider: ReturnType<typeof Bun.serve>;
  let embeddingCalls = 0;
  let env: Record<string, string>;

  beforeAll(async () => {
    provider = Bun.serve({
      hostname: '127.0.0.1', port: 0, async fetch(request) {
        if (request.method === 'GET') return Response.json({ data: [{ id: 'text-embedding-3-small' }] });
        const payload = await request.json() as { input: string | string[] };
        const input = Array.isArray(payload.input) ? payload.input : [payload.input];
        embeddingCalls += 1;
        return Response.json({
          object: 'list', model: 'text-embedding-3-small',
          data: input.map((_, index) => ({ object: 'embedding', index, embedding: Array.from({ length: 1536 }, (_, i) => (i === index % 1536 ? 1 : 0)) })),
          usage: { prompt_tokens: 8 * input.length, total_tokens: 8 * input.length },
        });
      },
    });
    env = { OPENAI_API_KEY: 'synthetic-upgrade-fixture', OPENAI_BASE_URL: `http://127.0.0.1:${provider.port}/v1` };
    h = upgradeHome('upgrade-queued-jobs');
    const init = await runNet(h, ['init', '--pglite', '--embedding-model', 'openai:text-embedding-3-small', '--embedding-dimensions', '1536', '--non-interactive'], env);
    expect(init.exitCode, init.stderr).toBe(0);
    const notes = join(h.home, 'notes');
    mkdirSync(notes, { recursive: true });
    for (const n of ['alpha', 'beta', 'gamma']) writeFileSync(join(notes, `${n}.md`), `---\ntitle: ${n} note\n---\n\n# ${n} note\n\nThe ${MARKER} ${n} fact lives here.\n`);
    const imported = await runNet(h, ['import', notes, '--no-embed'], env);
    expect(imported.exitCode, imported.stderr).toBe(0);
  }, 180_000);

  afterAll(() => { provider?.stop(true); });

  /**
   * The waiting row a v0.60.37 `gbrain jobs submit embed-backfill --follow` admitted on PGLite (its only queue
   * path there) and left behind when the process died before the inline claim: name and params only, no
   * submit-time authorization on it.
   */
  async function queuePreUpgradeRow(): Promise<number> {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: join(h.home, '.gbrain', 'brain.pglite') });
    try {
      const job = await new MinionQueue(engine).add('embed-backfill', { sourceId: 'default' }, { queue: 'default' }, { allowPgliteInlineWorker: true });
      const [row] = await engine.executeRaw<{ data: Record<string, unknown> }>('SELECT data FROM minion_jobs WHERE id = $1', [job.id]);
      expect(row.data).toEqual({ sourceId: 'default' });
      return job.id;
    } finally {
      await engine.disconnect();
    }
  }

  async function jobRow(id: number): Promise<{ status: string; result: Record<string, any>; error_text: string | null }> {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: join(h.home, '.gbrain', 'brain.pglite') });
    try {
      const [row] = await engine.executeRaw<{ status: string; result: Record<string, any>; error_text: string | null }>('SELECT status, result, error_text FROM minion_jobs WHERE id = $1', [id]);
      return row;
    } finally {
      await engine.disconnect();
    }
  }

  test('a configured cap below the work stops every provider call at the cap; the job is not refused for consent', async () => {
    expect((await runNet(h, ['config', 'set', 'embed.backfill_max_usd', '0.00000001'], env)).exitCode).toBe(0);
    const id = await queuePreUpgradeRow();
    const before = embeddingCalls;
    const worker = await runNet(h, ['jobs', 'work'], env, 180_000);
    expect(worker.exitCode, worker.stderr.slice(-2000)).toBe(0);
    expect(worker.stdout + worker.stderr).not.toContain('confirmation_required');
    expect(worker.stderr).toContain('embed-backfill:default: projected cost');
    expect(embeddingCalls).toBe(before);
    const row = await jobRow(id);
    expect(row.status, `${row.error_text}\n${worker.stderr.slice(-2000)}`).not.toBe('completed');
    expect(row.error_text).toContain('embed-backfill: incomplete');
    const cancelled = await runNet(h, ['jobs', 'cancel', String(id)], env);
    expect(cancelled.exitCode, cancelled.stderr).toBe(0);
  }, 240_000);

  test('a configured cap that covers the work runs it to completion', async () => {
    expect((await runNet(h, ['config', 'set', 'embed.backfill_max_usd', '1'], env)).exitCode).toBe(0);
    const id = await queuePreUpgradeRow();
    const worker = await runNet(h, ['jobs', 'work'], env, 180_000);
    expect(worker.exitCode, worker.stderr.slice(-2000)).toBe(0);
    const row = await jobRow(id);
    expect(row.status).toBe('completed');
    expect(row.result.status).toBe('success');
    expect(row.result.embedded).toBeGreaterThan(0);
    expect(row.result.spentUsd).toBeLessThanOrEqual(1);
    expect(embeddingCalls).toBeGreaterThan(0);
  }, 240_000);
});
