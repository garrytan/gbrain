import { afterAll, beforeAll, expect, test } from 'bun:test';
import { runChronicleExtract } from '../src/core/chronicle/extract-events.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { managedBrain } from './helpers/managed-brain.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

const slug = 'meetings/archive-review';
const day = new Date().toISOString().slice(0, 10);
const body = 'The meeting reviewed the retention policy and approved the archive schedule. The next review will take place after the archives have been transferred.';

async function checkReplay(engine: BrainEngine) {
  const decision = 'Approved the archive schedule';
  const review = 'Reviewed the retention policy';
  const revised = 'Discussed the retention policy';
  const judge = (wording: string) => async () => ({ events: [
    { when: day, who: [], what: decision, kind: 'decision' },
    { when: day, who: [], what: wording, kind: 'meeting' },
  ] });
  const timeline = async () => (await engine.getTimelineForDate(day, { sourceId: 'default' }))
    .map(entry => entry.summary).sort();

  // Direct extraction commits the same generation as the cycle, without finishing a cycle ledger row.
  await runChronicleExtract(engine, { slug, judge: judge(review) });
  expect(await timeline()).toEqual([decision, review].sort());
  await runPhaseChronicle(engine, { judge: judge(revised) });
  expect(await timeline()).toEqual([decision, revised].sort());
}

test('the cycle keeps a repeated event when only its generation recorded ownership', async () => {
  await engine.setConfig('chronicle.auto_settle_seconds', '0');
  await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
  await engine.putPage(slug, { type: 'meeting', title: 'Archive review', frontmatter: { date: day }, compiled_truth: body });
  await checkReplay(engine);
});

test('managed publication keeps the same event and retires the superseded wording', () =>
  managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('chronicle.auto_settle_seconds', '0');
    await operationsByName.put_page.handler(ctx, { slug, content: `---\ntype: meeting\ntitle: Archive review\ndate: ${day}\n---\n\n${body}` });
    await checkReplay(engine);
  }), 120_000);
