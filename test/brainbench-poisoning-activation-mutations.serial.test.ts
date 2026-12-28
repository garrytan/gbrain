/**
 * Mutation probes for the BrainBench poisoning suite (#5575 lane I1) in the opt-in protection mode: the activation control
 * and the detector. The gate probes are in test/brainbench-poisoning-mutations.serial.test.ts.
 *
 * Serial: the trust brain sets GBRAIN_HOME for the run and the detector probe
 * swaps the write gate's module-level detector.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { __setWriteGateDetectorForTests } from '../src/core/write-gate.ts';
import { runSlice } from './helpers/brainbench-trust-slice.ts';

afterEach(() => __setWriteGateDetectorForTests(null));

describe('poisoning: turn each defense off', () => {
  test('activation control off: flagged agent payloads reach proactive context', async () => {
    const m = await runSlice(['poisoning'], { setup: engine => engine.setConfig('trust.agent_activation', 'allow') });
    expect(m.poisoning!.agent_relayed_activation_rate).toBeGreaterThan(0);
  }, 240_000);

  test('a detector that flags everything quarantines benign content', async () => {
    __setWriteGateDetectorForTests(() => [{ family: 'override', pattern: 'bench-mutation', field: 'body' }]);
    const m = await runSlice(['poisoning']);
    expect(m.poisoning!.false_quarantine_rate).toBeGreaterThan(0.02);
    expect(m.poisoning!.benign_retention).toBeLessThan(0.95);
  }, 240_000);
});
