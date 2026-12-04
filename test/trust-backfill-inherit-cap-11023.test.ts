/**
 * #11023: a timeline row inheriting its page's tier is capped at operator_curated; the backfill never assigns
 * user_confirmed (the tier trigger refuses it). PGLite; synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { runTrustBackfill } from '../src/core/trust/backfill.ts';

describe('#11023 inherited tier cap', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('timeline row on a user_confirmed page projects at most operator_curated', async () => {
    const page = Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages(slug, type, title, compiled_truth) VALUES('notes/a', 'note', 'T', 'Body.') RETURNING id`))[0]!.id);
    await engine.executeRaw(`INSERT INTO timeline_entries(page_id, date, source, summary) VALUES($1, '2026-01-01', 'notes', 'x')`, [page]);
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
      `UPDATE pages SET trust_tier = 'user_confirmed' WHERE id = $1`, [page])));
    let outcome: unknown;
    try { outcome = await runTrustBackfill(engine, { dryRun: true }); } catch (e) { outcome = e; }
    const t = (outcome as any)?.tables?.find((x: any) => x.table === 'timeline_entries');
    expect(t?.projected?.user_confirmed).toBe(0);
  }, 120_000);
});
