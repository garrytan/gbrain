/**
 * Protects: a page dated in the future (a calendar entry) ranks as one dated today in get_recent_salience.
 * Fails when: its negative age divides by zero, lifts it above every page of today or turns its recency negative.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { DEFAULT_FALLBACK } from '../src/core/search/recency-decay.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') { ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase())); return; }
    const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
    engine = lite; close = () => lite.disconnect();
  }, 120_000);
  afterAll(() => close());

  test(`[${backend}] pages dated today and in the future score alike, an older one lower`, async () => {
    const days = { today: 0, soon: DEFAULT_FALLBACK.halflifeDays * 0.99, late: DEFAULT_FALLBACK.halflifeDays * 3, old: -DEFAULT_FALLBACK.halflifeDays };
    for (const [name, ahead] of Object.entries(days)) {
      await engine.putPage(`agenda/${name}`, { type: 'note', title: name, compiled_truth: 'An entry.' });
      await engine.executeRaw(`UPDATE pages SET effective_date = now() + $2::float8 * interval '1 day' WHERE slug = $1`, [`agenda/${name}`, ahead]);
    }
    const rows = await engine.getRecentSalience({ days: 14, recency_bias: 'on' });
    const score = (name: string) => Number(rows.find(row => row.slug === `agenda/${name}`)!.score);
    for (const name of ['soon', 'late']) expect(score(name)).toBeCloseTo(score('today'), 3);
    expect(score('today')).toBeCloseTo(DEFAULT_FALLBACK.coefficient, 3);
    expect(score('old')).toBeCloseTo(DEFAULT_FALLBACK.coefficient / 2, 3);
  }, 120_000);
}
