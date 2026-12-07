/**
 * #11181: pending proposals made from an older page body leave the queue when
 * the body changes and propose_takes reads the new one.
 *
 * Fails when: the old body's pending proposals stay 'pending' next to the new ones.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { runPhaseProposeTakes, type ProposeTakesExtractor } from '../src/core/cycle/propose-takes.ts';
import type { OperationContext } from '../src/core/operations.ts';

const SLUG = 'wiki/essays/stale-proposals';
let engine: PGLiteEngine;

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

const ctx = (): OperationContext => ({ engine, config: {} as never, logger: { info() {}, warn() {}, error() {} } as never, dryRun: false, remote: false, sourceId: 'default' });
const put = (body: string) => engine.putPage(SLUG, { title: 'stale', type: 'analysis' as never, compiled_truth: body, frontmatter: {}, timeline: '' });
const byStatus = async (status: string) => (await engine.executeRaw<{ claim_text: string }>(
  'SELECT claim_text FROM take_proposals WHERE page_slug=$1 AND status=$2 ORDER BY claim_text', [SLUG, status])).map(r => r.claim_text);

test('#11181: re-reading a changed body supersedes the old body pending proposals', async () => {
  let claim = 'The old design relies on manual key handling.';
  const extractor: ProposeTakesExtractor = async () => [{ claim_text: claim, kind: 'take', holder: 'brain', weight: 0.6 }];

  await put('The old design relies on manual key handling.');
  await runPhaseProposeTakes(ctx(), { extractor });
  expect(await byStatus('pending')).toEqual([claim]);

  const oldClaim = claim;
  claim = 'The new design removes key handling entirely.';
  await put('The new design removes key handling entirely.');
  await runPhaseProposeTakes(ctx(), { extractor });

  expect(await byStatus('pending')).toEqual([claim]);
  expect(await byStatus('superseded')).toEqual([oldClaim]);
});
