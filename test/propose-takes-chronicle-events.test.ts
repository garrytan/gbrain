import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { runPhaseProposeTakes } from '../src/core/cycle/propose-takes.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

test('Chronicle events leave room for authored pages in the proposal window', async () => {
  const put = (slug: string, type: string, frontmatter = {}) => engine.putPage(slug, {
    title: slug, type, frontmatter, compiled_truth: 'The team will publish the report.',
  }, { sourceId: 'default' });

  await put('meetings/review', 'meeting');
  await put('life/events/handwritten', 'event');
  await put('life/events/imported', 'event', { captured_via: 'import' });
  await put('notes/summary', 'note', { captured_via: 'life-chronicle:auto' });
  await put('life/events/extracted', 'event', { captured_via: 'life-chronicle:auto' });
  await put('life/events/scheduled', 'event', { captured_via: 'life-chronicle:invite' });

  const calls: string[] = [];
  const result = await runPhaseProposeTakes({
    engine, config: { engine: 'pglite' }, sourceId: 'default', remote: false, dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
  }, {
    pageLimit: 4,
    extractor: async ({ pagePath, pageBody }) => {
      calls.push(pagePath);
      return [{ claim_text: pageBody, kind: 'bet', holder: 'brain', weight: 0.7 }];
    },
  });

  expect(calls.sort()).toEqual(['life/events/handwritten', 'life/events/imported', 'meetings/review', 'notes/summary']);
  expect(result.details?.proposals_inserted).toBe(4);
});
