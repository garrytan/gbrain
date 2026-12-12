/**
 * The sync's held-move plan on Postgres (held-fact-move.ts `planningView`) ends holdingHome's writer-binding read at the
 * plan's deadline.
 *
 * 1. Protects: #6318, a lock another session holds never keeps the sync past its preparation budget. The plan's raw reads
 *    take the deadline as `timeoutMs`; the binding read (`getWorktreeBinding`, a typed Postgres member that runs through
 *    `preparationRead`) takes it only from `withReadDeadline`, so the view must run it under the plan's deadline, and a
 *    binding read cut off there rejects as a PreparationDeadlineError like every other planned read.
 * 2. Fails when: the view passes getWorktreeBinding straight to the engine, so it runs with no read deadline and waits on
 *    a lock for as long as the lock lasts.
 * 3. Existing coverage: test/held-move-plan-gst2497.test.ts (a config-table lock; never reaches the binding read).
 * 4. Real seams: moveRuledSharedHeld, planHeldMoves, heldFactTarget, holdingHome, persistence/ownership.ts
 *    getWorktreeBinding and the view itself; the engine is a recording stand-in that reports `kind: 'postgres'` so the
 *    view is installed (it runs on PGLite CI).
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { moveRuledSharedHeld } from '../src/core/facts/held-fact-move.ts';
import { ReadDeadlineError, readDeadline } from '../src/core/read-deadline.ts';
import { PreparationDeadlineError } from '../src/core/persistence/bounded-reads.ts';
import { resetSyncPreparationBudget } from '../src/core/persistence/sync-waivers.ts';

class Stop extends Error {}

function recordingEngine(binding: () => never) {
  const seen: Array<number | undefined> = [];
  const own: Record<string, unknown> = {
    kind: 'postgres',
    getConfig: async () => null,
    executeRaw: async () => [],
    resolveAliases: async () => new Map(),
    heldMoveDue: async () => true,
    // One held row on the shared holding page whose entity is a bare two-word name with no page: the plan resolves it
    // (heldFactTarget, a miss) and then asks holdingHome where it lives, which reads the writer binding first.
    listHeldMoveRows: async () => [{ id: 1, source_id: 'default', entity_slug: 'Acme Example', fact: 'A held fact.', kind: 'fact',
      visibility: 'world', page_exists: true, from_slug: 'memory/unattributed' }],
    listStruckHeldRows: async () => [],
    heldTargetPageLive: async () => false,
    getWorktreeBinding: async () => { seen.push(readDeadline()); binding(); },
  };
  const engine = new Proxy(own, { get(target, key) {
    if (typeof key !== 'string' || key in target || key === 'then') return target[key as string];
    return async () => [];
  }, has: (target, key) => typeof key === 'string' && key !== 'then' }) as unknown as BrainEngine;
  return { engine, seen };
}

describe('the held-move plan bounds the writer-binding read (planningView)', () => {
  test('the binding read runs under the plan deadline', async () => {
    resetSyncPreparationBudget();
    const { engine, seen } = recordingEngine(() => { throw new Stop('stop at the binding read'); });
    const before = Date.now();
    await expect(moveRuledSharedHeld(engine, 'default')).rejects.toBeInstanceOf(Stop);
    expect(seen.length).toBe(1);
    expect(seen[0]).toEqual(expect.any(Number));
    expect(seen[0]!).toBeGreaterThan(before);
  });

  test('a binding read cut off at the deadline rejects the plan as a preparation deadline', async () => {
    resetSyncPreparationBudget();
    const { engine } = recordingEngine(() => { throw new ReadDeadlineError(); });
    await expect(moveRuledSharedHeld(engine, 'default')).rejects.toBeInstanceOf(PreparationDeadlineError);
  });
});
