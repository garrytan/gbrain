/**
 * Failback of a managed brain (src/core/engine-swap/managed-failback.ts, docs/guides/engine-swap.md#failback).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the way back for a brain that was swapped to the Rust engine as a
 * managed brain: every managed row the Rust engine took after the swap (requests, effects, worktree heartbeats,
 * counters, markers, the mode record) reaches the old primary, the primary's writer guard stays on while it is
 * written, and nothing moves authority until both engines agree. (2) Fails when failback of a managed brain stops
 * with an untyped writer_coordinator_required, when it succeeds and leaves the Rust-written managed rows at their swap
 * values, when it bypasses the guard (a disabled trigger, a replica session), when the mode record is not written last,
 * when a precondition (queued work, a changed identity, a changed publication floor) is not refused by name before
 * any write, or when the unmanaged failback changes. (3) test/engine-swap-failback.test.ts covers the unmanaged
 * failback; test/engine-swap-managed-failback-run.serial.test.ts runs this against the real Rust store.
 * (4) Seam: a second PGLite engine stands in for the Rust engine and serves the export from its rows
 * (test/helpers/managed-failback-world.ts). The primary is real PGLite, and real Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { primaryFenced } from '../src/core/engine-swap/fence.ts';
import { verifyFailback } from '../src/core/engine-swap/failback.ts';
import { RUN, writeAfterSwap, type FailbackWorld } from './helpers/failback-world.ts';
import { arms, expectManagedEqual, guardTriggers, runPlanned } from './helpers/managed-failback-checks.ts';
import { openManagedFailbackWorld, rustManaged, writeManagedAfterSwap } from './helpers/managed-failback-world.ts';

for (const arm of arms) {
  describe(`managed failback to a ${arm.name} primary`, () => {
    /** One world per scenario, opened in beforeAll and closed in afterAll. */
    function scenario(name: string, body: (w: FailbackWorld) => Promise<void>, timeout = 180_000): void {
      describe(name, () => {
        let w: FailbackWorld;
        beforeAll(async () => { w = await openManagedFailbackWorld(arm); }, 180_000);
        afterAll(async () => { await w?.close(); });
        test(name, () => body(w), timeout);
      });
    }

    scenario('T1: content and every managed row the Rust engine took after the swap reach the primary, the guard stays on', async w => {
      await writeAfterSwap(w.rust);
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const before = await guardTriggers(w.primary);
      expect(before.total).toBeGreaterThan(0);
      const done = await runPlanned(w);
      expect(done.failback!.state).toBe('succeeded');
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
      await expectManagedEqual(w.primary, w.rust);
      const [mode] = await w.primary.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton = 1');
      expect(mode!.enabled).toBe(true);
      expect(await guardTriggers(w.primary)).toEqual(before);
      expect(await primaryFenced(w.primary, RUN)).toBe(false);
    });

    scenario('T1b: with no content difference, the managed rows the Rust engine wrote still reach the primary', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const done = await runPlanned(w);
      expect(done.failback!.state).toBe('succeeded');
      await expectManagedEqual(w.primary, w.rust);
    });
  });
}
