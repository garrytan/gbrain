/**
 * The end date of a trajectory window includes that whole day.
 *
 * Contract: `TrajectoryOpts.until` is an inclusive bound (src/core/engine.ts), given as YYYY-MM-DD or a full ISO time.
 *   `gbrain founder scorecard` with no `--until` ends its window today, so a reading saved today is in it.
 * Regression: a bare day is compared as that day's midnight, so every reading of the last day that carries a time is
 *   dropped: one saved with no date (its time is when it was saved), or one read from a conversation. The scorecard,
 *   whose default end is today, always misses today's readings and calls the value before them the latest.
 * Why existing coverage misses it: test/engine-find-trajectory.test.ts asks for an end date with no reading on it.
 * Synthetic content only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { runFounder } from '../src/commands/founder-scorecard.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const ENTITY = 'companies/traj-until-example';
for (const kind of testBackends()) describe(kind, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 60_000);

  afterAll(async () => { await close?.(); });

  beforeEach(async () => { await engine.executeRaw('DELETE FROM facts WHERE entity_slug = $1', [ENTITY]); });

  /** A typed reading; `at` null leaves it undated, as `remember` does when no date is given. */
  async function reading(value: number, at: string | null): Promise<void> {
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, source, valid_from, claim_metric, claim_value, claim_unit, claim_period, visibility)
       VALUES ('default', $1, $2, 'fact', 'test', $3::text::timestamptz, 'mrr', $4, 'USD', 'monthly', 'private')`,
      [ENTITY, `MRR is ${value}`, at, value]);
  }

  const values = async (window: { since?: string; until?: string }) =>
    (await engine.findTrajectory({ entitySlug: ENTITY, kind: 'metric', remote: false, ...window })).map(p => p.value);

  describe('findTrajectory: the end of the window', () => {
    test('a bare end day includes the readings of that day that carry a time', async () => {
      await reading(50_000, '2026-03-31T00:00:00Z');
      await reading(60_000, '2026-06-30T00:00:00Z');
      await reading(70_000, '2026-06-30T15:30:00Z');
      await reading(80_000, '2026-07-01T00:00:00Z');
      expect(await values({ since: '2026-01-01', until: '2026-06-30' })).toEqual([50_000, 60_000, 70_000]);
    });

    test('control: an end given as a time stays exact', async () => {
      await reading(60_000, '2026-06-30T00:00:00Z');
      await reading(70_000, '2026-06-30T15:30:00Z');
      expect(await values({ until: '2026-06-30T12:00:00Z' })).toEqual([60_000]);
      expect(await values({ until: '2026-06-30T15:30:00Z' })).toEqual([60_000, 70_000]);
    });

    test('founder scorecard with no --until counts a reading saved today', async () => {
      const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
      await reading(50_000, monthAgo);
      await reading(80_000, null);
      const lines: string[] = [];
      const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
      try {
        await runFounder(engine, ['scorecard', ENTITY, '--json']);
      } finally {
        log.mockRestore();
      }
      const card = JSON.parse(lines.join('\n')) as { consistency: { typed_facts: number }; growth_trajectory: Array<{ metric: string; direction: string }> };
      expect(card.consistency.typed_facts).toBe(2);
      expect(card.growth_trajectory).toMatchObject([{ metric: 'mrr', direction: 'up' }]);
    });
  });
});
