/**
 * GST-6166 clean-room regressions for #11366 (unreadable folder policy inventory)
 * and #11367 (unreadable brainstorm_health tracking / calibration settings).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { folderAccessEntry } from '../src/commands/doctor/checks/folder-access.ts';
import { checkBrainstormHealth } from '../src/commands/doctor/checks/graph-embedding.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';

describe('#11366 folderAccessEntry fails closed when policy source inventory cannot be read', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  test('empty inventory stays not_applicable; unreadable inventory warns with check_errored on all 4 checks', async () => {
    const clean = (await folderAccessEntry.run({ engine } as unknown as DoctorContext)) as Check[];
    expect(clean.length).toBe(4);
    for (const c of clean) {
      expect(c).toMatchObject({ status: 'ok', readiness_state: 'not_applicable' });
    }

    const failingInventory = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes('FROM access_policy_state')) {
              throw new Error('inventory-read-interrupted');
            }
            return target.executeRaw(sql, params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as BrainEngine;

    const errored = (await folderAccessEntry.run({ engine: failingInventory } as unknown as DoctorContext)) as Check[];
    expect(errored.map(c => c.name).sort()).toEqual([
      'access_policy_invalid',
      'access_policy_pending',
      'access_policy_store_mismatch',
      'access_policy_widening_held',
    ]);
    for (const c of errored) {
      expect(c.status).toBe('warn');
      expect(c.message).toContain('inventory-read-interrupted');
      expect(c.fix_unavailable_reason).toBe('check_errored');
    }
  });
});

describe('#11367 checkBrainstormHealth warns on unreadable tracking or calibration queries', () => {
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

  test('rejected search.track_retrieval read warns and names search.track_retrieval while unset stays ok', async () => {
    const baseline = await checkBrainstormHealth(engine);
    expect(baseline.status).toBe('ok');

    const failTracking = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'getConfig') {
          return async (key: string) => {
            if (key === 'search.track_retrieval') throw new Error('config-read-timeout');
            return target.getConfig(key);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as BrainEngine;

    const result = await checkBrainstormHealth(failTracking);
    expect(result.status).toBe('warn');
    expect(result.message).toContain('search.track_retrieval');
    expect(result.message).toContain('config-read-timeout');
  });

  test('non-missing-table calibration_profiles error warns while 42P01 missing relation stays ok', async () => {
    const failCalibGeneric = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes('FROM calibration_profiles')) {
              throw new Error('calibration-connection-dropped');
            }
            return target.executeRaw(sql, params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as BrainEngine;

    const warnResult = await checkBrainstormHealth(failCalibGeneric);
    expect(warnResult.status).toBe('warn');
    expect(warnResult.message).toContain('calibration_profiles');
    expect(warnResult.message).toContain('calibration-connection-dropped');

    const missingTable = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async (sql: string, params?: unknown[]) => {
            if (sql.includes('FROM calibration_profiles')) {
              throw Object.assign(new Error('relation "calibration_profiles" does not exist'), { code: '42P01' });
            }
            return target.executeRaw(sql, params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as BrainEngine;

    const compatResult = await checkBrainstormHealth(missingTable);
    expect(compatResult.status).toBe('ok');
    expect(compatResult.message).toContain('calibration_profiles table missing');
  });
});
