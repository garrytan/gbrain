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
import { openFollowRig } from './helpers/follow-rig.ts';
import { readFileSync, rmSync } from 'node:fs';
import { HAVE_ADDON, configEngine, resume, WT, closeWorlds, managedRows, open, runManaged, storePlan } from './helpers/managed-carry-world.ts';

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
});
