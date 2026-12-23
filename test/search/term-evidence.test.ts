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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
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
import { __resetFactsDrainNoticesForTests } from '../../src/core/facts/drain.ts';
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
import { withOnWrite } from '../helpers/on-write.ts';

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
    // URL identifiers match on full URL while displaying only scheme + host (never reproducing reset/sign-in paths or query tokens).
    expect(extractQueryContentTerms('https://acme-example.com/pricing').map(t => t.term)).toEqual(['https://acme-example.com/…']);
    expect(extractQueryContentTerms('https://acme-example.com').map(t => t.term)).toEqual(['https://acme-example.com']);
    expect(extractQueryContentTerms('https://app.acme-example.com/reset?token=opaque999#frag').map(t => t.term)).toEqual(['https://app.acme-example.com/…']);
    expect(extractQueryContentTerms('deadbeef42').map(t => t.term)).toEqual(['deadbeef42']);
    expect(extractQueryContentTerms('987654321').map(t => t.term)).toEqual(['987654321']);

    expect(
      extractQueryContentTerms('Check status of INV-2026-00417 and email alice@acme-example.com or call (415) 555-0142!').map(t => t.term),
    ).toEqual(['check', 'status', 'INV-2026-00417', 'email', 'alice@acme-example.com', 'call', '(415) 555-0142']);

    expect(
      extractQueryContentTerms('See https://www.acme-example.com/api/v2, commit a1b2c3d4ef, order 987654321.').map(t => t.term),
    ).toEqual(['see', 'https://www.acme-example.com/…', 'commit', 'a1b2c3d4ef', 'order', '987654321']);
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

    // Empty 0-row responses omit term_evidence in default mode (empty_retrieval already reports 0 results),
    // while explain: true still reports full query_terms / missing_from_results breakdown.
    const totalEmpty = computeTermEvidence('quantumflux zephyrcube', [], { explain: false });
    expect(totalEmpty.meta).toBeUndefined();
    expect(totalEmpty.perRowMissing).toBeUndefined();
    const totalEmptyExplain = computeTermEvidence('quantumflux zephyrcube', [], { explain: true });
    expect(totalEmptyExplain.meta).toEqual({
      missing_from_results: ['quantumflux', 'zephyrcube'],
      query_terms: ['quantumflux', 'zephyrcube'],
      matched_in_results: [],
    });
    expect(totalEmptyExplain.perRowMissing).toEqual([]);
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

    // Japanese Katakana prolonged sound mark ー (U+30FC) stays attached to its word: サーバー must NOT falsely match サービスのバージョン.
    expect(computeTermEvidence('サーバー', [makeRow({ title: 'メモ', chunk_text: 'サービスのバージョンを確認' })]).meta).toEqual({
      missing_from_results: ['サーバー'],
    });
    expect(computeTermEvidence('サーバー', [makeRow({ title: 'メモ', chunk_text: '新しいサーバーを起動' })]).meta).toBeUndefined();

    // Hindi Devanagari spacing vowel marks (\p{Mc}) stay intact: दिन (day) must NOT falsely match दान (donation).
    expect(computeTermEvidence('दिन', [makeRow({ title: 'नोट', chunk_text: 'यह दान का विवरण है' })]).meta).toEqual({
      missing_from_results: ['दिन'],
    });
    expect(computeTermEvidence('दिन', [makeRow({ title: 'नोट', chunk_text: 'आज का दिन अच्छा है' })]).meta).toBeUndefined();

    // URL and code identifiers containing phone-like digit runs must NOT be split by the phone pre-pass,
    // and URL display labels must never reproduce path/query access tokens on misses.
    expect(computeTermEvidence('status https://example.com/555-555-0142', [
      makeRow({ title: 'Status', chunk_text: 'Status for example.com and phone 555-555-0142 separately.' }),
    ]).meta).toEqual({ missing_from_results: ['https://example.com/…'] });
    expect(computeTermEvidence('status https://example.com/555-555-0142', [
      makeRow({ title: 'Status', chunk_text: 'Status at https://example.com/555-555-0142.' }),
    ]).meta).toBeUndefined();
    expect(computeTermEvidence('https://app.example.com/magic?token=secretlink123', [
      makeRow({ title: 'Other', chunk_text: 'Unrelated content.' }),
    ]).meta).toEqual({
      missing_from_results: ['https://app.example.com/…'],
    });
    // Long (>200-char), explicit-port, scheme-less, and markdown-wrapped URLs rejected by parseIdentifier must be omitted rather than tokenized into words.
    const longResetUrl = 'https://app.example.com/reset/' + 'seg/'.repeat(55) + 'opaqueresetcode999';
    expect(extractQueryContentTerms(longResetUrl)).toEqual([]);
    expect(extractQueryContentTerms(`status ${longResetUrl}`).map(t => t.term)).toEqual(['status']);
    expect(extractQueryContentTerms('status https://app.example.com:8443/signin?code=opaqueportcode77').map(t => t.term)).toEqual(['status']);
    expect(extractQueryContentTerms('docs.example.com:8443/reference/chapter')).toEqual([]);
    expect(extractQueryContentTerms('status docs.example.com:8443/reference/chapter').map(t => t.term)).toEqual(['status']);
    expect(extractQueryContentTerms('status localhost:8443/magic/secret99').map(t => t.term)).toEqual(['status']);
    // Entire URL-bearing token (including apostrophes inside explicit-port URLs and markdown links) is discarded whole.
    expect(extractQueryContentTerms('check [signin](https://app.example.com:8443/reset/opaquekey88/555-555-0142)').map(t => t.term)).toEqual(['check']);
    expect(extractQueryContentTerms("status https://app.example.com:8443/reset/foo'opaqueaccess99").map(t => t.term)).toEqual(['status']);
    expect(extractQueryContentTerms("status docs.example.com:8443/reset/bar'opaqueaccess88").map(t => t.term)).toEqual(['status']);
    // Protocol-relative URLs (//host/path) are discarded whole rather than exposing path tokens.
    expect(extractQueryContentTerms('//example.test/docs/chapter')).toEqual([]);
    expect(extractQueryContentTerms('status //example.test/reset/opaquecode77').map(t => t.term)).toEqual(['status']);
    expect(extractQueryContentTerms('check [signin](//example.test/reset/opaquecode66)').map(t => t.term)).toEqual(['check']);
    expect(extractQueryContentTerms('check href="//example.test/reset/samplemarker"').map(t => t.term)).toEqual(['check']);
    expect(extractQueryContentTerms('check //user:samplemarker@example.test').map(t => t.term)).toEqual(['check']);
    expect(extractQueryContentTerms('check //user:samplemarker@[::1]').map(t => t.term)).toEqual(['check']);
    expect(extractQueryContentTerms('check href="//user:samplemarker@[::1]"').map(t => t.term)).toEqual(['check']);
    expect(extractQueryContentTerms('check //user:samplemarker@[::1].').map(t => t.term)).toEqual(['check']);
    expect(extractQueryContentTerms('check **//user:samplemarker@[::1]**').map(t => t.term)).toEqual(['check']);
    expect(extractQueryContentTerms('check **//user:samplemarker@[::1]**—updated').map(t => t.term)).toEqual(['check']);
    // 64 KiB adversarial dotted non-URL stays strictly linear-time (no quadratic URL pre-pass).
    const dottedStart = performance.now();
    extractQueryContentTerms('a.'.repeat(30_000));
    expect(performance.now() - dottedStart).toBeLessThan(200);
    // Comma-separated identifiers (including phone-like code runs) retain identity before the phone pre-pass.
    expect(computeTermEvidence('INV-123,PO-456', [
      makeRow({ title: 'Fragments', chunk_text: 'INV and PO with 123 and 456 separately.' }),
    ], { explain: true }).meta?.missing_from_results).toEqual(['INV-123', 'PO-456']);
    expect(computeTermEvidence('INV-555-555-0142,PO-456', [
      makeRow({ title: 'Split', chunk_text: 'INV phone 555-555-0142 and PO-456.' }),
    ], { explain: true }).meta?.missing_from_results).toEqual(['INV-555-555-0142']);
    // Case-sensitive URL paths/queries + internal period boundary (/docs/API.json must NOT match /docs/API).
    const urlCaseCheck = computeTermEvidence('https://example.com/docs/API https://example.com/docs/api', [
      makeRow({ title: 'Docs', chunk_text: 'İstanbul reference at https://EXAMPLE.COM/docs/api.' }),
    ], { explain: true });
    expect(urlCaseCheck.meta?.query_terms).toEqual(['https://example.com/…#1', 'https://example.com/…#2']);
    expect(urlCaseCheck.meta?.matched_in_results).toEqual(['https://example.com/…#2']);
    expect(urlCaseCheck.meta?.missing_from_results).toEqual(['https://example.com/…#1']);
    expect(computeTermEvidence('https://example.com/docs/API', [
      makeRow({ title: 'JSON', chunk_text: 'Schema at https://example.com/docs/API.json.' }),
    ]).meta).toEqual({ missing_from_results: ['https://example.com/…'] });
    expect(computeTermEvidence('https://example.test/Products', [
      makeRow({ title: 'OData', chunk_text: 'Query https://example.test/Products?$select=Name here.' }),
    ]).meta).toEqual({ missing_from_results: ['https://example.test/…'] });
    expect(computeTermEvidence('https://example.test/Products', [
      makeRow({ title: 'Slash Query', chunk_text: 'Query https://example.test/Products/?page=2 here.' }),
    ]).meta).toEqual({ missing_from_results: ['https://example.test/…'] });
    expect(computeTermEvidence('https://example.test/Products', [
      makeRow({ title: 'Bold Markdown', chunk_text: '**Docs are at https://example.test/Products.**' }),
    ]).meta).toBeUndefined();
    expect(computeTermEvidence('https://example.test/Products', [
      makeRow({ title: 'Star Path', chunk_text: 'Draft at https://example.test/Products*draft here.' }),
    ]).meta).toEqual({ missing_from_results: ['https://example.test/…'] });
    expect(computeTermEvidence('https://example.test/Products', [
      makeRow({ title: 'Bold EmDash', chunk_text: '**https://example.test/Products**—updated today.' }),
    ]).meta).toBeUndefined();
    expect(computeTermEvidence('https://example.test/caf', [
      makeRow({ title: 'Unicode Path', chunk_text: 'Menu at https://example.test/café today.' }),
    ]).meta).toEqual({ missing_from_results: ['https://example.test/…'] });
    expect(computeTermEvidence('https://example.test/Products', [
      makeRow({ title: 'Ellipsis', chunk_text: 'Docs are at https://example.test/Products...' }),
    ]).meta).toBeUndefined();
    expect(computeTermEvidence('https://example.com/docs/API', [
      makeRow({ title: 'Inline code', chunk_text: 'See `https://example.com/docs/API` for details.' }),
    ]).meta).toBeUndefined();
    expect(computeTermEvidence('https://example.com/docs/API', [
      makeRow({ title: '日本語', chunk_text: '詳細はhttps://example.com/docs/API。' }),
    ]).meta).toBeUndefined();
    // At the 1,024-byte display budget, colliding URLs across multiple hosts STILL produce globally unique labels within budget.
    const fillTerms = Array.from({ length: 8 }, (_, i) => `k${i}${'z'.repeat(114)}`).join(' ');
    const budgetUrlCheck = computeTermEvidence(`https://example.co/a https://example.co/b https://example.cz/a https://example.cz/b ${fillTerms}`, [
      makeRow({ title: 'Only One', chunk_text: 'Link https://example.co/a' }),
    ], { explain: true });
    const bTerms = budgetUrlCheck.meta?.query_terms ?? [];
    expect(new Set(bTerms).size).toBe(bTerms.length);
    expect(budgetUrlCheck.meta?.matched_in_results?.length).toBe(1);
    expect(budgetUrlCheck.meta?.missing_from_results?.includes(budgetUrlCheck.meta.matched_in_results![0]!)).toBe(false);
    expect(bTerms.reduce((n, s) => n + Buffer.byteLength(s, 'utf8'), 0)).toBeLessThanOrEqual(1024);
    // International embedded phone numbers match the same PHONE_RE contract as standalone phone queries.
    expect(computeTermEvidence('contact +44 20 7946 0123', [
      makeRow({ title: 'UK Office', chunk_text: 'Contact +442079460123 for support.' }),
    ]).meta).toBeUndefined();

    // Non-explain clean hit stops indexing rows once all query terms match in row 1.
    const bigRows = [
      makeRow({ slug: 'notes/first', title: 'Atlas', chunk_text: 'Atlas overview.' }),
      ...Array.from({ length: 100 }, (_, i) => makeRow({ slug: `notes/pad${i}`, title: `Pad ${i}`, chunk_text: 'unrelated '.repeat(800) })),
    ];
    const perfStart = performance.now();
    expect(computeTermEvidence('atlas', bigRows).meta).toBeUndefined();
    expect(performance.now() - perfStart).toBeLessThan(100);
    expect(computeTermEvidence('INV-555-555-0142', [
      makeRow({ title: 'Invoice', chunk_text: 'Phone 555-555-0142 only.' }),
    ]).meta).toEqual({ missing_from_results: ['INV-555-555-0142'] });

    // Identifier and CJK matching must NOT bridge across title, source_subject, and chunk_text boundaries.
    expect(computeTermEvidence('(212) 555-0100', [
      makeRow({ title: 'Office 212', chunk_text: '555-0100 main desk' }),
    ]).meta).toEqual({ missing_from_results: ['(212) 555-0100'] });
    expect(computeTermEvidence('サーバー', [
      makeRow({ title: 'サー', chunk_text: 'バーの案内' }),
    ]).meta).toEqual({ missing_from_results: ['サーバー'] });
  });

  test('delegates exclusion/path stripping to single-AST query-operators while keeping literals positive, bounds bytes, and skips evidence_omitted rows', () => {
    expect(extractQueryContentTerms(`atlas -"legacy pricing" -budget path:docs/* -path:archive/*`).map(t => t.term)).toEqual(['atlas']);
    expect(extractQueryContentTerms('atlas -123 --budget').map(t => t.term)).toEqual(['atlas', '123', 'budget']);
    expect(extractQueryContentTerms('alpha - beta').map(t => t.term)).toEqual(['alpha', 'beta']);
    expect(extractQueryContentTerms('alpha -(beta)').map(t => t.term)).toEqual(['alpha', 'beta']);
    expect(extractQueryContentTerms('alpha - -beta').map(t => t.term)).toEqual(['alpha']);
    expect(extractQueryContentTerms("don't -legacy isn't atlas").map(t => t.term)).toEqual(['atlas']);
    expect(extractQueryContentTerms('atlas --budget').map(t => t.term)).toEqual(['atlas', 'budget']);
    expect(extractQueryContentTerms('atlas "non-zero"').map(t => t.term)).toEqual(['atlas', 'non', 'zero']);
    expect(computeTermEvidence('alpha - beta', [makeRow({ title: 'Alpha', chunk_text: 'Alpha details.' })]).meta).toEqual({ missing_from_results: ['beta'] });
    expect(computeTermEvidence('alpha - -beta', [makeRow({ title: 'Alpha', chunk_text: 'Alpha details.' })]).meta).toBeUndefined();
    expect(computeTermEvidence('atlas -"legacy pricing" -budget', [makeRow({ title: 'Atlas', chunk_text: 'Atlas overview.' })]).meta).toBeUndefined();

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

    // Two distinct URLs on the same host match independently while disambiguating with #1/#2 without reproducing raw paths.
    const urlPrefix = 'https://acme-example.com/' + 'segment/'.repeat(18);
    const urlA = urlPrefix + 'alpha-endpoint';
    const urlB = urlPrefix + 'beta-endpoint';
    const urlCheck = computeTermEvidence(`${urlA} ${urlB}`, [makeRow({ chunk_text: `Docs at ${urlA}.` })], { explain: true });
    expect(urlCheck.meta?.query_terms).toEqual(['https://acme-example.com/…#1', 'https://acme-example.com/…#2']);
    expect(urlCheck.meta?.matched_in_results).toEqual(['https://acme-example.com/…#1']);
    expect(urlCheck.meta?.missing_from_results).toEqual(['https://acme-example.com/…#2']);
    expect(JSON.stringify(urlCheck)).not.toContain('beta-endpoint');

    // Two distinct long non-URL tokens differing ONLY in the middle produce distinct display labels within the 1024-byte budget.
    const midHead = 'prefix' + 'alpha'.repeat(16);
    const midTail = 'omega'.repeat(16) + 'tail';
    const midTokA = midHead + 'versionone' + midTail;
    const midTokB = midHead + 'versiontwo' + midTail;
    const midCheck = computeTermEvidence(`${midTokA} ${midTokB}`, [makeRow({ chunk_text: `Docs at ${midTokA}.` })], { explain: true });
    expect(midCheck.meta?.query_terms?.length).toBe(2);
    expect(new Set(midCheck.meta?.query_terms).size).toBe(2);
    expect(midCheck.meta?.matched_in_results).not.toEqual(midCheck.meta?.missing_from_results);
    const midBytes = (midCheck.meta?.query_terms ?? []).reduce((n, s) => n + Buffer.byteLength(s, 'utf8'), 0);
    expect(midBytes).toBeLessThanOrEqual(1024);

    // Two colliding 30 KB tokens sharing a huge prefix must disambiguate in linear time (no quadratic Array.from inside while loop).
    const hugePrefix = 'a'.repeat(30_000);
    const hugeTokA = hugePrefix + '1' + 'b'.repeat(200);
    const hugeTokB = hugePrefix + '2' + 'b'.repeat(200);
    const disambigStart = performance.now();
    const hugeTerms = extractQueryContentTerms(`${hugeTokA} ${hugeTokB}`);
    expect(performance.now() - disambigStart).toBeLessThan(500);
    expect(hugeTerms.length).toBe(2);
    expect(new Set(hugeTerms.map(t => t.term)).size).toBe(2);

    // Colliding long tokens followed by enough terms + an embedded phone hitting the 12-term cap must still disambiguate labels.
    const capPad = Array.from({ length: 9 }, (_, i) => `padword${i}`).join(' ');
    const phoneCapTerms = extractQueryContentTerms(`${midTokA} ${midTokB} ${capPad} (415) 555-0142 extraword`);
    expect(phoneCapTerms.length).toBe(12);
    expect(new Set(phoneCapTerms.slice(0, 2).map(t => t.term)).size).toBe(2);

    // Unit level: redaction markers in chunk text never falsely match query words.
    expect(computeTermEvidence('heron openai', [makeRow({ title: 'Heron', chunk_text: 'Heron <REDACTED:openai> note.' })]).meta).toEqual({
      missing_from_results: ['openai'],
    });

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

  beforeEach(() => {
    __resetFactsDrainNoticesForTests();
  });
  afterAll(async () => { await engine?.disconnect(); });
  afterEach(() => {
    setCliOptions({ ...DEFAULT_CLI_OPTIONS });
    resetRetrievalMetaForTests();
    resetCliSearchTimingsForTests();
    __resetProcessNoticeLedgerForTests();
    __resetFactsDrainNoticesForTests();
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

    test(`MCP ${op}: empty 0-row response and stopword-only query omit term_evidence; explain: true reports breakdown`, async () => {
      const miss = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'quantumflux zephyrcube' }, mcpOpts(false)));
      expect(JSON.parse(miss.content[0]!.text)).toEqual([]);
      expect((miss._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();

      const missExplain = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'quantumflux zephyrcube', explain: true }, mcpOpts(false)));
      expect(JSON.parse(missExplain.content[0]!.text)).toEqual([]);
      expect((missExplain._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: ['quantumflux', 'zephyrcube'],
        query_terms: ['quantumflux', 'zephyrcube'],
        matched_in_results: [],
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

    const partialMiss = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'heron OR quantumflux', match: 'keyword' }, mcpOpts(false)));
    expect(partialMiss.isError).toBeFalsy();
    expect((partialMiss._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: ['quantumflux'],
    });

    const emptyMiss = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'heron quantumflux', match: 'keyword' }, mcpOpts(false)));
    expect(emptyMiss.isError).toBeFalsy();
    expect(JSON.parse(emptyMiss.content[0]!.text)).toEqual([]);
    expect((emptyMiss._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();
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

  test('secret redaction: fail closed on redacted responses, isolate query redaction, and prevent hidden-evidence oracles', () => withOnWrite('redact', async () => {
    // 1. Query redaction stays isolated from result-row redaction: an assignment-style query
    //    never contaminates row redaction AND its query-local secret never leaks into term_evidence.
    const refToken = ['Zx9QwErTy', '7UiOp3AsDfGh'].join('');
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
      // Query itself held a recognized credential -> fail closed (omit term_evidence) without touching row redaction.
      expect((isoRes._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();
      expect(JSON.stringify(isoRes._meta ?? {}).toLowerCase()).not.toContain(refToken.toLowerCase());
    }

    // 2. Any query containing a recognized credential (short password, spaced passphrase + bare repeat, bearer, Hangul, URL password)
    //    fails closed and omits term_evidence so zero repeat or partial secret ever echoes to MCP _meta or CLI stderr.
    const { atomicRedactionSplit, hasRedactionMarker, redactQueryForDiagnostics, redactRetrievalOutput } = await import('../../src/core/search/output-redaction.ts');
    const shortPwMiss = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'zzzmissing password: shortpw repeat shortpw passphrase: "amber velvet maple" amber' }, mcpOpts(false)));
    expect(JSON.stringify(shortPwMiss).toLowerCase()).not.toContain('shortpw');
    expect(JSON.stringify(shortPwMiss).toLowerCase()).not.toContain('amber');
    expect((shortPwMiss._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();

    // Bounded O(1) atomic redaction span splitting + strict marker validation (literal prose '<REDACTED: example ...>' never bypasses snippet_chars).
    expect(atomicRedactionSplit('Heron <REDACTED:bearer> tail', 12, { keepLeading: true })).toBe(6);
    expect(atomicRedactionSplit('<REDACTED:openai> safe suffix', 12, { keepLeading: true })).toBe(17);
    expect(atomicRedactionSplit('<REDACTED:openai:ss_0123456789ab> safe', 12, { keepLeading: true })).toBe(33);
    expect(atomicRedactionSplit('<REDACTED:openai> safe suffix', 12)).toBe(0);
    expect(atomicRedactionSplit('Heron <REDACTED:bearer> tail', 23)).toBe(23);
    expect(atomicRedactionSplit('<REDACTED: example prose ' + 'x'.repeat(200) + '>', 20, { keepLeading: true })).toBe(20);
    const { splitPieces } = await import('../../src/core/search/evidence-delivery.ts');
    const splitStart = performance.now();
    splitPieces('x'.repeat(250_000));
    expect(performance.now() - splitStart).toBeLessThan(200);

    const qSecret = 'querylocalbearersecret9876543210';
    const qKelvin = qSecret.replace('k', 'K');
    expect(redactQueryForDiagnostics(`İstanbul Bearer ${qSecret} repeat ${qSecret.toUpperCase()} ${qKelvin}`)).toBe('');
    const jamoHangul = '\u1112\u1161\u11ab\u1100\u1173\u11afZx9QwErTy7UiOp3AsDfGh';
    const composedHangul = '한글Zx9QwErTy7UiOp3AsDfGh';
    expect(redactQueryForDiagnostics(`api_key="${jamoHangul}" repeat ${composedHangul}`)).toBe('');
    expect(redactQueryForDiagnostics(`api_key="${composedHangul}" repeat ${jamoHangul}`)).toBe('');
    // Pasted HTTP Cookie headers are detected via TRANSCRIPT_LANE_SCAN_OPTS and suppress term diagnostics cleanly.
    const cookieVal = 'opaquecookiesession9876543210abcdef';
    expect(redactQueryForDiagnostics(`heron Cookie: session_id=${cookieVal}; theme=dark quantumflux`)).toBe('');
    const cookieMiss = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: `zzzmissing Cookie: session_id=${cookieVal}` }, mcpOpts(false)));
    expect(JSON.stringify(cookieMiss).toLowerCase()).not.toContain(cookieVal);
    expect((cookieMiss._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();
    expect(redactQueryForDiagnostics('heron pricing quantumflux')).toBe('heron pricing quantumflux');

    // 3. Nested projected field (follow_up.args.grep) carrying a redaction marker triggers fail-closed detection even when chunk_text is capped.
    const nestedSecret = 'nestedfollowupbearertoken1234567890';
    const nestedOut = redactRetrievalOutput([{
      slug: 'notes/nested',
      page_id: 99,
      chunk_id: 1,
      source_id: 'default',
      title: 'Nested',
      chunk_text: 'short prefix ' + 'pad '.repeat(30) + `Authorization: Bearer ${nestedSecret}`,
      follow_up: { op: 'facts', args: { grep: `Authorization: Bearer ${nestedSecret}` } },
    }], {});
    const cappedRow = { ...nestedOut.results[0]!, chunk_text: 'short prefix… [truncated 100 chars — get_page notes/nested for full text]' };
    expect(hasRedactionMarker([cappedRow])).toBe(true);
    expect(hasRedactionMarker([{ ...cappedRow, follow_up: { op: 'facts', args: { grep: 'plain' } } }])).toBe(false);

    // 4. Below-floor row dropped by stampPageTrust (min_trust) never affects caller term_evidence (zero withheld-row oracle).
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
    expect((trustFiltered._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
      missing_from_results: [withheldSecret, 'quantumflux'],
    });
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/heron-withheld'`);

    // 5. Snippet truncation cutting before OR mid-marker backs off atomically so zero partial marker leaks and zero hidden-suffix oracle exists.
    const hiddenTailSecret = 'hiddentailsuffixbearertoken1234567890';
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'notes/heron-hidden-tail', [
        '# Heron Hidden Tail',
        `Heron Authorization: Bearer ${hiddenTailSecret} tail.`,
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });
    // '# Heron Hidden Tail\nHeron Authorization: Bearer <REDACTED:bearer> tail.' -> index 48 is `<REDACTED:bearer>`; cap at 55 lands mid-marker!
    for (const extra of [{ snippet_chars: 55 }, { return_unit: 'page' as const, snippet_chars: 55 }]) {
      const midCutRes = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, 'search', { query: `heron ${hiddenTailSecret} quantumflux`, ...extra }, mcpOpts(false)));
      expect(JSON.stringify(midCutRes.content)).not.toContain('<REDACTED:');
      expect(JSON.stringify(midCutRes.content)).not.toContain('<RED');
      expect((midCutRes._meta?.retrieval as Record<string, unknown>)?.term_evidence).toEqual({
        missing_from_results: [hiddenTailSecret, 'quantumflux'],
      });
    }
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/heron-hidden-tail'`);

    // 5b. Caller-visible _meta.retrieval.saved_facts carrying a redaction marker fails closed even when no returned row has a marker.
    const factBearer = 'savedfactlowercasetoken1234567890abcd';
    try {
      await engine.insertFact({
        fact: `Heron pricing token Authorization: Bearer ${factBearer}`,
        kind: 'fact',
        entity_slug: 'notes/heron-pricing',
        source: 'test',
        visibility: 'world',
      }, { source_id: 'default' });
      const factRes = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, 'search', { query: `heron pricing ${factBearer} quantumflux` }, mcpOpts(false)));
      expect(factRes.content[0]!.text).not.toContain('<REDACTED:');
      expect(JSON.stringify(factRes._meta?.retrieval)).toContain('<REDACTED:bearer>');
      expect(JSON.stringify(factRes).toLowerCase()).not.toContain(factBearer);
      expect((factRes._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();
    } finally {
      await engine.executeRaw(`DELETE FROM facts WHERE entity_slug = 'notes/heron-pricing'`);
    }

    // 6. Visible redacted rows (API keys, lowercase bearer, padded share keys, neutralized transcripts, two secrets on one line):
    //    fail closed by omitting term_evidence so zero redacted secret or alias ever echoes to _meta or CLI stderr.
    const fakeKey = 'sk-' + 'AbCdEf1234567890'.repeat(3);
    const bearerSecret = 'opaquelowercasebearertoken1234567890';
    const convSecret = 'transcriptlowercasetoken9876543210';
    const shareKeyUnpadded = ['A9zK7mPqR2xT8vW4', 'yB6nC1dF3gH5jL0s', 'U9eV2wX4yZ8'].join('');
    try {
      await asOwner(engine, async tx => {
        await importFromContent(tx, 'notes/heron-secret', [
          '# Heron Secret Note',
          `Heron deployment credential ${fakeKey} stored here.`,
        ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
        await importFromContent(tx, 'notes/heron-bearer', [
          '# Heron Bearer Note',
          `Heron header Authorization: Bearer ${bearerSecret} stored here.`,
          `Heron share https://share.1password.com/s#${shareKeyUnpadded}== stored here.`,
        ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
        await importFromContent(tx, 'conversations/heron-chat', [
          '---',
          'type: conversation',
          '---',
          '# Heron Chat',
          `Heron shared <tool_call>run()</tool_call> Authorization: Bearer ${convSecret} in chat.`,
        ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
      });
      for (const [query, extra, forbidden] of [
        [`heron ${fakeKey} quantumflux`, {}, fakeKey],
        [`heron ${bearerSecret} quantumflux`, {}, bearerSecret],
        [`heron ${bearerSecret} quantumflux`, { return_unit: 'page' as const }, bearerSecret],
        [`heron ${bearerSecret.replace('k', 'K')} quantumflux`, {}, bearerSecret],
        [`heron ${shareKeyUnpadded} quantumflux`, {}, shareKeyUnpadded],
        [`heron ${convSecret} quantumflux`, { return_unit: 'page' as const }, convSecret],
        [`heron ${bearerSecret} quantumflux`, { explain: true }, bearerSecret],
      ] as const) {
        const r = await withEnv(KEYLESS_ENV, () => dispatchToolCall(engine, 'search', { query, ...extra }, mcpOpts(false)));
        expect(JSON.stringify(r).toLowerCase()).not.toContain(forbidden.toLowerCase());
        expect((r._meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence).toBeUndefined();
      }
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug IN ('notes/heron-secret', 'notes/heron-bearer', 'conversations/heron-chat', 'notes/heron-ref')`);
    }
  }));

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

  beforeEach(() => {
    __resetFactsDrainNoticesForTests();
  });

  afterEach(() => {
    __resetFactsDrainNoticesForTests();
  });

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    __resetFactsDrainNoticesForTests();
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
