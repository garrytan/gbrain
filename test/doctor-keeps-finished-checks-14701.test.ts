/**
 * #14701: a doctor entry that ran out of time reported every one of its checks unknown, also those that had finished,
 * alert checks among them.
 *
 * - A check that finished before its entry's deadline keeps its result; only the rest are unknown.
 * - A check that caught the refusal of its own statement at the deadline is still unknown, never its caught answer.
 * - A last known result never replaces a check this run measured.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildChecks, type Check } from '../src/commands/doctor.ts';
import { LAST_KNOWN_OP } from '../src/commands/doctor/last-known.ts';
import { connectionGateEntry } from '../src/commands/doctor/checks/db-connection.ts';
import { runDoctorRegistry } from '../src/commands/doctor/registry.ts';
import { startDoctorDeadline } from '../src/commands/doctor/budget.ts';
import { connectedEngine, entryChecks, type DoctorContext, type DoctorEntry } from '../src/commands/doctor/context.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const noProgress = new Proxy({}, { get: () => () => undefined }) as DoctorContext['progress'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const byName = (checks: Check[], name: string) => checks.find((c) => c.name === name)!;

/** The engine, with the statement that matches `pattern` delayed. */
const delayed = (engine: BrainEngine, pattern: RegExp, ms: number) => new Proxy(engine, {
  get(target, key) {
    const value = Reflect.get(target, key, target);
    if (key === 'executeRaw') return async (sql: string, ...rest: unknown[]) => {
      if (pattern.test(sql)) await sleep(ms);
      return (value as (...args: unknown[]) => unknown).call(target, sql, ...rest);
    };
    return typeof value === 'function' ? value.bind(target) : value;
  },
}) as BrainEngine;

function ctxFor(engine: BrainEngine, extra: Partial<DoctorContext> = {}): DoctorContext {
  const args = ['--json'];
  return {
    engine, args, jsonOutput: true, fastMode: false, doFix: false, dryRun: false, scope: 'brain', orphanRatioSourceId: undefined,
    progress: noProgress, skillsDirResolution: { dir: null, source: 'none' }, skillsDir: null, autoFixReport: null, schemaVersion: 0,
    connectionFailed: false, only: null, tier: 'standard', deadline: startDoctorDeadline(args), lastKnown: 'cli', entryBudgetOverrideMs: 400, ...extra,
  };
}

let slowMs = 0;
let alertStatus: Check['status'] = 'ok';
const entry: DoctorEntry = { name: 'entry_a', emits: ['alert_a', 'caught_a', 'late_a'], run: async (ctx) => {
  const checks = entryChecks(ctx);
  checks.push({ name: 'alert_a', status: alertStatus, message: `measured ${alertStatus}` });
  await sleep(slowMs);
  try { await connectedEngine(ctx).executeRaw('SELECT 1'); checks.push({ name: 'caught_a', status: 'ok', message: 'read' }); }
  catch { checks.push({ name: 'caught_a', status: 'warn', message: 'could not read' }); }
  checks.push({ name: 'late_a', status: 'ok', message: 'late' });
  return checks;
} };

for (const kind of testBackends()) {
  describe(`#14701 a doctor entry out of time keeps its finished checks (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void> = async () => undefined;
    beforeAll(async () => {
      if (kind === 'pglite') {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine; close = pg.close;
      }
    }, 120_000);
    afterAll(async () => { await close(); });

    test('an alert check stays measured when a later check of its entry is slow', async () => {
      await engine.setConfig('doctor.entry_budget_ms', '3000');
      const checks = await buildChecks(delayed(engine, /WITH retired AS/, 5_000), ['--json', '--scope=brain', '--only', 'persistence_write_stall,unwithdrawn_facts']);
      expect(byName(checks, 'persistence_write_stall').details?.health).toBeUndefined();
      expect(byName(checks, 'persistence_write_stall').elapsed_ms).toBeLessThan(3_000);
      expect(byName(checks, 'unwithdrawn_facts').details).toMatchObject({ health: 'unknown', reason: 'budget' });
    }, 60_000);

    test('only what finished before the deadline is kept, and a last known result does not replace it', async () => {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [LAST_KNOWN_OP]);
      slowMs = 700; alertStatus = 'fail';
      const first = await runDoctorRegistry(ctxFor(engine), [connectionGateEntry, entry]);
      expect(byName(first, 'alert_a')).toMatchObject({ status: 'fail', message: 'measured fail' });
      for (const name of ['caught_a', 'late_a']) expect(byName(first, name).details).toMatchObject({ health: 'unknown', reason: 'budget' });

      slowMs = 0; alertStatus = 'ok';
      expect(byName(await runDoctorRegistry(ctxFor(engine), [connectionGateEntry, entry]), 'late_a').message).toBe('late');
      slowMs = 700; alertStatus = 'fail';
      const again = await runDoctorRegistry(ctxFor(engine), [connectionGateEntry, entry]);
      expect(again.filter((c) => c.name === 'alert_a')).toHaveLength(1);
      expect(byName(again, 'alert_a')).toMatchObject({ status: 'fail', message: 'measured fail' });
      expect(byName(again, 'late_a').message).toMatch(/^Last known, .*late$/);
    }, 60_000);
  });
}
