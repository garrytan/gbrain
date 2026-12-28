/**
 * #11997: an out-of-order async global-maintenance assessment must not overwrite a newer
 * persisted verdict published while the earlier assessment was in flight.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { LAST_GLOBAL_AT_KEY } from '../src/core/cycle.ts';
import {
  readGlobalMaintenanceVerdict,
  recordGlobalMaintenanceStallStatus,
} from '../src/core/minions/global-maintenance-stall.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const home = mkdtempSync(join(tmpdir(), 'gbrain-11997-'));

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

test('delayed older assessment keeps newer saved verdict; even newer assessment updates it', async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    await engine.setConfig(LAST_GLOBAL_AT_KEY, new Date(Date.now() - 8 * 86_400_000).toISOString());
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, finished_at, submission_authority)
       VALUES ('autopilot-global-maintenance', 'failed', now() - interval '10 minutes', '{}'::jsonb)`,
    );
    const completed = new Date().toISOString();
    let published = false;
    const delayed = new Proxy(engine, {
      get(target, prop) {
        if (prop !== 'executeRaw') return (target as never)[prop as never];
        return async (sql: string, params?: unknown[]) => {
          const rows = await target.executeRaw(sql, params);
          if (!published) {
            published = true;
            await target.setConfig(LAST_GLOBAL_AT_KEY, completed);
            await recordGlobalMaintenanceStallStatus(target);
          }
          return rows;
        };
      },
    });

    const returned = await recordGlobalMaintenanceStallStatus(delayed as unknown as PGLiteEngine);
    const saved = readGlobalMaintenanceVerdict();
    expect({ status: saved?.status, last: saved?.last_global_at, failed: saved?.failed_jobs_since })
      .toEqual({ status: 'ok', last: completed, failed: 0 });
    expect(returned.last_global_at).toBe(completed);

    // Neighboring control: a strictly newer completion DOES overwrite the saved verdict.
    const newer = new Date(Date.parse(completed) + 60_000).toISOString();
    await engine.setConfig(LAST_GLOBAL_AT_KEY, newer);
    await recordGlobalMaintenanceStallStatus(engine);
    expect(readGlobalMaintenanceVerdict()?.last_global_at).toBe(newer);
  });
}, 60_000);
