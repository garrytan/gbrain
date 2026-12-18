/**
 * A take's claim rewritten in place and the grade_takes verdicts cached for it (take_grade_cache).
 *
 * Protects: when a page republish changes a take's claim at the same row (the take keeps its id), the verdicts cached
 * for the old claim are dropped with it, so the next grade_takes run judges the new claim even when its evidence is
 * unchanged, and the forecast journal shows no verdict the new claim never got. A republish that keeps the claim keeps
 * the cached verdict (no second judge call).
 * Fails when: addTakesBatch rewrites the claim and leaves the cache rows, which are keyed by take id and evidence
 * signature only: grade_takes finds the old verdict for the new claim and skips it, so a take whose resolution the
 * claim change cleared stays unresolved, while the journal shows the old verdict as applied.
 * Seams: the phase's injected judge and evidence retriever (the same evidence before and after the edit).
 * Runs on PGLite, and on Postgres with a safe DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine, Take } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { runPhaseGradeTakes, type EvidenceRetrieverFn, type JudgeFn } from '../src/core/cycle/grade-takes.ts';
import { readForecastJournal } from '../src/core/forecast-journal.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const page = (claim: string, weight = '0.6') => ['---', 'type: company', 'title: Acme', '---', 'Bets.', '', '## Takes', '', '<!--- gbrain:takes:begin -->',
  '| # | claim | kind | who | weight | since | source |', '|---|-------|------|-----|--------|-------|--------|',
  `| 1 | ${claim} | bet | world | ${weight} | 2024-01 | board memo |`, '<!--- gbrain:takes:end -->', ''].join('\n');

for (const backend of testBackends()) {
  describe(`${backend}: a claim rewritten in place drops the verdicts cached for the old claim`, () => {
    let engine: BrainEngine;
    let ctx: OperationContext;
    const sourceId = `claim-grades-${randomUUID().slice(0, 8)}`;
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-claim-grades-'));
    const root = join(dir, 'brain');
    const home = { GBRAIN_HOME: join(dir, 'home') };
    const put = async (slug: string, content: string) => {
      const result = await withEnv(home, () => submitPageMutation(ctx, { operation: 'put_page', params: { request_id: randomUUID(), slug, force: true, content } }));
      expect(String(result.state)).toBe('committed');
    };
    const evidenceRetriever: EvidenceRetrieverFn = async () => 'No evidence found in the brain for this claim.';
    const grade = async (verdict: 'correct' | 'incorrect' | 'unresolvable', confidence = 0.99) => {
      const judged: string[] = [];
      const judge: JudgeFn = async ({ take }: { take: Take }) => { judged.push(take.claim); return { verdict, confidence, reasoning: 'stub' }; };
      await withEnv(home, () => runPhaseGradeTakes({ ...ctx, config: {} as never }, { judge, evidenceRetriever, takeLimit: 10, minAgeMonths: 6,
        autoResolve: true, autoResolveThreshold: 0.95, model: 'anthropic:claude-sonnet-4-6' }));
      return judged;
    };
    const take = async (slug: string) => (await engine.executeRaw<{ id: number | string; claim: string; resolved_quality: string | null }>(
      'SELECT t.id, t.claim, t.resolved_quality FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = $2', [sourceId, slug])).map(r => ({ ...r, id: Number(r.id) }))[0]!;
    const verdicts = async (takeId: number) => (await engine.executeRaw<{ verdict: string }>('SELECT verdict FROM take_grade_cache WHERE take_id = $1 ORDER BY graded_at', [takeId])).map(r => r.verdict);
    const journalGrade = async (slug: string) => (await readForecastJournal(engine, { sourceId })).entries.find(e => e.page_slug === slug)?.grade?.verdict ?? null;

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
    }, 180_000);

    afterAll(async () => {
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('DELETE FROM take_grade_cache WHERE take_id IN (SELECT t.id FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1)', [sourceId]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [sourceId]);
      await engine.disconnect();
      rmSync(dir, { recursive: true, force: true });
    });

    test('the edited claim is graded on the next run and the journal shows its own verdict', async () => {
      const slug = 'companies/claim-edit-example';
      await put(slug, page('Acme will list its shares by 2025'));
      expect(await grade('correct')).toEqual(['Acme will list its shares by 2025']);
      const graded = await take(slug);
      expect(graded.resolved_quality).toBe('correct');

      await put(slug, page('Acme will never list its shares'));
      const edited = await take(slug);
      expect(edited).toEqual({ id: graded.id, claim: 'Acme will never list its shares', resolved_quality: null });
      expect(await verdicts(edited.id)).toEqual([]);
      expect(await journalGrade(slug)).toBeNull();

      expect(await grade('incorrect')).toEqual(['Acme will never list its shares']);
      expect((await take(slug)).resolved_quality).toBe('incorrect');
      expect(await verdicts(edited.id)).toEqual(['incorrect']);
      expect(await journalGrade(slug)).toBe('incorrect');
    }, 120_000);

    test('a republish that keeps the claim keeps the cached verdict', async () => {
      const slug = 'companies/claim-kept-example';
      await put(slug, page('Acme will open an office by 2025'));
      expect(await grade('unresolvable', 0.5)).toEqual(['Acme will open an office by 2025']);
      const graded = await take(slug);
      await put(slug, page('Acme will open an office by 2025', '0.7'));
      expect(await verdicts(graded.id)).toEqual(['unresolvable']);
      expect(await grade('correct')).toEqual([]);
    }, 120_000);
  });
}
