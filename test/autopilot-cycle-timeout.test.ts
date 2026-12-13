/**
 * The per-source autopilot-cycle deadline can be raised, like the brain-wide one (#4578).
 *
 * Protects: an operator whose source cannot finish its cycle in 30 minutes can give the job more
 * time with `autopilot.cycle_timeout_ms` or GBRAIN_AUTOPILOT_CYCLE_TIMEOUT_MS, without changing
 * the autopilot interval. Regression: the dispatcher stamps the job with the interval-derived value
 * only. Existing coverage asserts the 30-minute floor, not an override. No production seam.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dispatchPerSource } from '../src/commands/autopilot-fanout.ts';
import { resolveAutopilotDispatchTimeoutMs } from '../src/commands/autopilot-timeout.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const ENV = 'GBRAIN_AUTOPILOT_CYCLE_TIMEOUT_MS';
const DEFAULT_MS = resolveAutopilotDispatchTimeoutMs(300, true);
let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig('version', String(LATEST_VERSION));
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(join(tmpdir(), 'gbrain-cycle-timeout-'));
});

/** One dispatch tick as the daemon makes it, returning the deadlines stamped on the cycle jobs. */
async function stamped(withSource: boolean): Promise<number[]> {
  // resetPgliteState keeps the seeded `default` source; give it a checkout, or remove it for the single-source path.
  if (withSource) await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [dir]);
  else await engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'");
  await dispatchPerSource(engine, new MinionQueue(engine), { repoPath: dir, slot: 's', timeoutMs: DEFAULT_MS, fanoutMax: 1, jsonMode: true, emit: () => {}, log: () => {} });
  const rows = await engine.executeRaw<{ timeout_ms: number | string }>("SELECT timeout_ms FROM minion_jobs WHERE name = 'autopilot-cycle' ORDER BY id");
  return rows.map(r => Number(r.timeout_ms));
}

describe('autopilot-cycle deadline override', () => {
  for (const [path, withSource] of [['per-source', true], ['single-source legacy', false]] as const) {
    test(`${path}: autopilot.cycle_timeout_ms sets the job deadline`, async () => {
      await engine.setConfig('autopilot.cycle_timeout_ms', '7200000');
      expect(await stamped(withSource)).toEqual([7_200_000]);
    });
  }

  test('the environment variable wins over the config key', async () => {
    await engine.setConfig('autopilot.cycle_timeout_ms', '7200000');
    await withEnv({ [ENV]: '5400000' }, async () => expect(await stamped(true)).toEqual([5_400_000]));
  });

  test('unset, or below one minute, the autopilot default stays', async () => {
    await engine.setConfig('autopilot.cycle_timeout_ms', '1000');
    await withEnv({ [ENV]: 'soon' }, async () => expect(await stamped(true)).toEqual([DEFAULT_MS]));
  });
});
