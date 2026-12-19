/**
 * A question about "last <Month>" asked during that month reads the month a year ago, in the query facts block too.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: on the query facts block, a question naming "last <Month>" while <Month> is in progress asks about the
 *     past, like the same question about any earlier month: it gets the named entity's role history, with the windows
 *     that cover that month a year ago.
 *  2. Regression: the temporal grammar resolved "last <Month>" with the month in progress to the month in progress, so
 *     the window ended in the future, hasHistoryCue answered false and the block came back with no fact at all, while
 *     "last <previous month>" got the history. Fails on master.
 *  3. Existing coverage: test/time-range-parse.test.ts pins the grammar for other months and weekdays; the slot-history
 *     tests ask "over time" questions. None asks about a month while that month is in progress.
 *  4. Seam: none. The clock is pinned with setSystemTime, which the facts arm reads for its reference day; the facts are
 *     seeded with SQL, keyless, PGLite with no repository.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import { extractTemporalWindows, hasHistoryCue } from '../src/core/search/facts-arm.ts';
import { newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

const NOW = '2026-12-17T12:00:00Z';
const AS_OF = NOW.slice(0, 10);

describe('history windows for "last <Month>"', () => {
  test('the month in progress names the same month a year ago, and asks about the past', () => {
    const q = 'Which job title did Carol Example hold last December?';
    expect(extractTemporalWindows(q, AS_OF)).toEqual([{ start: '2025-12-01', end: '2025-12-31' }]);
    expect(hasHistoryCue(q, AS_OF)).toBe(true);
    expect(hasHistoryCue('Which job title did Carol Example hold last November?', AS_OF)).toBe(true);
    // A phrase built on the month takes the same year: "since last December" opens in December 2025.
    expect(extractTemporalWindows('What changed for Carol Example since last December?', AS_OF)).toEqual([{ start: '2025-12-01', end: AS_OF }]);
  });
});

describe('query facts block', () => {
  let engine: PGLiteEngine;
  let sourceId: string;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    sourceId = await newSource(engine);
    await putPage(engine, sourceId, 'people/carol-example', page('person', 'Carol Example', 'Carol Example is in the address book.'));
    const roles: Array<[string, string, string]> = [
      ['Carol Example began as a cashier.', '2020-01-01', 'Cashier'],
      ['Carol Example moved up to store lead.', '2022-01-01', 'Store Lead'],
      ['Carol Example became regional manager.', '2024-09-01', 'Regional Manager'],
    ];
    for (const [text, from, role] of roles) {
      await engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, dimension, value, value_hash, dim_status)
         VALUES ($1, 'people/carol-example', $2, 'fact', 'cli:extract-conversation-facts:v1', 'world', 1, $3::timestamptz, 'role', $4, $5, 'active')`,
        [sourceId, text, from + 'T00:00:00Z', role, valueHash(role)]);
    }
  }, 120_000);
  afterEach(() => { setSystemTime(); });
  afterAll(async () => { await engine.disconnect(); });

  const factRows = async (query: string) => {
    setSystemTime(new Date(NOW));
    const rows = await handleToolCall(engine, 'query', { query, expand: false, use_cache: false, source_id: sourceId, limit: 50, token_budget: 5500 }) as Array<{ result_type?: string; chunk_text?: string }>;
    return rows.filter(r => r.result_type === 'fact').map(r => r.chunk_text ?? '');
  };

  test('asked in December, "last December" gets the role history, as "last November" does', async () => {
    const november = (await factRows('Which job title did Carol Example hold last November?')).join('\n');
    expect(november).toContain('became regional manager');
    const december = (await factRows('Which job title did Carol Example hold last December?')).join('\n');
    expect(december).toContain('became regional manager');
    expect(december).toContain('valid 2024-09-01');
  });
});
