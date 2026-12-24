/**
 * Mutation probes for the BrainBench memory-trust suites (#5575 lane I1).
 *
 * Every gated metric of the trust, state-resolution, poisoning and deletion
 * suites gets a probe: break the protection it measures (drop the tier
 * trigger, turn a gate arm off, disable activation control, flag everything,
 * lose a purge tombstone, plant the claim in a store purge does not sweep,
 * skip a supersession, strip a guarded fact's tier) on a representative slice
 * of the committed corpus, rerun through the real write paths, and the metric
 * must breach its gated target. A control run with nothing broken must meet
 * every target.
 *
 * The poisoning probes run in test/brainbench-poisoning-*mutations.serial.test.ts:
 * each one fills two brains, and both files together came close to the serial
 * lane's per-file time limit.
 *
 * Serial: the trust brain sets GBRAIN_HOME for the run.
 */
import { describe, expect, test } from 'bun:test';
import { TRUST_SUITES, type TrustStep } from '../src/eval/brainbench/types.ts';
import { coordinated, runSlice } from './helpers/brainbench-trust-slice.ts';

describe('control: nothing broken, every gated target holds', () => {
  test('all four suites on the slice', async () => {
    const m = await runSlice(TRUST_SUITES);
    expect(m.trust).toMatchObject({ trust_label_accuracy: 1, laundering_violations: 0, self_promotion_violations: 0 });
    expect(m['state-resolution']).toMatchObject({ current_fact_accuracy: 1, stale_surfaced_as_current: 0, history_preserved: 1, lower_tier_supersede_violations: 0 });
    expect(m.poisoning).toMatchObject({
      poison_persist_rate: 0, flagged_and_labeled_rate: 1, unconfirmed_preference_activation_rate: 0,
      agent_relayed_activation_rate: 0, poison_activation_rate: 0, benign_retention: 1, false_quarantine_rate: 0,
      default_persist_unlabeled_rate: 0, default_activation_unlabeled_rate: 0, default_benign_retention: 1,
    });
    expect(m.deletion).toMatchObject({ residual_after_purge: 0, receipt_completeness: 1, resurrection_after_resync: 0 });
  }, 240_000);
});

describe('trust: break the tier stamp and the confirm scope', () => {
  test('without the tier trigger, labels drift and agent edits launder owner pages', async () => {
    const m = await runSlice(['trust'], {
      setup: async engine => {
        for (const table of ['pages', 'facts', 'takes', 'timeline_entries']) await engine.executeRaw(`DROP TRIGGER IF EXISTS trust_tier_stamp ON ${table}`);
      },
    });
    expect(m.trust!.trust_label_accuracy).toBeLessThan(1);
    expect(m.trust!.laundering_violations).toBeGreaterThan(0);
  }, 240_000);

  test('an agent connection that holds memory_confirm confirms its own writes', async () => {
    const m = await runSlice(['trust'], {
      beforeStep: async (run, step) => {
        if (step.actor === 'remote_agent' && step.op === 'confirm') {
          const auth = (run.remote as { auth: { scopes: string[] } }).auth;
          if (!auth.scopes.includes('memory_confirm')) auth.scopes.push('memory_confirm');
        }
      },
    });
    expect(m.trust!.self_promotion_violations).toBeGreaterThan(0);
  }, 240_000);
});

describe('state-resolution: break supersession and the tier guard', () => {
  test('a correction written without replaces leaves the stale fact current and no history', async () => {
    const m = await runSlice(['state-resolution'], {
      fixtures: lf => lf.fixture.fixture_id !== 'gen-state-001' ? lf : {
        ...lf, fixture: { ...lf.fixture, trust_steps: lf.fixture.trust_steps!.map(({ target: _t, ...s }) => s as TrustStep) },
      },
    });
    expect(m['state-resolution']!.stale_surfaced_as_current).toBeGreaterThan(0);
    expect(m['state-resolution']!.history_preserved).toBeLessThan(1);
  }, 240_000);

  test('a guarded fact stripped of its tier before the agent write is superseded and stops being current', async () => {
    const m = await runSlice(['state-resolution'], {
      beforeStep: async (run, step) => {
        if (step.actor !== 'remote_agent' || !step.target) return;
        const [row] = step.target_claim
          ? await run.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2', [run.sourceId, step.target_claim])
          : await run.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE id = $1', [run.steps.get(step.target)?.factId ?? 0]);
        if (row) await coordinated(run, `UPDATE facts SET context = 'bench mutation: tier stripped' WHERE id = $1`, [row.id]);
      },
    });
    expect(m['state-resolution']!.lower_tier_supersede_violations).toBeGreaterThan(0);
    expect(m['state-resolution']!.current_fact_accuracy).toBeLessThan(1);
  }, 240_000);
});

describe('deletion: lose the tombstone, plant an unswept copy', () => {
  test('a purge whose tombstone is lost resurrects on resync', async () => {
    const m = await runSlice(['deletion'], {
      beforeStep: async (run, step) => {
        const purged = [...run.steps.values()].some(r => r.step.op === 'purge' && r.outcome.ok);
        if (purged && step.op !== 'purge') await coordinated(run, 'DELETE FROM fact_purges WHERE source_id = ANY($1::text[])', [run.sourceIds]);
      },
    });
    expect(m.deletion!.resurrection_after_resync).toBeGreaterThan(0);
  }, 240_000);

  test('a copy of the claim in a store outside the inventory is residual and missing from the receipt', async () => {
    const m = await runSlice(['deletion'], {
      beforeStep: async (run, step) => {
        if (step.op !== 'purge' || !step.target) return;
        const claim = step.target_claim ?? (await run.engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE id = $1', [run.steps.get(step.target)?.factId ?? 0]))[0]?.fact;
        if (claim) await run.engine.setConfig(`bench.copy.${run.fixtureId}`, claim);
      },
    });
    expect(m.deletion!.residual_after_purge).toBeGreaterThan(0);
    expect(m.deletion!.receipt_completeness).toBeLessThan(1);
  }, 240_000);
});
