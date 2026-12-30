/**
 * context_pack prepends the always-loaded core block to `text` (core memory, opt-in), and its docs say core tokens
 * count inside `budget_tokens` and that `text` fits the budget.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: with `budget_tokens`, `budget_used` (the tokens of `text`) never exceeds it, core included. A core block
 *     that does not fit keeps its pages that do, in priority order, and says how many were left out; when no page
 *     fits, `text` says the core was left out. The `core` field keeps the whole block, and without a budget nothing
 *     changes.
 *  2. Regression: the core block went into `text` whole and was only subtracted from what the cards could use: with a
 *     3,100-character core (under its 4,000-character limit) and budget_tokens 100, 300 or 600, budget_used was 854.
 *     The session-start hook already fits core into its cap (session-start-output.ts). Fails on master.
 *  3. Existing coverage: context-pack tests run with core off; core-memory tests check the core field, not budgets.
 *  4. Seam: the `context_pack` operation handler on a PGLite brain with core memory on.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { estimateTokens } from '../src/core/search/token-budget.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';

let engine: PGLiteEngine;
const noop = { info() {}, warn() {}, error() {} };
const ctx = () => ({ engine, config: { engine: 'pglite' }, logger: noop, dryRun: false, remote: false, sourceId: 'default',
  takesHoldersAllowList: ['world'] }) as unknown as OperationContext;
const pack = async (p: Record<string, unknown>) => { __resetHotMemoryCacheForTests(); return await operationsByName.context_pack!.handler(ctx(), p) as any; };

const sentence = (tag: string) => `${tag}: the user prefers written updates, short meetings and budget reviews on Fridays.`;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('memory.core.enabled', 'true');
  await engine.putPage('notes/core-first', { type: 'note', title: 'Working preferences', compiled_truth: Array(14).fill(sentence('FIRST-CORE')).join(' '),
    frontmatter: { always_load: true, core_priority: 10 } });
  await engine.putPage('notes/core-second', { type: 'note', title: 'Standing rules', compiled_truth: Array(14).fill(sentence('SECOND-CORE')).join(' '),
    frontmatter: { always_load: true, core_priority: 20 } });
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example leads the Halvorsen account.' });
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

describe('context_pack budget_tokens bounds the core block too', () => {
  test('without a budget the whole core leads text, as before', async () => {
    const res = await pack({ entities: 'Alice Example' });
    expect(res.text).toContain('FIRST-CORE');
    expect(res.text).toContain('SECOND-CORE');
    expect(res.core.pages.map((p: any) => p.slug)).toEqual(['notes/core-first', 'notes/core-second']);
  });

  for (const budget of [40, 100, 300, 600, 900, 2000]) {
    test(`budget_tokens ${budget}: text fits, and the core field keeps the whole block`, async () => {
      const res = await pack({ entities: 'Alice Example', budget_tokens: budget });
      expect(res.budget_used).toBe(estimateTokens(res.text));
      expect(res.budget_used).toBeLessThanOrEqual(budget);
      expect(res.core.text).toContain('SECOND-CORE');
    });
  }

  test('a budget that holds the first core page keeps it and names the page left out', async () => {
    const full = await pack({ entities: 'Alice Example' });
    // Not enough for the whole core (it is about twice the second page), enough for the first page and the note.
    const first = estimateTokens(full.core.text) - 150;
    const res = await pack({ entities: 'Alice Example', budget_tokens: first });
    expect(res.text).toContain('FIRST-CORE');
    expect(res.text).not.toContain('SECOND-CORE');
    expect(res.text).toContain('[core trimmed to budget_tokens: 1 page(s) left out');
  });

  test('a budget too small for any core page says the core was left out', async () => {
    const res = await pack({ entities: 'Alice Example', budget_tokens: 100 });
    expect(res.text).not.toContain('FIRST-CORE');
    expect(res.text).toContain('[core omitted: over budget_tokens');
  });

  test('a brief asked for with counterparty is bounded too, and the core gives way to it', async () => {
    await engine.addTimelineEntry('people/alice-example', { date: new Date().toISOString().slice(0, 10), source: 'test', summary: 'Pricing review moved to Tuesday' } as never, { sourceId: 'default' });
    const alone = await pack({ counterparty: 'Alice Example' });
    expect(alone.brief.items).toHaveLength(1);
    const brief = estimateTokens(alone.text) - estimateTokens(alone.core.text);
    const over: Array<[budget: number, used: number]> = [];
    for (let budget = 10; budget <= 1_000; budget += 15) {
      const res = await pack({ counterparty: 'Alice Example', budget_tokens: budget });
      if (res.budget_used > budget) over.push([budget, res.budget_used]);
      expect(res.brief.items).toHaveLength(1); // the structured field is never cut
      if (budget >= brief + 100) expect(res.text).toContain('Pricing review moved to Tuesday');
    }
    expect(over).toEqual([]);
  });
});
