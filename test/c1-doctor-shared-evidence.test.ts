import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openRustBrain, removeBrainDir } from './engine-parity/rust-arm.ts';
import { observeDoctorCapabilities, doctorCapabilityWarning } from '../src/commands/doctor/capability-evidence.ts';
import { buildMemoryWritebackCheck } from '../src/commands/doctor/checks/memory-writeback.ts';
import { checkUnattendedMaintenance } from '../src/commands/doctor/checks/unattended-maintenance.ts';
import { resolveWritebackConfig } from '../src/core/facts/writeback-config.ts';
import { withEnv } from './helpers/with-env.ts';

const capabilityRefusal = () => Object.assign(new Error('raw SQL unavailable'), {
  code: 'engine_capability_missing',
});
const ordinaryError = () => Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });

function intercept(engine: BrainEngine, key: string, make: () => Error): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== 'getConfig' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return (name: string) => name === key ? Promise.reject(make()) : value.call(target, name);
    },
  });
}

function lateRefusal(engine: BrainEngine): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'getConfig') throw capabilityRefusal();
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function cacheControlEngine(): BrainEngine {
  let reads = 0;
  return {
    getConfig: () => ++reads <= 3 ? Promise.resolve('salient') : Promise.reject(ordinaryError()),
  } as unknown as BrainEngine;
}

function swallowedRefusalThenOrdinaryOuterError(engine: BrainEngine): BrainEngine {
  let calls = 0;
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== 'getConfig' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return (key: string) => {
        calls++;
        if (calls === 1) return Promise.reject(capabilityRefusal());
        if (calls === 4) throw ordinaryError();
        return value.call(target, key);
      };
    },
  });
}

const backend = process.env.C1_DOCTOR_BACKEND ?? (process.env.DATABASE_URL ? 'postgres' : 'pglite');
let engine: BrainEngine;
let close: () => Promise<void>;
let rustDir: string | undefined;
let home: string;

beforeAll(async () => {
  if (backend === 'postgres') {
    const fixture = await isolatedPersistencePostgres(process.env.C1_DOCTOR_DATABASE_URL ?? process.env.DATABASE_URL!);
    engine = fixture.engine;
    close = fixture.close;
  } else if (backend === 'rust') {
    const fixture = await openRustBrain();
    engine = fixture.engine;
    rustDir = fixture.dir;
    close = async () => { await engine.disconnect(); removeBrainDir(fixture.dir); };
  } else {
    const fixture = new PGLiteEngine();
    await fixture.connect({});
    await fixture.initSchema();
    engine = fixture;
    close = () => engine.disconnect();
  }
}, 120_000);
afterAll(async () => { await close(); if (rustDir) removeBrainDir(rustDir); if (home) rmSync(home, { recursive: true, force: true }); });
beforeEach(async () => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = mkdtempSync('/var/tmp/gb-c1-doctor-evidence-');
  for (const key of ['memory.auto_writeback', 'brain.audience', 'maintenance.auto']) await engine.unsetConfig(key);
});

describe('doctor capability evidence', () => {
  test('observes only typed sync and async refusals while preserving values, errors, and stable methods', async () => {
    const typed = capabilityRefusal();
    const ordinary = ordinaryError();
    let rejected: Promise<never> | undefined;
    const target = {
      value: 7,
      sync() { return this.value; },
      rejected() { return rejected = Promise.reject(typed); },
      ordinary() { throw ordinary; },
    };
    const observed = observeDoctorCapabilities(target);
    expect(observed.engine.sync).toBe(observed.engine.sync);
    expect(observed.engine.sync()).toBe(7);
    expect(observed.refused()).toBe(false);
    expect(() => observed.engine.ordinary()).toThrow(ordinary);
    expect(observed.refused()).toBe(false);
    const promise = observed.engine.rejected();
    if (!rejected) throw new Error('Expected the original rejected promise');
    expect(promise).toBe(rejected);
    await expect(promise).rejects.toBe(typed);
    expect(observed.refused()).toBe(true);
  });

  test('builds the fixed unknown warning only for a capability refusal', () => {
    expect(doctorCapabilityWarning('example')).toMatchObject({
      name: 'example', status: 'warn',
      message: 'example could not be checked (engine_capability_missing); the result is unknown, not zero.',
      details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown', docs: 'rust/README.md#named-limits' },
      fix_unavailable_reason: 'check_errored',
    });
    expect(doctorCapabilityWarning('example', ordinaryError())).toBeNull();
  });

  test('memory_writeback refusal stays unknown while ordinary fallback preserves its old off result', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await engine.setConfig('memory.auto_writeback', 'off');
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ memory: { auto_writeback: 'off' } }));
      const refused = await buildMemoryWritebackCheck(intercept(engine, 'brain.audience', capabilityRefusal));
      expect(refused).toMatchObject({ status: 'warn', details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown', evidence_reason: 'engine_capability_missing' } });
      expect(refused.message).toContain('memory_writeback could not be checked (engine_capability_missing); the result is unknown, not zero.');
      const late = await buildMemoryWritebackCheck(lateRefusal(engine));
      expect(late).toMatchObject({ status: 'warn', details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' } });
      expect(late.message).not.toContain('raw SQL unavailable');
      const fallback = await buildMemoryWritebackCheck(intercept(engine, 'brain.audience', ordinaryError));
      expect(fallback.status).toBe('ok');
      expect(fallback.message).toContain('off (explicit)');
    });
  });

  test('an earlier capability refusal cannot classify a later ordinary error as a refusal', () => {
    const evidence = observeDoctorCapabilities({});
    evidence.observe(capabilityRefusal());
    expect(evidence.refused()).toBe(true);
    expect(doctorCapabilityWarning('memory_writeback', ordinaryError())).toBeNull();
  });

  test('memory_writeback reports its actual later ordinary outer error after a swallowed refusal', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const result = await buildMemoryWritebackCheck(swallowedRefusalThenOrdinaryOuterError(engine));
      expect(result).toMatchObject({ status: 'warn', details: {} });
      expect(result.message).toContain('memory_writeback check failed: connection reset');
      expect(result.message).not.toContain('engine_capability_missing');
    });
  });

  test('writeback config keeps its original-engine last-known-good bundle through an ordinary read failure', async () => {
    const flappy = cacheControlEngine();
    expect((await resolveWritebackConfig(flappy)).mode).toBe('salient');
    expect(await resolveWritebackConfig(flappy)).toMatchObject({ mode: 'salient' });
  });

  test('memory_writeback uses the original-engine LKG after a doctor-path config failure', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const flappy = cacheControlEngine();
      expect((await resolveWritebackConfig(flappy)).mode).toBe('salient');
      const result = await buildMemoryWritebackCheck(flappy);
      expect(result.message).toContain('ambient writeback salient');
      expect(result.message).not.toContain('could not be checked (engine_capability_missing)');
    });
  });

  test('unattended maintenance refusal is unknown while ordinary config fallback remains its legacy result', async () => {
    const refused = await checkUnattendedMaintenance(intercept(engine, 'maintenance.auto', capabilityRefusal));
    expect(refused).toMatchObject({ status: 'warn', details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown', evidence_reason: 'engine_capability_missing' } });
    expect(refused.message).toContain('unattended_maintenance could not be checked (engine_capability_missing); the result is unknown, not zero.');
    const late = await checkUnattendedMaintenance(lateRefusal(engine));
    expect(late).toMatchObject({ status: 'warn', details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' } });
    expect(late.message).not.toContain('raw SQL unavailable');
    const fallback = await checkUnattendedMaintenance(intercept(engine, 'maintenance.auto', ordinaryError));
    if (backend === 'rust') {
      // The real Rust engine later refuses its raw-SQL upkeep read; the ordinary config failure itself remains ignored.
      expect(fallback).toMatchObject({ status: 'warn', details: { reason: 'engine_capability_missing', health: 'unknown', count: 'unknown' } });
    } else {
      expect(fallback.status).toBe('ok');
      expect(fallback.details).toMatchObject({ state: 'never' });
    }
  });
});
