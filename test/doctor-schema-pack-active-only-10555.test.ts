/**
 * #10555: the local doctor registry had no entry for schema_pack_active (only the remote run_doctor report ran it), so
 * `gbrain doctor --only schema_pack_active` returned the "No finding" placeholder instead of running the check.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildChecks } from '../src/commands/doctor.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { tierFields } from '../src/commands/doctor/budget.ts';
import { doctorCheckNames } from '../src/commands/doctor/registry.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let home: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-10555-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => {
  await engine?.disconnect();
  rmSync(home, { recursive: true, force: true });
});

describe('doctor --only schema_pack_active (#10555)', () => {
  test('the local registry emits it', () => {
    expect(doctorCheckNames().has('schema_pack_active')).toBe(true);
  });

  test('selecting it runs the check instead of the no-finding placeholder', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const checks = await buildChecks(engine, ['--only', 'schema_pack_active', '--json']);
      const check = checks.find(c => c.name === 'schema_pack_active');
      expect(check?.message).not.toMatch(/^No finding|^Not run/);
      expect(check).toMatchObject({ status: 'ok' });
      expect(check!.message).toStartWith('Active pack: ');
    });
  }, 60_000);

  test('an explicitly selected check outside the active tier marks the report incomplete', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const checks = await buildChecks(engine, ['--only', 'connection,schema_pack_active', '--tier', 'ops', '--budget-ms', '0', '--json']);
      expect(checks.map(c => [c.name, c.status])).toEqual([['connection', 'ok'], ['schema_pack_active', 'warn']]);
      expect(checks[1]).toMatchObject({
        details: { health: 'unknown', exact: false },
        fix_unavailable_reason: 'check_errored',
      });
      expect(tierFields(checks, { tier: 'ops', startedAt: Date.now(), budgetMs: null })).toMatchObject({
        complete: false,
        unknown_sections: ['schema_pack_active'],
      });
    });
  }, 60_000);

  test('an engine-only pre-gate check requested without an engine reports unknown, not not_applicable', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const checks = await buildChecks(null, ['--only', 'dream_paid_loop', '--json']);
      expect(checks.map(c => [c.name, c.status])).toEqual([['dream_paid_loop', 'warn']]);
      expect(checks[0]).toMatchObject({
        details: { health: 'unknown', exact: false },
        fix_unavailable_reason: 'check_errored',
      });
    });
  }, 60_000);

  test('a skill-scope check selected under --scope=brain reports unknown, not not_applicable', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const checks = await buildChecks(engine, ['--only', 'skill_health', '--scope=brain', '--json']);
      expect(checks.map(c => [c.name, c.status])).toEqual([['skill_health', 'warn']]);
      expect(checks[0]).toMatchObject({
        details: { health: 'unknown', exact: false },
        fix_unavailable_reason: 'check_errored',
      });
      expect(tierFields(checks, { tier: 'standard', startedAt: Date.now(), budgetMs: null })).toMatchObject({
        complete: false,
        unknown_sections: ['skill_health'],
      });
    });
  }, 60_000);

  test('a failing connectors check under --only reports check_errored/unknown, not ok', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const throwingEngine = new Proxy(engine, {
        get(target, key) {
          if (key === 'getConfig') return async () => { throw new Error('simulated config read failure'); };
          const val = Reflect.get(target, key);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }) as unknown as BrainEngine;
      const checks = await buildChecks(throwingEngine, ['--only', 'connectors', '--json']);
      const check = checks.find(c => c.name === 'connectors');
      expect(check?.status).toBe('warn');
      expect(check).toMatchObject({
        details: { health: 'unknown' },
        fix_unavailable_reason: 'check_errored',
      });
      expect(tierFields(checks, { tier: 'standard', startedAt: Date.now(), budgetMs: null })).toMatchObject({
        complete: false,
        unknown_sections: ['connectors'],
      });
    });
  }, 60_000);
});
