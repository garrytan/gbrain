/**
 * context_pack's `since` "filters open-thread events to those after the cursor" (MEMORY_VERBS_v1). The handler applies
 * it to the top-level `open_threads`, to `text` and to the budget a card's threads cost.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: with `since`, each card's own `open_threads` holds only the events after the cursor, the same events
 *     the top-level `open_threads` and `text` hold; without `since` a card keeps every thread.
 *  2. Regression: the cards returned their assembler threads unfiltered, so a pack asked for what happened in the last
 *     five days still listed events of 7 and 16 days ago under the card, next to a top-level list with the newest
 *     event alone. Fails on master.
 *  3. Existing coverage: no context_pack test passes `since` and reads `cards[].open_threads`.
 *  4. Seam: the `context_pack` operation handler on a PGLite brain.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';

let engine: PGLiteEngine;
let OLD = '', MID = '', NEW = '', SINCE = '';
const noop = { info() {}, warn() {}, error() {} };
const ctx = () => ({ engine, config: { engine: 'pglite' }, logger: noop, dryRun: false, remote: false, sourceId: 'default',
  takesHoldersAllowList: ['world'] }) as unknown as OperationContext;
const pack = async (p: Record<string, unknown>) => { __resetHotMemoryCacheForTests(); return await operationsByName.context_pack!.handler(ctx(), p) as any; };
const days = (threads: Array<{ date: string | null }>) => threads.map((t) => String(t.date).slice(0, 10));

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const imported = await importFromContent(engine, 'people/alice-example', [
    '---', 'title: Alice Example', 'type: person', '---', '', 'Alice Example works with the Acme Example team.', '',
  ].join('\n'), { noEmbed: true, sourceId: 'default' });
  expect(imported.status).toBe('imported');
  // Recent dated events: the card's open threads (relative to now, so the test does not age).
  const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  OLD = day(16); MID = day(7); NEW = day(2); SINCE = `${day(5)}T00:00:00Z`;
  for (const [date, summary] of [[OLD, 'Alice Example met the Acme Example team about the renewal.'], [MID, 'Alice Example agreed to send the revised budget.'],
    [NEW, 'Alice Example reviewed the vendor contract with legal.']]) {
    expect(await engine.addTimelineEntry('people/alice-example', { date, summary, source: 'notes' })).toBe(true);
  }
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

describe('context_pack since applies to the cards\' own threads', () => {
  test('without since a card keeps every thread', async () => {
    const res = await pack({ entities: 'Alice Example' });
    expect(days(res.cards[0].open_threads).sort()).toEqual([OLD, MID, NEW]);
  });

  for (const budget of [undefined, 2000]) {
    test(`since five days ago${budget ? ` with budget_tokens ${budget}` : ''}: the card holds the newest event only, like open_threads and text`, async () => {
      const res = await pack({ entities: 'Alice Example', since: SINCE, ...(budget ? { budget_tokens: budget } : {}) });
      expect(days(res.open_threads)).toEqual([NEW]);
      expect(days(res.cards[0].open_threads)).toEqual([NEW]);
      expect(res.text).not.toContain('agreed to send the revised budget');
    });
  }
});
