/**
 * The ways a managed carry refuses before it fences the primary, and the one way out once it has
 * (src/core/engine-swap/run.ts, plan.ts, gates.ts, managed-carry.ts, abort.ts).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a managed brain that cannot finish its swap: a refusal the carry already
 * knows about must come while the primary still takes writes, and a refusal that can only come behind the write fence must
 * have an exit. (2) Fails when the shared skill publication refusal comes only behind the fence, when a shadow store reseeded
 * after the pre-copy leaves the run refusing behind the fence for good, when a mismatch the carry can see before the fence
 * waits for the fence, or when `--abort` leaves the primary fenced, loses data or changes a run it does not own.
 * (3) engine-swap-managed-carry-run.serial.test.ts covers the carry that finishes; nothing else covers these exits.
 * (4) Seams: as there (in-process shadow child, injected route probe).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { planEngineSwap, managedRunGate, type ManagedGatePhase } from '../src/core/engine-swap/plan.ts';
import { blockerRefusal } from '../src/core/engine-swap/gates.ts';
import { readSwapRecord } from '../src/core/engine-swap/record.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { CarryError } from '../src/core/engine-swap/managed-carry.ts';
import { refuseGitCanonicalMismatch, unadoptedPublicationOwners } from '../src/core/engine-swap/managed-carry-publication.ts';
import { readGraduationRow } from '../src/core/persistence/graduation-schema.ts';
import { fencePrimary, primaryFenceState } from '../src/core/engine-swap/fence.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { REAL_FS, type SwapFs, type SwapRecord } from '../src/core/engine-swap/record.ts';
import { runEngineSwap, type EngineSwapCliDeps } from '../src/commands/engine-swap.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { withEnv } from './helpers/with-env.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openFollowRig } from './helpers/follow-rig.ts';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HAVE_ADDON, type World, configEngine, editRecord, killOnce, primaryCount, resume, WT, closeWorlds, managedRows, open, runManaged, storePlan } from './helpers/managed-carry-world.ts';

// The addon guard in this file, where the addon job's census reads it (scripts/trunk/addon-job-census.ts): with
// GBRAIN_TEST_RUST_ADDON_REQUIRED=1 a missing addon is an error, not a skip.
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error('GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but the Rust addon is not built; run bun run rust:build');


/** `gbrain engine swap --to rust --abort` against the world's config, home and primary (the primary stays open for the checks after). */
async function abort(w: World, extra: string[] = [], over: Partial<EngineSwapCliDeps> = {}): Promise<{ code: number; stdout: string; error: string }> {
  let stdout = '';
  let error = '';
  const code = await withEnv({ GBRAIN_HOME: w.home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, () => runEngineSwap(['swap', '--to', 'rust', '--abort', ...extra], {
    openEngine: async () => Object.assign(Object.create(w.primary), { disconnect: async () => undefined }) as BrainEngine,
    home: w.home, resolveBrain: () => 'host', cliBrain: null,
    out: t => { stdout += t; }, err: () => undefined,
    writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
    run: { brainInUse: () => false, storeFence: (op, runId) => w.rig.rpc('swapFence', { op, runId }) },
    ...over,
  }));
  return { code, stdout, error };
}

/** Stops the run right after the record that marks the pre-copy done is on disk. */
const killAfterPrecopy = (): SwapFs => {
  let armed = true;
  return { ...REAL_FS, rename: (from, to) => {
    const stop = armed && to.endsWith('run.json') && (JSON.parse(readFileSync(from, 'utf8')) as SwapRecord).managed_carry?.precopy.done === true;
    REAL_FS.rename(from, to);
    if (stop) { armed = false; throw new Error('killed'); }
  } };
};
const canWrite = (primary: PGLiteEngine, n: number): Promise<unknown> => primary.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, gen_random_uuid())`, [WT(n)]);
const noTracking = async (primary: PGLiteEngine): Promise<boolean> => (await primary.executeRaw<{ s: string | null }>(`SELECT to_regnamespace('gbrain_carry')::text AS s`))[0]!.s === null;

(HAVE_ADDON ? describe : describe.skip)('the managed carry refuses before the fence what it can see before the fence', () => {
  afterEach(closeWorlds);

  test('a shared skill publication the Rust store could not adopt is a plan blocker and refuses the run before the checkpoint, with the primary writable', async () => {
    const w = await open({ managedSwapEnv: '1' });
    await managedRows(w.primary, { publication: 'unregistered' });
    const plan = await planEngineSwap(w.primary, { managedSwapEnv: '1' });
    expect(plan.blockers.map(b => b.reason)).toEqual(['shared_publication_unadopted']);
    expect(String(blockerRefusal(plan.blockers[0]!).message)).toContain('shared skill publication');
    const refused = await runManaged(w);
    expect((refused as OperationError).reason).toBe('verification_incomplete');
    expect(String((refused as OperationError).message)).toContain('shared skill publication');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('planned');
    expect(stopped.error!.code).toBe('carry_shared_publication_not_adopted');
    expect(stopped.checkpoint).toBeUndefined();
    expect((await primaryFenceState(w.primary, stopped.run_id)).state).toBe('down');
    await w.primary.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, gen_random_uuid())`, [WT(5)]);
  }, 240_000);

  test('a shared skill publication whose owners are registered is no blocker, and the run finishes with the flag adopted', async () => {
    const w = await open({ managedSwapEnv: '1' });
    await managedRows(w.primary, { publication: 'registered' });
    const plan = await planEngineSwap(w.primary, { managedSwapEnv: '1' });
    expect(plan.blockers).toEqual([]);
    expect(await runManaged(w)).toBeNull();
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('succeeded');
  }, 240_000);

  test('the fence transaction refuses an owner that lost its registration after the drain gate, and the fence rolls back with it', async () => {
    const w = await open({ managedSwapEnv: '1' });
    await managedRows(w.primary, { publication: 'registered' });
    const gate = managedRunGate('1', async () => storePlan(w), true);
    const phases: string[] = [];
    const watching = Object.assign(async (engine: BrainEngine, phase: ManagedGatePhase) => {
      phases.push(phase);
      await gate(engine, phase);
      // The owner hands the worktree over after the drain gate passed: only the gate inside the fence can still see it.
      if (phase === 'before_drain') await w.primary.executeRaw('DELETE FROM persistence_writer_protocols');
    }, { carryPlan: () => gate.carryPlan() });
    const runId = '00000000-0000-4000-8000-0000000000aa';
    const refused = await fencePrimary(w.primary, runId, { hostId: w.deps.hostId, config: w.deps.config, gate: watching }).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(CarryError);
    expect((refused as CarryError).code).toBe('carry_shared_publication_not_adopted');
    expect(phases).toEqual(['before_drain', 'in_fence']);
    expect((await primaryFenceState(w.primary, runId)).state).toBe('down');
    expect(await readGraduationRow(w.primary)).toBeNull();
    await w.primary.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, gen_random_uuid())`, [WT(5)]);
  }, 240_000);

  test('a live source with a local path and no binding refuses the same way', async () => {
    const w = await open({ managedSwapEnv: '1' });
    await managedRows(w.primary, { publication: 'unbound' });
    expect(await unadoptedPublicationOwners(w.primary)).toBe(1);
    const refused = await runManaged(w);
    expect((refused as OperationError).reason).toBe('verification_incomplete');
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('planned');
  }, 240_000);
  test('a git_canonical_brain count that disagrees with the sources refuses before the checkpoint, with the primary writable', async () => {
    const w = await open({ managedSwapEnv: '1' });
    await managedRows(w.primary, { publication: 'registered' });
    await w.primary.transaction(async tx => {
      await tx.executeRaw(`SET LOCAL session_replication_role = replica`);
      await tx.executeRaw(`UPDATE git_canonical_brain SET strict_sources = 2 WHERE singleton = 1`);
    });
    expect(await refuseGitCanonicalMismatch(w.primary).then(() => null, (e: unknown) => e)).toBeInstanceOf(CarryError);
    const refused = await runManaged(w);
    expect((refused as OperationError).reason).toBe('verification_incomplete');
    expect(String((refused as OperationError).message)).toContain('git_canonical_brain.strict_sources is 2');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('planned');
    expect(stopped.error!.code).toBe('carry_git_canonical_mismatch');
    expect(stopped.checkpoint).toBeUndefined();
    expect((await primaryFenceState(w.primary, stopped.run_id)).state).toBe('down');
    await w.primary.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, gen_random_uuid())`, [WT(5)]);
  }, 240_000);

  test('a Rust store seeded again after the pre-copy gets the managed copy again, and the run finishes instead of refusing behind the fence for good', async () => {
    let armed = true;
    const fs: SwapFs = { ...REAL_FS, rename: (from, to) => {
      const stop = armed && to.endsWith('run.json') && (JSON.parse(readFileSync(from, 'utf8')) as SwapRecord).managed_carry?.precopy.done === true;
      REAL_FS.rename(from, to);
      if (stop) { armed = false; throw new Error('killed'); }
    } };
    const w = await open({ managedSwapEnv: '1', fs });
    await managedRows(w.primary, { publication: 'registered' });
    expect((await runManaged(w) as OperationError).reason).toBe('verification_incomplete');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('checkpointed');
    expect(stopped.managed_carry!.precopy.done).toBe(true);
    // The shadow store is seeded again (a reseed after a failed follow, a restored backup): none of the copy is in it.
    const dir = w.deps.shadowDir;
    await w.rig.close();
    rmSync(dir, { recursive: true, force: true });
    w.rig = await openFollowRig(w.primary, w.addon, dir, 'pglite');
    const refused = await resume(w);
    expect(refused).toBeNull();
    const done = readSwapRecord(w.deps.recordPath)!;
    expect(done.state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
    expect(done.managed_carry!.seed_id).toBe(w.rig.seedId);
  }, 240_000);

  test('--abort frees a primary a run left fenced on a row the Rust store cannot carry exactly, and the swap then runs again to its end', async () => {
    const w = await open({ managedSwapEnv: '1', fs: killAfterPrecopy() });
    await managedRows(w.primary, { publication: 'registered' });
    expect((await runManaged(w) as OperationError).reason).toBe('verification_incomplete');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    // A number with a trailing zero lands between the pre-copy and the fence: the store would round it, so it refuses it.
    await w.primary.transaction(async tx => {
      await tx.executeRaw(`SET LOCAL session_replication_role = replica`);
      await tx.executeRaw(`UPDATE persistence_requests SET outcome = '{"price": 1.50}'::jsonb`);
    });
    const stuck = await resume(w);
    expect((stuck as OperationError).reason).toBe('verification_incomplete');
    expect(String((stuck as OperationError).why)).toContain('--abort');
    expect((await primaryFenceState(w.primary, stopped.run_id)).state).toBe('up');
    await expect(canWrite(w.primary, 7)).rejects.toThrow();

    const aborted = await abort(w);
    expect(aborted.code).toBe(0);
    expect(aborted.stdout).toContain('aborted');
    expect((await primaryFenceState(w.primary, stopped.run_id)).state).toBe('down');
    await canWrite(w.primary, 7);
    expect(await noTracking(w.primary)).toBe(true);
    expect((await readGraduationRow(w.primary))!.state).toBe('abandoned');
    expect(readSwapRecord(w.deps.recordPath)).toBeNull();
    expect(await w.rig.rpc('swapFence', { op: 'read', runId: stopped.run_id })).toBeNull();
    // Nothing was lost: the brain holds what it held, the offending row included.
    expect(await primaryCount(w.primary, 'persistence_requests')).toBe(1);

    // A repeat is no work, and says so.
    const again = await abort(w);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('nothing to abort');

    // The row is fixed (a number the store keeps), and a new run takes the brain to Rust.
    await w.primary.transaction(async tx => {
      await tx.executeRaw(`SET LOCAL session_replication_role = replica`);
      await tx.executeRaw(`UPDATE persistence_requests SET outcome = '{}'::jsonb`);
    });
    await w.primary.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [WT(7)]);
    // The Rust store still holds the aborted run's carried rows and refuses another run's carry: it is seeded again first.
    expect(String((await runManaged(w) as OperationError).message)).toContain('invalid_state');
    const dir = w.deps.shadowDir;
    await w.rig.close();
    rmSync(dir, { recursive: true, force: true });
    w.rig = await openFollowRig(w.primary, w.addon, dir, 'pglite');
    // The refused run left its record (and its change tracking) behind: it is given up too, then the swap runs.
    expect((await abort(w)).code).toBe(0);
    expect(await noTracking(w.primary)).toBe(true);
    expect(await runManaged(w)).toBeNull();
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('succeeded');
  }, 240_000);

  test('--abort frees a primary fenced behind a reseeded store whose copy the record trusts, and refuses a run past authority or a config that moved', async () => {
    const w = await open({ managedSwapEnv: '1', fs: killAfterPrecopy() });
    await managedRows(w.primary, { publication: 'registered' });
    expect((await runManaged(w) as OperationError).reason).toBe('verification_incomplete');
    const dir = w.deps.shadowDir;
    await w.rig.close();
    rmSync(dir, { recursive: true, force: true });
    w.rig = await openFollowRig(w.primary, w.addon, dir, 'pglite');
    // A record an earlier build wrote trusts its copy for any store: it names the new seed, so the copy is not made again.
    editRecord(w, r => { r.managed_carry.seed_id = w.rig.seedId; });
    const stuck = await resume(w);
    expect(String((stuck as OperationError).message)).toContain('the managed carry stopped: ');
    const record = readSwapRecord(w.deps.recordPath)!;
    // The store holds none of the copy, so its finish refuses behind the fence (here: no owner registered in the empty store).
    expect(record.error!.code).toMatch(/^carry_/);
    expect((await primaryFenceState(w.primary, record.run_id)).state).toBe('up');

    // The config moved to the Rust store: the abort refuses and changes nothing.
    const configPath = join(w.home, '.gbrain', 'config.json');
    const original = readFileSync(configPath, 'utf8');
    writeFileSync(configPath, JSON.stringify({ engine: 'rust', database_path: w.deps.rustStore }));
    const moved = await abort(w);
    expect(moved.code).not.toBe(0);
    expect(moved.error).toContain('no longer names the old primary');
    writeFileSync(configPath, original);
    // A run past authority is not aborted either.
    editRecord(w, r => { r.state = 'switched'; });
    const past = await abort(w);
    expect(past.code).not.toBe(0);
    expect(past.error).toContain('has not moved authority');
    editRecord(w, r => { r.state = record.state; });
    expect((await primaryFenceState(w.primary, record.run_id)).state).toBe('up');
    expect(readSwapRecord(w.deps.recordPath)).not.toBeNull();

    expect((await abort(w, ['--json'])).stdout).toContain('"aborted": true');
    expect((await primaryFenceState(w.primary, record.run_id)).state).toBe('down');
    await canWrite(w.primary, 8);
    expect(await noTracking(w.primary)).toBe(true);
  }, 240_000);

  test('a run that cannot remove its change tracking after the cutover is not reported finished, and --resume removes it and finishes', async () => {
    const w = await open({ managedSwapEnv: '1' });
    await managedRows(w.primary);
    // The run is killed right after the cutover; then something that is not the tracking's own lands in its schema, and the
    // removal refuses to drop what it did not create.
    w.deps.onStep = killOnce(step => step === 'primary_cutover');
    expect(String((await runManaged(w) as Error).message)).toBe('killed');
    await w.primary.executeRaw('CREATE TABLE gbrain_carry.stray (x int)');
    const refused = await resume(w);
    expect((refused as OperationError).reason).toBe('verification_incomplete');
    expect(String((refused as OperationError).message)).toContain('change tracking could not be removed');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('switched');
    expect(stopped.error!.code).toBe('carry_tracking_drop_failed');
    await w.primary.executeRaw('DROP TABLE gbrain_carry.stray');
    expect(await resume(w)).toBeNull();
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('succeeded');
    expect(await noTracking(w.primary)).toBe(true);
  }, 240_000);
});
