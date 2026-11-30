/**
 * The swap run's guards: the open time, the adapter build floor, and the policy the plan reads.
 *
 * Authoring gate (docs/TESTING.md): (1) protects a brain from a swap run before the swap safety fixes are in: a run
 * (`--yes` and `--resume`) before Thu 2026-12-03 00:00 Pacific, or on shadow evidence recorded by an adapter older than
 * the floor (or with no readable build record), must refuse before any write; and the plan must keep reading the dated
 * policy through `policyInForce`. (2) Fails when a run passes the open time early, accepts a missing or old build
 * record, when this build's own floor is not above its adapter number, or when the plan stops following the policy
 * override (its hash, and criterion 1's minimum). (3) Nothing else covers the run's gates. (4) Seams: the clock
 * (`deps.now`) and the floor (`minAdapterVersion`) are injected; the epoch file and the primary are real.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderCliError } from '../src/core/agent-output.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { planEngineSwap } from '../src/core/engine-swap/plan.ts';
import { ASSIGNED_ADAPTER_NUMBERS_THROUGH, policyInForce, READINESS_POLICY, SWAP_MIN_ADAPTER_VERSION, SWAP_OPENS_AT } from '../src/core/engine-swap/policy.ts';
import { readSwapRecord } from '../src/core/engine-swap/record.ts';
import { assertSwapMayRun, runSwapStates, startRecord, type SwapRunDeps } from '../src/core/engine-swap/run.ts';
import { SHADOW_ADAPTER_VERSION } from '../src/shadow/evidence-epoch.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { readinessReadyFor } from './helpers/swap-ready-status.ts';
import { writeAdapterEpoch } from './helpers/swap-epoch.ts';
import { withEnv } from './helpers/with-env.ts';

const dirs: string[] = [];
let engine: PGLiteEngine | null = null;
afterEach(async () => {
  if (engine) await engine.disconnect().catch(() => undefined);
  engine = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OPEN_MS = Date.parse(SWAP_OPENS_AT);
const AFTER = new Date(OPEN_MS + 1_000);

async function world(over: Partial<SwapRunDeps> = {}, adapter: number | null | 'none' = 99): Promise<{ home: string; deps: SwapRunDeps }> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-swap-guards-'));
  dirs.push(home);
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  const dbPath = join(home, '.gbrain', 'brain.pglite');
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }));
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: dbPath });
  await engine.initSchema();
  const shadowDir = join(home, 'shadow');
  if (adapter !== 'none') writeAdapterEpoch(shadowDir, adapter);
  return { home, deps: {
    primary: engine, config: { engine: 'pglite', database_path: dbPath } as never, brainKey: 'pglite-guards', shadowDir, rustStore: join(shadowDir, 'store'),
    hostId: '00000000-0000-4000-8000-000000000001',
    openRust: async () => { throw new Error('the run went past its gates'); },
    prober: async () => ({ effective_engine: null, database_path: null, ok: false }),
    routeCheck: () => null, recordPath: join(home, '.gbrain', 'engine-swap', 'pglite-guards', 'run.json'),
    now: () => AFTER, minAdapterVersion: 1, ...over,
  } };
}

function refusalOf(fn: () => unknown): OperationError {
  let error: unknown = null;
  try { fn(); } catch (e) { error = e; }
  expect(error).toBeInstanceOf(OperationError);
  return error as OperationError;
}

describe('swap_not_open: no run before Thu 2026-12-03 00:00 Pacific', () => {
  test('the open time is 2026-12-03T08:00:00Z', () => { expect(SWAP_OPENS_AT).toBe('2026-12-03T08:00:00.000Z'); });

  test('a new run one second before the open time refuses swap_not_open and writes no record; one second after, the gate passes', async () => {
    const { deps } = await world({ now: () => new Date(OPEN_MS - 1_000) });
    const error = refusalOf(() => startRecord(deps, 'planhash', 'policyhash'));
    expect(error.code).toBe('engine_swap_refused');
    expect(error.reason).toBe('swap_not_open');
    expect(existsSync(deps.recordPath)).toBe(false);
    expect(() => assertSwapMayRun({ ...deps, now: () => AFTER })).not.toThrow();
    expect(() => assertSwapMayRun({ ...deps, now: () => new Date(OPEN_MS) })).not.toThrow();
  }, 60_000);

  test('a resume before the open time refuses swap_not_open too, and changes neither the record nor the primary', async () => {
    const { home, deps } = await world();
    let armed = true;
    const early = { ...deps, beforeState: (s: string) => { if (armed && s === 'checkpointed') { armed = false; throw new Error('killed'); } } };
    const stopped = await withEnv({ GBRAIN_HOME: home }, async () => { await runSwapStates(startRecord(early, 'planhash', 'policyhash'), early).catch(() => undefined); return readSwapRecord(deps.recordPath)!; });
    expect(stopped.state).toBe('checkpointed');
    const closed = { ...deps, now: () => new Date(OPEN_MS - 60_000) };
    const error = await withEnv({ GBRAIN_HOME: home }, () => runSwapStates(stopped, closed).then(() => null, (e: unknown) => e)) as OperationError;
    expect(error.reason).toBe('swap_not_open');
    expect(readSwapRecord(deps.recordPath)!.state).toBe('checkpointed');
    expect((await engine!.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'gbrain_graduation_fence'`))[0]!.n).toBe(0);
  }, 60_000);
});

describe('swap_build_floor: the shadow evidence must come from an adapter at or above the floor', () => {
  test('this build refuses every swap run: the floor is above its own adapter number, so evidence it records is below it', async () => {
    expect(SWAP_MIN_ADAPTER_VERSION).toBeGreaterThan(SHADOW_ADAPTER_VERSION);
    // Until all five floor fixes have landed, the floor stays closed: above every assigned adapter number (53) and every
    // multiuser bump (54 and up). Changing it needs the ruling that names the first adapter carrying all five.
    expect(ASSIGNED_ADAPTER_NUMBERS_THROUGH).toBe(53);
    expect(SWAP_MIN_ADAPTER_VERSION).toBeGreaterThan(ASSIGNED_ADAPTER_NUMBERS_THROUGH);
    expect(SWAP_MIN_ADAPTER_VERSION).toBe(1000);
    const { deps } = await world({ minAdapterVersion: undefined }, SHADOW_ADAPTER_VERSION);
    const error = refusalOf(() => startRecord(deps, 'planhash', 'policyhash'));
    expect(error.reason).toBe('swap_build_floor');
    expect(error.message).toContain(`adapter ${SHADOW_ADAPTER_VERSION}`);
    expect(existsSync(deps.recordPath)).toBe(false);
  }, 60_000);

  test('with a floor at or below the epoch adapter number the gate passes; one above it refuses', async () => {
    const { deps } = await world({}, 45);
    expect(() => assertSwapMayRun({ ...deps, minAdapterVersion: 45 })).not.toThrow();
    expect(() => assertSwapMayRun({ ...deps, minAdapterVersion: 40 })).not.toThrow();
    expect(refusalOf(() => assertSwapMayRun({ ...deps, minAdapterVersion: 46 })).reason).toBe('swap_build_floor');
  }, 60_000);

  test('a missing, unreadable or adapter-less build record fails closed', async () => {
    const none = await world({}, 'none');
    expect(refusalOf(() => assertSwapMayRun(none.deps)).reason).toBe('swap_build_floor');
    const noText = await world({}, null);
    expect(refusalOf(() => assertSwapMayRun(noText.deps)).reason).toBe('swap_build_floor');
    const torn = await world({}, 'none');
    mkdirSync(join(torn.deps.shadowDir, 'evidence'), { recursive: true });
    writeFileSync(join(torn.deps.shadowDir, 'evidence', 'epoch.json'), '{ not json');
    expect(refusalOf(() => assertSwapMayRun(torn.deps)).reason).toBe('swap_build_floor');
  }, 60_000);

  test('the gate binds a resume as well as a new run', async () => {
    const { deps } = await world({ minAdapterVersion: 1000 });
    const record = { version: 1, run_id: 'r', plan_hash: 'p', policy_hash: 'h', brain: { key: 'k', engine: 'pglite', database_path: '' }, rust_store: '', shadow_dir: '', state: 'checkpointed', started_at: '', updated_at: '', error: null } as never;
    const error = await runSwapStates(record, deps).then(() => null, (e: unknown) => e) as OperationError;
    expect(error.reason).toBe('swap_build_floor');
  }, 60_000);
});

describe('the command applies both gates before it plans or writes anything', () => {
  async function swap(args: string[], opts: { now: Date; adapter: number; floor?: number }): Promise<{ code: number; error: string; planned: boolean }> {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-swap-guards-cli-'));
    dirs.push(home);
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const dbPath = join(home, '.gbrain', 'brain.pglite');
    const config = { engine: 'pglite', database_path: dbPath };
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: dbPath });
    await engine.initSchema();
    let error = '';
    let planned = false;
    const code = await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      writeAdapterEpoch(shadowDirFor(shadowBrainKey(config as never)!), opts.adapter);
      return runEngineSwap(args, {
        openEngine: async () => Object.assign(Object.create(engine!), { disconnect: async () => undefined }) as BrainEngine,
        env: { HOME: home }, home, dataDir: home, resolveBrain: () => 'host', cliBrain: null, now: opts.now,
        readShadowStatus: async () => { planned = true; return null; }, out: () => undefined, err: () => undefined,
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
        run: { brainInUse: () => false, addonCheck: async () => null, minAdapterVersion: opts.floor },
      });
    });
    expect(existsSync(join(home, '.gbrain', 'engine-swap'))).toBe(false);
    return { code, error, planned };
  }

  test('--yes before the open time refuses swap_not_open (exit 1) without reading the plan', async () => {
    const r = await swap(['--to', 'rust', '--yes', '--expect', 'x', '--json'], { now: new Date(OPEN_MS - 1_000), adapter: 99, floor: 1 });
    expect(JSON.parse(r.error).reason).toBe('swap_not_open');
    expect(r.code).toBe(1);
    expect(r.planned).toBe(false);
  }, 60_000);

  test('--resume before the open time refuses swap_not_open too', async () => {
    const r = await swap(['--to', 'rust', '--resume', '--json'], { now: new Date(OPEN_MS - 1_000), adapter: 99, floor: 1 });
    expect(JSON.parse(r.error).reason).toBe('swap_not_open');
  }, 60_000);

  test('--yes with this build\'s own floor refuses swap_build_floor, even after the open time', async () => {
    const r = await swap(['--to', 'rust', '--yes', '--expect', 'x', '--json'], { now: AFTER, adapter: SHADOW_ADAPTER_VERSION });
    expect(JSON.parse(r.error).reason).toBe('swap_build_floor');
    expect(r.code).toBe(1);
    expect(r.planned).toBe(false);
  }, 60_000);

  test('--plan still works before the open time and under the floor: the gates guard the run only', async () => {
    const r = await swap(['--to', 'rust', '--plan', '--json'], { now: new Date(OPEN_MS - 86_400_000), adapter: SHADOW_ADAPTER_VERSION });
    expect(r.code).toBe(0);
    expect(r.planned).toBe(true);
  }, 60_000);
});

describe('the plan reads the policy through policyInForce (plan.ts)', () => {
  const BEFORE = new Date('2026-12-04T00:00:00Z');
  const EXPIRED = new Date('2026-12-09T08:00:00.000Z');
  /** A shadow 6 days old at BEFORE: it clears the 5-day override minimum, and fails the 14-day default. */
  const status = (at: Date) => ({ ...readinessReadyFor(at), epoch_started_at: new Date(BEFORE.getTime() - 6 * 86_400_000).toISOString() });

  test('before the override expires the plan carries its hash and criterion 1 passes at 5 days; after it, the default 14 days', async () => {
    const { deps } = await world();
    const early = await planEngineSwap(deps.primary, { readShadowStatus: async () => status(BEFORE), now: BEFORE });
    const unmanaged = { managed: false };
    expect(early.policy_hash).toBe(policyInForce(READINESS_POLICY, null, BEFORE, unmanaged).hash);
    expect(early.criteria[0]!.state).toBe('pass');
    const late = await planEngineSwap(deps.primary, { readShadowStatus: async () => status(EXPIRED), now: EXPIRED });
    expect(late.policy_hash).toBe(policyInForce(READINESS_POLICY, null, EXPIRED, unmanaged).hash);
    expect(late.policy_hash).not.toBe(early.policy_hash);
    expect(late.plan_hash).not.toBe(early.plan_hash);
    expect(late.criteria[0]!.state).toBe('fail');
    // The shipped override is the one named c1-dec1-swap, ending at 2026-12-09T08:00:00.000Z.
    expect(READINESS_POLICY.overrides!.map(o => [o.id, o.expires])).toEqual([['c1-dec1-swap', '2026-12-09T08:00:00.000Z']]);
  }, 60_000);
});
