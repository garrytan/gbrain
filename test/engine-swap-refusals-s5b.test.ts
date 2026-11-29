/**
 * `gbrain engine swap --to rust --yes --expect <hash>` (the run): every refusal comes before the first write.
 *
 * Authoring gate (docs/TESTING.md): (1) protects a brain whose swap must not start: nothing is fenced, recorded or
 * switched when the plan changed, readiness is NOT READY, the brain has folder rules or remote callers the Rust engine
 * cannot serve yet, an override still selects the old engine, another process holds the brain, the addon is missing,
 * the swap is not open yet, the shadow evidence is from a build below the swap floor, or the caller did not approve. (2) Fails when any of these reaches the first write or gives an untyped error, or when
 * the open time or the build floor stops a run. (3) The run itself is in test/engine-swap-run.serial.test.ts. (4) Seams:
 * the shadow status, the lock check and the addon check are injected; the brain is a real PGLite engine.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { opError } from '../src/core/ops/contract.ts';
import { runEngineSwap, type EngineSwapCliDeps } from '../src/commands/engine-swap.ts';
import { SWAP_OPENS_AT } from '../src/core/engine-swap/policy.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { writeAdapterEpoch } from './helpers/swap-epoch.ts';
import { readinessReadyFor } from './helpers/swap-ready-status.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
let home: string;
// After the swap opens (Thu 2026-12-03 Pacific); the readiness status counts back from it.
const READY_AT = new Date('2026-12-04T00:00:00Z');
const CONFIG = (): { engine: string; database_path: string } => ({ engine: 'pglite', database_path: join(home, 'brain.pglite') });

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  home = mkdtempSync(join(tmpdir(), 'gbrain-swap-refusals-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(CONFIG()));
  // The run's build-floor gate reads the adapter number of this brain's shadow evidence.
  await withEnv({ GBRAIN_HOME: home }, async () => { writeAdapterEpoch(shadowDirFor(shadowBrainKey(CONFIG() as never)!), 99); });
}, 120_000);
afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });
beforeEach(async () => {
  await engine.executeRaw('DELETE FROM access_tokens');
  await engine.executeRaw('DELETE FROM oauth_clients');
  await engine.executeRaw('DELETE FROM access_rules');
});

async function run(args: string[], extra: Partial<EngineSwapCliDeps> = {}) {
  let stdout = '';
  let error = '';
  const code = await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => runEngineSwap(args, {
    openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
    env: { HOME: home }, home, dataDir: home, resolveBrain: () => 'host', cliBrain: null, now: READY_AT,
    readShadowStatus: async () => readinessReadyFor(READY_AT),
    out: t => { stdout += t; }, err: () => undefined,
    writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
    ...extra,
    run: { brainInUse: () => false, addonCheck: async () => null, minAdapterVersion: 1, ...extra.run },
  }));
  return { code, stdout, error, json: () => JSON.parse(error) };
}

async function planHash(extra: Partial<EngineSwapCliDeps> = {}): Promise<string> {
  return JSON.parse((await run(['--to', 'rust', '--plan', '--json'], extra)).stdout).plan_hash;
}

/** Nothing was written: no run record, no fence row. */
async function nothingWritten(): Promise<void> {
  expect(existsSync(join(home, '.gbrain', 'engine-swap'))).toBe(false);
  const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_graduation');
  expect(row!.n).toBe(0);
}

describe('engine swap run refusals (before any write)', () => {
  test('no approval gives confirmation_required (exit 3) with the plan hash', async () => {
    const hash = await planHash();
    const r = await run(['--to', 'rust', '--json']);
    expect(r.code).toBe(3);
    expect(r.json().code).toBe('confirmation_required');
    expect(r.json().message).toContain(hash);
    expect(r.json().fix.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--yes', '--expect', hash]);
    await nothingWritten();
  });

  test('a changed plan gives preview_changed', async () => {
    const r = await run(['--to', 'rust', '--yes', '--expect', '0000000000000000', '--json']);
    expect(r.json().code).toBe('preview_changed');
    await nothingWritten();
  });

  test('NOT READY refuses with the readiness reason and points to the report, never an override', async () => {
    const notReady = { readShadowStatus: async () => null };
    const r = await run(['--to', 'rust', '--yes', '--expect', await planHash(notReady), '--json'], notReady);
    expect(r.json().code).toBe('engine_swap_refused');
    expect(r.json().reason).toBe('no_shadow');
    await nothingWritten();
    const lagging = { readShadowStatus: async () => ({ ...readinessReadyFor(READY_AT), reconcile: { consecutive_clean_full_passes: 1 } }) };
    const r2 = await run(['--to', 'rust', '--yes', '--expect', await planHash(lagging), '--json'], lagging);
    expect(r2.json().reason).toBe('not_ready');
    expect(r2.json().fix.argv).toEqual(['gbrain', 'engine', 'shadow', 'report', '--json']);
    await nothingWritten();
  });

  // A Rust build that does not serve access_control (this trunk's does: the next case): the gate this case pins.
  const NO_ACCESS = { rustServes: new Set<string>() as never };

  test('folder rules refuse with folder_rules_unserved', async () => {
    await engine.executeRaw(`INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT DO NOTHING`);
    await engine.executeRaw(`INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('default', 'r1', 'team/', ARRAY['alice-example'], 1)`);
    const r = await run(['--to', 'rust', '--yes', '--expect', await planHash(NO_ACCESS), '--json'], NO_ACCESS);
    expect(r.json().code).toBe('engine_swap_refused');
    expect(r.json().reason).toBe('folder_rules_unserved');
    expect(r.json().message).toContain('1 access rule row(s)');
    await nothingWritten();
  });

  test('folder rules stop blocking once the Rust engine serves access_control (the access-serves-rust member table)', async () => {
    await engine.executeRaw(`INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT DO NOTHING`);
    await engine.executeRaw(`INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('default', 'r1', 'team/', ARRAY['alice-example'], 1)`);
    const blocked = JSON.parse((await run(['--to', 'rust', '--plan', '--json'], NO_ACCESS)).stdout);
    expect(blocked.blockers.map((b: { reason: string }) => b.reason)).toEqual(['folder_rules_unserved']);
    const served = JSON.parse((await run(['--to', 'rust', '--plan', '--json'], { rustServes: new Set(['access_control']) as never })).stdout);
    expect(served.blockers).toEqual([]);
    expect(served.plan_hash).not.toBe(blocked.plan_hash);
  });

  test('an access token, an OAuth client or remote MCP refuses with remote_access_unserved', async () => {
    await engine.executeRaw(`INSERT INTO access_tokens (name, token_hash) VALUES ('laptop', 'hash-not-a-secret')`);
    const r = await run(['--to', 'rust', '--yes', '--expect', await planHash(), '--json']);
    expect(r.json().reason).toBe('remote_access_unserved');
    expect(r.json().message).toContain('1 active access token(s)');
    expect(r.error).not.toContain('hash-not-a-secret');
    await nothingWritten();
  });

  test('an engine-selecting variable refuses with route_override and names it, never its value', async () => {
    const env = { env: { HOME: home, DATABASE_URL: 'postgresql://db.example/x?app=VALUECANARY' } };
    const r = await run(['--to', 'rust', '--yes', '--expect', await planHash(env), '--json'], env);
    expect(r.json().reason).toBe('route_override');
    expect(r.json().message).toContain('variable DATABASE_URL');
    expect(r.error).not.toContain('VALUECANARY');
    await nothingWritten();
  });

  test('another process holding the brain refuses with brain_in_use before the brain is opened', async () => {
    let opened = false;
    const r = await run(['--to', 'rust', '--yes', '--expect', 'x', '--json'], { run: { brainInUse: () => true }, openEngine: async () => { opened = true; throw new Error('opened'); } });
    expect(r.json().reason).toBe('brain_in_use');
    expect(opened).toBe(false);
    await nothingWritten();
  });

  test('a missing addon refuses with its own code', async () => {
    const r = await run(['--to', 'rust', '--yes', '--expect', await planHash(), '--json'], {
      run: { addonCheck: async () => opError('rust_engine_addon_missing', 'No Rust engine addon is installed.', 'Install it.', { reason: 'not_installed' }) },
    });
    expect(r.json().code).toBe('rust_engine_addon_missing');
    await nothingWritten();
  });

  test('--resume with no recorded run is a usage error, and --status says nothing is recorded', async () => {
    expect((await run(['--to', 'rust', '--resume', '--json'])).json().code).toBe('invalid_params');
    const s = await run(['--status', '--json']);
    expect(s.code).toBe(0);
    expect(JSON.parse(s.stdout)).toEqual({ schema_version: 1, run: null });
    await nothingWritten();
  });

  test('the swap is not open before 2026-12-03T08:00:00Z: --yes and --resume refuse swap_not_open and write nothing', async () => {
    const before = { now: new Date(Date.parse(SWAP_OPENS_AT) - 1_000) };
    const yes = await run(['--to', 'rust', '--yes', '--expect', 'x', '--json'], before);
    expect(yes.json().reason).toBe('swap_not_open');
    expect(yes.code).toBe(1);
    const resume = await run(['--to', 'rust', '--resume', '--json'], before);
    expect(resume.json().reason).toBe('swap_not_open');
    await nothingWritten();
    // The plan still reads, and the confirmation step after the open time still works.
    expect((await run(['--to', 'rust', '--plan', '--json'], before)).code).toBe(0);
  });

  test('shadow evidence from a build below the swap floor refuses swap_build_floor and writes nothing', async () => {
    const r = await run(['--to', 'rust', '--yes', '--expect', await planHash(), '--json'], { run: { minAdapterVersion: 1000 } });
    expect(r.json().reason).toBe('swap_build_floor');
    expect(r.code).toBe(1);
    await nothingWritten();
  });
});

describe('the readiness policy in force (criterion 1 minimum shadow duration)', () => {
  const young = (at: Date) => ({ readShadowStatus: async () => ({ ...readinessReadyFor(at), epoch_started_at: new Date(at.getTime() - 6 * 86_400_000).toISOString() }) });
  const plan = async (at: Date) => JSON.parse((await run(['--to', 'rust', '--plan', '--json'], { ...young(at), now: at })).stdout);

  test('the dated override sets 5 days until 2026-12-09T08:00:00Z: a 6-day epoch passes criterion 1 then, and fails after', async () => {
    const early = await plan(READY_AT);
    expect(early.criteria[0].state).toBe('pass');
    expect(early.verdict).toBe('READY');
    const late = await plan(new Date('2026-12-09T08:00:00.000Z'));
    expect(late.criteria[0].state).toBe('fail');
    expect(late.criteria[0].detail).toContain('of 14 days');
    expect(late.policy_hash).not.toBe(early.policy_hash);
    expect(late.plan_hash).not.toBe(early.plan_hash);
  });

  test('no policy waives caught-up following: a lagging follower fails criterion 1 under the override', async () => {
    const lag = { readShadowStatus: async () => ({ ...readinessReadyFor(READY_AT), follower: { ...readinessReadyFor(READY_AT).follower, queue_depth: 4 } }) };
    const p = JSON.parse((await run(['--to', 'rust', '--plan', '--json'], lag)).stdout);
    expect(p.criteria[0].state).toBe('fail');
    expect(p.reason).toBe('follower_behind');
  });
});
