/**
 * Mention coverage counts a page once when it was written in the same
 * millisecond as the last count (mentions/coverage.ts) on PGLite.
 *
 * Protects: the saved count (`pending`) already holds every unscanned page
 * written before `counted_at`; coverage adds only pages written at or after
 * it. counted_at is stored to the microsecond, so the "since" bound must keep
 * the microseconds. Regression: the bound was cut to whole milliseconds, so a
 * page written 0.4 ms before the count was counted twice (pending 2, not 1).
 * A page written at the count's exact microsecond still counts as due.
 *
 * The times are set with SQL, so no test depends on how fast writes run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readMentionCoverage } from '../src/core/mentions/coverage.ts';
import { mentionBrain, page, resetMentionBrain, sweep } from './helpers/mention-brain.ts';

let engine: PGLiteEngine;

beforeAll(async () => { engine = await mentionBrain(); }, 120_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetMentionBrain(engine); });

const COUNTED_AT = '2026-01-01T00:00:00.000900Z';

/** One scanned page and one written after the sweep; the status row counts the new page at COUNTED_AT. */
async function countedBrain(lateWrite: string): Promise<void> {
  await page(engine, 'companies/acme', 'company', 'Acme Example', 'A company.');
  await sweep(engine);
  await page(engine, 'notes/late', 'note', 'Late note', 'Acme Example came by.');
  await engine.executeRaw("UPDATE pages SET updated_at = $1::text::timestamptz WHERE slug = 'notes/late'", [lateWrite]);
  await engine.executeRaw(
    "UPDATE mention_index_status SET state = 'pending', pending = 1, counted_at = $1::text::timestamptz WHERE source_id = 'default'", [COUNTED_AT]);
}

describe('a page written in the same millisecond as the count', () => {
  test('written 0.4 ms before the count: counted once, in the saved count', async () => {
    await countedBrain('2026-01-01T00:00:00.000500Z');
    expect(await readMentionCoverage(engine, ['default'])).toMatchObject({ state: 'pending', pending_pages: 1 });
  });

  test('written at the count\'s exact microsecond: still due (counted twice, never missed)', async () => {
    await countedBrain(COUNTED_AT);
    expect(await readMentionCoverage(engine, ['default'])).toMatchObject({ state: 'pending', pending_pages: 2 });
  });

  test('written 0.1 ms after the count: due', async () => {
    await countedBrain('2026-01-01T00:00:00.001000Z');
    expect(await readMentionCoverage(engine, ['default'])).toMatchObject({ state: 'pending', pending_pages: 2 });
  });
});
