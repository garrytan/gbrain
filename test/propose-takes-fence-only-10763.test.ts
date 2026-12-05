/**
 * #10763: propose_takes does not re-read a page whose prose is unchanged when
 * only its takes fence changed (accepting a proposal writes a fence row).
 *
 * Fails when: the idempotency key hashes the fence along with the prose.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { runPhaseProposeTakes, type ProposeTakesExtractor } from '../src/core/cycle/propose-takes.ts';
import type { OperationContext } from '../src/core/operations.ts';

const SLUG = 'wiki/essays/fence-only';
const PROSE = 'Project Atlas uses a weekly release cadence.';
const FENCE = (rows: string) => `\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n${rows}<!--- gbrain:takes:end -->\n`;
let engine: PGLiteEngine;

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

const ctx = (): OperationContext => ({ engine, config: {} as never, logger: { info() {}, warn() {}, error() {} } as never, dryRun: false, remote: false, sourceId: 'default' });
const put = (body: string) => engine.putPage(SLUG, { title: 'fence only', type: 'analysis' as never, compiled_truth: body, frontmatter: {}, timeline: '' });

test('#10763: a fence-only change does not trigger a new extraction', async () => {
  let calls = 0;
  const extractor: ProposeTakesExtractor = async () => { calls++; return [{ claim_text: 'Atlas ships weekly.', kind: 'take', holder: 'brain', weight: 0.6 }]; };

  await put(PROSE);
  await runPhaseProposeTakes(ctx(), { extractor });
  expect(calls).toBe(1);

  await put(PROSE + FENCE('| 1 | Atlas ships weekly. | take | brain | 0.6 | 2026-01 | test |\n'));
  const second = await runPhaseProposeTakes(ctx(), { extractor });
  expect((second.details as Record<string, unknown>).cache_hits).toBe(1);
  expect(calls).toBe(1);

  await put(PROSE + '\n\nA new paragraph.' + FENCE('| 1 | Atlas ships weekly. | take | brain | 0.6 | 2026-01 | test |\n'));
  await runPhaseProposeTakes(ctx(), { extractor });
  expect(calls).toBe(2);
});
