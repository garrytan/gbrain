/**
 * grade_takes auto-resolve on a brain without managed persistence (src/core/cycle/grade-takes.ts).
 *
 * Protects: the verdict is applied only to the take the judge saw. A claim edited in place,
 * a supersede, or a grade the owner records while the judge answers leaves the row as it is,
 * the verdict is not cached as applied, and the next run grades the current claim; an
 * unchanged take still gets the verdict.
 * Fails when: the unmanaged branch resolves `(page_id, row_num)` without rechecking the take
 * after the judge call (the managed branch already rechecks the claim): the old claim's
 * verdict lands on the new claim, or on a superseded row, and a verdict that was not applied
 * stays cached with `applied = true`.
 * Seams: the phase's injected judge (it edits the take during its call) and evidence retriever.
 * Runs on PGLite, and on Postgres with a safe DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine, Take } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { runPhaseGradeTakes, type EvidenceRetrieverFn, type JudgeFn } from '../src/core/cycle/grade-takes.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const CLAIM = 'Acme ships the widget by 2021';

for (const kind of testBackends()) {
  describe(`grade_takes applies a verdict only to the take it judged (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let pageId = 0;
    let n = 0;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
        close = () => engine.disconnect();
      }
    }, 120_000);
    afterAll(async () => { await close?.(); });
    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM take_grade_cache');
      await engine.executeRaw('DELETE FROM takes');
      await engine.executeRaw("DELETE FROM config WHERE key = 'grade_takes.parse_backoff'");
      const page = await engine.putPage(`notes/grade-apply-${++n}`, { type: 'note', title: 'Grade apply', compiled_truth: 'Seed page.', timeline: '' });
      pageId = page.id;
      await engine.addTakesBatch([{ page_id: pageId, row_num: 1, claim: CLAIM, kind: 'bet', holder: 'world', weight: 0.7, since_date: '2020-01-01' }]);
    });

    const ctx = (): OperationContext => ({ engine, config: {} as never, logger: { info() {}, warn() {}, error() {} } as never, dryRun: false, remote: false, sourceId: 'default' });
    const evidenceRetriever: EvidenceRetrieverFn = async (take: Take) => `evidence for ${take.claim}`;
    const grade = async (during: () => Promise<void> = async () => {}) => {
      const judged: string[] = [];
      const judge: JudgeFn = async ({ take }: { take: Take }) => { judged.push(take.claim); await during(); return { verdict: 'correct', confidence: 0.99, reasoning: 'stub' }; };
      const result = await runPhaseGradeTakes(ctx(), { judge, evidenceRetriever, takeLimit: 10, minAgeMonths: 6, autoResolve: true, autoResolveThreshold: 0.95, model: 'anthropic:claude-sonnet-4-6' });
      return { judged, details: result.details as { auto_applied: number; warnings: string[] } };
    };
    const rows = () => engine.executeRaw<{ row_num: number; claim: string; active: boolean; resolved_quality: string | null; resolved_by: string | null }>(
      'SELECT row_num, claim, active, resolved_quality, resolved_by FROM takes WHERE page_id = $1 ORDER BY row_num', [pageId]);
    const applied = async () => (await engine.executeRaw<{ applied: boolean }>('SELECT applied FROM take_grade_cache')).map(r => r.applied);

    test('an unchanged take gets the verdict', async () => {
      const run = await grade();
      expect(run.details.auto_applied).toBe(1);
      expect(await rows()).toEqual([{ row_num: 1, claim: CLAIM, active: true, resolved_quality: 'correct', resolved_by: 'gbrain:grade_takes' }]);
      expect(await applied()).toEqual([true]);
    });

    test('a claim edited in place while the judge answers keeps no grade, and the next run grades the new claim', async () => {
      const edited = 'Acme never ships the widget';
      const run = await grade(async () => {
        await engine.addTakesBatch([{ page_id: pageId, row_num: 1, claim: edited, kind: 'bet', holder: 'world', weight: 0.7, since_date: '2020-01-01' }]);
      });
      expect(run.details.auto_applied).toBe(0);
      expect(run.details.warnings.join('\n')).toContain('moved or changed during grading');
      expect(await rows()).toEqual([{ row_num: 1, claim: edited, active: true, resolved_quality: null, resolved_by: null }]);
      expect(await applied()).toEqual([]);
      const next = await grade();
      expect(next.judged).toEqual([edited]);
      expect((await rows())[0]).toMatchObject({ claim: edited, resolved_quality: 'correct' });
    });

    test('a take superseded while the judge answers is left unresolved', async () => {
      const run = await grade(async () => {
        await engine.addTakesBatch([
          { page_id: pageId, row_num: 1, claim: CLAIM, kind: 'bet', holder: 'world', weight: 0.7, since_date: '2020-01-01', active: false, superseded_by: 2 },
          { page_id: pageId, row_num: 2, claim: 'Acme ships the widget by 2022', kind: 'bet', holder: 'world', weight: 0.6, since_date: '2020-06-01' },
        ]);
      });
      expect(run.details.auto_applied).toBe(0);
      expect((await rows()).map(r => [r.row_num, r.active, r.resolved_quality])).toEqual([[1, false, null], [2, true, null]]);
      expect(await applied()).toEqual([]);
    });

    test('a grade the owner records while the judge answers stays, and the verdict is not cached as applied', async () => {
      const run = await grade(async () => { await engine.resolveTake(pageId, 1, { quality: 'incorrect', resolvedBy: 'owner' }); });
      expect(run.details.auto_applied).toBe(0);
      expect(await rows()).toEqual([{ row_num: 1, claim: CLAIM, active: true, resolved_quality: 'incorrect', resolved_by: 'owner' }]);
      expect(await applied()).toEqual([]);
    });
  });
}
