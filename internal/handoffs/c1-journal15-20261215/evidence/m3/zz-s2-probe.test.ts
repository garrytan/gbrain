import { test } from 'bun:test';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import { operations } from '../../src/core/operations.ts';
import { parityArms } from './harness.ts';
import { pageActivationVerdicts } from '../../src/core/eligibility/activation.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { arms, resetArm } = parityArms(testBackends());
async function callOp(engine: BrainEngine, params: Record<string, unknown>) {
  const op = operations.find(o => o.name === 'delta')!;
  const ctx = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } };
  return op.handler(ctx as never, params) as Promise<Record<string, unknown>>;
}
test('S2 probe: delta dropped_count per arm', async () => {
  for (const arm of arms()) {
    await resetArm(arm); const engine = arm.engine;
    for (let i = 1; i <= 4; i++) await engine.putPage(`notes/page-${i}`, { type: 'note', title: `Page ${i} about the weekly planning meeting`, compiled_truth: `Body ${i}`, timeline: '', frontmatter: {} });
    for (let i = 1; i <= 6; i++) await engine.insertFact({ fact: `Alice-example fact number ${i} about green tea and morning walks`, entity_slug: 'people/alice-example', visibility: 'world', source: 'cli:import', embedding: null } as NewFact, { source_id: 'default' });
    try { await pageActivationVerdicts(engine, [{ source_id: 'default', slug: 'notes/page-1' }], { floor: undefined } as never); console.log(`S2V ${arm.backend} ok`); } catch (e) { console.log(`S2V ${arm.backend} ${(e as Error).message}\n${(e as Error).stack?.split('\n').filter(l => l.includes('/src/')).slice(0, 6).join('\n')}`); }
    for (const budget of [40, 80, 120, 200, 300, 400, 600]) {
      const b = await callOp(engine, { since: '2000-01-01T00:00:00Z', budget_tokens: budget });
      const pages = (b.pages as unknown[] | undefined)?.length; const facts = (b.facts as unknown[] | undefined)?.length;
      if (budget === 600) console.log(`S2ROW ${arm.backend} page=${JSON.stringify((b.pages as unknown[])[0])} fact=${JSON.stringify((b.facts as unknown[])[0])}`);
      console.log(`S2 ${arm.backend} budget=${budget} dropped_count=${b.dropped_count} budget_used=${b.budget_used} pages=${pages} facts=${facts} has_more=${b.has_more} degraded=${b.degraded_reason ?? null} threads=${(b.threads as unknown[] | undefined)?.length}`);
    }
  }
}, 120_000);
