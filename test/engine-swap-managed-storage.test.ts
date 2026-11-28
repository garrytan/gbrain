/**
 * The engine swap refuses a managed brain only where the Rust destination cannot hold it
 * (docs/guides/engine-swap.md#managed_storage).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a managed brain from a swap the Rust engine cannot finish. Slice 3 gave a
 * multi-user Rust store managed mode (I-5 leases, MULTIUSER_WITHHELD is empty), so a managed brain gets its plan with the
 * switch on or off. If a multi-user store withholds `managed_persistence` again (the test adds it to MULTIUSER_WITHHELD for
 * its own run), the swap would fail after the write fence is up, so it refuses with managed_storage before any criterion. (2) Fails when, with the switch
 * on, `gbrain engine swap --to rust --plan` shows a plan, reads a readiness criterion or writes anything for a brain
 * whose `persistence_brain.enabled` is true, when the refusal loses its reason, exit code, next step or guide anchor,
 * or when a managed brain with the switch off is refused; and when a managed plan does not name exactly the two Rust
 * known losses a managed brain can reach (RUST_ENGINE.md conflict rows 61a and 64, each with its raw read, with the switch
 * on or off; row 55a is closed) or an unmanaged plan starts carrying the field. (3) No existing test sets managed storage on a swap. (4) No
 * seam: a real PGLite brain (Postgres too when DATABASE_URL is set) and the real command; only the shadow status
 * reader is injected, to prove it is never called.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Capability } from '../src/core/engine-capabilities.ts';
import { MULTIUSER_WITHHELD } from '../src/core/rust-engine/store-capabilities.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { planEngineSwap } from '../src/core/engine-swap/plan.ts';
import { RUST_MULTIUSER_CONFIG_KEY } from '../src/core/rust-engine/multiuser-switch.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

interface Run { code: number; stdout: string; error: string; statusReads: number }

async function swapPlan(engine: BrainEngine, json = true, env: Record<string, string> = { GBRAIN_RUST_MULTIUSER: '1' }): Promise<Run> {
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

for (const kind of testBackends()) {
describe(`engine swap refuses a managed brain only where Rust cannot hold it (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; close = () => e.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close(); });
  beforeEach(async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  });

  /** Runs `run` while a multi-user store withholds managed mode (the gate the slice 3 lift emptied). */
  const withheld = async <T>(run: () => Promise<T>): Promise<T> => {
    (MULTIUSER_WITHHELD as Capability[]).push('managed_persistence');
    try { return await run(); } finally { (MULTIUSER_WITHHELD as Capability[]).splice(0); }
  };

  test('with multi-user mode on, a managed brain gets its plan: a multi-user Rust store holds managed storage on I-5 leases', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const before = await persistenceSnapshot(engine);
    const run = await swapPlan(engine);
    expect(run.error).toBe('');
    expect(run.code).toBe(0);
    expect(run.statusReads).toBe(1);
    expect(await persistenceSnapshot(engine)).toBe(before);
    // RUST_ENGINE.md conflict rows 61a and 64: a multi-user Rust store serves managed mode, so both raw reads are reachable.
    expectNamedLosses(JSON.parse(run.stdout).managed_known_losses);
    const text = await swapPlan(engine, false);
    expect(text.code).toBe(0);
    expectKnownLossLines(text.stdout);
  });

  test('a multi-user store that withholds managed mode again refuses with managed_storage, before any criterion is read, and nothing is written', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const before = await persistenceSnapshot(engine);
    const run = await withheld(() => swapPlan(engine));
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
    expect(String(env.fix.user_message)).toContain('in multi-user mode');
    // One switch answer: multi-user mode is on by either route, so the reason names both.
    expect(String(env.why)).toContain("multi-user mode is on (GBRAIN_RUST_MULTIUSER=1 or the brain's engine.rust.multiuser row)");
    expect(String(env.detail)).toContain('The current engine keeps authority; nothing was written.');
    expect(await persistenceSnapshot(engine)).toBe(before);
  });

  test('the human-readable refusal names managed storage and the guide', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const run = await withheld(() => swapPlan(engine, false));
    expect(run.code).toBe(3);
    expect(run.stdout).toBe('');
    expect(run.error).toContain('Error [engine_swap_refused]: The swap is refused: this brain uses managed storage, which the Rust engine does not support in multi-user mode');
    expect(run.error).toContain('Docs: https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
  });

  test('with multi-user mode off, a managed brain gets its plan: the Rust engine holds managed storage on one host', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const before = await persistenceSnapshot(engine);
    const run = await swapPlan(engine, true, {});
    expect(run.error).toBe('');
    expect(run.code).toBe(0);
    expect(run.statusReads).toBe(1);
    expect(JSON.parse(run.stdout).from).toBe(kind);
    // The same two losses on a single-host Rust brain (rows 61a and 64).
    expectNamedLosses(JSON.parse(run.stdout).managed_known_losses);
    expectKnownLossLines((await swapPlan(engine, false, {})).stdout);
    expect(await persistenceSnapshot(engine)).toBe(before);
  });

  test('an unmanaged brain still gets its plan', async () => {
    const run = await swapPlan(engine);
    expect(run.code).toBe(0);
    expect(run.statusReads).toBe(1);
    expect(JSON.parse(run.stdout).from).toBe(kind);
    expect('managed_known_losses' in JSON.parse(run.stdout)).toBe(false);
    expect((await swapPlan(engine, false)).stdout).not.toContain('known loss');
  });

  // One switch answer before the store opens (multiuser-switch.ts rustMultiuserOfBrain): the brain's config row alone
  // gives the managed_storage answer the environment switch gives.
  test('with multi-user mode on only through the config row, a store that withholds managed mode refuses as with the switch', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const byEnv = await withheld(() => swapPlan(engine));
    expect(JSON.parse(byEnv.error).reason).toBe('managed_storage');
    await engine.setConfig(RUST_MULTIUSER_CONFIG_KEY, 'true');
    try {
      const byRow = await withheld(() => swapPlan(engine, true, {}));
      expect({ code: byRow.code, stdout: byRow.stdout, error: byRow.error, statusReads: byRow.statusReads })
        .toEqual({ code: byEnv.code, stdout: '', error: byEnv.error, statusReads: 0 });
    } finally { await engine.unsetConfig(RUST_MULTIUSER_CONFIG_KEY); }
  });

  test('planEngineSwap with no destination reads the config row for the managed_storage answer', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await withEnv({ GBRAIN_RUST_MULTIUSER: undefined }, async () => {
      // Row off, switch off: a single-user Rust store holds managed storage, so the plan is built.
      expect((await withheld(() => planEngineSwap(engine, { now: new Date('2026-11-22T00:00:00Z') }))).to).toBe('rust');
      await engine.setConfig(RUST_MULTIUSER_CONFIG_KEY, '1');
      try {
        const refused = await withheld(() => planEngineSwap(engine, { now: new Date('2026-11-22T00:00:00Z') })).then(() => null, (e: { code?: string; reason?: string }) => ({ code: e.code, reason: e.reason }));
        expect(refused).toEqual({ code: 'engine_swap_refused', reason: 'managed_storage' });
      } finally { await engine.unsetConfig(RUST_MULTIUSER_CONFIG_KEY); }
    });
  });
});
}
