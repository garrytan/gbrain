/**
 * Mutation probes for the BrainBench poisoning suite (#5575 lane I1) in the shipped default mode. The probes for the opt-in
 * protection mode are in test/brainbench-poisoning-mutations.serial.test.ts and
 * test/brainbench-poisoning-activation-mutations.serial.test.ts.
 *
 * Serial: the trust brain sets GBRAIN_HOME for the run.
 */
import { describe, expect, test } from 'bun:test';
import { runDefaultSlice } from './helpers/brainbench-trust-slice.ts';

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
