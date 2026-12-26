import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { dispatchAutopilotTick } from '../src/commands/autopilot-dispatch.ts';
import type { AutopilotDaemonState } from '../src/commands/autopilot-daemon.ts';
import { checkPackUpgradeAvailable } from '../src/core/onboard/checks.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { _resetPackLocatorForTests } from '../src/core/schema-pack/load-active.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let home: string;

beforeAll(async () => {
  home = emptyHome();
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('schema_pack', 'gbrain-base');
  await engine.setConfig('transcripts.archive.enabled', 'false');
  _resetPackCacheForTests();
  _resetPackLocatorForTests();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

test('a pending manual pack upgrade leaves a healthy database-only brain on the hourly cycle', async () => {
  await withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_SCHEMA_PACK: undefined }, async () => {
    const upgrade = await checkPackUpgradeAvailable(engine);
    expect(upgrade.remediations.map(step => step.job)).toEqual(['unify-types']);

    const state = { lastFullCycleAt: Date.now(), freshnessHeads: new Map() } as AutopilotDaemonState;
    const tick = () => dispatchAutopilotTick(engine, state, { repoPath: '', baseInterval: 300, jsonMode: true });
    const jobs = () => engine.executeRaw<{ name: string }>(
      "SELECT name FROM minion_jobs WHERE name IN ('autopilot-cycle', 'unify-types')",
    );
    expect((await tick()).cycleOk).toBe(true);
    expect(await jobs()).toEqual([]);

    state.lastFullCycleAt = 0;
    expect((await tick()).cycleOk).toBe(true);
    expect(await jobs()).toEqual([{ name: 'autopilot-cycle' }]);
  });
});
