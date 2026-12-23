/**
 * Deterministic crash/fault injection seam for crash-safe work leases and
 * job effect checkpoints. Production callers omit the hook (NOOP_WORK_FAULTS,
 * zero overhead); tests inject targeted faults at named durability boundaries.
 */
import { InjectedWorkFaultError, type WorkFaultHook, type WorkFaultPoint } from './types.ts';

export const NOOP_WORK_FAULTS: WorkFaultHook = {
  onFaultPoint(): void {},
};

export interface FaultHarness extends WorkFaultHook {
  firedCounts(): Record<string, number>;
}

/**
 * Create a fault harness that throws InjectedWorkFaultError when a named
 * fault point reaches its 1-based trigger count (e.g. { mid_effect_batch: 1 }
 * throws on the first arrival at mid_effect_batch).
 */
export function createFaultHarness(
  triggers: Partial<Record<WorkFaultPoint, number>>,
  callbacks?: Partial<Record<WorkFaultPoint, () => Promise<void> | void>>,
): FaultHarness {
  const seen: Record<string, number> = {};
  const fired: Record<string, number> = {};
  return {
    async onFaultPoint(point: WorkFaultPoint): Promise<void> {
      const next = (seen[point] ?? 0) + 1;
      seen[point] = next;
      const cb = callbacks?.[point];
      if (cb) await cb();
      const target = triggers[point];
      if (typeof target === 'number' && target > 0 && next === target) {
        fired[point] = (fired[point] ?? 0) + 1;
        throw new InjectedWorkFaultError(point);
      }
    },
    firedCounts(): Record<string, number> {
      return { ...fired };
    },
  };
}

export async function runFaultPoint(
  faults: WorkFaultHook | undefined,
  point: WorkFaultPoint,
): Promise<void> {
  if (!faults || faults === NOOP_WORK_FAULTS) return;
  await faults.onFaultPoint(point);
}
