/**
 * GST-6991: doctor facts_extraction_health warns when queued facts-absorb jobs have no worker to run them.
 *
 * 1. Protects: on Postgres, a facts-absorb job waiting over an hour on a queue where nothing ran in that hour warns with the
 *    command that starts a worker; a fresh job, or a queue any host's worker served within the hour, stays ok.
 * 2. Fails if such a job waits silently, or if a worker on another host (visible only in the queue) is reported missing.
 * 3. PGLite has no worker: its waiting jobs stay queue_health's, whose fix is the foreground drain.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`doctor names queued fact jobs nothing runs (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
        close = () => lite.disconnect();
      }
      configureGateway({ chat_model: 'anthropic:claude-haiku-4-5', embedding_disabled: true, env: { ANTHROPIC_API_KEY: 'sk-ant-test' } } as never);
      await engine.setConfig('facts.extraction_model', 'anthropic:claude-haiku-4-5');
    }, 120_000);
    afterAll(async () => { resetGateway(); await close(); });
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    const doctor = async (extra: Record<string, unknown> = {}) =>
      (await factsExtractionEntry.run({ engine, progress: { heartbeat() {} }, ...extra } as unknown as DoctorContext) as Check[])[0]!;
    async function waiting(slug: string, hours: number): Promise<number> {
      const job = await new MinionQueue(engine).add('facts-absorb', { slug, sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw("UPDATE minion_jobs SET created_at = now() - ($2::int * interval '1 hour'), updated_at = now() - ($2::int * interval '1 hour') WHERE id = $1", [job.id, hours]);
      return job.id;
    }

    if (backend === 'pglite') {
      test('PGLite leaves waiting jobs to queue_health', async () => {
        await waiting('notes/a', 3);
        expect((await doctor()).status).toBe('ok');
      });
      return;
    }

    test('a job that has waited over an hour warns with the command that starts a worker', async () => {
      await waiting('notes/a', 3);
      await waiting('notes/b', 2);
      const check = await doctor();
      expect(check.status).toBe('warn');
      expect(check.message).toContain('2 facts-absorb job(s)');
      expect(check.message).toContain('gbrain jobs supervisor start');
      expect(check.details).toMatchObject({ facts_no_worker: { queue: 'default', waiting: 2 } });
      expect(check.fix).toMatchObject({ argv: ['gbrain', 'jobs', 'supervisor', 'start'], verify: { argv: expect.arrayContaining(['facts_extraction_health']) } });
    });

    test('a job queued just now does not warn', async () => {
      await waiting('notes/a', 0);
      expect((await doctor()).status).toBe('ok');
    });

    test('a queue a worker on any host served within the hour does not warn', async () => {
      await waiting('notes/a', 3);
      const ran = await waiting('notes/b', 3);
      await engine.executeRaw("UPDATE minion_jobs SET status = 'completed', started_at = now(), finished_at = now() WHERE id = $1", [ran]);
      expect((await doctor()).status).toBe('ok');
    });

    const defer = (id: number, hoursAgo: number) => engine.executeRaw(
      `UPDATE minion_jobs SET status = 'delayed', attempts_started = 1, started_at = NULL, error_text = 'deferred (worktree_refreshing): example',
         updated_at = now() - ($2::int * interval '1 hour'), delay_until = now() - ($2::int * interval '1 hour') + interval '1 minute' WHERE id = $1`, [id, hoursAgo]);

    test('a job left delayed when the only worker stopped names the missing worker, not the refresh it once waited for', async () => {
      await defer(await waiting('notes/a', 3), 2);
      const check = await doctor();
      expect(check.status).toBe('warn');
      expect(check.details).toMatchObject({ facts_no_worker: { queue: 'default', waiting: 1 } });
      expect(check.fix).toMatchObject({ argv: ['gbrain', 'jobs', 'supervisor', 'start'] });
    });

    test('a worker that only deferred jobs within the hour still counts as running', async () => {
      await waiting('notes/a', 3);
      await defer(await waiting('notes/b', 3), 0);
      expect((await doctor()).details ?? {}).not.toHaveProperty('facts_no_worker');
    });

    test('extraction switched off is not answered with a worker, which would only skip the jobs', async () => {
      await waiting('notes/a', 3);
      await engine.setConfig('facts.extraction_enabled', 'false');
      try {
        const check = await doctor();
        expect(check.details ?? {}).not.toHaveProperty('facts_no_worker');
        expect(check.fix?.argv ?? []).not.toContain('supervisor');
      } finally { await engine.setConfig('facts.extraction_enabled', 'true'); }
    });

    for (const [what, error] of [
      ['minion_jobs', Object.assign(new Error('relation "minion_jobs" does not exist'), { code: '42P01' })],
      ['submission_authority', Object.assign(new Error('column "submission_authority" does not exist'), { code: '42703' })],
    ] as const) test(`a brain whose schema predates ${what} keeps its check`, async () => {
      const real = engine.executeRaw;
      let refused = 0;
      const spy = spyOn(engine, 'executeRaw').mockImplementation((async function (this: BrainEngine, sql: string, ...rest: unknown[]) {
        if (sql.includes('WITH stuck AS')) { refused++; throw error; }
        return (real as (...a: unknown[]) => Promise<unknown>).call(this, sql, ...rest);
      }) as never);
      try { expect([(await doctor()).status, refused]).toEqual(['ok', 1]); } finally { spy.mockRestore(); }
    });

    test('a caller limited to some sources is not shown the whole queue', async () => {
      await waiting('notes/a', 3);
      expect((await doctor({ remote: true, sourceIds: ['default'] })).details).not.toHaveProperty('facts_no_worker');
    });
  });
}
