/**
 * A take graded only in the database (unmanaged `grade_takes` auto-resolve,
 * `cycle/grade-takes.ts`, or `engine.resolveTake` from a grading script) is
 * resolved, and resolved takes are immutable for every takes mutation.
 *
 * Protects: takes_update, takes_supersede and takes_remove refuse such a take
 * as they refuse a take whose fence row carries resolution cells, so its weight,
 * its active flag and its row stay as graded and the scorecard keeps it;
 * takes_resolve refuses it as `invalid_params` instead of failing the
 * publication with an unexpected owner exception.
 * Fails when: the takes mutations read a take's resolution from the fence row
 * only (they re-weighted, superseded and removed graded takes, and a second
 * resolve died on TAKE_ALREADY_RESOLVED inside the publication).
 * Seams: none; PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SLUG = 'concepts/graded-bets';
const page = [
  '---', 'type: concept', 'title: Graded bets', '---', 'Bets graded by the cycle.', '', '## Takes', '', '<!--- gbrain:takes:begin -->',
  '| # | claim | kind | who | weight | since | source |',
  '|---|-------|------|-----|--------|-------|--------|',
  '| 1 | first graded bet | bet | brain | 0.8 | 2026-01-05 | manual |',
  '| 2 | second graded bet | bet | brain | 0.8 | 2026-01-05 | manual |',
  '| 3 | third graded bet | bet | brain | 0.8 | 2026-01-05 | manual |',
  '| 4 | fourth graded bet | bet | brain | 0.8 | 2026-01-05 | manual |',
  '<!--- gbrain:takes:end -->', '',
].join('\n');

for (const backend of testBackends()) {
  describe(`${backend}: a take graded only in the database is immutable`, () => {
    let engine: BrainEngine;
    let ctx: OperationContext;
    const sourceId = `graded-take-${randomUUID().slice(0, 8)}`;
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-graded-take-'));
    const root = join(dir, 'brain');
    const home = { GBRAIN_HOME: join(dir, 'home') };
    const attempt = async (operation: string, params: Record<string, unknown>) => {
      try {
        const result = await withEnv(home, () => submitPageMutation(ctx, { operation, params: { request_id: randomUUID(), slug: SLUG, ...params } }));
        return { state: String(result.state), code: (result.error as { code?: string } | undefined)?.code ?? null };
      } catch (error) {
        return { state: 'refused', code: (error as { code?: string }).code ?? null, message: (error as Error).message };
      }
    };
    const rows = () => engine.executeRaw<{ row_num: number; weight: number; active: boolean; resolved_quality: string | null }>(
      `SELECT t.row_num, t.weight, t.active, t.resolved_quality FROM takes t JOIN pages p ON p.id = t.page_id
        WHERE p.source_id = $1 AND p.slug = $2 ORDER BY t.row_num`, [sourceId, SLUG]);
    const scorecard = () => engine.getScorecard({ sourceId }, undefined);
    const graded = { weight: 0.8, active: true, resolved_quality: 'correct' };

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = new PostgresEngine();
        await pg.connect({ database_url: requirePostgresTestDatabase() });
        engine = pg;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        engine = lite;
      }
      await engine.initSchema();
      ctx = { engine, config: { engine: backend }, sourceId, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as OperationContext;
      mkdirSync(root);
      await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [sourceId, root]);
      await withEnv(home, () => claimWorktree(engine, sourceId, root));
      const put = await withEnv(home, () => submitPageMutation(ctx, { operation: 'put_page', params: { request_id: randomUUID(), force: true, slug: SLUG, content: page } }));
      expect(put.state).toBe('committed');
      // What unmanaged grade_takes auto-resolve does (cycle/grade-takes.ts): the grade is written to the database only.
      const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, SLUG]);
      for (const row of [1, 2, 3, 4]) {
        await maintenanceTransaction(engine, tx => tx.resolveTake(id, row, { quality: 'correct', source: 'grader note', resolvedBy: 'system' }));
      }
      expect(await scorecard()).toMatchObject({ resolved: 4, correct: 4 });
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [sourceId]);
      await engine.disconnect();
      rmSync(dir, { recursive: true, force: true });
    });

    test('takes_update refuses to re-weight it', async () => {
      expect(await attempt('takes_update', { row_num: 1, weight: 0.1 })).toMatchObject({ state: 'refused', code: 'invalid_params' });
      expect((await rows())[0]).toMatchObject({ row_num: 1, ...graded });
    }, 60_000);

    test('takes_supersede refuses to retire it', async () => {
      expect(await attempt('takes_supersede', { row_num: 2, claim: 'a revised second bet' })).toMatchObject({ state: 'refused', code: 'invalid_params' });
      expect((await rows()).map(r => r.row_num)).toEqual([1, 2, 3, 4]);
      expect((await rows())[1]).toMatchObject({ row_num: 2, ...graded });
    }, 60_000);

    test('takes_remove refuses to delete it', async () => {
      expect(await attempt('takes_remove', { row_num: 3 })).toMatchObject({ state: 'refused', code: 'invalid_params' });
      expect((await rows())[2]).toMatchObject({ row_num: 3, ...graded });
    }, 60_000);

    test('takes_resolve refuses a second grade as a caller mistake, not an owner exception', async () => {
      expect(await attempt('takes_resolve', { row_num: 4, quality: 'incorrect' })).toMatchObject({ state: 'refused', code: 'invalid_params' });
      expect((await rows())[3]).toMatchObject({ row_num: 4, ...graded });
    }, 60_000);

    test('the page file and the scorecard still hold the four graded bets', async () => {
      expect(await scorecard()).toMatchObject({ resolved: 4, correct: 4, brier: expect.closeTo(0.04, 5) });
      const file = readFileSync(join(root, `${SLUG}.md`), 'utf8');
      expect(file).toContain('| 1 | first graded bet | bet | brain | 0.8 |');
      expect(file).not.toContain('~~second graded bet~~');
      expect(file).toContain('| 3 | third graded bet |');
    }, 60_000);
  });
}
