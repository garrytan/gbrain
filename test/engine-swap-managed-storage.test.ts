/**
 * The engine swap refuses a managed brain unless this build's Rust destination can hold it AND the managed-swap switch
 * (`engine.swap.managed` / `GBRAIN_SWAP_MANAGED=1`, off by default) is on (docs/guides/engine-swap.md#managed_storage).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a managed brain from a swap that would leave it unmanaged: the swap does
 * not yet carry the managed-mode tables (persistence_brain and the rest are not copied to the Rust store), so a managed
 * brain that swapped would wake up on Rust with its writer coordinator off. Serving managed mode on Rust is not enough;
 * the switch stays off until the cutover carries that state. (2) Fails when, with the switch off (unset, `0`, or config
 * `false`), `gbrain engine swap --to rust --plan` shows a plan, reads a readiness criterion or writes anything for a
 * brain whose `persistence_brain.enabled` is true; when the refusal loses its reason, exit code, next step, the switch
 * name or guide anchor; when a build that does not serve managed mode lets the switch through; when the switch (env or
 * config) does not give a managed brain its plan with exactly the two Rust known losses (RUST_ENGINE.md conflict rows 61a
 * and 64, each with its raw read, in the JSON plan and as two "known loss" lines in the text plan); or when an unmanaged
 * brain is refused or its plan carries the field. (3) No existing test sets managed storage on a swap with the switch.
 * (4) No seam: a real PGLite brain (Postgres too when DATABASE_URL is set) and the real command; only the shadow status
 * reader is injected, to prove it is never called, and the build that does not serve managed mode is the real
 * HELD_FOR_CALLERS table with the entry the lift removed put back for the test.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { MANAGED_MODE_RELATIONS, planEngineSwap } from '../src/core/engine-swap/plan.ts';
import { HELD_FOR_CALLERS } from '../src/core/rust-engine/store-capabilities.ts';
import { testBackends } from './helpers/test-backends.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { swapRecordPath, SWAP_RECORD_VERSION } from '../src/core/engine-swap/record.ts';
import { shadowBrainKey } from '../src/shadow/state.ts';
import { toEngineConfig } from '../src/core/config.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { fencePrimary } from '../src/core/engine-swap/fence.ts';
import { dropGraduationFence, graduationFenceStatus, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { resolveSyncPersistenceMode } from '../src/core/persistence/sync-authority.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import type { GBrainConfig } from '../src/core/config.ts';

interface Run { code: number; stdout: string; error: string; statusReads: number }

async function swapPlan(engine: BrainEngine, json = true, env: Record<string, string> = {}): Promise<Run> {
  let stdout = '';
  let error = '';
  let statusReads = 0;
  const code = await runEngineSwap(['--to', 'rust', '--plan', ...(json ? ['--json'] : [])], {
    openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
    readShadowStatus: async () => { statusReads++; return null; }, resolveBrain: () => 'host',
    env, home: '', now: new Date('2026-11-22T00:00:00Z'),
    out: t => { stdout += t; },
    writeError: (e, o) => {
      const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false });
      error = (o.json ? r.stdout : r.stderr) ?? r.stdout ?? r.stderr ?? '';
      return r.exitCode;
    },
  });
  return { code, stdout, error, statusReads };
}

/** The two managed losses a Rust destination has today (RUST_ENGINE.md rows 61a and 64), each naming its raw read. */
function expectNamedLosses(losses: unknown): void {
  expect(Array.isArray(losses)).toBe(true);
  const list = losses as string[];
  expect(list).toHaveLength(2);
  expect(list[0]).toContain('row 61a');
  expect(list[0]).toContain('findLiveFileClaimants');
  expect(list[0]).toContain('Owner: lane LM, due 2026-12-10');
  expect(list[1]).toContain('row 64');
  expect(list[1]).toContain('isMirrorOnlyPage');
  expect(list[1]).toContain('stays claimed with no write');
  expect(list[1]).toContain('Owner: lane LM, due 2026-12-10');
}

/** The text plan carries one "known loss" line per entry. */
function expectKnownLossLines(stdout: string): void {
  const lines = stdout.split('\n').filter(l => l.includes('known loss'));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain('findLiveFileClaimants');
  expect(lines[1]).toContain('isMirrorOnlyPage');
}

/** Every persistence row the swap could touch, as text, so "nothing was written" is checked, not assumed. */
async function persistenceSnapshot(engine: BrainEngine): Promise<string> {
  const rows = await engine.executeRaw<{ t: string }>(
    `SELECT (SELECT to_jsonb(b)::text FROM persistence_brain b WHERE singleton=1) AS t
     UNION ALL SELECT count(*)::text FROM persistence_worktree_refreshes`);
  return rows.map(r => r.t).join('|');
}

const CLAIMED = 'work-example';
const WORKTREE = '00000000-0000-4000-8000-0000000c1a11';

/** A source a writer claims at its current incarnation, on a brain whose managed mode is off (the claim classic sync refuses). */
async function claimSource(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('${CLAIMED}', '${CLAIMED}') ON CONFLICT (id) DO NOTHING`);
  await engine.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('${WORKTREE}') ON CONFLICT (id) DO NOTHING`);
  await engine.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id)
    SELECT id, incarnation, '${WORKTREE}' FROM sources WHERE id='${CLAIMED}' ON CONFLICT (source_id) DO NOTHING`);
}

async function unclaimSource(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id='${CLAIMED}'`);
  await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id='${WORKTREE}'`);
  await engine.executeRaw(`DELETE FROM sources WHERE id='${CLAIMED}'`);
}

interface Resumed { code: number; doc: Record<string, any> | null; stdout: string; started: boolean }

/**
 * `gbrain engine swap --to rust --resume` (plus `extra`) on `engine`, with a run record in `state` under a fresh GBRAIN_HOME.
 * The run itself is never reached: the first state it would start throws, and `started` says whether it did.
 */
async function resumeRecorded(engine: BrainEngine, record: Record<string, unknown>, extra: string[] = [], env: Record<string, string> = {}): Promise<Resumed> {
  const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-resume-'));
  const config = { engine: 'pglite' as const, database_path: join(gh, 'brain.pglite') };
  mkdirSync(join(gh, '.gbrain'), { recursive: true });
  writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify(config));
  let error = '';
  let stdout = '';
  let started = false;
  try {
    const code = await withEnv({ GBRAIN_HOME: gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () => {
      const recordPath = swapRecordPath(shadowBrainKey(toEngineConfig(config as never))!);
      mkdirSync(dirname(recordPath), { recursive: true });
      writeFileSync(recordPath, JSON.stringify({ version: SWAP_RECORD_VERSION, plan_hash: 'abcd1234abcd1234', policy_hash: 'p', brain: { key: 'k', engine: 'pglite', database_path: config.database_path }, rust_store: '', shadow_dir: '', started_at: '2026-11-22T00:00:00Z', updated_at: '2026-11-22T00:00:00Z', error: null, ...record }));
      return runEngineSwap(['--to', 'rust', '--resume', ...extra, '--json'], {
        openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
        readShadowStatus: async () => null, resolveBrain: () => 'host', env, home: '', now: new Date('2026-11-22T00:00:00Z'),
        run: { brainInUse: () => false, beforeState: () => { started = true; throw new Error('the run started'); }, addonCheck: async () => null },
        out: t => { stdout += t; },
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
      });
    });
    return { code, doc: error ? JSON.parse(error) : null, stdout, started };
  } finally {
    rmSync(gh, { recursive: true, force: true });
  }
}

for (const kind of testBackends()) {
describe(`engine swap refuses a managed brain unless this build's Rust can hold it and the managed-swap switch is on (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; close = () => e.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close(); });
  beforeEach(async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.unsetConfig('engine.swap.managed');
  });

  const ON = { GBRAIN_SWAP_MANAGED: '1' };

  /** Runs `body` as a build whose Rust engine does not serve managed_persistence (the table entry the lift removed, put back). */
  async function withoutManagedMode<T>(body: () => Promise<T>): Promise<T> {
    HELD_FOR_CALLERS.managed_persistence = ['a build that does not serve managed mode (test)'];
    try { return await body(); } finally { delete HELD_FOR_CALLERS.managed_persistence; }
  }

  test('on a build that does not serve managed mode, a managed brain is refused with managed_storage even with the switch on, before any criterion is read, and nothing is written', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const before = await persistenceSnapshot(engine);
    const run = await withoutManagedMode(() => swapPlan(engine, true, ON));
    expect(run.code).toBe(3);
    expect(run.stdout).toBe('');
    expect(run.statusReads).toBe(0);
    const env = JSON.parse(run.error);
    expect(env.code).toBe('engine_swap_refused');
    expect(env.reason).toBe('managed_storage');
    expect(env.class).toBe('consent');
    expect(env.docs).toBe('https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
    expect(env.fix.next).toBe('ask_user');
    expect(env.fix.verify.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
    expect(String(env.fix.user_message)).toContain('managed storage');
    expect(String(env.fix.user_message)).toContain("the Rust engine of this build cannot hold a managed brain");
    expect(String(env.detail)).toContain('The current engine keeps authority; nothing was written.');
    expect(await persistenceSnapshot(engine)).toBe(before);
  });

  test('the human-readable refusal names managed storage and the guide', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const run = await withoutManagedMode(() => swapPlan(engine, false, ON));
    expect(run.code).toBe(3);
    expect(run.stdout).toBe('');
    expect(run.error).toContain('Error [engine_swap_refused]: The swap is refused: this brain uses managed storage, which this build of the Rust engine does not support.');
    expect(run.error).toContain('Docs: https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
  });

  for (const [label, env, config] of [
    ['unset', {}, null],
    ['GBRAIN_SWAP_MANAGED=0', { GBRAIN_SWAP_MANAGED: '0' }, null],
    ['config engine.swap.managed false', {}, 'false'],
  ] as const) {
    test(`with the managed-swap switch off (${label}), a managed brain is refused with managed_storage before any criterion is read, and nothing is written`, async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      if (config !== null) await engine.setConfig('engine.swap.managed', config);
      const before = await persistenceSnapshot(engine);
      const run = await swapPlan(engine, true, { ...env });
      expect(run.code).toBe(3);
      expect(run.stdout).toBe('');
      expect(run.statusReads).toBe(0);
      const doc = JSON.parse(run.error);
      expect(doc.code).toBe('engine_swap_refused');
      expect(doc.reason).toBe('managed_storage');
      expect(doc.class).toBe('consent');
      expect(doc.docs).toBe('https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
      expect(doc.fix.next).toBe('ask_user');
      expect(doc.fix.verify.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
      expect(String(doc.why)).toContain('does not yet carry managed mode');
      expect(String(doc.fix.user_message)).toContain('engine.swap.managed');
      expect(String(doc.fix.user_message)).toContain('GBRAIN_SWAP_MANAGED=1');
      expect(String(doc.fix.user_message)).not.toContain('cannot hold a managed brain');
      expect(String(doc.detail)).toContain('The current engine keeps authority; nothing was written.');
      expect(await persistenceSnapshot(engine)).toBe(before);
      const text = await swapPlan(engine, false, { ...env });
      expect(text.code).toBe(3);
      expect(text.stdout).toBe('');
      expect(text.error).toContain('Error [engine_swap_refused]: The swap is refused: this brain uses managed storage, and the swap does not yet carry managed mode to the Rust engine.');
      expect(text.error).toContain('Docs: https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
    });
  }

  for (const [label, env, config] of [
    ['GBRAIN_SWAP_MANAGED=1', ON, null],
    ['config engine.swap.managed true', {}, 'true'],
  ] as const) {
    test(`with the managed-swap switch on (${label}) and a build that serves managed mode, a managed brain gets its plan with its known losses`, async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      if (config !== null) await engine.setConfig('engine.swap.managed', config);
      const before = await persistenceSnapshot(engine);
      const run = await swapPlan(engine, true, { ...env });
      expect(run.error).toBe('');
      expect(run.code).toBe(0);
      expect(run.statusReads).toBe(1);
      expect(JSON.parse(run.stdout).from).toBe(kind);
      // RUST_ENGINE.md conflict rows 61a and 64: this build serves managed mode, so both raw reads are reachable and named.
      expectNamedLosses(JSON.parse(run.stdout).managed_known_losses);
      const text = await swapPlan(engine, false, { ...env });
      expect(text.code).toBe(0);
      expectKnownLossLines(text.stdout);
      expect(await persistenceSnapshot(engine)).toBe(before);
    });
  }

  test('the plan builder the run and --resume call refuses a managed brain with the switch off, whatever reaches it', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    let reads = 0;
    await expect(planEngineSwap(engine, { readShadowStatus: async () => { reads++; return null; } })).rejects.toMatchObject({ code: 'engine_swap_refused', reason: 'managed_storage' });
    expect(reads).toBe(0);
    expect((await planEngineSwap(engine, { readShadowStatus: async () => { reads++; return null; }, managedSwapEnv: '1' })).from).toBe(kind);
  });

  test('an unmanaged brain still gets its plan, with the switch off or on', async () => {
    expect((await swapPlan(engine, true, ON)).code).toBe(0);
    const run = await swapPlan(engine);
    expect(run.code).toBe(0);
    expect(run.statusReads).toBe(1);
    expect(JSON.parse(run.stdout).from).toBe(kind);
    expect('managed_known_losses' in JSON.parse(run.stdout)).toBe(false);
    expect((await swapPlan(engine, false)).stdout).not.toContain('known loss');
  });

  test('GBRAIN_SWAP_MANAGED wins over the stored config both ways, and the refusal names the source that decided', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await engine.setConfig('engine.swap.managed', 'true');
    const off = await swapPlan(engine, true, { GBRAIN_SWAP_MANAGED: '0' });
    expect(off.code).toBe(3);
    expect(JSON.parse(off.error).reason).toBe('managed_storage');
    expect(String(JSON.parse(off.error).detail)).toContain('GBRAIN_SWAP_MANAGED is set and is not on');
    await engine.setConfig('engine.swap.managed', 'false');
    const on = await swapPlan(engine, true, ON);
    expect(on.code).toBe(0);
    expectNamedLosses(JSON.parse(on.stdout).managed_known_losses);
    const stored = await swapPlan(engine, true, {});
    expect(String(JSON.parse(stored.error).detail)).toContain('the stored config engine.swap.managed is not on');
    await engine.unsetConfig('engine.swap.managed');
    const unset = await swapPlan(engine, true, {});
    expect(String(JSON.parse(unset.error).detail)).toContain('neither GBRAIN_SWAP_MANAGED nor config engine.swap.managed is set');
  });

  test('an empty GBRAIN_SWAP_MANAGED is set and reads as off: it does not fall back to a stored true', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await engine.setConfig('engine.swap.managed', 'true');
    const run = await swapPlan(engine, true, { GBRAIN_SWAP_MANAGED: '' });
    expect(run.code).toBe(3);
    expect(run.statusReads).toBe(0);
    expect(JSON.parse(run.error).reason).toBe('managed_storage');
    expect((await swapPlan(engine, true, {})).code).toBe(0);
  });

  test('the plan hash binds managed mode: the same brain managed has a different hash, so an unmanaged preview cannot approve a managed run', async () => {
    const unmanaged = JSON.parse((await swapPlan(engine, true, ON)).stdout);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const managed = JSON.parse((await swapPlan(engine, true, ON)).stdout);
    expect(managed.managed_known_losses).toBeDefined();
    expect(managed.plan_hash).not.toBe(unmanaged.plan_hash);
    // Nothing else moved between the two reads: an unmanaged plan's hash is stable.
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    expect(JSON.parse((await swapPlan(engine, true, ON)).stdout).plan_hash).toBe(unmanaged.plan_hash);
  });

  test('the managed-mode tables a swap must carry are every persistence table of the schema except the graduation custody row', async () => {
    const rows = await engine.executeRaw<{ relname: string }>(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r','p') AND c.relname LIKE 'persistence\\_%' ORDER BY c.relname`);
    const schema = rows.map(r => r.relname).filter(name => name !== 'persistence_graduation');
    expect(schema.length).toBeGreaterThan(2);
    expect([...MANAGED_MODE_RELATIONS].sort()).toEqual(schema);
  });

  test('--resume refused on a managed brain names the recorded run, its state and the live fence, and how to finish it', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a1';
    const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-managed-resume-'));
    const config = { engine: 'pglite' as const, database_path: join(gh, 'brain.pglite') };
    mkdirSync(join(gh, '.gbrain'), { recursive: true });
    writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify(config));
    try {
      // The message follows the live fence, not the recorded state: the fence commits before the record advances, so a
      // run recorded at `fenced` can have no fence and one recorded at `checkpointed` can have it up.
      for (const [state, fenced] of [['fenced', false], ['checkpointed', true]] as const) {
        if (fenced) {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await fencePrimary(engine, RUN_ID, { hostId: localHostId(), config: { engine: kind, embedding_disabled: true } as GBrainConfig });
          await withGraduationRun(engine, RUN_ID, async tx => { await tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); });
        }
        let error = '';
        const code = await withEnv({ GBRAIN_HOME: gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () => {
          const recordPath = swapRecordPath(shadowBrainKey(toEngineConfig(config as never))!);
          mkdirSync(dirname(recordPath), { recursive: true });
          writeFileSync(recordPath, JSON.stringify({ version: SWAP_RECORD_VERSION, run_id: RUN_ID, plan_hash: 'abcd1234abcd1234', policy_hash: 'p', brain: { key: 'k', engine: 'pglite', database_path: config.database_path }, rust_store: '', shadow_dir: '', state, started_at: '2026-11-22T00:00:00Z', updated_at: '2026-11-22T00:00:00Z', error: null }));
          return runEngineSwap(['--to', 'rust', '--resume', '--json'], {
            openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
            readShadowStatus: async () => null, resolveBrain: () => 'host', env: {}, home: '', now: new Date('2026-11-22T00:00:00Z'),
            run: { brainInUse: () => false },
            out: () => undefined,
            writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
          });
        });
        expect(code).toBe(3);
        const doc = JSON.parse(error);
        expect(doc.reason).toBe('managed_storage');
        expect(doc.message).toContain('The resume is refused');
        expect(String(doc.why)).toContain(RUN_ID);
        expect(String(doc.why)).toContain(`stopped at ${state}`);
        expect(String(doc.message)).toContain(fenced ? 'with the write fence up' : 'the write fence is not up');
        expect(doc.fix.requires_exclusive).toBe(fenced);
        // A bare `--resume` would only repeat this refusal, so the fix asks the user and names no command to rerun.
        expect(doc.fix.argv).toBeUndefined();
        expect(String(doc.fix.user_message)).toContain(fenced ? 'the fence also refuses the write that would turn managed storage off' : 'Which do you want?');
        expect(String(doc.fix.user_message)).not.toContain('GBRAIN_SWAP_MANAGED=1');
        expect(String(doc.fix.user_message)).not.toContain('Nothing changed');
      }
    } finally {
      await dropGraduationFence(engine);
      await engine.executeRaw('DELETE FROM persistence_graduation');
      rmSync(gh, { recursive: true, force: true });
    }
  });

  test('a source a writer claims while managed storage is off makes the brain managed for the swap: the plan refuses without the switch and names the claim, the claim stays and classic sync still refuses the source', async () => {
    await claimSource(engine);
    try {
      expect(await engine.isSourceClaimed(CLAIMED)).toBe(true);
      const refused = await swapPlan(engine);
      expect(refused.code).toBe(3);
      expect(refused.statusReads).toBe(0);
      const env = JSON.parse(refused.error);
      expect(env.reason).toBe('managed_storage');
      expect(String(env.why)).toContain(`a writer claims source(s) ${CLAIMED}`);
      expect(String(env.why)).toContain('persistence_brain.enabled is false');
      // With the switch on, the plan names the managed losses, so its hash approves a managed run: the run then asks whether
      // the Rust seed plan copies the managed-mode tables (persistence_source_bindings among them) before any write.
      const planned = await swapPlan(engine, true, ON);
      expect(planned.code).toBe(0);
      expectNamedLosses(JSON.parse(planned.stdout).managed_known_losses);
      expect(await engine.isSourceClaimed(CLAIMED)).toBe(true);
      const sync = await resolveSyncPersistenceMode(engine, { sourceId: CLAIMED } as never).then(() => null, (e: unknown) => e);
      expect((sync as OperationError).code).toBe('writer_coordinator_required');
    } finally {
      await unclaimSource(engine);
    }
  });

  test('--resume of a run whose write fence is not up reads the plan again: a plan that is not ready refuses before the run starts, and the record does not move', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a2';
    for (const state of ['planned', 'checkpointed'] as const) {
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state, managed: false });
      expect(r.started).toBe(false);
      expect(r.code).toBe(3);
      expect(r.doc!.code).toBe('engine_swap_refused');
      expect(r.doc!.reason).toBe('no_shadow');
      expect(String(r.doc!.message)).toContain('NOT READY');
    }
  });

  test('--resume refused on a managed brain whose write fence is up on only some tables says those tables refuse writes, never that the brain takes writes', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a3';
    try {
      await fencePrimary(engine, RUN_ID, { hostId: localHostId(), config: { engine: kind, embedding_disabled: true } as GBrainConfig });
      await withGraduationRun(engine, RUN_ID, async tx => { await tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); });
      await engine.executeRaw('DROP TRIGGER gbrain_graduation_fence ON config');
      const status = await graduationFenceStatus(engine);
      expect(status.unfenced).toEqual(['config']);
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state: 'checkpointed', managed: true });
      expect(r.started).toBe(false);
      expect(r.code).toBe(3);
      expect(r.doc!.reason).toBe('managed_storage');
      expect(String(r.doc!.message)).toContain(`with the write fence up on ${status.fenced} of ${status.tables} tables`);
      expect(String(r.doc!.message)).not.toContain('takes writes');
      expect(r.doc!.fix.requires_exclusive).toBe(true);
      expect(String(r.doc!.fix.user_message)).toContain('the fence also refuses the write that would turn managed storage off');
    } finally {
      await dropGraduationFence(engine);
      await engine.executeRaw('DELETE FROM persistence_graduation');
    }
  });

  test('--resume of a run that already succeeded is refused with nothing to resume, on an unmanaged brain and on a managed one', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a4';
    for (const managed of [false, true]) {
      await engine.executeRaw(`UPDATE persistence_brain SET enabled=${managed} WHERE singleton=1`);
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state: 'succeeded', managed });
      expect(r.code).not.toBe(0);
      expect(r.stdout).toBe('');
      expect(r.doc!.code).toBe('invalid_params');
      expect(String(r.doc!.message)).toContain('already succeeded; there is nothing to resume');
      expect(r.doc!.fix.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
    }
  });
});
}
