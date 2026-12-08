/**
 * What a managed failback refuses, by name and before it writes (src/core/engine-swap/managed-failback.ts managedPart,
 * docs/guides/engine-swap.md#failback_unavailable, #managed_storage).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the old primary from a managed copy that cannot be proved: unfinished work
 * on the Rust engine, a changed brain identity, publication or source identity, an export too large to hold, a switch left
 * off. (2) Fails when any of those starts a copy (the primary's managed rows or content change), when a refusal carries the
 * wrong reason or no managed reason word, when the plan and the run disagree, or when the switch off does not name stage
 * failback. (3) test/engine-swap-managed-failback.test.ts covers the copy; test/engine-swap-managed-failback-copy.test.ts
 * the copy's detail. (4) Seam: the stand-in Rust engine of test/helpers/managed-failback-world.ts.
 */
import { describe, expect } from 'bun:test';
import { primaryFenced } from '../src/core/engine-swap/fence.ts';
import { readSwapRecord } from '../src/core/engine-swap/record.ts';
import { planFailback, runFailback } from '../src/core/engine-swap/failback.ts';
import { withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { WRITER_ADMIN_LOCK_KEY } from '../src/core/persistence/admin-lock.ts';
import { RUN, type FailbackWorld } from './helpers/failback-world.ts';
import { arms, inHome, managedSnapshot, rejection, scenario } from './helpers/managed-failback-checks.ts';
import { execProtocol2, execReplica, insertRequest, REQ, WT } from './helpers/managed-failback-world.ts';

/** The plan and the run refuse with `reason`, the message names `word`, and nothing reached the primary. */
async function expectRefused(w: FailbackWorld, reason: string, word: string): Promise<void> {
  const before = await managedSnapshot(w.primary);
  const pages = await w.primary.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages');
  const planned = await rejection(inHome(w, () => planFailback(w.deps)));
  expect({ reason: planned.reason, named: planned.message.includes(word) }).toEqual({ reason, named: true });
  const ran = await rejection(inHome(w, () => runFailback(w.deps, 'anyhash')));
  expect({ reason: ran.reason, named: ran.message.includes(word) }).toEqual({ reason, named: true });
  expect(await managedSnapshot(w.primary)).toEqual(before);
  expect(await w.primary.executeRaw('SELECT count(*)::int AS n FROM pages')).toEqual(pages);
  expect(readSwapRecord(w.deps.recordPath)!.failback).toBeUndefined();
  expect(await primaryFenced(w.primary, RUN)).toBe(true);
}

for (const arm of arms) {
  describe(`managed failback refusals, ${arm.name} primary`, () => {
    // T6: unfinished work on the Rust engine, one blocker kind each.
    scenario(arm, 'T6: a queued request on the Rust engine refuses managed_not_drained', async w => {
      await insertRequest(w.rust, REQ(5), 'notes/queued', WT(1), 'queued');
      await expectRefused(w, 'failback_unavailable', 'managed_not_drained');
    });
    scenario(arm, 'T6: an effect under recovery refuses managed_not_drained', async w => {
      await execProtocol2(w.rust, `UPDATE persistence_effects SET recovery = '{"a": 1}'::jsonb`);
      await expectRefused(w, 'failback_unavailable', 'effect_recovery');
    });
    scenario(arm, 'T6: a binding of another host refuses managed_not_drained', async w => {
      await w.rust.executeRaw(`INSERT INTO persistence_host_bindings (worktree_id, host_id, local_path, coordination_path, git_durability)
        VALUES ($1::uuid, $2::uuid, '/other/example', '/other/example/.coordination', 'enabled')`, [WT(2), WT(77)]);
      await expectRefused(w, 'failback_unavailable', 'foreign_host_binding');
    });
    scenario(arm, 'T6: a locked writer administration refuses managed_not_drained', async w => {
      await w.rust.setConfig(WRITER_ADMIN_LOCK_KEY, JSON.stringify({ locked: true, set_at: '2026-11-25T00:00:00Z', host_id: null, generation: 1 }));
      await expectRefused(w, 'failback_unavailable', 'writer_admin_lock');
    });

    // T7: the other preconditions.
    scenario(arm, 'T7: a changed brain identity refuses managed_identity_changed', async w => {
      await w.rust.executeRaw('UPDATE persistence_brain SET brain_id = gen_random_uuid() WHERE singleton = 1');
      await expectRefused(w, 'failback_unavailable', 'managed_identity_changed');
    });
    scenario(arm, 'T7: a changed publication refuses managed_publication_changed', async w => {
      await execReplica(w.rust, 'UPDATE persistence_brain SET skill_bundles_enabled = true WHERE singleton = 1');
      await expectRefused(w, 'failback_unavailable', 'managed_publication_changed');
    });
    scenario(arm, 'T7: a source added on the Rust engine refuses managed_source_identity', async w => {
      await w.rust.executeRaw(`INSERT INTO sources (id, name) VALUES ('added-on-rust', 'added-on-rust')`);
      await expectRefused(w, 'failback_unavailable', 'managed_source_identity');
    });
    scenario(arm, 'T7: a source whose incarnation differs refuses managed_source_identity', async w => {
      await execReplica(w.rust, 'UPDATE persistence_source_bindings SET source_incarnation = gen_random_uuid()');
      await expectRefused(w, 'failback_unavailable', 'managed_source_identity');
    });
    scenario(arm, 'T7: an export over the cap refuses managed_unbounded', async w => {
      await expectRefused(w, 'failback_unavailable', 'managed_unbounded');
    }, () => ({ managedMaxRows: 1 }));

    // T8: the managed-swap switch.
    scenario(arm, 'T8: the switch off refuses managed_storage at stage failback and names how to turn it on', async w => {
      const before = await managedSnapshot(w.primary);
      const runs: Array<() => Promise<unknown>> = [() => planFailback(w.deps), () => runFailback(w.deps, 'anyhash')];
      for (const run of runs) {
        const error = await rejection(inHome(w, run));
        expect(error.code).toBe('engine_swap_refused');
        expect(error.reason).toBe('managed_storage');
        expect(error.message).toContain('Failback is refused');
        expect(`${error.why} ${error.fix?.user_message}`).toContain('GBRAIN_SWAP_MANAGED=1');
        expect(`${error.why} ${error.fix?.user_message}`).toContain('engine.swap.managed');
        expect(error.why).toContain('The Rust engine keeps authority');
      }
      expect(await managedSnapshot(w.primary)).toEqual(before);
    }, () => ({ managedSwitchEnv: '' }));
    scenario(arm, 'T8: the switch on through config.engine.swap.managed lets the plan and the run through', async w => {
      // The primary is fenced at cutover, so its config is written as the swap run.
      await withGraduationRun(w.primary, RUN, tx => tx.setConfig('engine.swap.managed', 'true'));
      await w.rust.setConfig('engine.swap.managed', 'true');
      const plan = await inHome(w, () => planFailback(w.deps));
      expect(plan.managed?.carried.length).toBe(13);
      const done = await inHome(w, () => runFailback(w.deps, plan.plan_hash));
      expect(done.failback!.state).toBe('succeeded');
    }, () => ({ managedSwitchEnv: undefined }));
  });
}
