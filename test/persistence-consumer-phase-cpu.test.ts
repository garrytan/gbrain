/**
 * The consumer's timing fields say whether a slow phase was computing or waiting.
 *
 * 1. Protects: `phase_ms` and `phase_cpu_ms` on the resident consumer's `[persistence]` line and in its status
 *    snapshot (`PersistenceConsumer.phaseTiming` in consumer.ts; the CPU reading is phase-cpu.ts): how long the phase
 *    has run, and how much CPU this process's main thread used in that time.
 * 2. Fails when: the two fields are missing, or `phase_cpu_ms` stops being the thread's own CPU (for example it starts
 *    to follow wall time). Before this change the line carried `loop_lag_ms` only, and that reads the same for a
 *    process busy in its own code and for one the host did not run: a server that was starved of CPU for minutes and
 *    one stuck in a synchronous loop both logged a lag of minutes, and an operator could not tell which to fix.
 * 3. Existing coverage: persistence-consumer-log.test.ts pins `first_conn_ms`, `conn_wait_ms` and that `loop_lag_ms`
 *    is present; nothing reads the thread's CPU.
 * 4. No production seam: the phases run through the consumer's own `tick()` against an engine whose first statement
 *    either computes or waits, then fails.
 */
import { afterEach, expect, spyOn, test } from 'bun:test';
import { PersistenceConsumer } from '../src/core/persistence/consumer.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { spinCpuMs } from './helpers/cpu-time.ts';

const stderr: string[] = [];
let spy: ReturnType<typeof spyOn> | undefined;
afterEach(() => { spy?.mockRestore(); spy = undefined; stderr.length = 0; });

function captureStderr() {
  spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
}

const failure = () => Object.assign(new Error('synthetic storage failure'), { code: '08006' });

/** An engine whose every statement runs `work`, then fails; `during` runs inside the first one, while its phase is open. */
function engineThat(work: () => Promise<void> | void, during: () => void): BrainEngine {
  let first = true;
  return new Proxy({ kind: 'pglite' } as Record<string, unknown>, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (prop === 'then' || prop === 'onCheckout') return undefined;
      return async () => {
        await work();
        if (first) { first = false; during(); }
        throw failure();
      };
    },
  }) as unknown as BrainEngine;
}

/** One failing tick; the timing fields of its line and of the status snapshot taken inside the phase. */
async function failedPhase(work: () => Promise<void> | void) {
  let snapshot: Record<string, unknown> | null = null;
  let consumer: PersistenceConsumer | undefined;
  const engine = engineThat(work, () => { snapshot = (consumer!.status() as { phase: Record<string, unknown> | null }).phase; });
  captureStderr();
  consumer = new PersistenceConsumer(engine, { engine: 'pglite' }, async () => { throw failure(); }, { hostId: crypto.randomUUID() });
  try { await consumer.tick(); } finally { await consumer.stop(); }
  const line = stderr.find(entry => entry.startsWith('[persistence] phase=') && entry.includes('reason=08006'));
  expect(line).toBeDefined();
  const field = (name: string) => { const hit = new RegExp(` ${name}=(\\d+)`).exec(line!); return hit ? Number(hit[1]) : null; };
  return { line: line!, phaseMs: field('phase_ms'), cpuMs: field('phase_cpu_ms'), snapshot: snapshot as Record<string, unknown> | null };
}

test('a phase that computes reports the CPU it used', async () => {
  const { phaseMs, cpuMs, snapshot } = await failedPhase(() => spinCpuMs(200));
  expect(cpuMs).not.toBeNull();
  expect(phaseMs).not.toBeNull();
  expect(cpuMs!).toBeGreaterThanOrEqual(190);
  // Wall time is at least the CPU the one thread used.
  expect(phaseMs!).toBeGreaterThanOrEqual(cpuMs! - 5);
  expect(typeof snapshot?.phase_ms).toBe('number');
  expect(snapshot?.phase_cpu_ms as number).toBeGreaterThanOrEqual(190);
});

test('a phase that waits reports far less CPU than time', async () => {
  const { phaseMs, cpuMs, snapshot } = await failedPhase(() => Bun.sleep(300));
  expect(cpuMs).not.toBeNull();
  expect(phaseMs!).toBeGreaterThanOrEqual(290);
  // The thread slept through the phase: whatever else ran on it, it used less than half of the phase's time.
  expect(cpuMs!).toBeLessThan(150);
  expect(snapshot?.phase_ms as number).toBeGreaterThanOrEqual(290);
  expect(snapshot?.phase_cpu_ms as number).toBeLessThan(150);
});
