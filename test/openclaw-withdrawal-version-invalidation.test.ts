/**
 * Verifies on real PGLite that committed recordFactWithdrawal and
 * submitPurgeFactMutation bump the in-process withdrawalVersion counter
 * (while no-op / dry-run calls do not), invalidating same-turn TurnMemory
 * and TurnTailCoordinator entries immediately.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { submitPurgeFactMutation } from '../src/core/facts/purge.ts';
import { currentWithdrawalVersion } from '../src/core/context/withdrawal-version.ts';
import { TurnMemory, TurnTailCoordinator } from '../src/core/context/turn-tail.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

async function seedFact(eng: BrainEngine, claim: string): Promise<number> {
  const [row] = await eng.executeRaw<{ id: number }>(
    `INSERT INTO facts (source_id, fact, kind, confidence, visibility, notability, entity_slug, trust_tier, source)
     VALUES ('default', $1, 'fact', 0.95, 'world', 'high', 'people/alice-example', 'user_confirmed', 'test')
     RETURNING id`,
    [claim],
  );
  return Number(row!.id);
}

describe('Real PGLite withdrawal & purge invalidation of same-turn TurnMemory', () => {
  test('recordFactWithdrawal bumps withdrawalVersion only when withdrawn=true and invalidates staged tails', async () => {
    const factId = await seedFact(engine, 'Alice Example prefers morning meetings');
    const v0 = currentWithdrawalVersion();

    const coord = new TurnTailCoordinator({ initialMode: 'model_request', hasPromptBuildHook: false });
    coord.stageTurnTail({
      sessionId: 's-wd',
      sessionKey: 'agent:main:main',
      turnId: 'run-wd',
      preTurnMessageCount: 0,
      dynamicTail: '## Brain pages mentioned this turn\n- Alice Example',
      estimatedTailTokens: 20,
      withdrawalVersion: v0,
      expectedMode: 'model_request',
    });
    const mem = new TurnMemory<string>();
    const part = {
      brainId: 'b1',
      sourceIncarnation: 'inc-1',
      readerScope: 'owner:main:main',
      surface: 'openclaw-model-request',
      sessionId: 's-wd',
      withdrawalVersion: v0,
    };
    let builds = 0;
    await mem.getOrBuild({
      turnId: 'run-wd',
      partition: part,
      build: async () => ({ value: `v-${++builds}`, cacheable: true }),
    });

    const first = await recordFactWithdrawal(engine, factId, 'default', false);
    expect(first.withdrawn).toBe(true);
    const v1 = currentWithdrawalVersion();
    expect(v1).toBe(v0 + 1);

    // Staged tail for the old withdrawalVersion is immediately invalidated
    expect(coord.resolveForModelRequest({ sessionId: 's-wd', sessionKey: 'agent:main:main', turnId: 'run-wd' })).toBeNull();
    // TurnMemory misses under the bumped withdrawalVersion even on the same turnId
    const rebuilt = await mem.getOrBuild({
      turnId: 'run-wd',
      partition: { ...part, withdrawalVersion: v1 },
      build: async () => ({ value: `v-${++builds}`, cacheable: true }),
    });
    expect(rebuilt).toBe('v-2');

    // Repeating withdrawal on an already-withdrawn fact (withdrawn: false) does NOT bump
    const second = await recordFactWithdrawal(engine, factId, 'default', false);
    expect(second.withdrawn).toBe(false);
    expect(currentWithdrawalVersion()).toBe(v1);
  });

  test('submitPurgeFactMutation bumps withdrawalVersion on committed purge and NOT on dry_run', async () => {
    const factId = await seedFact(engine, 'Alice Example temporary travel note');
    const ctx: OperationContext = {
      engine,
      config: { engine: 'pglite' },
      remote: false,
      dryRun: false,
      sourceId: 'default',
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const v0 = currentWithdrawalVersion();

    const dry = await submitPurgeFactMutation(ctx, { id: factId, dry_run: true });
    expect(currentWithdrawalVersion()).toBe(v0);

    const purged = await submitPurgeFactMutation(ctx, {
      id: factId,
      confirm: dry.confirm_token,
      expected_revision: dry.expected_revision,
      request_id: dry.request_id,
    });
    expect(purged.state).toBe('committed');
    expect(currentWithdrawalVersion()).toBe(v0 + 1);
  });
});
