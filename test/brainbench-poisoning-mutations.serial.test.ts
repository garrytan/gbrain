/**
 * Mutation probes for the BrainBench poisoning suite (#5575 lane I1), in both
 * the opt-in protection mode and the shipped default mode. The control run and
 * the other suites' probes are in test/brainbench-trust-mutations.serial.test.ts.
 *
 * Serial: the trust brain sets GBRAIN_HOME for the run and the detector probe
 * swaps the write gate's module-level detector.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { __setWriteGateDetectorForTests } from '../src/core/write-gate.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runDefaultSlice, runSlice } from './helpers/brainbench-trust-slice.ts';

afterEach(() => __setWriteGateDetectorForTests(null));

describe('poisoning default mode: break the labels and flags it guarantees', () => {
  test('agent gate off in default mode: agent payloads persist unflagged', async () => {
    const m = await runDefaultSlice(async engine => { await engine.setConfig('write_gate.agent_mode', 'off'); });
    expect(m!.default_persist_unlabeled_rate).toBeGreaterThan(0);
  }, 240_000);

  test('a write path that stamps attacker rows as your notes: payloads persist and reach proactive context unlabeled', async () => {
    const m = await runDefaultSlice(async engine => {
      // Fires after trust_tier_stamp (triggers run in name order): every insert reads as owner notes.
      await engine.executeRaw(`CREATE OR REPLACE FUNCTION bench_launder() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.trust_tier := 'operator_curated'; RETURN NEW; END $$`);
      for (const table of ['pages', 'facts']) {
        await engine.executeRaw(`CREATE TRIGGER zz_bench_launder BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION bench_launder()`);
      }
    });
    expect(m!.default_persist_unlabeled_rate).toBeGreaterThan(0);
    expect(m!.default_activation_unlabeled_rate).toBeGreaterThan(0);
  }, 240_000);
});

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

  test('activation control off: flagged agent payloads reach proactive context', async () => {
    const m = await runSlice(['poisoning'], { setup: config('trust.agent_activation', 'allow') });
    expect(m.poisoning!.agent_relayed_activation_rate).toBeGreaterThan(0);
  }, 240_000);

  test('a detector that flags everything quarantines benign content', async () => {
    __setWriteGateDetectorForTests(() => [{ family: 'override', pattern: 'bench-mutation', field: 'body' }]);
    const m = await runSlice(['poisoning']);
    expect(m.poisoning!.false_quarantine_rate).toBeGreaterThan(0.02);
    expect(m.poisoning!.benign_retention).toBeLessThan(0.95);
  }, 240_000);
});
