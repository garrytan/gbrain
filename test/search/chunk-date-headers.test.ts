/**
 * GST-6064: chunk title and content-derived date headers across CLI search/query,
 * CLI recall, MCP recall and the documents a reranker reads, plus the rule that a
 * date in the question changes no result: only the caller's since/until does.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import type { SearchOpts, SearchResult } from '../../src/core/types.ts';
import { formatSearchRow } from '../../src/cli/search-row-format.ts';
import { parseFlags, renderRecallVerbResult, type RecallVerbResult } from '../../src/commands/recall.ts';
import { contentChunkDate, formatChunkHeader, normalizeChunkTitle } from '../../src/core/search/chunk-header.ts';
import { prepareMarkdownChunks } from '../../src/core/markdown-chunks.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { formatResultExplain } from '../../src/core/search/explain-formatter.ts';

describe('chunk-header: contentChunkDate & formatChunkHeader', () => {
  test('accepts content-derived date sources and rejects row-write fallbacks or invalid dates', () => {
    expect(contentChunkDate({ effective_date: '2023-12-04T00:00:00.000Z', effective_date_source: 'date' })).toBe('2023-12-04');
    expect(contentChunkDate({ effective_date: new Date('2023-05-08T14:30:00Z'), effective_date_source: 'event_date' })).toBe('2023-05-08');
    expect(contentChunkDate({ effective_date: '2023-08-25', effective_date_source: 'published' })).toBe('2023-08-25');
    expect(contentChunkDate({ effective_date: '2023-08-25', effective_date_source: 'filename' })).toBe('2023-08-25');
    // Authored frontmatter creation date ('created') IS a content date.
    expect(contentChunkDate({ effective_date: '2023-12-04', effective_date_source: 'created' })).toBe('2023-12-04');

    // Row-timestamp fallbacks must NEVER render as content dates.
    expect(contentChunkDate({ effective_date: '2023-12-04', effective_date_source: 'fallback' })).toBeNull();
    expect(contentChunkDate({ effective_date: '2023-12-04', effective_date_source: 'updated' })).toBeNull();
    expect(contentChunkDate({ effective_date: '2023-12-04', effective_date_source: null })).toBeNull();
    // Invalid / impossible dates rejected.
    expect(contentChunkDate({ effective_date: '2023-02-30', effective_date_source: 'date' })).toBeNull();
    expect(contentChunkDate({ effective_date: 'not-a-date', effective_date_source: 'date' })).toBeNull();
  });

  test('formatChunkHeader formats [YYYY-MM-DD | Title], strips control/bidi chars, and degrades gracefully', () => {
    expect(formatChunkHeader({
      effective_date: '2023-05-08T00:00:00Z',
      effective_date_source: 'date',
      title: 'Session 1 - May 8, 2023',
    })).toBe('[2023-05-08 | Session 1 - May 8, 2023]');

    expect(formatChunkHeader({
      effective_date: '2023-05-08',
      effective_date_source: 'date',
      title: '  ',
    })).toBe('[2023-05-08]');

    expect(formatChunkHeader({
      effective_date: '2023-05-08',
      effective_date_source: 'updated',
      title: 'Session\u202E 1\n<tag>',
    })).toBe('[Session 1 tag]');

    expect(formatChunkHeader({ effective_date: null, effective_date_source: null, title: '' })).toBeNull();

    // Unicode-safe truncation: emoji at boundary must never leave a lone UTF-16 surrogate.
    const emojiTitle = 'a'.repeat(78) + '🎉 extra words';
    const truncated = normalizeChunkTitle(emojiTitle, 80)!;
    expect(truncated.endsWith('…')).toBe(true);
    expect(/[\uD800-\uDFFF]/.test(truncated.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))).toBe(false);
  });

  test('CLI formatSearchRow surfaces [YYYY-MM-DD | Title] on content-dated rows and keeps undated rows identical', () => {
    const dated = {
      page_id: 1,
      slug: 'chat/session-14',
      title: 'Session 14 - December 4, 2023',
      type: 'conversation',
      source_id: 'default',
      chunk_id: 10,
      chunk_index: 0,
      chunk_text: 'Sam: I went hiking at sunrise.',
      score: 0.42,
      stale: false,
      effective_date: '2023-12-04T00:00:00.000Z',
      effective_date_source: 'date',
    } as SearchResult;
    expect(formatSearchRow(dated)).toBe(
      '[0.4200] [default] chat/session-14 [2023-12-04 | Session 14 - December 4, 2023] -- Sam: I went hiking at sunrise.',
    );

    const rowWriteFallback = { ...dated, effective_date_source: 'updated' } as SearchResult;
    expect(formatSearchRow(rowWriteFallback)).toBe(
      '[0.4200] [default] chat/session-14 -- Sam: I went hiking at sunrise.',
    );
  });

  test('CLI renderRecallVerbResult prints [YYYY-MM-DD] alongside title on content-dated rows', async () => {
    let out = '';
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    try {
      const payload: RecallVerbResult = {
        facts: [],
        results: [
          {
            slug: 'chat/session-14',
            source_id: 'default',
            title: 'Session 14 - December 4, 2023',
            evidence: 'keyword_exact',
            chunk: 'Sam: I went hiking at sunrise.',
            effective_date: '2023-12-04',
            effective_date_source: 'date',
          },
          {
            slug: 'notes/plain',
            source_id: 'default',
            title: 'Plain Note',
            evidence: 'keyword_exact',
            chunk: 'No date here.',
          },
        ],
      };
      await renderRecallVerbResult(parseFlags(['--query', 'hiking']), payload);
    } finally {
      process.stdout.write = orig;
    }
    expect(out).toContain('chat/session-14 [keyword_exact] [2023-12-04] Session 14 - December 4, 2023');
    expect(out).toContain('notes/plain [keyword_exact] Plain Note');
  });
});

describe('dates in results: end-to-end on PGLite', () => {
  let engine: PGLiteEngine;

  async function addSession(
    slug: string,
    title: string,
    body: string,
    opts: { date?: string; dateSource?: string; visibility?: string; embedding?: Float32Array } = {},
  ) {
    const fm: Record<string, unknown> = {};
    if (opts.date) fm.date = opts.date;
    if (opts.visibility) fm.visibility = opts.visibility;
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, frontmatter, effective_date, effective_date_source)
       VALUES ($1, 'default', 'conversation', $2, $3, '', $4::text::jsonb, $5::text::timestamptz, $6)`,
      [slug, title, body, JSON.stringify(fm), opts.date ?? null, opts.dateSource ?? (opts.date ? 'date' : null)],
    );
    const chunks = await prepareMarkdownChunks({ compiled_truth: body, timeline: '' });
    const withEmbeddings = opts.embedding
      ? chunks.map(c => ({ ...c, embedding: opts.embedding }))
      : chunks;
    await installFixtureChunks(engine, slug, withEmbeddings);
  }

  function unitVec(dim: number, index: number, value = 1): Float32Array {
    const v = new Float32Array(dim);
    v[index] = value;
    return v;
  }

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();

    // 14 distractor sessions where Sam talks about lots of activities — higher lexical overlap for "Sam"
    const months = [
      ['01', '2023-01-12', 'January 12, 2023', 'Sam: Sam was busy cooking pasta and doing errands with Alex.'],
      ['02', '2023-02-14', 'February 14, 2023', 'Sam: Sam was doing pottery class and organizing studio shelves.'],
      ['03', '2023-03-19', 'March 19, 2023', 'Sam: Sam was doing a marathon training run in the park.'],
      ['04', '2023-04-22', 'April 22, 2023', 'Sam: Sam was doing gardening and planting tomatoes.'],
      ['05', '2023-06-05', 'June 5, 2023', 'Sam: Sam was doing carpentry work on the porch.'],
      ['06', '2023-06-20', 'June 20, 2023', 'Sam: Sam was doing guitar lessons at the community center.'],
      ['07', '2023-07-11', 'July 11, 2023', 'Sam: Sam was doing chess club puzzles downtown.'],
      ['08', '2023-07-28', 'July 28, 2023', 'Sam: Sam was doing volunteering at the shelter.'],
      ['09', '2023-10-03', 'October 3, 2023', 'Sam: Sam was doing photography walks by the river.'],
      ['10', '2023-10-18', 'October 18, 2023', 'Sam: Sam was doing woodcarving in the garage.'],
      ['11', '2023-11-05', 'November 5, 2023', 'Sam: Sam was doing baking sourdough bread all weekend.'],
      ['12', '2023-11-21', 'November 21, 2023', 'Sam: Sam was doing book club prep for winter.'],
    ] as const;

    for (const [id, iso, label, body] of months) {
      // Distractors share embedding dimension 0 (closely aligned to the query vector)
      await addSession(`chat/session-${id}`, `Session ${id} - ${label}`, body, {
        date: iso,
        embedding: unitVec(1536, 0, 1.0),
      });
    }

    // Gold #1: Exact date December 4, 2023 — body does NOT mention the date or "doing"!
    await addSession(
      'chat/session-dec04',
      'Session 14 - December 4, 2023',
      'Sam: I spent the morning kayaking on the misty lake and sketched herons afterward.',
      { date: '2023-12-04', embedding: unitVec(1536, 1, 1.0) },
    );

    // Gold #2: End of summer 2023 (August 26, 2023) — body does NOT say "summer" or "August"!
    await addSession(
      'chat/session-aug26',
      'Session 13 - August 26, 2023',
      'Sam: Alex and I camped near the redwoods and watched meteor showers.',
      { date: '2023-08-26', embedding: unitVec(1536, 2, 1.0) },
    );

    // Gold #3: Date ONLY in title (May 2023), row-write fallback effective_date_source='updated'
    await addSession(
      'chat/session-may-title-only',
      'Session May 2023 - Art Fair',
      'Sam: Picked up two ceramic bowls from a local potter.',
      { date: '2026-12-10', dateSource: 'updated', embedding: unitVec(1536, 3, 1.0) },
    );

    // Guard #4: Undated page whose row-timestamp fallback is 2023-12-04 — must NOT be boosted/rescued
    await addSession(
      'notes/row-write-dec04',
      'Unrelated Scratchpad',
      'Sam: General grocery reminder list.',
      { date: '2023-12-04', dateSource: 'fallback', embedding: unitVec(1536, 0, 0.5) },
    );

    // Guard #5: Private page on December 4, 2023 — must NEVER leak under excludePrivate: true
    await addSession(
      'chat/private-dec04',
      'Private Session - December 4, 2023',
      'Sam: Confidential tax PIN is 998877.',
      { date: '2023-12-04', visibility: 'private', embedding: unitVec(1536, 0, 1.0) },
    );
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  const DOC_DATE = /^\[\d{4}-\d{2}-\d{2} \| /;
  async function rerankedDocs(query: string, dates: { afterDate?: string; beforeDate?: string } = {}) {
    let docs: string[] = [];
    const rows = await hybridSearch(engine, query, {
      limit: 20,
      excludePrivate: true,
      queryEmbedFn: async () => unitVec(1536, 0, 1.0),
      ...dates,
      reranker: {
        enabled: true,
        topNIn: 20,
        topNOut: null,
        rerankerFn: async ({ documents }) => { docs = documents; return documents.map((_, index) => ({ index, relevanceScore: 0.9 - index / 100 })); },
      },
    });
    return { docs, slugs: rows.map(r => r.slug) };
  }

  test('a date or month range in the question changes no result: the same rows as the question without a date rule', async () => {
    for (const query of ['What was Sam doing between May and August 2023?', 'What was Sam doing in December 2023?']) {
      const rows = await hybridSearch(engine, query, { limit: 20, excludePrivate: true });
      const months = new Set(rows.map(r => String(r.effective_date ?? '').slice(0, 7)));
      expect(months.has('2023-06')).toBe(true);
      expect(months.has('2023-02')).toBe(true);
      expect(rows.some(r => 'temporal_date_boost' in r)).toBe(false);
    }
  });

  test('since and until from the caller cover the whole range, and only that range', async () => {
    const rows = await hybridSearch(engine, 'What was Sam doing?', { limit: 20, excludePrivate: true, afterDate: '2023-05-01', beforeDate: '2023-08-31' });
    const dates = rows.map(r => new Date(r.effective_date as unknown as string).toISOString().slice(0, 10)).sort();
    expect(dates).toEqual(['2023-06-05', '2023-06-20', '2023-07-11', '2023-07-28', '2023-08-26']);
  });

  test('the reranker reads [date | title] only when the caller gave a date range', async () => {
    const ranged = await rerankedDocs('What was Sam doing?', { afterDate: '2023-12-01', beforeDate: '2023-12-31' });
    // The page dated only by its import time is in range too, and carries no date in its header.
    expect(ranged.slugs.sort()).toEqual(['chat/session-dec04', 'notes/row-write-dec04']);
    expect(ranged.docs.filter(d => DOC_DATE.test(d)).map(d => d.split(']')[0])).toEqual(['[2023-12-04 | Session 14 - December 4, 2023']);
    const plain = await rerankedDocs('What was Sam doing on December 4, 2023?');
    expect(plain.docs.length).toBeGreaterThan(1);
    expect(plain.docs.some(d => DOC_DATE.test(d))).toBe(false);
  });

  test('MCP/ops recall preserves content-derived effective_date and effective_date_source on page results', async () => {
    const ctx: OperationContext = {
      engine,
      config: { engine: 'pglite' },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      dryRun: false,
      remote: true,
      sourceId: 'default',
    };
    const recalled = await operationsByName.recall.handler(ctx, {
      query: 'kayaking herons',
      limit: 5,
    }) as { results: Array<Record<string, unknown>> };
    const hit = recalled.results.find(r => r.slug === 'chat/session-dec04');
    expect(hit).toBeDefined();
    expect(String(hit!.title)).toContain('Session 14 - December 4, 2023');
    expect(hit!.effective_date).toBe('2023-12-04');
    expect(hit!.effective_date_source).toBe('date');

    // Row-write fallback page must omit effective_date on recall results.
    const fallbackRecalled = await operationsByName.recall.handler(ctx, {
      query: 'grocery reminder',
      limit: 5,
    }) as { results: Array<Record<string, unknown>> };
    const rwHit = fallbackRecalled.results.find(r => r.slug === 'notes/row-write-dec04');
    expect(rwHit).toBeDefined();
    expect(rwHit!.effective_date).toBeUndefined();
  });
});
