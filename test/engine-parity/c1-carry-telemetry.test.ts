/**
 * C1 carry parity: the search telemetry flush lands on every arm (PGLite always; Postgres with DATABASE_URL; Rust
 * through test/engine-parity/harness.ts). A search buffers a telemetry bucket; the flush writes it to the brain, and
 * the stats read gives it back.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: after a keyword search and a flush, the brain holds one keyword_search lookup row with the same mode,
 *    intent, count and sums on every arm; a second search and flush adds to the same row; a brain with no search
 *    holds none (the control).
 *  - Regression: the flush wrote through executeRaw, which a Rust brain refuses (it has no raw_sql). The flush
 *    swallows each bucket's error, so every search on a Rust brain lost its telemetry with no sign.
 *  - Why existing coverage misses it: test/search-telemetry.test.ts runs on PGLite only, and the parity files read
 *    the engine members directly, never the writer's flush.
 *  - Seam: the count. Real engines; the search is the engine's keyword search, and the count is the call the `search`
 *    operation makes after it (ops/search.ts stampKeywordRows: `recordLookupTelemetry(engine, keyword_search)`); the
 *    flush is the writer's own (`getTelemetryWriter(engine).flush()`). The operation itself is not run here: its
 *    response meta also reads the held-file coverage through raw SQL (persistence/held-reads.ts readHeldCoverage),
 *    which a Rust brain refuses and the meta swallows, and this file's strict arm fails on any caught refusal.
 *    first_seen/last_seen are clock values and are compared by presence only.
 *  - The Postgres statement is byte-identical: the engine member runs the flush's old text with the same parameters
 *    in the same order (engine-sql/telemetry.ts RECORD_SEARCH_TELEMETRY_SQL).
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { getTelemetryWriter, KEYWORD_SEARCH_TELEMETRY_MODE, recordLookupTelemetry } from '../../src/core/search/telemetry.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, selected } = parityArms(testBackends());
const TODAY = () => new Date().toISOString().slice(0, 10);

/** The keyword_search rows of today's window, with the clock columns reduced to presence. */
async function lookupRows(engine: BrainEngine) {
  const rows = await engine.readSearchStats(TODAY());
  return rows.filter(r => r.mode === KEYWORD_SEARCH_TELEMETRY_MODE).map(r => ({
    mode: r.mode, intent: r.intent, count: Number(r.count), sum_results: Number(r.sum_results), sum_tokens: Number(r.sum_tokens),
    sum_budget_dropped: Number(r.sum_budget_dropped), cache_hit: Number(r.cache_hit), cache_miss: Number(r.cache_miss),
    sum_rank1_score: Number(r.sum_rank1_score), count_rank1: Number(r.count_rank1), rank1_lt_solid: Number(r.rank1_lt_solid),
    rank1_solid: Number(r.rank1_solid), rank1_high: Number(r.rank1_high), seen: Boolean(r.first_seen) && Boolean(r.last_seen),
  }));
}

describe('C1 carry: the search telemetry flush', () => {
  parityTest('a keyword search and a flush leave one keyword_search lookup row; a second search adds to it; no search leaves none', {
    methods: ['setConfig', 'putPage', 'searchKeyword', 'readSearchStats'],
  }, async (engine) => {
    // The C1 brain: `gbrain init --no-embedding` (embeddings off; the vector arm is not part of this case).
    await engine.setConfig('embedding_disabled', 'true');
    const before = await lookupRows(engine);
    await engine.putPage('notes/widget-co', { type: 'note', title: 'Widget Co', compiled_truth: 'Widget Co makes quasarneedle parts.', timeline: '' });
    const search = async () => {
      const found = await engine.searchKeyword('quasarneedle', { limit: 10 });
      recordLookupTelemetry(engine, KEYWORD_SEARCH_TELEMETRY_MODE);
      return found.map(h => h.slug);
    };
    const hits = await search();
    await getTelemetryWriter(engine).flush();
    const first = await lookupRows(engine);
    await search();
    await getTelemetryWriter(engine).flush();
    const second = await lookupRows(engine);
    // The positive effect on every arm: the first flush wrote one row, and the second added its count to the same row.
    expect({ before: before.length, first: first.length, second: second.length, doubled: second[0]?.count === 2 * (first[0]?.count ?? -1) })
      .toEqual({ before: 0, first: 1, second: 1, doubled: true });
    return { before, hits, first, second };
  });

});

// The case is served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-telemetry.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 1, refused: 0, diverged: 0 });
});
