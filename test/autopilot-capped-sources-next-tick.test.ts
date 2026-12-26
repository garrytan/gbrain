import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutopilotDaemonState } from '../src/commands/autopilot-daemon.ts';
import { dispatchAutopilotTick } from '../src/commands/autopilot-dispatch.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteStateNarrow } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;
let home: string;
let state: AutopilotDaemonState;
let score: number;
let stalePages: number;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'autopilot-cap-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  queue = new MinionQueue(engine);
  const health = await engine.getHealth();
  engine.getHealth = async () => ({ ...health, brain_score: score, stale_pages: stalePages });
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(async () => {
  await resetPgliteStateNarrow(engine, ['sources', 'minion_jobs']);
  await engine.setConfig('schema_pack', 'gbrain-base-v2');
  await engine.setConfig('transcripts.archive.enabled', 'false');
  await engine.setConfig('autopilot.fanout_max_per_tick', '1');
  state = { lastFullCycleAt: 0, freshnessHeads: new Map<string, string>() } as AutopilotDaemonState;
  score = 95;
  stalePages = 0;
});

async function addSource(id: string) {
  const dir = join(home, id);
  mkdirSync(dir, { recursive: true });
  await engine.insertSource({ id, name: id, local_path: dir, config: { syncEnabled: false } });
}

async function tick() {
  const result = await withEnv({ GBRAIN_HOME: home, HOME: home }, () =>
    dispatchAutopilotTick(engine, state, { repoPath: '', baseInterval: 300, jsonMode: true }));
  expect(result.cycleOk).toBe(true);
}

async function finishNextCycle(expectedSource: string) {
  const job = await queue.claim('test-worker', 60_000, 'default', ['autopilot-cycle']);
  expect(job?.data.source_id).toBe(expectedSource);
  await engine.updateSourceConfig(expectedSource, { last_full_cycle_at: new Date().toISOString() });
  await queue.completeJob(job!.id, 'test-worker');
}

test('successive ticks drain the cap and resume the hourly gate after the last source', async () => {
  const sources = ['source-a', 'source-b', 'source-c'];
  for (const id of sources) await addSource(id);
  for (const id of sources) {
    await tick();
    await finishNextCycle(id);
    expect(await queue.getJobs({ name: 'autopilot-cycle', status: 'waiting' })).toHaveLength(0);
  }
  await addSource('source-d');
  await tick();
  expect(await queue.getJobs({ name: 'autopilot-cycle' })).toHaveLength(sources.length);
});

test('a source still in flight with another over the cap leaves room for targeted repairs', async () => {
  stalePages = 3;
  await addSource('source-a');
  await addSource('source-b');
  await tick();
  await tick();
  expect(await queue.getJobs({ name: 'extract' })).toHaveLength(1);
  expect(await queue.getJobs({ name: 'autopilot-cycle' })).toHaveLength(1);
  await finishNextCycle('source-a');
  await tick();
  await finishNextCycle('source-b');
});

test('a single due source gets its cycle and then a targeted repair', async () => {
  stalePages = 3;
  await addSource('source-a');
  await tick();
  expect(await queue.getJobs({ name: 'extract' })).toHaveLength(0);
  await finishNextCycle('source-a');
  await tick();
  expect(await queue.getJobs({ name: 'extract' })).toHaveLength(1);
  expect(await queue.getJobs({ name: 'autopilot-cycle' })).toHaveLength(1);
});

test('a cap hit during a low-score tick is retried after the score recovers', async () => {
  state.lastFullCycleAt = Date.now();
  score = 69;
  stalePages = 3;
  await addSource('source-a');
  await addSource('source-b');
  await tick();
  expect(await queue.getJobs({ name: 'extract' })).toHaveLength(0);
  await finishNextCycle('source-a');
  score = 95;
  await tick();
  await finishNextCycle('source-b');
});
