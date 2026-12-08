/**
 * BrainEngine parity — populated part 6.8 doctor reads.
 *
 * Contract: countUnlinkedFactStats and countFactRelinkOutcomes (unlinked-facts.ts), plus
 * readExtractRollup7d (extraction-sync.ts), agree on PGLite, PostgreSQL and the Rust store.
 * The only additional declared members are typed fixture writers/readers. This deliberately
 * excludes the broader historical facts-doctor suite and listClosedConsolidationTies (part 7.5).
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';

const { parityTest } = parityArms(testBackends());
const TERMINAL = 'cli:extract-conversation-facts:terminal:v2';

async function fact(engine: BrainEngine, text: string, extra: Partial<NewFact> = {}): Promise<number> {
  return (await engine.insertFact({ fact: text, source: 'chat', ...extra }, { source_id: 'default' })).id;
}

describe('engine parity: part 6.8 doctor populated reads', () => {
  parityTest('countUnlinkedFactStats counts populated active facts and inferred tiers', { methods: ['countUnlinkedFactStats', 'insertFact', 'expireFact'] }, async (engine) => {
    await fact(engine, 'inferred from page', { context: 'entity inferred from page' });
    await fact(engine, 'inferred from mention', { context: 'entity inferred from mention', entity_slug: 'people/a' });
    await fact(engine, 'plain');
    await fact(engine, 'audit', { source: TERMINAL });
    await fact(engine, 'assistant', { attributed_to: 'assistant' });
    const expired = await fact(engine, 'expired', { context: 'entity inferred from page' });
    await engine.expireFact(expired);

    const stats = await engine.countUnlinkedFactStats({ sourceIds: ['default'], auditSources: [TERMINAL], hasAttempts: false });
    const none = await engine.countUnlinkedFactStats({ sourceIds: [], auditSources: [TERMINAL], hasAttempts: false });
    expect(stats).toEqual({ facts: 3, unlinked: 2, no_subject: 0, conversation_unresolved: 0, inferred_page: 1, inferred_mention: 1 });
    expect(none?.facts).toBe(0);
    return { stats, none };
  });

  parityTest('countUnlinkedFactStats counts populated relink outcomes', { methods: ['countUnlinkedFactStats', 'insertFact', 'upsertFactRelinkAttempt'] }, async (engine) => {
    const noSubject = await fact(engine, 'no subject');
    const unresolved = await fact(engine, 'unresolved');
    await engine.upsertFactRelinkAttempt('default', { factId: noSubject, outcome: 'no_subject', reason: 'no_subject', tier: 'model', model: null, targetSlug: null, runId: null });
    await engine.upsertFactRelinkAttempt('default', { factId: unresolved, outcome: 'conversation_unresolved', reason: 'ambiguous', tier: 'mention', model: null, targetSlug: null, runId: null });

    const stats = await engine.countUnlinkedFactStats({ sourceIds: ['default'], auditSources: [TERMINAL], hasAttempts: true });
    expect(stats).toMatchObject({ facts: 2, unlinked: 2, no_subject: 1, conversation_unresolved: 1 });
    return stats;
  });

  parityTest('countFactRelinkOutcomes groups populated supported outcomes and tiers', { methods: ['countFactRelinkOutcomes', 'upsertFactRelinkAttempt'] }, async (engine) => {
    const put = (factId: number, outcome: string, tier: string | null) =>
      engine.upsertFactRelinkAttempt('default', { factId, outcome, reason: null, tier, model: null, targetSlug: null, runId: null });
    await put(1, 'no_subject', 'model');
    await put(2, 'linked', 'mention');
    await put(3, 'linked', 'mention');
    await put(4, 'linked', null);
    await put(5, 'deduped', 'model');
    await put(6, 'conversation_unresolved', 'mention');

    const rows = await engine.countFactRelinkOutcomes(['default']);
    const none = await engine.countFactRelinkOutcomes([]);
    expect(rows).toEqual([
      { outcome: 'linked', tier: 'mention', n: 2 },
      { outcome: 'linked', tier: null, n: 1 },
      { outcome: 'no_subject', tier: 'model', n: 1 },
    ]);
    expect(none).toEqual([]);
    return { rows, none };
  });

  parityTest('readExtractRollup7d aggregates populated current UTC day rows by kind', { methods: ['readExtractRollup7d', 'upsertExtractRollupDay'] }, async (engine) => {
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const put = (kind: string, source_id: string, offset: number, cost_usd: number, halt_count: number, eval_pass_count: number,
      eval_fail_count: number, round_completed_count: number, expected_limit_count: number, rollup_write_failures: number) =>
      engine.upsertExtractRollupDay({ kind, source_id, day: day(offset), cost_usd, halt_count, eval_pass_count, eval_fail_count,
        round_completed_count, expected_limit_count, rollup_write_failures, halt_reason: halt_count ? 'provider' : null });

    await put('atoms', 'default', -1, 1.25, 1, 2, 1, 3, 4, 1);
    await put('atoms', 'default', -1, 0.75, 0, 3, 2, 4, 5, 2);
    await put('atoms', 'other', -3, 2, 2, 5, 3, 6, 7, 3);
    await put('brief', 'default', -7, 4, 0, 7, 8, 9, 10, 11);
    await put('old', 'default', -8, 100, 100, 100, 100, 100, 100, 100);

    const compact = (rows: Awaited<ReturnType<typeof engine.readExtractRollup7d>>) => rows.map(({ last_updated_at, ...row }) => ({
      ...row,
      last_updated_at: last_updated_at instanceof Date || typeof last_updated_at === 'string',
    }));
    const expected = [
      { kind: 'atoms', cost_7d_usd: 4, eval_pass_count: 10, eval_fail_count: 6, halt_count: 3, round_completed_count: 13,
        expected_limit_count: 16, rollup_write_failures: 6, last_updated_at: true, last_halt_age_days: 1 },
      { kind: 'brief', cost_7d_usd: 4, eval_pass_count: 7, eval_fail_count: 8, halt_count: 0, round_completed_count: 9,
        expected_limit_count: 10, rollup_write_failures: 11, last_updated_at: true, last_halt_age_days: null },
    ];
    const withExpected = compact(await engine.readExtractRollup7d(true));
    const withoutExpected = compact(await engine.readExtractRollup7d(false));
    expect(withExpected).toEqual(expected);
    expect(withoutExpected).toEqual(expected.map(row => ({ ...row, expected_limit_count: 0 })));
    return { withExpected, withoutExpected };
  });
});
