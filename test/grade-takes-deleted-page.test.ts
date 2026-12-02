/**
 * grade_takes skips takes on soft-deleted pages (src/core/cycle/grade-takes.ts listGradeWindow).
 * Fails when: a deleted page's take is still sent to the judge although takes_list hides it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine, Take } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { runPhaseGradeTakes, type EvidenceRetrieverFn, type JudgeFn } from '../src/core/cycle/grade-takes.ts';

describe('grade_takes deleted page', () => {
  let engine: BrainEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
  afterAll(async () => { await engine.disconnect(); });

  test('a take on a deleted page is not judged', async () => {
    for (const slug of ['notes/live-page', 'notes/deleted-page']) {
      const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'Seed.', timeline: '' });
      await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: `claim on ${slug}`, kind: 'bet' as const, holder: 'alice-example', weight: 0.6, since_date: '2020-01-01' }]);
    }
    await engine.softDeletePage('notes/deleted-page');
    const judged: string[] = [];
    const judge: JudgeFn = async ({ take }: { take: Take }) => { judged.push(take.claim); return { verdict: 'unresolvable', confidence: 0.5, reasoning: 'stub' }; };
    const evidenceRetriever: EvidenceRetrieverFn = async (take: Take) => `evidence for ${take.claim}`;
    const ctx: OperationContext = { engine, config: {} as never, logger: { info() {}, warn() {}, error() {} } as never, dryRun: false, remote: false, sourceId: 'default' };
    await runPhaseGradeTakes(ctx, { judge, evidenceRetriever, takeLimit: 10, minAgeMonths: 6, model: 'anthropic:claude-sonnet-4-6' });
    expect(judged).toEqual(['claim on notes/live-page']);
  });
});
