import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runCycle, type CycleOpts } from '../src/core/cycle.ts';
import { runExtractAtomsDrainForSource } from '../src/core/cycle/extract-atoms-drain.ts';
import { LockUnavailableError } from '../src/core/db-lock.ts';
import { makeExtractAtomsDrainHandler } from '../src/core/minions/handlers/extract-atoms-drain.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); resetGateway(); });
afterEach(() => { __setChatTransportForTests(null); });

async function seed(sourceId: string) {
  await engine.putPage('notes/decision', {
    type: 'note', title: 'Decision', compiled_truth: 'Review every decision at the next meeting. '.repeat(20),
  }, { sourceId });
}
beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig('models.dream.extract_atoms', 'anthropic:claude-haiku-4-5');
  await seed('default');
});

const drain = (sourceId?: string) => runExtractAtomsDrainForSource(engine, { sourceId, windowSeconds: 120, maxBatches: 3 });
const cycle = (sourceId?: string, onPhaseStart?: CycleOpts['onPhaseStart']) =>
  runCycle(engine, { brainDir: null, sourceId, phases: ['extract_atoms', 'resolve_symbol_edges'], onPhaseStart });
function drainJob() {
  const { signal } = new AbortController();
  return makeExtractAtomsDrainHandler(engine)({
    id: 1, name: 'extract-atoms-drain', data: { sourceId: 'default', window: 120 }, attempts_made: 0, idempotency_key: null,
    signal, shutdownSignal: signal, deadlineAtMs: null, updateProgress: async () => {}, updateTokens: async () => {},
    log: async () => {}, isActive: async () => true, readInbox: async () => [],
  });
}

// Keep the first model answer pending until the competing runner returns.
async function overlap<A, B>(first: () => Promise<A>, second: () => Promise<B>) {
  let calls = 0;
  let contender: unknown;
  __setChatTransportForTests(async opts => {
    if (++calls === 1) contender = await second().catch((error: unknown) => error);
    const text = JSON.stringify([{ title: 'Review decisions', atom_type: 'insight', body: 'Review decisions at the next meeting.' }]);
    return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model: opts.model!, providerId: 'anthropic',
      usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 } };
  });
  const result = await withEnv({ GBRAIN_HOME: emptyHome(), GBRAIN_SCHEMA_PACK: 'gbrain-creator', ANTHROPIC_API_KEY: 'test-key' }, first);
  return { result, contender, calls };
}

test('the default drain excludes a drain without a source', async () => {
  const { contender, calls } = await overlap(drainJob, () => drain());
  expect(calls).toBe(1);
  expect(contender).toBeInstanceOf(LockUnavailableError);
  expect(contender).toMatchObject({ lockId: 'gbrain-cycle:default' });
});

test('a busy default source skips only the atom phase of an unscoped cycle', async () => {
  const { contender, calls } = await overlap(drainJob, () => cycle());
  expect(calls).toBe(1);
  expect(contender).toMatchObject({ phases: [
    { phase: 'extract_atoms', status: 'skipped', details: { reason: 'cycle_already_running', lock_id: 'gbrain-cycle:default' } },
    { phase: 'resolve_symbol_edges', status: 'ok' },
  ] });
});

test.each([undefined, 'default'])('the default drain job defers during extraction (cycle source %s)', async sourceId => {
  let nextPhaseLocks: string[] | undefined;
  const { contender, calls, result } = await overlap(() => cycle(sourceId, async phase => {
    if (phase === 'resolve_symbol_edges') nextPhaseLocks = (await engine.readCycleLocks({ by: 'all' })).map(row => row.id);
  }), drainJob);
  expect(calls).toBe(1);
  expect(contender).toMatchObject({ status: 'skipped', deferred: true, reason: 'cycle_already_running' });
  expect(result.phases[0]).toMatchObject({ phase: 'extract_atoms', status: 'ok' });
  if (sourceId === undefined) expect(nextPhaseLocks).toEqual(['gbrain-cycle']);
  expect(await engine.readCycleLocks({ by: 'all' })).toEqual([]);
});

test('different sources can extract the same slug concurrently', async () => {
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('second', 'second')");
  await seed('second');
  const { result, contender, calls } = await overlap(() => drain(), () => drain('second'));
  expect(result).toMatchObject({ stopped: 'drained', extracted: 1 });
  expect(contender).toMatchObject({ stopped: 'drained', extracted: 1 });
  expect(calls).toBe(2);
});
