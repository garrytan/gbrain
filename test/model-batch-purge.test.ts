/**
 * #9820: purging a page removes the text of its batch answers. The shared
 * purge sweep (live purge and the restore-time replay) discards the page's
 * batch items and clears every stored answer body; an applied item keeps its
 * state with no text; another page's answer is untouched.
 *
 * PGLite in-memory ($0).
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { sweepPurgedPage, PURGE_SWEEP_STORES } from '../src/core/persistence/page-purge.ts';
import * as ledger from '../src/core/ai/batch/ledger.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

/** Enqueue every item first (a new request supersedes an older queued one), then set each state. */
async function answers(rows: [pageId: number, state: string, hash: string][]): Promise<void> {
  const ids = [];
  for (const [pageId, , hash] of rows) ids.push(await ledger.enqueueItem(engine, 'extract_atoms', 'default', { kind: 'page', key: String(pageId) }, hash));
  for (const [i, [, state]] of rows.entries()) {
    await engine.executeRaw(`UPDATE model_batch_items SET state=$2, result_body=$3 WHERE id=$1`, [ids[i], state, state === 'applied' ? null : '{"text":"private answer"}']);
  }
}

test('the purge sweep discards the page\'s batch answers and clears their text', async () => {
  expect(PURGE_SWEEP_STORES).toContain('model_batch_items');
  await answers([[7, 'succeeded', 'h1'], [7, 'in_batch', 'h2'], [7, 'applied', 'h3'], [8, 'succeeded', 'h4']]);
  const { removed } = await sweepPurgedPage(engine, { sourceId: 'default', slug: 'notes/seven', pageId: 7, requestId: 'r', factIds: [], takeIds: [], needles: [], reasons: [],
    census: async () => ({}) as never, present: new Set(['model_batch_items']) });
  expect(removed.model_batch_items).toBe(2);
  const rows = await engine.executeRaw<{ origin_key: string; request_hash: string; state: string; result_body: string | null }>(
    `SELECT origin_key, request_hash, state, result_body FROM model_batch_items ORDER BY request_hash`);
  expect(rows).toEqual([
    { origin_key: '7', request_hash: 'h1', state: 'discarded', result_body: null },
    { origin_key: '7', request_hash: 'h2', state: 'discarded', result_body: null },
    { origin_key: '7', request_hash: 'h3', state: 'applied', result_body: null },
    { origin_key: '8', request_hash: 'h4', state: 'succeeded', result_body: '{"text":"private answer"}' },
  ]);
});
