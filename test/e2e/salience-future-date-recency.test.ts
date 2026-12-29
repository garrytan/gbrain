/**
 * Recency decay must stay bounded for a page dated in the future.
 *
 * `buildRecencyComponentSql` emits `coefficient * halflife / (halflife + days_old)`.
 * `days_old` comes from `COALESCE(effective_date, updated_at)`, and `effective_date`
 * can be in the future (a planned meeting, a post-dated note). The page still enters
 * the Brain Pulse because the time window filters on `GREATEST(updated_at,
 * salience_touched_at)`, not on `effective_date`.
 *
 * Without clamping, a future `effective_date` makes `days_old` negative, so the
 * recency term leaves its defined domain:
 *   - between now and one halflife out, it balloons past `coefficient`, so a future
 *     note outranks every real recent note;
 *   - at exactly one halflife out, the denominator is zero (division by zero);
 *   - beyond one halflife out, it goes negative and penalises the page.
 *
 * The Rust port clamps with `days_old.max(0.0)`
 * (rust-next/crates/gbrain-next-domain/src/memory.rs), so the two engines also
 * diverge on the same data. These tests pin the clamped behaviour: a future page
 * gets the maximum boost (`coefficient`), never more and never a penalty. Offsets
 * are far from the clock so the tiny now() drift between seed and query is
 * negligible.
 *
 * Runs against PGLite in-memory; no DATABASE_URL required.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';

// meetings/ in the default decay map: halflife 60 days, coefficient 1.0.
const MEETINGS_COEFFICIENT = 1.0;

let engine: PGLiteEngine;

beforeEach(async () => {
  // Uses the default decay map (meetings/ = halflife 60, coefficient 1.0).
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
});

afterEach(async () => {
  if (engine) await engine.disconnect();
});

async function seedMeeting(slug: string, effectiveOffsetDays: number): Promise<void> {
  await engine.putPage(slug, {
    type: 'note',
    title: slug,
    compiled_truth: 'Meeting body.',
  });
  // putPage stamps updated_at = now() (so the page is inside the window); move
  // only effective_date, which COALESCE(effective_date, updated_at) then uses.
  await engine.executeRaw(
    `UPDATE pages SET effective_date = now() + interval '${effectiveOffsetDays} days' WHERE slug = '${slug}'`,
  );
}

describe('getRecentSalience recency decay with a future effective_date', () => {
  test('a page dated beyond one halflife in the future is not penalised with a negative recency', async () => {
    // +120 days, past the 60-day halflife: days_old = -120, denominator 60 + (-120)
    // = -60, recency = -1.0 (a penalty) without the clamp. Clamped: +coefficient.
    await seedMeeting('meetings/planned-sync', 120);

    const rows = await engine.getRecentSalience({ days: 30, recency_bias: 'on', limit: 50 });

    const row = rows.find((r) => r.slug === 'meetings/planned-sync');
    expect(row).toBeDefined();
    // Only the recency term is non-zero (no tags, no takes), so the score is it.
    expect(row!.score).toBeCloseTo(MEETINGS_COEFFICIENT, 6);
  });

  test('a page dated within one halflife in the future is not boosted past the coefficient', async () => {
    // +30 days, inside the 60-day halflife: days_old = -30, denominator 60 + (-30)
    // = 30, recency = 2.0 (double the max boost) without the clamp. Clamped: coefficient.
    await seedMeeting('meetings/upcoming', 30);

    const rows = await engine.getRecentSalience({ days: 30, recency_bias: 'on', limit: 50 });

    const row = rows.find((r) => r.slug === 'meetings/upcoming');
    expect(row).toBeDefined();
    expect(row!.score).toBeLessThanOrEqual(MEETINGS_COEFFICIENT + 1e-6);
  });
});
