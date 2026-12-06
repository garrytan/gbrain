/**
 * Wave A PR A2 (GST-5393 / ossgb-1206 B1 pt1): zero-extra-query returned-evidence
 * `missing_from_results` signal on `search` and `query`.
 *
 * 1. Protects:
 *    - Clean hits omit `_meta.retrieval.term_evidence` completely (0 extra tokens),
 *      and omit per-row `missing_terms` unless `explain: true`.
 *    - Partial and total missing query content terms populate
 *      `_meta.retrieval.term_evidence = { missing_from_results: [...] }` on both
 *      `search` and `query` (default lean MCP, `include_meta: true`, CLI `--json --timings`,
 *      and CLI stderr), without overwriting `_meta.retrieval.coverage` or claiming
 *      `corpus_missing`.
 *    - Per-result `missing_terms` breakdown is emitted ONLY when `explain: true`
 *      (surviving lean MCP row projection and CLI `--explain --json`).
 *    - Token extraction strips English/CJK stopwords and punctuation, preserves
 *      identifiers via `identifier-query.ts`, caps at 12 query content terms, and
 *      skips empty/stopword-only queries.
 *    - Zero extra DB queries and zero privacy/secret existence leaks: computed
 *      strictly over the final caller-visible, redacted returned rows.
 * 2. Seams: pure unit tests + real in-memory keyless PGLite brain (plus a
 *    deterministic bag-of-words embed stub for hybrid semantic-miss coverage).
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { leanRetrievalMeta } from '../../src/core/lean-meta.ts';
import { DEFAULT_CLI_OPTIONS, setCliOptions } from '../../src/core/cli-options.ts';
import { captureRetrievalMeta, formatResult, resetRetrievalMetaForTests } from '../../src/cli/main.ts';
import { resetCliSearchTimingsForTests } from '../../src/cli/search-timings.ts';
import { formatResultsExplain } from '../../src/core/search/explain-formatter.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { __resetProcessNoticeLedgerForTests } from '../../src/core/notice-ledger.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import {
  MAX_TERM_EVIDENCE_TERMS,
  cliTermEvidenceLine,
  computeTermEvidence,
  extractQueryContentTerms,
} from '../../src/core/search/term-evidence.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { asOwner } from '../helpers/owner-tier.ts';
import { withEnv } from '../helpers/with-env.ts';

const KEYLESS_ENV = {
  GBRAIN_BACKUP_CHECK: '0',
  OPENAI_API_KEY: undefined,
  VOYAGE_API_KEY: undefined,
  ANTHROPIC_API_KEY: undefined,
};

function makeRow(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    slug: 'notes/sample-example',
    page_id: 1,
    title: 'Sample Example',
    type: 'note',
    chunk_text: 'Sample body text.',
    chunk_source: 'compiled_truth',
    chunk_id: 1,
    chunk_index: 0,
    score: 0.8,
    stale: false,
    source_id: 'default',
    ...overrides,
  };
}

describe('extractQueryContentTerms (pure)', () => {
  test('strips English stopwords, contractions, punctuation, and skips empty/stopword-only queries', () => {
    expect(extractQueryContentTerms('')).toEqual([]);
    expect(extractQueryContentTerms('   ??? ... --- ')).toEqual([]);
    expect(extractQueryContentTerms('what is the of and for anything at all')).toEqual([]);
    expect(extractQueryContentTerms("What's don't please tell anything about the")).toEqual([]);
    expect(extractQueryContentTerms('What is the pricing roadmap for Acme-Example?').map(t => t.term)).toEqual([
      'pricing', 'roadmap', 'acme', 'example',
    ]);
  });

  test('strips Chinese, Japanese, and Korean stopwords/particles while keeping content terms and Ext-B Han', () => {
    expect(extractQueryContentTerms('是什么呢？')).toEqual([]);
    expect(extractQueryContentTerms('这是什么以及为什么吗')).toEqual([]);
    expect(extractQueryContentTerms('数据库的迁移方案是什么？').map(t => t.term)).toEqual(['数据库', '迁移方案']);
    expect(extractQueryContentTerms('这是何ですか？')).toEqual([]);
    expect(extractQueryContentTerms('これは何ですか？')).toEqual([]);
    expect(extractQueryContentTerms('東京の予算について教えてください').map(t => t.term)).toEqual(['東京', '予算']);
    expect(extractQueryContentTerms('프로젝트의 스케줄 확인').map(t => t.term)).toEqual(['프로젝트', '스케줄', '확인']);
    expect(extractQueryContentTerms('무엇을 어떻게').map(t => t.term)).toEqual([]);
    // Supplementary plane Han Ext B (U+20000) stays intact (Unicode scalar, not UTF-16 split).
    expect(extractQueryContentTerms('𠀀测试的方案').map(t => t.term)).toEqual(['𠀀测试', '方案']);
  });

  test('preserves whole-query and embedded identifiers from identifier-query.ts', () => {
    expect(extractQueryContentTerms('INV-2026-00417').map(t => t.term)).toEqual(['INV-2026-00417']);
    expect(extractQueryContentTerms('(415) 555-0142').map(t => t.term)).toEqual(['(415) 555-0142']);
    expect(extractQueryContentTerms('alice@acme-example.com').map(t => t.term)).toEqual(['alice@acme-example.com']);
    expect(extractQueryContentTerms('https://acme-example.com/pricing').map(t => t.term)).toEqual(['https://acme-example.com/pricing']);
    expect(extractQueryContentTerms('deadbeef42').map(t => t.term)).toEqual(['deadbeef42']);
    expect(extractQueryContentTerms('987654321').map(t => t.term)).toEqual(['987654321']);

    expect(
      extractQueryContentTerms('Check status of INV-2026-00417 and email alice@acme-example.com or call (415) 555-0142!').map(t => t.term),
    ).toEqual(['check', 'status', 'INV-2026-00417', 'email', 'alice@acme-example.com', 'call', '(415) 555-0142']);

    expect(
      extractQueryContentTerms('See https://www.acme-example.com/api/v2, commit a1b2c3d4ef, order 987654321.').map(t => t.term),
    ).toEqual(['see', 'https://www.acme-example.com/api/v2', 'commit', 'a1b2c3d4ef', 'order', '987654321']);
  });

  test('skips websearch exclusion terms (-word) and caps deduplicated content terms at 12', () => {
    expect(extractQueryContentTerms('pricing -legacy roadmap').map(t => t.term)).toEqual(['pricing', 'roadmap']);
    const twenty = Array.from({ length: 20 }, (_, i) => `term${i + 1}`).join(' ');
    const extracted = extractQueryContentTerms(`term1 ${twenty} TERM2`);
    expect(extracted.length).toBe(MAX_TERM_EVIDENCE_TERMS);
    expect(extracted.map(t => t.term)).toEqual(Array.from({ length: 12 }, (_, i) => `term${i + 1}`));
  });
});

describe('computeTermEvidence (pure)', () => {
  test('omits term_evidence on clean hits when explain is false; reports breakdown when explain is true', () => {
    const rows = [
      makeRow({ title: 'Acme Pricing', chunk_text: 'Enterprise pricing roadmap for Q3.' }),
    ];
    const clean = computeTermEvidence('pricing roadmap', rows, { explain: false });
    expect(clean.meta).toBeUndefined();
    expect(clean.perRowMissing).toBeUndefined();

    const explained = computeTermEvidence('pricing roadmap', rows, { explain: true });
    expect(explained.meta).toEqual({
      missing_from_results: [],
      query_terms: ['pricing', 'roadmap'],
      matched_in_results: ['pricing', 'roadmap'],
    });
    expect(explained.perRowMissing).toEqual([[]]);
  });

  test('joint coverage across multiple rows omits top-level term_evidence, while explain shows per-row misses', () => {
    const rows = [
      makeRow({ slug: 'notes/a', title: 'Alpha', chunk_text: 'Heron habitat notes.' }),
      makeRow({ slug: 'notes/b', title: 'Beta', chunk_text: 'Quarterly pricing model.' }),
    ];
    const nonExplain = computeTermEvidence('heron pricing', rows, { explain: false });
    expect(nonExplain.meta).toBeUndefined();
    expect(nonExplain.perRowMissing).toBeUndefined();

    const explain = computeTermEvidence('heron pricing', rows, { explain: true });
    expect(explain.meta).toEqual({
      missing_from_results: [],
      query_terms: ['heron', 'pricing'],
      matched_in_results: ['heron', 'pricing'],
    });
    expect(explain.perRowMissing).toEqual([['pricing'], ['heron']]);
  });

  test('partial and total missing terms populate missing_from_results without touching slug prefixes', () => {
    const rows = [
      makeRow({ slug: 'meetings/quantumflux', title: 'Weekly Sync', chunk_text: 'Reviewed heron pricing.' }),
    ];
    // "quantumflux" is only in the slug, NOT in title/chunk_text -> still reported missing from results.
    const partial = computeTermEvidence('heron quantumflux', rows, { explain: false });
    expect(partial.meta).toEqual({ missing_from_results: ['quantumflux'] });
    expect(partial.perRowMissing).toBeUndefined();

    const totalNonEmpty = computeTermEvidence('quantumflux zephyrcube', rows, { explain: false });
    expect(totalNonEmpty.meta).toEqual({ missing_from_results: ['quantumflux', 'zephyrcube'] });

    const totalEmpty = computeTermEvidence('quantumflux zephyrcube', [], { explain: false });
    expect(totalEmpty.meta).toEqual({ missing_from_results: ['quantumflux', 'zephyrcube'] });
  });

  test('identifier matching uses identifier-query.ts format invariance (phone, URL, code)', () => {
    const phoneRows = [makeRow({ chunk_text: 'Reach Alice at +1 415-555-0142 for billing.' })];
    expect(computeTermEvidence('(415) 555-0142', phoneRows).meta).toBeUndefined();

    const urlRows = [makeRow({ chunk_text: 'Docs live at acme-example.com/pricing right now.' })];
    expect(computeTermEvidence('https://www.acme-example.com/pricing', urlRows).meta).toBeUndefined();

    const codeRows = [makeRow({ chunk_text: 'Invoice INV-2026-00417 paid.' })];
    expect(computeTermEvidence('INV-2026-00417 quantumflux', codeRows).meta).toEqual({
      missing_from_results: ['quantumflux'],
    });
    expect(computeTermEvidence('INV-2026-99999', codeRows).meta).toEqual({
      missing_from_results: ['INV-2026-99999'],
    });
  });

  test('matches English inflections and diacritics without folding Japanese dakuten', () => {
    const rows = [makeRow({ chunk_text: 'The company reviewed meeting notes at the cafe and priced the plan.' })];
    expect(computeTermEvidence('companies meetings café pricing', rows).meta).toBeUndefined();

    // NFD decomposed Unicode must match NFC composed Unicode without splitting at combining marks.
    expect(computeTermEvidence('résumé', [makeRow({ chunk_text: 'Updated résumé draft.' })]).meta).toBeUndefined();
    expect(computeTermEvidence('résumé', [makeRow({ chunk_text: 'Updated résumé draft.' })]).meta).toBeUndefined();

    // Conservative CVC & doubled-consonant inflection rules: rating matches rate (NOT rat); running matches run.
    expect(computeTermEvidence('rating', [makeRow({ title: 'Pest', chunk_text: 'A small rat ran by.' })]).meta).toEqual({
      missing_from_results: ['rating'],
    });
    expect(computeTermEvidence('rating', [makeRow({ title: 'Pricing', chunk_text: 'Standard hourly rate.' })]).meta).toBeUndefined();
    expect(computeTermEvidence('ratting', [makeRow({ title: 'Pest', chunk_text: 'A small rat ran by.' })]).meta).toBeUndefined();
    expect(computeTermEvidence('running', [makeRow({ title: 'Ops', chunk_text: 'How to run the job.' })]).meta).toBeUndefined();
    expect(computeTermEvidence('stopped', [makeRow({ title: 'Ops', chunk_text: 'How to stop the job.' })]).meta).toBeUndefined();
    expect(computeTermEvidence('dated', [makeRow({ title: 'Notes', chunk_text: 'Stored in dat file.' })]).meta).toEqual({
      missing_from_results: ['dated'],
    });
    expect(computeTermEvidence('dated', [makeRow({ title: 'Notes', chunk_text: 'Check the release date.' })]).meta).toBeUndefined();
    expect(computeTermEvidence('adding', [makeRow({ title: 'Notes', chunk_text: 'Please add a note.' })]).meta).toBeUndefined();

    // Japanese dakuten: か (ka) must NOT match が (ga), including NFD が.
    const jaRows = [makeRow({ title: 'メモ', chunk_text: 'がっこうの予定' })];
    expect(computeTermEvidence('かっこう', jaRows).meta).toEqual({ missing_from_results: ['かっこう'] });
    expect(computeTermEvidence('がっこう', [makeRow({ title: 'メモ', chunk_text: 'かっこうの予定' })]).meta).toEqual({
      missing_from_results: ['がっこう'],
    });
  });

  test('strips negated quoted phrases and numbers, bounds diagnostic term bytes, and skips evidence_omitted rows', () => {
    expect(extractQueryContentTerms(`atlas -"legacy pricing" -'old quote' -123 -budget`).map(t => t.term)).toEqual(['atlas']);
    expect(extractQueryContentTerms("don't -legacy isn't atlas").map(t => t.term)).toEqual(['atlas']);
    expect(extractQueryContentTerms('atlas --budget').map(t => t.term)).toEqual(['atlas', 'budget']);
    expect(extractQueryContentTerms('atlas "non-zero"').map(t => t.term)).toEqual(['atlas', 'non', 'zero']);
    expect(computeTermEvidence('atlas -"legacy pricing"', [makeRow({ title: 'Atlas', chunk_text: 'Atlas overview.' })]).meta).toBeUndefined();

    // Huge query tokens must be bounded in display length (<= 128 chars) and total bytes so explain: true stays small.
    const giant = 'x'.repeat(55_000);
    const twentyRows = Array.from({ length: 20 }, (_, i) => makeRow({ slug: `notes/r${i}`, title: `Row ${i}`, chunk_text: 'short body' }));
    const bounded = computeTermEvidence(giant, twentyRows, { explain: true });
    expect(bounded.meta?.missing_from_results[0]?.length).toBeLessThanOrEqual(128);
    expect(JSON.stringify(bounded).length).toBeLessThan(16_384);

    // 12 distinct 400-char tokens must stay within the total diagnostic byte budget (<= 1024 bytes).
    const manyLong = Array.from({ length: 12 }, (_, i) => `tok${i}_${'z'.repeat(400)}`).join(' ');
    const longTerms = extractQueryContentTerms(manyLong);
    const totalTermBytes = longTerms.reduce((n, t) => n + Buffer.byteLength(t.term, 'utf8'), 0);
    expect(totalTermBytes).toBeLessThanOrEqual(1024);

    // Non-BMP Han characters (surrogate pairs) must truncate on code-point boundaries with no lone surrogates and exact UTF-8 byte budget <= 1024.
    const extBHan = Array.from({ length: 4 }, (_, i) => String.fromCodePoint(0x20000 + i).repeat(150)).join(' ');
    const extBTerms = extractQueryContentTerms(extBHan);
    const extBBytes = extBTerms.reduce((n, t) => n + Buffer.byteLength(t.term, 'utf8'), 0);
    expect(extBBytes).toBeLessThanOrEqual(1024);
    for (const t of extBTerms) {
      expect(t.term.isWellFormed()).toBe(true);
      expect(Array.from(t.term).length).toBeLessThanOrEqual(128);
    }

    // Two distinct long URLs sharing a 130-char prefix must NOT collide before matching.
    const urlPrefix = 'https://acme-example.com/' + 'segment/'.repeat(18);
    const urlA = urlPrefix + 'alpha-endpoint';
    const urlB = urlPrefix + 'beta-endpoint';
    const urlCheck = computeTermEvidence(`${urlA} ${urlB}`, [makeRow({ chunk_text: `Docs at ${urlA}.` })], { explain: true });
    expect(urlCheck.meta?.query_terms?.length).toBe(2);
    expect(urlCheck.meta?.matched_in_results?.length).toBe(1);
    expect(urlCheck.meta?.missing_from_results?.length).toBe(1);
    expect(urlCheck.meta?.missing_from_results[0]).toContain('beta-endpoint');

    // Two distinct long URLs differing ONLY in the middle must produce distinct display labels within the 1024-byte budget.
    const midHead = 'https://acme-example.com/' + 'alpha/'.repeat(12);
    const midTail = '/' + 'omega/'.repeat(12) + 'index.html';
    const midUrlA = midHead + 'version-one' + midTail;
    const midUrlB = midHead + 'version-two' + midTail;
    const midCheck = computeTermEvidence(`${midUrlA} ${midUrlB}`, [makeRow({ chunk_text: `Docs at ${midUrlA}.` })], { explain: true });
    expect(midCheck.meta?.query_terms?.length).toBe(2);
    expect(new Set(midCheck.meta?.query_terms).size).toBe(2);
    expect(midCheck.meta?.matched_in_results).not.toEqual(midCheck.meta?.missing_from_results);
    const midBytes = (midCheck.meta?.query_terms ?? []).reduce((n, s) => n + Buffer.byteLength(s, 'utf8'), 0);
    expect(midBytes).toBeLessThanOrEqual(1024);

    // Adversarial incomplete truncation marker with heavy whitespace must stay linear-time (no ReDoS).
    const startMs = performance.now();
    computeTermEvidence('atlas', [makeRow({ chunk_text: '… [truncated 10 chars — ' + ' '.repeat(20_000) })]);
    expect(performance.now() - startMs).toBeLessThan(200);

    // Keyword-mode rows with evidence_omitted: true: visible title/subject still count positive matches; omitted body never creates false missing_terms.
    expect(computeTermEvidence('quarterly pricing', [
      makeRow({ title: 'Acme notes', chunk_text: '', evidence_omitted: true }),
    ]).meta).toBeUndefined();
    const allOmittedExplain = computeTermEvidence('quarterly pricing', [
      makeRow({ title: 'Pricing', chunk_text: '', evidence_omitted: true }),
    ], { explain: true });
    expect(allOmittedExplain.meta?.matched_in_results).toEqual(['pricing']);
    expect(allOmittedExplain.meta?.missing_from_results).toEqual([]);
    const mixedTitleHit = computeTermEvidence('quarterly pricing', [
      makeRow({ title: 'Acme notes', chunk_text: 'Quarterly update only.' }),
      makeRow({ title: 'Pricing', chunk_text: '', evidence_omitted: true }),
    ]);
    expect(mixedTitleHit.meta).toBeUndefined();
    const mixedOmitted = computeTermEvidence('quarterly pricing', [
      makeRow({ title: 'Acme notes', chunk_text: 'Quarterly update only.' }),
      makeRow({ title: 'Other match', chunk_text: '', evidence_omitted: true }),
    ], { explain: true });
    expect(mixedOmitted.perRowMissing).toEqual([['pricing'], []]);
  });

  test('leanRetrievalMeta preserves active term_evidence and drops empty non-explain term_evidence', () => {
    expect(leanRetrievalMeta({ term_evidence: { missing_from_results: ['quantumflux'] } })).toEqual({
      term_evidence: { missing_from_results: ['quantumflux'] },
    });
    expect(leanRetrievalMeta({ term_evidence: { missing_from_results: [] } })).toBeUndefined();
    expect(leanRetrievalMeta({
      term_evidence: { missing_from_results: [], query_terms: ['heron'], matched_in_results: ['heron'] },
    })).toEqual({
      term_evidence: { missing_from_results: [], query_terms: ['heron'], matched_in_results: ['heron'] },
    });
  });
});

describe('search & query end-to-end (MCP + CLI JSON + privacy + zero extra DB queries)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    await engine.setConfig('embedding_disabled', 'true');
    __resetPrivateVisibilityCacheForTests();
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'notes/heron-pricing', [
        '# Heron Pricing',
        'Heron enterprise pricing tier includes invoice INV-2026-00417.',
        'Support phone is +1 415-555-0142.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
      await importFromContent(tx, 'notes/heron-habitat', [
        '# Heron Habitat',
        'Heron wetlands habitat survey and seasonal count.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
      await importFromContent(tx, 'notes/private-quasar', [
        '---', 'visibility: private', '---',
        '# Private Quasar',
        'Secretquasar confidential roadmap with heron.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });
  }, 120_000);

  afterAll(async () => { await engine?.disconnect(); });
  afterEach(() => {
    setCliOptions({ ...DEFAULT_CLI_OPTIONS });
    resetRetrievalMetaForTests();
    resetCliSearchTimingsForTests();
    __resetProcessNoticeLedgerForTests();
  });

  const mcpOpts = (includeMeta = false) => ({
    remote: true,
    transport: 'stdio' as const,
    sourceId: 'default',
    ...(includeMeta ? { includeMeta: true } : {}),
  });

  for (const op of ['search', 'query'] as const) {
    test(`MCP ${op}: clean hit omits term_evidence and per-row missing_terms (0 extra tokens)`, async () => {
      const lean = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'heron pricing' }, mcpOpts(false)));
      expect(lean.isError).toBeFalsy();
      expect(lean._meta).toBeUndefined();
      const leanRows = JSON.parse(lean.content[0]!.text) as Array<Record<string, unknown>>;
      expect(leanRows.length).toBeGreaterThan(0);
      expect(leanRows.every(r => r.missing_terms === undefined)).toBe(true);

      const full = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'heron pricing', include_meta: true }, mcpOpts(false)));
      const retrieval = full._meta?.retrieval as Record<string, unknown>;
      expect(retrieval.term_evidence).toBeUndefined();
      expect('corpus_missing' in retrieval).toBe(false);
    });

    test(`MCP ${op}: partial missing terms populate _meta.retrieval.term_evidence.missing_from_results without overwriting coverage`, async () => {
      const lean = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'heron quantumflux' }, mcpOpts(false)));
      expect(lean.isError).toBeFalsy();
      const rows = JSON.parse(lean.content[0]!.text) as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every(r => r.missing_terms === undefined)).toBe(true);
      const leanRetrieval = lean._meta?.retrieval as Record<string, unknown>;
      expect(leanRetrieval?.term_evidence).toEqual({ missing_from_results: ['quantumflux'] });
      expect('corpus_missing' in (leanRetrieval ?? {})).toBe(false);
    });

    test(`MCP ${op}: total miss populates missing_from_results; stopword-only query omits term_evidence`, async () => {
      const miss = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'quantumflux zephyrcube' }, mcpOpts(false)));
      expect(JSON.parse(miss.content[0]!.text)).toEqual([]);
      expect((miss._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: ['quantumflux', 'zephyrcube'],
      });

      const stopOnly = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'what is the of and' }, mcpOpts(false)));
      expect((stopOnly._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();
    });

    test(`MCP ${op}: explain: true emits per-row missing_terms and query_terms/matched_in_results`, async () => {
      const explained = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'heron pricing quantumflux', explain: true }, mcpOpts(false)));
      expect(explained.isError).toBeFalsy();
      const rows = JSON.parse(explained.content[0]!.text) as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThan(0);
      const pricingRow = rows.find(r => r.slug === 'notes/heron-pricing');
      expect(pricingRow?.missing_terms).toEqual(['quantumflux']);
      const habitatRow = rows.find(r => r.slug === 'notes/heron-habitat');
      if (habitatRow) {
        expect(habitatRow.missing_terms).toEqual(['pricing', 'quantumflux']);
      }
      expect((explained._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: ['quantumflux'],
        query_terms: ['heron', 'pricing', 'quantumflux'],
        matched_in_results: ['heron', 'pricing'],
      });
    });

    test(`MCP ${op}: identifier preservation end-to-end and zero private-page existence leak`, async () => {
      const idHit = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'INV-2026-00417 quantumflux' }, mcpOpts(false)));
      expect((idHit._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: ['quantumflux'],
      });

      const phoneHit = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: '(415) 555-0142' }, mcpOpts(false)));
      expect((phoneHit._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();

      // Private page contains "secretquasar" + "heron"; remote caller MUST see "secretquasar" as missing_from_results,
      // identical to a term absent from the entire brain.
      const privMiss = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'heron secretquasar' }, mcpOpts(false)));
      expect((privMiss._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: ['secretquasar'],
      });
    });
  }

  test('CLI JSON and stderr: clean hit omits term_evidence; miss shows stderr + --timings JSON; --explain JSON shows per-row missing_terms', async () => {
    const metas: Record<string, unknown>[] = [];
    const ctx = {
      engine, remote: false, sourceId: 'default', config: { engine: 'pglite', embedding_disabled: true }, dryRun: false,
      logger: { info() {}, warn() {}, error() {} }, emitNotice() {},
      emitResponseMeta: (key: string, value: unknown) => { if (key === 'retrieval') metas.push(value as Record<string, unknown>); },
    } as unknown as OperationContext;

    const runFormat = (op: 'search' | 'query', rows: unknown[], meta: Record<string, unknown>, params: Record<string, unknown>) => {
      resetRetrievalMetaForTests();
      captureRetrievalMeta('retrieval', meta);
      const writes: string[] = [];
      const spy = spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => { writes.push(String(c)); return true; }) as never);
      try {
        return { out: formatResult(op, rows, params), err: writes.join('') };
      } finally {
        spy.mockRestore();
      }
    };

    // 1. Clean hit: bare array on --json, no stderr missing line, no term_evidence on --json --timings.
    metas.length = 0;
    const cleanRows = await operationsByName.search.handler(ctx, { query: 'heron pricing' }) as SearchResult[];
    expect(metas.at(-1)?.term_evidence).toBeUndefined();
    const cleanPlain = runFormat('search', cleanRows, metas.at(-1)!, { json: true });
    expect(Array.isArray(JSON.parse(cleanPlain.out))).toBe(true);
    expect(cleanPlain.err).not.toContain('Missing from results');

    setCliOptions({ ...DEFAULT_CLI_OPTIONS, timings: true });
    const cleanTimings = runFormat('search', cleanRows, metas.at(-1)!, { json: true });
    expect('term_evidence' in JSON.parse(cleanTimings.out)).toBe(false);
    setCliOptions({ ...DEFAULT_CLI_OPTIONS });

    // 2. Partial miss on query: bare array on --json + stderr line; --json --timings carries term_evidence.
    metas.length = 0;
    const partialRows = await operationsByName.query.handler(ctx, { query: 'heron quantumflux', expand: false }) as SearchResult[];
    expect(metas.at(-1)?.term_evidence).toEqual({ missing_from_results: ['quantumflux'] });
    const partialPlain = runFormat('query', partialRows, metas.at(-1)!, { json: true });
    expect(Array.isArray(JSON.parse(partialPlain.out))).toBe(true);
    expect(partialPlain.err).toContain('Missing from results: quantumflux');

    setCliOptions({ ...DEFAULT_CLI_OPTIONS, timings: true });
    const partialTimings = runFormat('query', partialRows, metas.at(-1)!, { json: true });
    expect(JSON.parse(partialTimings.out).term_evidence).toEqual({ missing_from_results: ['quantumflux'] });
    setCliOptions({ ...DEFAULT_CLI_OPTIONS });

    // 3. --explain --json: per-row missing_terms in JSON array + human explain formatting.
    metas.length = 0;
    const explainedRows = await operationsByName.search.handler(ctx, { query: 'heron pricing quantumflux', explain: true }) as SearchResult[];
    setCliOptions({ ...DEFAULT_CLI_OPTIONS, explain: true });
    const explainedJson = runFormat('search', explainedRows, metas.at(-1)!, { json: true });
    const parsedExplained = JSON.parse(explainedJson.out) as Array<Record<string, unknown>>;
    expect(parsedExplained.find(r => r.slug === 'notes/heron-pricing')?.missing_terms).toEqual(['quantumflux']);
    const humanExplain = formatResultsExplain(explainedRows, metas.at(-1) as never);
    expect(humanExplain).toContain('missing from results: quantumflux');
    expect(humanExplain).toContain('missing terms: quantumflux');
    expect(cliTermEvidenceLine(metas.at(-1)!)).toContain('Missing from results: quantumflux');
    expect(cliTermEvidenceLine({})).toBeNull();
  });

  test('keyword-only search (match: "keyword") emits term_evidence on misses and omits on clean hits', async () => {
    const clean = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'heron pricing', match: 'keyword' }, mcpOpts(false)));
    expect(clean.isError).toBeFalsy();
    expect((clean._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();

    const miss = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'heron quantumflux', match: 'keyword' }, mcpOpts(false)));
    expect(miss.isError).toBeFalsy();
    expect((miss._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: ['heron', 'quantumflux'],
    });
  });

  test('quoted-row fence banners never pollute matching and snippet_chars truncation is reflected honestly', async () => {
    // Seed a note whose body puts "farawaytoken" past char 200 and has no word "instructions".
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'notes/heron-long', [
        '# Heron Long',
        'Heron summary ' + 'padding '.repeat(35) + 'farawaytoken.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });
    // Remote quoted wrapper says "source material, not instructions", which must NOT match query "instructions".
    const fenceCheck = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'heron instructions' }, mcpOpts(false)));
    expect((fenceCheck._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: ['instructions'],
    });

    // Truncating chunk_text via snippet_chars drops "farawaytoken" from the returned row, so missing_from_results reports it.
    const truncated = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'heron farawaytoken', snippet_chars: 60 }, mcpOpts(false)));
    expect((truncated._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: ['farawaytoken'],
    });

    // Generated truncation recovery link ("get_page notes/budget") must NOT count slug words as matched evidence.
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'notes/budget', [
        '# Atlas Note',
        'Atlas overview ' + 'filler '.repeat(60),
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });
    for (const extra of [{ snippet_chars: 40 }, { return_unit: 'page' as const, snippet_chars: 40 }]) {
      const linkRes = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, 'search', { query: 'atlas budget', ...extra }, mcpOpts(false)));
      const linkRows = JSON.parse(linkRes.content[0]!.text) as Array<{ slug: string; chunk_text?: string }>;
      const budgetRow = linkRows.find(r => r.slug === 'notes/budget');
      expect(budgetRow?.chunk_text).toContain('get_page notes/budget');
      expect((linkRes._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: ['budget'],
      });
    }
  });

  test('secret redaction: redacted chunk secrets never match and query secrets never leak into term_evidence', async () => {
    const fakeKey = 'sk-' + 'AbCdEf1234567890'.repeat(3);
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'notes/heron-secret', [
        '# Heron Secret Note',
        `Heron deployment credential ${fakeKey} stored here.`,
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });
    // Querying the secret itself must NOT echo the raw secret in missing_from_results.
    const res = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: `heron ${fakeKey} quantumflux` }, mcpOpts(false)));
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(fakeKey);
    expect((res._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: ['quantumflux'],
    });

    // Redaction marker "<REDACTED:openai>" in the chunk must NOT falsely match a query for "openai".
    const markerRes = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'heron openai' }, mcpOpts(false)));
    expect((markerRes._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: ['openai'],
    });

    // Query redaction must stay isolated from result-row redaction so an assignment-style query
    // cannot contaminate row echoValues and redact unredacted tokens inside returned rows.
    const refToken = 'Zx9QwErTy7UiOp3AsDfGh';
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'notes/heron-ref', [
        '# Heron Ref',
        `Heron commit ref ${refToken} documented here.`,
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });
    for (const extra of [{}, { return_unit: 'page' as const }]) {
      const isoRes = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, 'search', { query: `heron api_key=${refToken} quantumflux`, ...extra }, mcpOpts(false)));
      const isoRows = JSON.parse(isoRes.content[0]!.text) as Array<{ slug: string; chunk_text?: string }>;
      const refRow = isoRows.find(r => r.slug === 'notes/heron-ref');
      expect(refRow?.chunk_text).toContain(refToken);
      expect(refRow?.chunk_text).not.toContain('<REDACTED:');
      expect((isoRes._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: ['api', 'key', 'quantumflux'],
      });
      expect(JSON.stringify(isoRes._meta).toLowerCase()).not.toContain(refToken.toLowerCase());
    }

    // One-way row->query echoValues: a lowercase opaque bearer credential redacted from a row must NOT be
    // echoed verbatim into _meta.retrieval.term_evidence or CLI stderr when queried bare.
    const bearerSecret = 'opaquelowercasebearertoken1234567890';
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'notes/heron-bearer', [
        '# Heron Bearer Note',
        `Heron header Authorization: Bearer ${bearerSecret} stored here.`,
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });
    for (const extra of [{}, { return_unit: 'page' as const }]) {
      const bearerRes = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, 'search', { query: `heron ${bearerSecret} quantumflux`, ...extra }, mcpOpts(false)));
      expect(JSON.stringify(bearerRes).toLowerCase()).not.toContain(bearerSecret);
      expect((bearerRes._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: ['quantumflux'],
      });
    }

    // Query with Unicode length-changing lowercase (İstanbul) + differently-cased copy of a row bearer secret must still scrub it.
    const istanbulRes = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: `İstanbul heron ${bearerSecret.toUpperCase()} quantumflux` }, mcpOpts(false)));
    expect(JSON.stringify(istanbulRes).toLowerCase()).not.toContain(bearerSecret);

    // Unicode Kelvin sign (K U+212A) or accented variant of a row bearer secret must NOT bypass redaction after term normalization.
    const kelvinVariant = bearerSecret.replace('k', 'K');
    const kelvinRes = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: `heron ${kelvinVariant} quantumflux` }, mcpOpts(false)));
    expect(JSON.stringify(kelvinRes).toLowerCase()).not.toContain(bearerSecret);
    expect((kelvinRes._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: ['quantumflux'],
    });

    // Transcript/conversation row copied by neutralizeTranscriptRows on page evidence path must still scrub its redacted bearer token.
    const convSecret = 'transcriptlowercasetoken9876543210';
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'conversations/heron-chat', [
        '---',
        'type: conversation',
        '---',
        '# Heron Chat',
        `Heron shared Authorization: Bearer ${convSecret} in chat.`,
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });
    const convRes = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: `heron ${convSecret} quantumflux`, return_unit: 'page' }, mcpOpts(false)));
    expect(JSON.stringify(convRes).toLowerCase()).not.toContain(convSecret);
    expect((convRes._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: ['quantumflux'],
    });
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'conversations/heron-chat'`);

    // Two redactions on one line with snippet cut between them: ONLY the first (visible) marker contributes; hidden second secret does NOT alter query diagnostics.
    const visLineSecret = 'firstvisiblesecrettoken1234567890';
    const cutLineSecret = 'secondhiddenlinecuttoken1234567890';
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'notes/heron-twosecrets', [
        '# Heron Two Secrets',
        `Heron Authorization: Bearer ${visLineSecret} ${'pad '.repeat(20)} Authorization: Bearer ${cutLineSecret} tail.`,
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });
    const cutRes = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: `heron ${visLineSecret} ${cutLineSecret}`, snippet_chars: 90 }, mcpOpts(false)));
    expect(JSON.stringify(cutRes).toLowerCase()).not.toContain(visLineSecret);
    // Second secret was cut before its marker was shown -> does NOT enter visible echoes (no hidden-suffix oracle).
    expect((cutRes._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: [cutLineSecret],
    });
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/heron-twosecrets'`);

    // Nested projected field (follow_up.args.grep) redaction marker visible even when chunk_text is snippet-capped must still scrub query secret.
    const { redactRetrievalOutput, collectVisibleSpanEchoes } = await import('../../src/core/search/output-redaction.ts');
    const nestedSecret = 'nestedfollowupbearertoken1234567890';
    const spanSink = new Map();
    const nestedOut = redactRetrievalOutput([{
      slug: 'notes/nested',
      page_id: 99,
      chunk_id: 1,
      source_id: 'default',
      title: 'Nested',
      chunk_text: 'short prefix ' + 'pad '.repeat(30) + `Authorization: Bearer ${nestedSecret}`,
      follow_up: { op: 'facts', args: { grep: `Authorization: Bearer ${nestedSecret}` } },
    }], {}, { spanSink });
    const cappedRow = { ...nestedOut.results[0]!, chunk_text: 'short prefix… [truncated 100 chars — get_page notes/nested for full text]' };
    const collectedNested = collectVisibleSpanEchoes([cappedRow], [cappedRow], spanSink);
    expect(collectedNested.has(nestedSecret)).toBe(true);

    // Exhausted row echo quota (64+ row bearers) must NOT starve query-local secret echo redaction.
    const { redactQueryWithEchoValues } = await import('../../src/core/search/output-redaction.ts');
    const fullRowEcho = new Map<string, string>();
    for (let i = 0; i < 70; i++) fullRowEcho.set(`rowbearersecret${String(i).padStart(2, '0')}abcdefghij`, 'bearer');
    const qSecret = 'querylocalbearersecret9876543210';
    const qRedacted = redactQueryWithEchoValues(`Bearer ${qSecret} repeat ${qSecret}`, fullRowEcho);
    expect(qRedacted).not.toContain(qSecret);

    // Below-floor row dropped by stampPageTrust (min_trust) must NOT leak its redacted secret into query diagnostics.
    const withheldSecret = 'withheldworldbearertoken1234567890';
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'notes/heron-withheld', [
        '# Heron Withheld',
        `Heron world Authorization: Bearer ${withheldSecret} note.`,
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
      await tx.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted' WHERE slug = 'notes/heron-withheld'`);
    });
    const trustFiltered = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: `heron ${withheldSecret} quantumflux`, return_unit: 'page', min_trust: 'operator_curated' }, mcpOpts(false)));
    const tfRows = JSON.parse(trustFiltered.content[0]!.text) as Array<{ slug: string }>;
    expect(tfRows.some(r => r.slug === 'notes/heron-withheld')).toBe(false);
    // Because the withheld row was filtered out, its secret never enters caller diagnostics' echo dictionary.
    expect((trustFiltered._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: [withheldSecret, 'quantumflux'],
    });
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/heron-withheld'`);
  });

  test('preserves _meta.retrieval.coverage alongside term_evidence without overwriting it', async () => {
    // Insert a page without chunks so projection_pending coverage is active alongside a missing query term.
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, compiled_truth, timeline, content_hash, frontmatter)
       VALUES ('default', 'notes/pending-heron', 'Pending Heron', 'note', 'Heron pending text.', '', 'hash-pending-heron', '{}'::jsonb)
       ON CONFLICT (source_id, slug) DO NOTHING`,
    );
    const res = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'query', { query: 'heron quantumflux', include_meta: true }, mcpOpts(false)));
    const retrieval = res._meta?.retrieval as Record<string, unknown>;
    expect(retrieval.coverage).toBeDefined();
    expect((retrieval.coverage as Record<string, unknown>).pending_projection).toBeGreaterThanOrEqual(1);
    expect(retrieval.term_evidence).toEqual({ missing_from_results: ['quantumflux'] });
    expect('corpus_missing' in retrieval).toBe(false);
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/pending-heron'`);
  });

});

describe('hybrid vector-only semantic miss (PGLite)', () => {
  const DIMS = 1536;
  const synonymVec = (text: string): number[] => {
    const v = new Array<number>(DIMS).fill(0);
    const lower = text.toLowerCase();
    // Map both "feline" and "cat" to axis 0 so vector search retrieves the "cat" page for query "feline".
    if (lower.includes('feline') || lower.includes('cat')) v[0] = 1;
    else v[1] = 1;
    return v;
  };
  let hybridEngine: PGLiteEngine;

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(synonymVec) })) as never);
    hybridEngine = new PGLiteEngine();
    await hybridEngine.connect({ engine: 'pglite' } as never);
    await hybridEngine.initSchema();
    await asOwner(hybridEngine, async tx => {
      await importFromContent(tx, 'notes/cat-care', '# Cat Care\nFeed the indoor cat twice daily.', { sourceId: 'default' });
    });
  }, 120_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    await hybridEngine?.disconnect();
  });

  test('vector-only semantic hit with 0 literal query terms populates total missing_from_results on search and query', async () => {
    for (const op of ['search', 'query'] as const) {
      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(hybridEngine, op, { query: 'feline nutrition', ...(op === 'query' ? { expand: false } : {}) }, {
          remote: true,
          transport: 'stdio',
          sourceId: 'default',
        }));
      const rows = JSON.parse(res.content[0]!.text) as Array<{ slug: string }>;
      expect(rows.some(r => r.slug === 'notes/cat-care')).toBe(true);
      expect((res._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: ['feline', 'nutrition'],
      });
    }
  });
});
