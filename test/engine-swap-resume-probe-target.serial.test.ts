/**
 * A resumed swap run checks the brain server its plan bound, whatever the config says at resume time (lane L5, C2).
 * The run record carries the plan's probe target; `--resume` rebuilds the prober from it, so removing the served
 * switch from config after the plan cannot let a served plan pass on the fresh-process probe alone.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { fencePrimary } from '../src/core/engine-swap/fence.ts';
import type { ServedProbeInput } from '../src/core/engine-swap/served-probe.ts';
import type { SwapFenceMarker } from '../src/core/rust-engine/store.ts';
import { startRecord, type SwapRunDeps } from '../src/core/engine-swap/run.ts';
import { withEnv } from './helpers/with-env.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const RUN_ID = '00000000-0000-4000-8000-0000000000c2';
/** The recovery checkpoint is only hashed on this path (it is loaded only by a restore, which these runs never reach). */
const CHECKPOINT_BYTES = Buffer.from('checkpoint');
const TARGET = { listen: '10.0.0.5:7443', expectedBrainId: '11111111-2222-4333-8444-555555555555' };

/** A PGLite brain whose swap run was killed in `switched`: the config names the Rust store, the record the plan's target. */
async function killedServedRun(probeTarget: unknown): Promise<{ gh: string; store: string; recordPath: string }> {
  const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-c2-'));
  dirs.push(gh);
  const primaryPath = join(gh, 'brain.pglite');
  const primary = new PGLiteEngine();
  await primary.connect({ engine: 'pglite', database_path: primaryPath });
  await primary.initSchema();
  // The run fenced the primary before its final check; the fence stays up through the switch.
  await fencePrimary(primary, RUN_ID, { hostId: '00000000-0000-4000-8000-000000000001', config: { engine: 'pglite', database_path: primaryPath } as never });
  await primary.disconnect();
  const store = join(gh, 'shadow', 'store');
  mkdirSync(store, { recursive: true });
  const runDir = join(gh, '.gbrain', 'engine-swap', 'pglite-c2');
  mkdirSync(runDir, { recursive: true });
  // The served switch and the rust server address are gone from config: only the record still knows the target.
  writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: store }));
  const checkpoint = join(runDir, 'checkpoint.tar');
  writeFileSync(checkpoint, CHECKPOINT_BYTES);
  const at = new Date().toISOString();
  const recordPath = join(runDir, 'run.json');
  writeFileSync(recordPath, JSON.stringify({
    version: 1, run_id: RUN_ID, plan_hash: 'plan-c2', policy_hash: 'q', brain: { key: 'pglite-c2', engine: 'pglite', database_path: primaryPath },
    rust_store: store, shadow_dir: join(gh, 'shadow'), state: 'switched', started_at: at, updated_at: at, error: null,
    checkpoint: { path: checkpoint, sha256: createHash('sha256').update(CHECKPOINT_BYTES).digest('hex'), bytes: CHECKPOINT_BYTES.length, tables: {} },
    switch: { previous: { engine: 'pglite', database_path: primaryPath }, at },
    ...(probeTarget === undefined ? {} : { probe_target: probeTarget }),
  }));
  return { gh, store, recordPath };
}

async function resume(w: { gh: string; store: string }, served: ServedProbeInput[]): Promise<{ code: number; error: string; lines: string[] }> {
  let error = '';
  const lines: string[] = [];
  let marker: SwapFenceMarker = { run_id: RUN_ID, state: 'fenced' };
  const code = await withEnv({ GBRAIN_HOME: w.gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined, GBRAIN_RUST_MULTIUSER: undefined },
    () => runEngineSwap(['--to', 'rust', '--resume', '--json'], {
      resolveBrain: () => 'host', env: {}, home: '', out: () => undefined, err: (line: string) => { lines.push(line); },
      run: {
        brainInUse: () => false,
        storeFence: async (op) => { if (op === 'accept') marker = { run_id: RUN_ID, state: 'accepted' }; return marker; },
        prober: async () => ({ effective_engine: 'rust', database_path: w.store, ok: true }),
        probeCredential: { mint: async () => ({ token: 'gbrain_probe' }), remove: async () => undefined },
        servedProbe: async (input) => { served.push(input); return { ok: true, url: `gbrain+tls://${input.listen}`, reason: null, detail: null } as never; },
      },
      writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
    }));
  return { code, error, lines };
}

describe('a resumed swap run probes the brain server its plan bound', () => {
  test('the served check runs against the recorded target after config dropped the served switch', async () => {
    const w = await killedServedRun({ ...TARGET, plan_hash: 'plan-c2' });
    const served: ServedProbeInput[] = [];
    const r = await resume(w, served);
    expect(r.error).toBe('');
    expect(r.code).toBe(0);
    expect(served.map(s => ({ listen: s.listen, expectedBrainId: s.expectedBrainId }))).toEqual([TARGET]);
    expect(served[0]!.token).toBe('gbrain_probe');
  }, 60_000);

  test('a recorded target that names another plan is refused before any probe', async () => {
    const w = await killedServedRun({ ...TARGET, plan_hash: 'another-plan' });
    const served: ServedProbeInput[] = [];
    const r = await resume(w, served);
    expect(r.code).not.toBe(0);
    expect(JSON.parse(r.error)).toMatchObject({ code: 'engine_swap_refused', reason: 'verification_incomplete' });
    expect(served).toEqual([]);
    expect(JSON.parse(readFileSync(w.recordPath, 'utf8')).state).toBe('switched');
  }, 60_000);

  test('a plan recorded with no target keeps the plain route probe', async () => {
    const w = await killedServedRun(null);
    const served: ServedProbeInput[] = [];
    const r = await resume(w, served);
    expect(r.error).toBe('');
    expect(r.code).toBe(0);
    expect(served).toEqual([]);
  }, 60_000);

  test('a record from an older build, with no target entry, follows this host\'s config and says so', async () => {
    const w = await killedServedRun(undefined);
    const served: ServedProbeInput[] = [];
    const r = await resume(w, served);
    expect(r.error).toBe('');
    expect(r.code).toBe(0);
    // This host's config names no brain server, so the plain route probe runs.
    expect(served).toEqual([]);
    expect(r.lines.some(l => l.includes('no recorded brain server target'))).toBe(true);
  }, 60_000);
});

describe('a new swap run records the probe target its plan bound', () => {
  const deps = (probeTarget: SwapRunDeps['probeTarget']): SwapRunDeps => {
    const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-c2-start-'));
    dirs.push(gh);
    return { primary: { kind: 'pglite' } as never, config: { engine: 'pglite', database_path: join(gh, 'b') } as never, brainKey: 'k', shadowDir: join(gh, 's'),
      rustStore: join(gh, 's', 'store'), hostId: 'h', openRust: async () => { throw new Error('unused'); }, prober: async () => { throw new Error('unused'); },
      routeCheck: () => null, recordPath: join(gh, 'run.json'), probeTarget };
  };
  test('with the plan hash, so a resume can tell it belongs to this plan', () => {
    const d = deps(TARGET);
    expect(startRecord(d, 'plan-x', 'pol').probe_target).toEqual({ ...TARGET, plan_hash: 'plan-x' });
    expect(JSON.parse(readFileSync(d.recordPath, 'utf8')).probe_target).toEqual({ ...TARGET, plan_hash: 'plan-x' });
  });
  test('as null when the plan bound no brain server', () => {
    expect(startRecord(deps(null), 'plan-y', 'pol').probe_target).toBeNull();
    expect(startRecord(deps(undefined), 'plan-z', 'pol').probe_target).toBeNull();
  });
});
