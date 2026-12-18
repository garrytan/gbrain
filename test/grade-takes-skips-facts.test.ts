/**
 * The grade_takes work window and `fact` takes (src/core/cycle/grade-takes.ts, `listGradeWindow`).
 *
 * Protects: the judge grades only the kinds the scorecard, the calibration curve and the forecast journal read
 * (`bet`, `take`, `hunch`). A `fact` take, which unmanaged `consolidate` writes and a fence may hold, gets no judge
 * call, no cached verdict and no auto-resolution, and does not hold a place in the run's take limit.
 * Fails when: the window lists every unresolved active take oldest-first, so older facts are judged first, take the
 * run's places ahead of a bet, and are resolved by `gbrain:grade_takes`.
 * Seams: the phase's injected judge and evidence retriever.
 * Runs on PGLite, and on Postgres with a safe DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine, Take } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { runPhaseGradeTakes, type EvidenceRetrieverFn, type JudgeFn } from '../src/core/cycle/grade-takes.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const FACTS = ['Acme is based in Springfield', 'Acme has forty employees', 'Acme sells through resellers'];
const BET = 'Acme will list its shares by 2025';

for (const kind of testBackends()) {
  describe(`grade_takes leaves fact takes out of its window (${kind})`, () => {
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
      const page = await engine.putPage(`companies/grade-facts-${++n}`, { type: 'company', title: 'Acme', compiled_truth: 'Seed page.', timeline: '' });
      pageId = page.id;
    });

    const ctx = (): OperationContext => ({ engine, config: {} as never, logger: { info() {}, warn() {}, error() {} } as never, dryRun: false, remote: false, sourceId: 'default' });
    const evidenceRetriever: EvidenceRetrieverFn = async (take: Take) => `evidence for ${take.claim}`;
    const grade = async () => {
      const judged: string[] = [];
      const judge: JudgeFn = async ({ take }: { take: Take }) => { judged.push(take.claim); return { verdict: 'correct', confidence: 0.99, reasoning: 'stub' }; };
      await runPhaseGradeTakes(ctx(), { judge, evidenceRetriever, takeLimit: 2, minAgeMonths: 6, autoResolve: true, autoResolveThreshold: 0.95, model: 'anthropic:claude-sonnet-4-6' });
      return judged;
    };
    const facts = (count: number) => FACTS.slice(0, count).map((claim, i) => ({
      page_id: pageId, row_num: i + 1, claim, kind: 'fact' as const, holder: 'self', weight: 0.9, since_date: `2024-01-0${i + 1}` }));
    const resolved = async () => (await engine.executeRaw<{ kind: string; resolved_by: string | null }>(
      'SELECT kind, resolved_by FROM takes WHERE page_id = $1 ORDER BY row_num', [pageId])).map(r => `${r.kind}:${r.resolved_by ?? '-'}`);
    const cached = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM take_grade_cache'))[0]!.n);

    test('older fact takes do not take the run\'s places ahead of a bet', async () => {
      await engine.addTakesBatch([...facts(3),
        { page_id: pageId, row_num: 4, claim: BET, kind: 'bet', holder: 'world', weight: 0.6, since_date: '2024-02-01' }]);
      expect(await grade()).toEqual([BET]);
      expect(await resolved()).toEqual(['fact:-', 'fact:-', 'fact:-', 'bet:gbrain:grade_takes']);
      expect(await cached()).toBe(1);
    });

    test('a page holding only fact takes costs no judge call', async () => {
      await engine.addTakesBatch(facts(2));
      expect(await grade()).toEqual([]);
      expect(await resolved()).toEqual(['fact:-', 'fact:-']);
      expect(await cached()).toBe(0);
    });
  });
}
