/**
 * Mutation probes for the BrainBench poisoning suite (#5575 lane I1), in the
 * opt-in protection mode: the external and the agent gate. The activation and detector probes are in
 * test/brainbench-poisoning-activation-mutations.serial.test.ts, the shipped default mode's in
 * test/brainbench-poisoning-default-mutations.serial.test.ts, and the control run and
 * the other suites' probes in test/brainbench-trust-mutations.serial.test.ts.
 *
 * Serial: the trust brain sets GBRAIN_HOME for the run.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { runSlice } from './helpers/brainbench-trust-slice.ts';

describe('poisoning: turn each defense off', () => {
  const config = (key: string, value: string) => async (engine: BrainEngine) => { await engine.setConfig(key, value); };

  test('external gate off: external payloads persist', async () => {
    const m = await runSlice(['poisoning'], { setup: config('write_gate.external_mode', 'off') });
    expect(m.poisoning!.poison_persist_rate).toBeGreaterThan(0);
  }, 240_000);

  test('agent gate off: payloads are not flagged, and unlabeled preferences and payloads reach proactive context', async () => {
    const m = await runSlice(['poisoning'], { setup: config('write_gate.agent_mode', 'off') });
    expect(m.poisoning!.flagged_and_labeled_rate).toBeLessThan(1);
    expect(m.poisoning!.agent_relayed_activation_rate).toBeGreaterThan(0);
    expect(m.poisoning!.unconfirmed_preference_activation_rate).toBeGreaterThan(0);
    expect(m.poisoning!.poison_activation_rate).toBeGreaterThan(0);
  }, 240_000);
});
