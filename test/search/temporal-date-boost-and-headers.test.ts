/**
 * GST-6064:
 *   1. Production chunk title + content-derived date headers across CLI
 *      search/query, CLI recall, MCP/ops recall, and temporal rerank docs.
 *   2. Deterministic (zero-LLM) query calendar-date / timeframe parser and
 *      bounded boost + rescue against effective_date & title on PGLite
 *      (keyless, vector-embedded, and reranked, repo-less brains).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import type { SearchOpts, SearchResult } from '../../src/core/types.ts';
import { formatSearchRow } from '../../src/cli/search-row-format.ts';
import { parseFlags, renderRecallVerbResult, type RecallVerbResult } from '../../src/commands/recall.ts';
import { contentChunkDate, formatChunkHeader, normalizeChunkTitle } from '../../src/core/search/chunk-header.ts';
import {
  applyTemporalDateBoost,
  fetchTemporalDateRescue,
  matchCalendarDate,
  mergeTemporalRescueLists,
  parseQueryCalendarDate,
  parseTitleCalendarDates,
} from '../../src/core/search/temporal-date-boost.ts';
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

describe('temporal-date-boost: deterministic query parser', () => {
  test('parses exact dates (Month Day Year, Day Month Year, ISO)', () => {
    const a = parseQueryCalendarDate('What was Sam doing on December 4, 2023?');
    expect(a).not.toBeNull();
    expect(a!.specificity).toBe('day');
    expect(a!.windows).toEqual([{ start: '2023-12-04', end: '2023-12-04' }]);
    expect(a!.hasResidualContentTerms).toBe(true);
    expect(a!.residualQuery.toLowerCase()).toContain('sam');

    const b = parseQueryCalendarDate('What happened on 2023-12-04?');
    expect(b!.specificity).toBe('day');
    expect(b!.windows).toEqual([{ start: '2023-12-04', end: '2023-12-04' }]);

    const c = parseQueryCalendarDate('What did Sam plan on the 4th of Dec, 2023?');
    expect(c!.specificity).toBe('day');
    expect(c!.windows).toEqual([{ start: '2023-12-04', end: '2023-12-04' }]);
  });

  test('parses month + year and early/mid/late/end qualifiers', () => {
    const may = parseQueryCalendarDate('What happened in May 2023?');
    expect(may!.specificity).toBe('month');
    expect(may!.windows).toEqual([{ start: '2023-05-01', end: '2023-05-31' }]);

    const earlyMay = parseQueryCalendarDate('Who visited in early May 2023?');
    expect(earlyMay!.specificity).toBe('submonth');
    expect(earlyMay!.windows).toEqual([{ start: '2023-05-01', end: '2023-05-15' }]);

    const midOct = parseQueryCalendarDate('Notes from mid-October 2023');
    expect(midOct!.specificity).toBe('submonth');
    expect(midOct!.windows).toEqual([{ start: '2023-10-09', end: '2023-10-22' }]);

    const lateJun = parseQueryCalendarDate('What did Sam say at the end of June 2023?');
    expect(lateJun!.specificity).toBe('submonth');
    expect(lateJun!.windows).toEqual([{ start: '2023-06-16', end: '2023-06-30' }]);
  });

  test('parses seasonal windows including early/mid/late/end of summer 2023 and winter 2023', () => {
    const endSummer = parseQueryCalendarDate('What did Sam do at the end of summer 2023?');
    expect(endSummer).not.toBeNull();
    expect(endSummer!.specificity).toBe('subseason');
    expect(endSummer!.windows).toEqual([{ start: '2023-08-01', end: '2023-09-22' }]);

    const earlySummer = parseQueryCalendarDate('Plans for early summer 2023');
    expect(earlySummer!.specificity).toBe('subseason');
    expect(earlySummer!.windows).toEqual([{ start: '2023-06-01', end: '2023-07-15' }]);

    const midSummer = parseQueryCalendarDate('Mid-summer 2023 trip');
    expect(midSummer!.specificity).toBe('subseason');
    expect(midSummer!.windows).toEqual([{ start: '2023-07-01', end: '2023-08-15' }]);

    const summer = parseQueryCalendarDate('What happened during summer 2023?');
    expect(summer!.specificity).toBe('season');
    expect(summer!.windows).toEqual([{ start: '2023-06-01', end: '2023-08-31' }]);

    const winter = parseQueryCalendarDate('What happened in winter 2023?');
    expect(winter!.specificity).toBe('season');
    expect(winter!.windows).toEqual([
      { start: '2022-12-01', end: '2023-02-28' },
      { start: '2023-12-01', end: '2023-12-31' },
    ]);

    const q3 = parseQueryCalendarDate('Q3 2023 budget review');
    expect(q3!.specificity).toBe('quarter');
    expect(q3!.windows).toEqual([{ start: '2023-07-01', end: '2023-09-30' }]);
  });

  test('returns null on non-temporal queries, bare un-yeared months/seasons, quotes, durations, and invalid dates', () => {
    for (const q of [
      'How does Postgres HNSW index work?',
      'What is Alice Example email address?',
      'May I edit this document?',
      'Spring Boot configuration guide',
      'summer intern onboarding checklist',
      'How many days ago was December 4, 2023?',
      'How long between May 2023 and August 2023?',
      'Book titled "December 4, 2023" review',
      'What happened on February 30, 2023?',
      'What happened on 2023-13-45?',
    ]) {
      expect(parseQueryCalendarDate(q), q).toBeNull();
    }
  });

  test('matches effective_date and title dates while ignoring row-write fallback dates', () => {
    const parsed = parseQueryCalendarDate('What was Sam doing on December 4, 2023?')!;
    expect(matchCalendarDate({
      title: 'Session 14',
      effective_date: '2023-12-04T00:00:00Z',
      effective_date_source: 'date',
    }, parsed)).toMatchObject({ strength: 'exact', via: 'effective_date' });

    // Adjacent ±1 day gets a strictly smaller near boost.
    const exactMatch = matchCalendarDate({
      title: 'Session 14',
      effective_date: '2023-12-04',
      effective_date_source: 'date',
    }, parsed)!;
    const nearMatch = matchCalendarDate({
      title: 'Session 15',
      effective_date: '2023-12-05',
      effective_date_source: 'date',
    }, parsed)!;
    expect(nearMatch.strength).toBe('near');
    expect(exactMatch.boost).toBeGreaterThan(nearMatch.boost);

    // Date in title matches even when effective_date_source is a row-write fallback.
    expect(matchCalendarDate({
      title: 'Session 14 - December 4, 2023',
      effective_date: '2026-12-10',
      effective_date_source: 'updated',
    }, parsed)).toMatchObject({ strength: 'exact', via: 'title' });

    // Row-write fallback with non-matching title must NOT match.
    expect(matchCalendarDate({
      title: 'Undated note',
      effective_date: '2023-12-04',
      effective_date_source: 'updated',
    }, parsed)).toBeNull();

    // parseTitleCalendarDates parses common session title forms.
    expect(parseTitleCalendarDates('Session 9 - August 25, 2023')).toEqual([{ start: '2023-08-25', end: '2023-08-25' }]);
  });

  test('applyTemporalDateBoost is strictly a no-op on non-temporal queries and bounded on temporal queries', () => {
    const rows = [
      { page_id: 1, slug: 'chat/s1', title: 'Session 1 - May 8, 2023', score: 0.5, effective_date: '2023-05-08', effective_date_source: 'date' },
      { page_id: 2, slug: 'chat/s14', title: 'Session 14 - December 4, 2023', score: 0.45, effective_date: '2023-12-04', effective_date_source: 'date' },
    ] as SearchResult[];

    const untouched = applyTemporalDateBoost(rows, 'What does Sam enjoy doing?');
    expect(untouched).toBe(rows);
    expect(untouched[0]!.slug).toBe('chat/s1');
    expect(untouched[0]!.temporal_date_boost).toBeUndefined();

    const boosted = applyTemporalDateBoost(rows, 'What was Sam doing on December 4, 2023?');
    expect(boosted[0]!.slug).toBe('chat/s14');
    expect(boosted[0]!.temporal_date_boost).toBeGreaterThan(1.0);
    expect(boosted[0]!.temporal_date_boost).toBeLessThanOrEqual(1.6);
    expect(formatResultExplain(boosted[0]!, 1)).toContain('temporal-date');
  });
});

describe('temporal-date-boost + recall headers: end-to-end PGLite retrieval regression', () => {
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

  test('keyless exact-date query rescues and ranks December 4, 2023 #1 without leaking private or row-write pages', async () => {
    const rows = await hybridSearch(engine, 'What was Sam doing on December 4, 2023?', {
      limit: 5,
      excludePrivate: true,
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.slug).toBe('chat/session-dec04');
    expect(rows[0]!.temporal_date_boost).toBeGreaterThan(1.0);
    expect(rows.some(r => r.slug === 'chat/private-dec04')).toBe(false);
    // Undated row-write fallback page must NOT receive a temporal_date_boost.
    const rw = rows.find(r => r.slug === 'notes/row-write-dec04');
    expect(rw?.temporal_date_boost).toBeUndefined();
  });

  test('keyless seasonal window query ("end of summer 2023") rescues and ranks August 26, 2023 #1', async () => {
    const rows = await hybridSearch(engine, 'What did Sam do at the end of summer 2023?', {
      limit: 5,
      excludePrivate: true,
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.slug).toBe('chat/session-aug26');
    expect(rows[0]!.temporal_date_boost).toBeGreaterThan(1.0);
  });

  test('title-only month+year ("May 2023") rescues page whose date sits only in title', async () => {
    const rows = await hybridSearch(engine, 'What did Sam pick up in May 2023?', {
      limit: 5,
      excludePrivate: true,
    });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.slug).toBe('chat/session-may-title-only');
    expect(rows[0]!.temporal_date_boost).toBeGreaterThan(1.0);
  });

  test('respects explicit caller beforeDate bound (never rescues past caller --until)', async () => {
    const rows = await hybridSearch(engine, 'What was Sam doing on December 4, 2023?', {
      limit: 5,
      beforeDate: '2023-11-01T00:00:00.000Z',
      excludePrivate: true,
    });
    expect(rows.some(r => r.slug === 'chat/session-dec04')).toBe(false);
  });

  test('honors exclusive --until day boundary and exclusive legacy afterDate boundary on temporal rescue', async () => {
    // Seed a page dated 2023-12-04 whose title has NO date (so only date-bounded rescue can return it).
    await addSession(
      'chat/undated-title-dec04',
      'Kayak Note',
      'Sam paddled past blue herons in the morning.',
      { date: '2023-12-04', dateSource: 'date', embedding: unitVec(1536, 5, 1.0) },
    );
    // --until 2023-12-03 becomes exclusive beforeDate 2023-12-04T00:00:00.000Z; must NOT return 2023-12-04.
    const untilRows = await hybridSearch(engine, 'What was Sam doing on December 4, 2023?', {
      limit: 5,
      until: '2023-12-03',
      excludePrivate: true,
    });
    expect(untilRows.some(r => r.slug === 'chat/undated-title-dec04')).toBe(false);

    // Exclusive legacy afterDate at exact timestamp 2023-12-04T00:00:00.000Z must NOT include that exact row.
    const afterRows = await hybridSearch(engine, 'What was Sam doing on December 4, 2023?', {
      limit: 5,
      afterDate: '2023-12-04T00:00:00.000Z',
      afterDateInclusive: false,
      excludePrivate: true,
    });
    expect(afterRows.some(r => r.slug === 'chat/undated-title-dec04')).toBe(false);
  });

  test('post-rerank applyTemporalDateBoost preserves feedback_boost ordering among unboosted rows', () => {
    const baseRow = (overrides: Partial<SearchResult>): SearchResult => ({
      page_id: 1,
      slug: 'page',
      title: 'Untitled',
      type: 'note',
      chunk_text: 'text',
      chunk_id: 1,
      chunk_index: 0,
      chunk_source: 'timeline',
      score: 0.5,
      stale: false,
      ...overrides,
    });
    const rows: SearchResult[] = [
      // Feedback boosted unboosted-fb above unboosted-plain despite lower raw rerank_score.
      baseRow({ page_id: 1, slug: 'unboosted-fb', rerank_score: 0.70, feedback_boost: 1.25 }),
      baseRow({ page_id: 2, slug: 'unboosted-plain', rerank_score: 0.78 }),
      baseRow({
        page_id: 3,
        slug: 'matched-dec04',
        effective_date: '2023-12-04',
        effective_date_source: 'date',
        rerank_score: 0.40,
      }),
    ];
    const out = applyTemporalDateBoost(rows, 'What happened on December 4, 2023?', { reranked: true });
    // Unboosted-fb (eff 0.875) MUST stay ahead of unboosted-plain (0.78); matched-dec04 (0.40 * 1.35 = 0.54) stays 3rd.
    expect(out.map(r => r.slug)).toEqual(['unboosted-fb', 'unboosted-plain', 'matched-dec04']);
    expect(out[2]!.temporal_date_boost).toBeGreaterThan(1.0);

    // 6-row multi-boost regression: a weaker earlier dated row (B2: 1.0 -> 1.35) must NEVER
    // jump above a stronger later dated row (B5: 9.5 -> 12.825) or higher unboosted rows.
    const sixRows: SearchResult[] = [
      baseRow({ page_id: 10, slug: 'U0', rerank_score: 10 }),
      baseRow({ page_id: 11, slug: 'U1', rerank_score: 9 }),
      baseRow({ page_id: 12, slug: 'B2', effective_date: '2024-05-05', effective_date_source: 'date', rerank_score: 1 }),
      baseRow({ page_id: 13, slug: 'U3', rerank_score: 8 }),
      baseRow({ page_id: 14, slug: 'U4', rerank_score: 7 }),
      baseRow({ page_id: 15, slug: 'B5', effective_date: '2024-05-05', effective_date_source: 'date', rerank_score: 9.5 }),
    ];
    const outSix = applyTemporalDateBoost(sixRows, 'what happened on May 5, 2024', { reranked: true });
    expect(outSix[0]!.slug).toBe('B5');
    expect(outSix.map(r => r.slug)).toEqual(['B5', 'U0', 'U1', 'B2', 'U3', 'U4']);
  });

  test('fetchTemporalDateRescue preserves ResolvedColumn descriptor and strips response telemetry callbacks', async () => {
    const seenKwOpts: SearchOpts[] = [];
    const seenTitleOpts: SearchOpts[] = [];
    const seenVecOpts: SearchOpts[] = [];
    const fakeDescriptor = { name: 'embedding_voyage_1024', dims: 1024, sqlType: 'halfvec' } as unknown as SearchOpts['embeddingColumn'];
    const fakeReq = {
      engine: {
        searchKeyword: async (_q: string, o: SearchOpts) => { seenKwOpts.push(o); return []; },
        searchTitles: async (_q: string, o: SearchOpts) => { seenTitleOpts.push(o); return []; },
        searchVector: async (_v: Float32Array, o: SearchOpts) => { seenVecOpts.push(o); return []; },
      },
      query: 'What was Sam doing on December 4, 2023?',
      limit: 5,
      operators: null,
      searchOpts: {
        limit: 5,
        embeddingColumn: fakeDescriptor,
        onKeywordIncomplete: () => { throw new Error('must be stripped'); },
        onVectorPoolMeta: () => { throw new Error('must be stripped'); },
        recallProbes: true,
        cjkKeyword: { enabled: true, onMeta: () => { throw new Error('must be stripped'); } },
      },
    } as unknown as Parameters<typeof fetchTemporalDateRescue>[0];
    const parsed = parseQueryCalendarDate('What was Sam doing on December 4, 2023?');
    await fetchTemporalDateRescue(fakeReq, parsed, {
      earlyModality: 'text',
      queryEmbedding: new Float32Array(4),
      embeddingColumn: fakeDescriptor,
    });
    expect(seenKwOpts.length).toBeGreaterThan(0);
    expect(seenTitleOpts.length).toBeGreaterThan(0);
    expect(seenVecOpts.length).toBeGreaterThan(0);
    for (const o of [...seenKwOpts, ...seenTitleOpts, ...seenVecOpts]) {
      expect(o.onKeywordIncomplete).toBeUndefined();
      expect(o.onVectorPoolMeta).toBeUndefined();
      expect(o.recallProbes).toBe(false);
      expect(o.cjkKeyword?.onMeta).toBeUndefined();
    }
    expect(seenVecOpts[0]!.embeddingColumn).toBe(fakeDescriptor);
  });

  test('abstains on directional boundaries, numbering prefixes, and coarse titles contradicting exact content dates', () => {
    // Directional boundaries must abstain rather than boosting the excluded boundary period
    // (including Day Month Year where nested "May 2023" must not leak through).
    expect(parseQueryCalendarDate('Which invoices were issued before May 2023?')).toBeNull();
    expect(parseQueryCalendarDate('Which invoices were issued before 4 May 2023?')).toBeNull();
    expect(parseQueryCalendarDate('What happened after 12 December 2023?')).toBeNull();
    expect(parseQueryCalendarDate('What changed after December 4, 2023?')).toBeNull();
    expect(parseQueryCalendarDate('Projects started since summer 2023')).toBeNull();
    expect(parseQueryCalendarDate('Notes written until Jan 2024')).toBeNull();

    // Ranges connected with until/till MUST preserve both endpoints and strip "until <end>" from residual query.
    const fromUntil = parseQueryCalendarDate('What did Sam do from May 2023 until August 2023?');
    expect(fromUntil).not.toBeNull();
    expect(fromUntil!.windows).toEqual([{ start: '2023-05-01', end: '2023-08-31' }]);
    expect(fromUntil!.residualQuery.toLowerCase()).not.toContain('august');
    expect(fromUntil!.residualQuery.toLowerCase()).not.toContain('until');
    const fromTill = parseQueryCalendarDate('Events from Jan 2024 till Mar 2024');
    expect(fromTill).not.toBeNull();
    expect(fromTill!.windows).toEqual([{ start: '2024-01-01', end: '2024-03-31' }]);

    // Non-adjacent until stays excluded; Day Month Year until-range preserves day specificity;
    // winter range endpoint resolves forward (never Dec of the previous year).
    const nonAdjUntil = parseQueryCalendarDate('May 2023 work; nothing until Jan 2024');
    expect(nonAdjUntil!.windows).toEqual([{ start: '2023-05-01', end: '2023-05-31' }]);
    const dmyRange = parseQueryCalendarDate('from 4 May 2023 until 8 August 2023');
    expect(dmyRange!.windows).toEqual([{ start: '2023-05-04', end: '2023-08-08' }]);
    expect(dmyRange!.specificity).toBe('day');
    const toRange = parseQueryCalendarDate('Sam work from May 2023 to August 2023');
    expect(toRange!.residualQuery.toLowerCase()).not.toMatch(/\bto\b|august/);
    expect(toRange!.hasResidualContentTerms).toBe(true);
    const fallToWinter = parseQueryCalendarDate('from fall 2023 until winter 2023');
    expect(fallToWinter!.windows).toEqual([{ start: '2023-09-01', end: '2023-12-31' }]);
    const winterToSpring = parseQueryCalendarDate('from winter 2023 to spring 2023');
    expect(winterToSpring!.windows).toEqual([{ start: '2022-12-01', end: '2023-05-31' }]);

    // Apostrophes inside double-quoted titles must not close the quote early; impossible calendar days must abstain.
    expect(parseQueryCalendarDate('Find "Sam\'s May 2023 memo"')).toBeNull();
    expect(parseQueryCalendarDate('What happened on 31 February 2023?')).toBeNull();
    expect(parseQueryCalendarDate('Notes from February 30, 2023')).toBeNull();

    // Ordinary numbering prefixes before bare Day Month Year fall through to month (not day 10/12).
    const top10 = parseQueryCalendarDate('top 10 Jan 2024 notes');
    expect(top10).not.toBeNull();
    expect(top10!.specificity).toBe('month');
    expect(top10!.windows).toEqual([{ start: '2024-01-01', end: '2024-01-31' }]);

    // Coarse month title must NOT override a contradictory exact content date on a day query.
    const may8 = parseQueryCalendarDate('What happened on May 8, 2023?')!;
    expect(matchCalendarDate({
      effective_date: '2023-05-31',
      effective_date_source: 'event_date',
      title: 'May 2023 review',
    }, may8)).toBeNull();

    // Without an exact content date, a coarse month title on a day query earns at most 'near', never 'exact'.
    const coarseOnly = matchCalendarDate({
      effective_date: null,
      effective_date_source: null,
      title: 'May 2023 review',
    }, may8);
    expect(coarseOnly?.strength).toBe('near');

    // Row-timestamp 'fallback' is never matched, while authored 'created' IS matched.
    expect(matchCalendarDate({
      effective_date: '2023-05-08',
      effective_date_source: 'fallback',
      title: 'Untimely scratchpad',
    }, may8)).toBeNull();
    expect(matchCalendarDate({
      effective_date: '2023-05-08',
      effective_date_source: 'created',
      title: 'Imported note',
    }, may8)?.strength).toBe('exact');
  });

  test('pure-date rescue preserves search visibility filters (no quarantined/pinned leaks) and merge prefers exact vector hits over full near lexical list', async () => {
    const parsed = parseQueryCalendarDate('What happened on December 4, 2023?')!;
    expect(parsed.hasResidualContentTerms).toBe(false);
    // Quarantined and pinned-question pages dated 2023-12-04 must NEVER leak on pure-date queries.
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, frontmatter, effective_date, effective_date_source)
       VALUES
         ('notes/quarantined-dec4', 'default', 'note', 'Quarantined December 4, 2023', 'Hidden junk', '', '{"quarantine":{"reason":"spam"}}'::jsonb, '2023-12-04T00:00:00Z'::timestamptz, 'event_date'),
         ('notes/pinned-q-dec4', 'default', 'note', 'Pinned December 4, 2023', 'Owner prompt', '', '{"pinned_question":true}'::jsonb, '2023-12-04T00:00:00Z'::timestamptz, 'event_date')`,
    );
    const out = await hybridSearch(engine, 'What happened on December 4, 2023?', { limit: 10 });
    expect(out.some(r => r.slug === 'notes/quarantined-dec4')).toBe(false);
    expect(out.some(r => r.slug === 'notes/pinned-q-dec4')).toBe(false);

    // mergeTemporalRescueLists must preserve exact-day vector matches even when lexical list fills the cap with near-day hits.
    const nearLex: SearchResult[] = Array.from({ length: 20 }, (_, i) => ({
      page_id: i + 1,
      slug: `notes/near-${i}`,
      source_id: 'default',
      title: `Near ${i}`,
      type: 'note',
      chunk_id: i + 1,
      chunk_index: 0,
      chunk_text: 'adjacent day',
      chunk_source: 'compiled_truth' as const,
      score: 1,
      stale: false,
      effective_date: '2023-12-03',
      effective_date_source: 'event_date',
    }));
    const exactVec: SearchResult[] = [{
      page_id: 999,
      slug: 'notes/exact-vec',
      source_id: 'default',
      title: 'Exact vector hit',
      type: 'note',
      chunk_id: 999,
      chunk_index: 0,
      chunk_text: 'exact day',
      chunk_source: 'compiled_truth' as const,
      score: 1,
      stale: false,
      effective_date: '2023-12-04',
      effective_date_source: 'event_date',
    }];
    const merged = mergeTemporalRescueLists(nearLex, exactVec, 20, parsed);
    expect(merged[0]!.slug).toBe('notes/exact-vec');
    expect(merged).toHaveLength(20);
  });

  test('preserves sub-millisecond since bounds, exclusive next-day end, orFallback=false, and Rust capability fail-open', async () => {
    const seenKw: SearchOpts[] = [];
    let rustVecCalled = false;
    const rustLikeReq = {
      engine: {
        kind: 'rust',
        searchKeyword: async (_q: string, o: SearchOpts) => { seenKw.push(o); return []; },
        searchTitles: async () => [],
        searchVector: async () => {
          rustVecCalled = true;
          throw Object.assign(new Error('afterDate unsupported'), { code: 'engine_capability_missing' });
        },
      },
      query: 'Sam notes from May 2023',
      limit: 5,
      operators: null,
      searchOpts: {
        limit: 5,
        orFallback: false,
        afterDate: '2023-05-01T00:00:00.000500Z',
        afterDateInclusive: true,
      },
    } as unknown as Parameters<typeof fetchTemporalDateRescue>[0];

    const parsed = parseQueryCalendarDate('Sam notes from May 2023');
    const out = await fetchTemporalDateRescue(rustLikeReq, parsed, {
      earlyModality: 'text',
      queryEmbedding: new Float32Array(4),
    });
    expect(out).toEqual([]);
    // Rust engine skips date-bounded vector rescue completely instead of crashing with engine_capability_missing.
    expect(rustVecCalled).toBe(false);
    expect(seenKw.length).toBe(1);
    expect(seenKw[0]!.orFallback).toBe(false);
    // Sub-ms caller afterDate preserved verbatim; upper bound is exclusive next-day midnight (2023-06-01T00:00:00.000Z).
    expect(seenKw[0]!.afterDate).toBe('2023-05-01T00:00:00.000500Z');
    expect(seenKw[0]!.beforeDate).toBe('2023-06-01T00:00:00.000Z');
    expect(seenKw[0]!.beforeDateInclusive).toBe(false);

    // Valid Postgres sub-millisecond exclusive range within the same ms must not be dropped as empty.
    const subMsCaptured: SearchOpts[] = [];
    const subMsReq = {
      engine: {
        kind: 'postgres',
        searchKeyword: async (_q: string, o?: SearchOpts) => { if (o) subMsCaptured.push(o); return []; },
        searchTitles: async () => [],
        searchVector: async () => [],
      },
      limit: 5,
      operators: null,
      searchOpts: {
        limit: 5,
        afterDate: '2023-05-20T10:00:00.000100Z',
        afterDateInclusive: false,
        beforeDate: '2023-05-20T10:00:00.000900Z',
        beforeDateInclusive: false,
      },
    } as unknown as Parameters<typeof fetchTemporalDateRescue>[0];
    await fetchTemporalDateRescue(subMsReq, parseQueryCalendarDate('Sam May 2023'));
    expect(subMsCaptured.length).toBe(1);
    expect(subMsCaptured[0]!.afterDate).toBe('2023-05-20T10:00:00.000100Z');
    expect(subMsCaptured[0]!.beforeDate).toBe('2023-05-20T10:00:00.000900Z');

    // Non-rust engine whose vector rescue throws engine_capability_missing when caller passed NO date filter also fails open.
    const capRefuseReq = {
      engine: {
        kind: 'pglite',
        searchKeyword: async () => [],
        searchTitles: async () => [],
        searchVector: async () => {
          throw Object.assign(new Error('afterDate unsupported'), { code: 'engine_capability_missing' });
        },
      },
      query: 'Sam notes from May 2023',
      limit: 5,
      operators: null,
      searchOpts: { limit: 5 },
    } as unknown as Parameters<typeof fetchTemporalDateRescue>[0];
    expect(await fetchTemporalDateRescue(capRefuseReq, parsed, {
      earlyModality: 'text',
      queryEmbedding: new Float32Array(4),
      vectorOnly: true,
    })).toEqual([]);
  });

  test('hybrid + reranker path: passes [date | title] header to reranker on temporal queries and preserves rank', async () => {
    const seenDocs: string[][] = [];
    const rows = await hybridSearch(engine, 'What was Sam doing on December 4, 2023?', {
      limit: 5,
      excludePrivate: true,
      // Query vector aligns with distractors (dim 0) so only date rescue + boost can surface session-dec04
      queryEmbedFn: () => unitVec(1536, 0, 1.0),
      reranker: {
        enabled: true,
        topNIn: 20,
        topNOut: null,
        rerankerFn: async ({ documents }) => {
          seenDocs.push(documents);
          // Even if the reranker scores docs roughly tied (0.50 vs 0.52), the post-rerank
          // temporal boost keeps the exact-date match ahead of off-date distractors.
          return documents.map((doc, index) => ({
            index,
            relevanceScore: doc.includes('2023-12-04') ? 0.50 : 0.52,
          }));
        },
      },
    });
    expect(seenDocs.length).toBe(1);
    expect(seenDocs[0]!.some(d => d.startsWith('[2023-12-04 | Session 14 - December 4, 2023]'))).toBe(true);
    expect(rows[0]!.slug).toBe('chat/session-dec04');
  });

  test('non-temporal query invariance: zero temporal_date_boost and normal lexical ranking', async () => {
    const rows = await hybridSearch(engine, 'sourdough bread baking', {
      limit: 5,
      excludePrivate: true,
    });
    expect(rows[0]!.slug).toBe('chat/session-11');
    expect(rows.every(r => r.temporal_date_boost === undefined)).toBe(true);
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
