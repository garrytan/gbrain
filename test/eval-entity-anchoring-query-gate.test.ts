/**
 * Entity-anchored query retrieval gate 1 (evals/entity-anchoring/query-gate.ts):
 * offline plan/guard CLI behavior and preregistered gate decision logic.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { decideGate } from '../evals/entity-anchoring/query-gate.ts';
import { frontierModel } from '../src/core/eval/frontier-models.ts';

const SCRIPT = join(import.meta.dir, '..', 'evals', 'entity-anchoring', 'query-gate.ts');

describe('entity-anchoring query gate (offline plan & decision)', () => {
  test('--plan defaults reader_model to the newest Sonnet; --run refuses without --yes', async () => {
    const plan = Bun.spawn([process.execPath, SCRIPT, '--plan', '--json', '--seeds', '42', '--entities', '2'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const planOut = await new Response(plan.stdout).text();
    expect(await plan.exited).toBe(0);
    const parsed = JSON.parse(planOut);
    expect(parsed.mode).toBe('plan');
    expect(parsed.reader_model).toBe(frontierModel('anthropic/sonnet'));
    expect(parsed.est_usd).toBeGreaterThan(0);

    const refused = Bun.spawn([process.execPath, SCRIPT, '--run', '--max-usd', '0.01'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await refused.exited).toBe(3);
  });

  test('decideGate requires higher accuracy or lower lag with no accuracy regression', () => {
    const mk = (arm: string, accuracy: number, lag: number) => ({
      arm,
      reads_per_write: 1,
      accuracy,
      stale_wrong_rate: 0,
      freshness: { mean_lag_batches: lag, p90_lag_batches: lag },
    }) as any;

    expect(decideGate([{ seed: 42, summary: [mk('anchoring_on', 0.9, 1), mk('anchoring_off', 0.8, 1)] }]).pass).toBe(true);
    expect(decideGate([{ seed: 42, summary: [mk('anchoring_on', 0.8, 0.5), mk('anchoring_off', 0.8, 1)] }]).pass).toBe(true);
    expect(decideGate([{ seed: 42, summary: [mk('anchoring_on', 0.7, 0.5), mk('anchoring_off', 0.8, 1)] }]).pass).toBe(false);
  });
});
