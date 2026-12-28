/**
 * sb2-09 Part 1 PR 2 (GST-5482): Single-AST query-operators.ts & hybrid/recall
 * inline -term / -"phrase" exclusions.
 *
 * Covers:
 *  1. Single-AST parser grammar (NFKC, curly quotes, literals vs exclusions,
 *     OR distribution, degenerate OR normalization, stopword guard, CJK safety,
 *     keyless OR-fallback compilation, Wave 1 path: refusals, operator-only &
 *     bounds overflow).
 *  2. O(N) Unicode word-boundary & CJK/phrase negative matching on authored
 *     text only (never synthetic labels, slugs, or cross-field bridges).
 *  3. Live PGLite websearch_to_tsquery parity for compiled queries.
 *  4. Hybrid search, search, query, and recall integration: embedQuery spy
 *     proves cleanQuery is embedded (not -oauth), cross-arm veto across vector,
 *     keyword, title, exact-lookup, alias-fanout, facts-arm, saved_facts,
 *     evidence-delivery expansion, keyless OR-fallback + anyWordFill, CJK
 *     hybrid vs match:"keyword" refusal, SemanticQueryCache bypass,
 *     filter-hint cleanQuery, term-evidence integration, two-principal
 *     zero-existence-oracle equivalence, and secret fail-closed _meta.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { hybridSearch, hybridSearchCached } from '../../src/core/search/hybrid.ts';
import { semanticCacheSkipped, type SemanticCacheHandle } from '../../src/core/search/hybrid/cache-stages.ts';
import { filterHint } from '../../src/core/search/filter-hint.ts';
import { computeTermEvidence, extractQueryContentTerms } from '../../src/core/search/term-evidence.ts';
import { leanRetrievalMeta } from '../../src/core/lean-meta.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import * as gateway from '../../src/core/ai/gateway.ts';
import type { SearchResult } from '../../src/core/types.ts';
import {
  MAX_NEGATIVE_CHARS,
  MAX_NEGATIVE_FILTERS,
  MAX_PATH_GLOBS,
  MAX_PATH_GLOB_CHARS,
  MAX_WILDCARDS_PER_GLOB,
  buildOperatorsMeta,
  LITERAL_QUERY_OPERATORS,
  compileAliasOrWebsearchQuery,
  compileVariantWebsearchQuery,
  filterExcludedRows,
  matchesNegativeFilter,
  parseQueryOperators,
  rowMatchesNegativeFilter,
  withLiteralQueryOperators,
} from '../../src/core/search/query-operators.ts';
import { resetFtsLanguageCache } from '../../src/core/fts-language.ts';
import { withEnv } from '../helpers/with-env.ts';

function makeCtx(
  engine: PGLiteEngine,
  opts: { remote?: boolean; sourceId?: string; config?: Record<string, unknown> } = {},
) {
  const metas: Array<{ key: string; value: unknown }> = [];
  const notices: Array<{ code: string; kind: string; why?: string }> = [];
  const ctx: OperationContext = {
    engine,
    remote: opts.remote ?? false,
    sourceId: opts.sourceId ?? 'default',
    config: { engine: 'pglite', embedding_disabled: true, ...(opts.config ?? {}) },
    dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
    emitNotice(n) {
      notices.push({ code: n.code, kind: n.kind, why: n.why });
    },
    emitResponseMeta(key, value) {
      metas.push({ key, value });
    },
  };
  return { ctx, metas, notices };
}

function unitVec(a: number, b: number, c: number, d = 0): Float32Array {
  const raw = new Float32Array(1536);
  raw[0] = a;
  raw[1] = b;
  raw[2] = c;
  raw[3] = d;
  const norm = Math.hypot(a, b, c, d) || 1;
  raw[0] /= norm;
  raw[1] /= norm;
  raw[2] /= norm;
  raw[3] /= norm;
  return raw;
}

describe('parseQueryOperators (pure single-AST)', () => {
  test('normalizes NFKC full-width operators and curly double quotes while keeping en/em dashes literal', () => {
    const cjkFullWidth = parseQueryOperators('认证 －草稿');
    expect(cjkFullWidth.refusal).toBeUndefined();
    expect(cjkFullWidth.hasOperators).toBe(true);
    expect(cjkFullWidth.cleanQuery).toBe('认证');
    expect(cjkFullWidth.excludeTerms).toEqual(['草稿']);

    const fullWidthPhrase = parseQueryOperators('认证 －＂旧 草案＂');
    expect(fullWidthPhrase.refusal).toBeUndefined();
    expect(fullWidthPhrase.cleanQuery).toBe('认证');
    expect(fullWidthPhrase.excludePhrases).toEqual(['旧 草案']);

    const curly = parseQueryOperators('“exact phrase” auth -“legacy oauth”');
    expect(curly.refusal).toBeUndefined();
    expect(curly.cleanQuery).toBe('"exact phrase" auth');
    expect(curly.excludePhrases).toEqual(['legacy oauth']);

    const enEmDash = parseQueryOperators('auth –oauth —legacy');
    expect(enEmDash.hasOperators).toBe(false);
    expect(enEmDash.excludeTerms).toEqual([]);
    expect(enEmDash.cleanQuery).toBe('auth –oauth —legacy');
  });

  test('parses Unicode letter/underscore negative terms, strips trailing punctuation, and deduplicates', () => {
    const parsed = parseQueryOperators('auth -oauth -OAuth -привет -草稿 -ドラフト -초안 -_internal -alice-example -oauth, -acme.com');
    expect(parsed.refusal).toBeUndefined();
    expect(parsed.hasOperators).toBe(true);
    expect(parsed.cleanQuery).toBe('auth');
    expect(parsed.excludeTerms).toEqual([
      'oauth',
      'привет',
      '草稿',
      'ドラフト',
      '초안',
      '_internal',
      'alice-example',
      'acme.com',
    ]);
  });

  test('keeps numeric, flag, tag, handle, lone dash, interior hyphen, quoted, URL, YAML path:, and file: strictly literal', () => {
    const cases = [
      'auth -5',
      'temp -3.14',
      'discount -20%',
      'cli --flag',
      'issue -#tag',
      'mention -@handle',
      'Acme - Roadmap',
      'section --- header',
      'alpha -(beta)',
      'foo-bar alice-example',
      '"foo -bar" "path:docs/*"',
      'https://acme-example.com/auth-v2',
      'path: /usr/local',
      'PYTHONPATH:/opt/bin',
      'file:docs/*',
      '-',
      '---',
    ];
    for (const q of cases) {
      const p = parseQueryOperators(q);
      expect(p.refusal).toBeUndefined();
      expect(p.hasOperators).toBe(false);
      expect(p.excludeTerms).toEqual([]);
      expect(p.excludePhrases).toEqual([]);
      expect(p.includePaths).toEqual([]);
      expect(p.excludePaths).toEqual([]);
    }

    // Compiled websearch query quotes leading-dash literals so PG never negates them.
    expect(parseQueryOperators('auth -5').compiledWebsearchQuery).toBe('auth "-5"');
    expect(parseQueryOperators('auth -3.14').compiledWebsearchQuery).toBe('auth "-3.14"');
    expect(parseQueryOperators('auth -20%').compiledWebsearchQuery).toBe('auth "-20%"');
    expect(parseQueryOperators('cli --flag').compiledWebsearchQuery).toBe('cli "--flag"');
    expect(parseQueryOperators('issue -#tag').compiledWebsearchQuery).toBe('issue "-#tag"');
    expect(parseQueryOperators('mention -@handle').compiledWebsearchQuery).toBe('mention "-@handle"');
    expect(parseQueryOperators('Acme - Roadmap').compiledWebsearchQuery).toBe('Acme Roadmap');
  });

  test('distributes exclusions across OR branches and normalizes degenerate OR with a notice', () => {
    const upper = parseQueryOperators('alpha OR beta -oauth');
    expect(upper.cleanQuery).toBe('alpha OR beta');
    expect(upper.compiledWebsearchQuery).toBe('alpha -oauth OR beta -oauth');
    expect(upper.notices).toEqual([]);

    const lower = parseQueryOperators('alpha or beta -oauth');
    expect(lower.compiledWebsearchQuery).toBe('alpha -oauth OR beta -oauth');

    const multi = parseQueryOperators('alpha -oauth OR beta -"legacy api"');
    expect(multi.excludeTerms).toEqual(['oauth']);
    expect(multi.excludePhrases).toEqual(['legacy api']);
    expect(multi.compiledWebsearchQuery).toBe('alpha -oauth -"legacy api" OR beta -oauth -"legacy api"');

    const degenerate = parseQueryOperators('auth OR -oauth');
    expect(degenerate.refusal).toBeUndefined();
    expect(degenerate.cleanQuery).toBe('auth');
    expect(degenerate.compiledWebsearchQuery).toBe('auth -oauth');
    expect(degenerate.notices.some(n => n.code === 'query_operators_normalized')).toBe(true);
  });

  test('guards stopword-only branches and CJK tokens when compiling websearch_to_tsquery', () => {
    // Stopword-only + exclusion must NOT emit bare "the -oauth" (which compiles to !'oauth' in PG English FTS).
    const stopOnly = parseQueryOperators('the -oauth');
    expect(stopOnly.refusal).toBeUndefined();
    expect(stopOnly.excludeTerms).toEqual(['oauth']);
    expect(stopOnly.compiledWebsearchQuery).toBe('the');

    const mixedStop = parseQueryOperators('the OR beta -oauth');
    expect(mixedStop.compiledWebsearchQuery).toBe('beta -oauth');

    // Non-CJK positive query with CJK exclusion omits CJK token from compiledWebsearchQuery (prevents CJK LIKE dispatch).
    const nonCjkWithCjkExcl = parseQueryOperators('auth -草稿');
    expect(nonCjkWithCjkExcl.compiledWebsearchQuery).toBe('auth');
    expect(nonCjkWithCjkExcl.hasCjkExclusions).toBe(true);

    // CJK positive query with Latin exclusion omits -oauth from compiledWebsearchQuery (CJK LIKE would treat it as positive).
    const cjkWithLatinExcl = parseQueryOperators('认证 -oauth');
    expect(cjkWithLatinExcl.compiledWebsearchQuery).toBe('认证');
  });

  test('compiles keyless OR-fallback preserving exclusions when safe and returns null when unsafe', () => {
    expect(parseQueryOperators('alpha beta -oauth').compiledOrFallbackQuery).toBe('alpha -oauth OR beta -oauth');
    expect(parseQueryOperators('alpha beta -"legacy api"').compiledOrFallbackQuery).toBe('alpha -"legacy api" OR beta -"legacy api"');
    expect(parseQueryOperators('the alpha beta -oauth').compiledOrFallbackQuery).toBe('alpha -oauth OR beta -oauth');
    // Unsafe / pointless cases return null:
    expect(parseQueryOperators('the alpha -oauth').compiledOrFallbackQuery).toBeNull();
    expect(parseQueryOperators('"exact phrase" beta -oauth').compiledOrFallbackQuery).toBeNull();
    expect(parseQueryOperators('alpha OR beta -oauth').compiledOrFallbackQuery).toBeNull();
    expect(parseQueryOperators('认证 授权 -oauth').compiledOrFallbackQuery).toBeNull();
    expect(parseQueryOperators('alpha beta').compiledOrFallbackQuery).toBeNull();
  });

  test('refuses path: / -path: in Wave 1 (allowPathGlobs: false) and parses normalized globs when allowed', () => {
    const wave1Inc = parseQueryOperators('auth path:docs/*');
    expect(wave1Inc.refusal?.kind).toBe('path_operator_unsupported');
    expect(wave1Inc.includePaths).toEqual(['docs/*']);

    const wave1Bare = parseQueryOperators('auth path:docs');
    expect(wave1Bare.refusal?.kind).toBe('path_operator_unsupported');
    expect(wave1Bare.includePaths).toEqual(['docs/*']);

    const wave1Quoted = parseQueryOperators('auth path:"My Notes/*"');
    expect(wave1Quoted.refusal?.kind).toBe('path_operator_unsupported');
    expect(wave1Quoted.includePaths).toEqual(['My Notes/*']);

    const wave1Neg = parseQueryOperators('auth -path:archive/*');
    expect(wave1Neg.refusal?.kind).toBe('path_operator_unsupported');
    expect(wave1Neg.excludePaths).toEqual(['archive/*']);

    const wave2 = parseQueryOperators('auth path:docs -path:"Old Archive/*"', { allowPathGlobs: true });
    expect(wave2.refusal).toBeUndefined();
    expect(wave2.cleanQuery).toBe('auth');
    expect(wave2.includePaths).toEqual(['docs/*']);
    expect(wave2.excludePaths).toEqual(['Old Archive/*']);
  });

  test('refuses operator-only queries and enforces all bounds caps', () => {
    for (const opOnly of ['-oauth', '-oauth -"legacy api"', 'OR -oauth', '-oauth OR -sso', '"" -oauth']) {
      const p = parseQueryOperators(opOnly);
      expect(p.refusal?.kind).toBe('operator_only');
    }

    // Exact boundary (16 negatives, 128 chars) passes; +1 refuses.
    const sixteen = Array.from({ length: MAX_NEGATIVE_FILTERS }, (_, i) => `-term${i}`).join(' ');
    expect(parseQueryOperators(`auth ${sixteen}`).refusal).toBeUndefined();
    const seventeen = Array.from({ length: MAX_NEGATIVE_FILTERS + 1 }, (_, i) => `-term${i}`).join(' ');
    expect(parseQueryOperators(`auth ${seventeen}`).refusal?.kind).toBe('too_many_negatives');

    const exactLen = 'a'.repeat(MAX_NEGATIVE_CHARS);
    expect(parseQueryOperators(`auth -${exactLen}`).refusal).toBeUndefined();
    expect(parseQueryOperators(`auth -${exactLen}b`).refusal?.kind).toBe('negative_too_long');
    expect(parseQueryOperators(`auth -"${exactLen}b"`).refusal?.kind).toBe('negative_too_long');

    // Path glob bounds (checked with allowPathGlobs: true).
    const eightPaths = Array.from({ length: MAX_PATH_GLOBS }, (_, i) => `path:dir${i}/*`).join(' ');
    expect(parseQueryOperators(`auth ${eightPaths}`, { allowPathGlobs: true }).refusal).toBeUndefined();
    const ninePaths = Array.from({ length: MAX_PATH_GLOBS + 1 }, (_, i) => `path:dir${i}/*`).join(' ');
    expect(parseQueryOperators(`auth ${ninePaths}`, { allowPathGlobs: true }).refusal?.kind).toBe('too_many_path_globs');

    const longGlob = 'a'.repeat(MAX_PATH_GLOB_CHARS - 2) + '/*';
    expect(parseQueryOperators(`auth path:${longGlob}`, { allowPathGlobs: true }).refusal).toBeUndefined();
    expect(parseQueryOperators(`auth path:${longGlob}x`, { allowPathGlobs: true }).refusal?.kind).toBe('path_glob_too_long');

    const eightWild = 'a' + '*'.repeat(MAX_WILDCARDS_PER_GLOB);
    expect(parseQueryOperators(`auth path:${eightWild}`, { allowPathGlobs: true }).refusal).toBeUndefined();
    const nineWild = 'a' + '*'.repeat(MAX_WILDCARDS_PER_GLOB + 1);
    expect(parseQueryOperators(`auth path:${nineWild}`, { allowPathGlobs: true }).refusal?.kind).toBe('too_many_wildcards');
  });
});

describe('matchesNegativeFilter & rowMatchesNegativeFilter (O(N), authored text only)', () => {
  test('enforces Unicode word boundaries for Latin/Cyrillic, substring for CJK, and whitespace-folded phrases', () => {
    const latin = parseQueryOperators('auth -oauth');
    expect(matchesNegativeFilter('Use OAuth for sign-in.', latin)).toBe(true);
    expect(matchesNegativeFilter('(oauth-based flow)', latin)).toBe(true);
    expect(matchesNegativeFilter('oauth2 token endpoint', latin)).toBe(false);
    expect(matchesNegativeFilter('coauthor review notes', latin)).toBe(false);

    const cyr = parseQueryOperators('doc -привет');
    expect(matchesNegativeFilter('Привет мир', cyr)).toBe(true);
    expect(matchesNegativeFilter('приветствие гостей', cyr)).toBe(false);

    const cjk = parseQueryOperators('认证 -草稿 -ドラフト -초안');
    expect(matchesNegativeFilter('这是一份草稿文档', cjk)).toBe(true);
    expect(matchesNegativeFilter('会議ドラフト確認', cjk)).toBe(true);
    expect(matchesNegativeFilter('문서초안검토', cjk)).toBe(true);
    expect(matchesNegativeFilter('正式发布文档', cjk)).toBe(false);

    const phrase = parseQueryOperators('auth -"legacy oauth" -"old api"');
    expect(matchesNegativeFilter('Migrating from Legacy\n  OAuth. Done.', phrase)).toBe(true);
    expect(matchesNegativeFilter('legacy token and oauth separately', phrase)).toBe(false);
    expect(matchesNegativeFilter('gold apis roadmap', phrase)).toBe(false);
  });

  test('matches authored title/subject/chunk_text separately without bridging or touching slugs/synthetic labels', () => {
    const phrase = parseQueryOperators('auth -"legacy oauth"');
    expect(rowMatchesNegativeFilter({ title: 'Legacy', chunk_text: 'OAuth guide' }, phrase)).toBe(false);

    const slugOnly = parseQueryOperators('auth -oauth');
    expect(rowMatchesNegativeFilter({ slug: 'docs/oauth-guide', title: 'Auth Guide', chunk_text: 'Token refresh flow.' }, slugOnly)).toBe(false);
    expect(rowMatchesNegativeFilter({ slug: 'docs/auth', title: 'OAuth Guide', chunk_text: 'Token refresh flow.' }, slugOnly)).toBe(true);
    expect(rowMatchesNegativeFilter({ title: 'Auth', source_subject: 'OAuth rollout', chunk_text: 'Body text.' }, slugOnly)).toBe(true);
    // Truncation suffix is synthetic, never matched.
    expect(rowMatchesNegativeFilter({
      title: 'Auth Guide',
      chunk_text: 'Clean body text.… [truncated 100 chars — oauth]',
    }, slugOnly)).toBe(false);
    // Synthetic fact wrapper rows are filtered on raw c.fact inside facts-arm before wrapping.
    const savedExcl = parseQueryOperators('alice -saved -fact');
    expect(rowMatchesNegativeFilter({
      result_type: 'fact',
      title: 'Saved fact about alice-example',
      chunk_text: 'Saved fact (note; valid from 2026-01-01; provenance: manual): Alice joined Acme-Example.',
    } as Partial<SearchResult>, savedExcl)).toBe(false);
  });

  test('stays linear-time on 64 KiB text with 16 exclusions (no ReDoS)', () => {
    const sixteen = Array.from({ length: 16 }, (_, i) => `-negterm${i}`).join(' ');
    const ops = parseQueryOperators(`auth ${sixteen}`);
    const big = 'clean text paragraph '.repeat(3200);
    const t0 = performance.now();
    expect(matchesNegativeFilter(big, ops)).toBe(false);
    // gstack-timing-ok: O(N) non-ReDoS upper-bound contract
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe('live PGLite websearch_to_tsquery parity + hybrid/search/query/recall integration', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();

    await engine.transaction(async (tx) => {
      await importFromContent(tx, 'docs/auth-core', [
        '---',
        'title: Auth Core Architecture',
        'type: note',
        '---',
        '# Auth Core Architecture',
        '',
        'Session auth uses short-lived signed tokens and key rotation.',
        'Default offset is -5 seconds and CLI accepts --flag mode.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/auth-oauth', [
        '---',
        'title: Auth OAuth Legacy Flow',
        'type: note',
        '---',
        '# Auth OAuth Legacy Flow',
        '',
        'Auth migration away from legacy OAuth token exchange.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/auth-sso', [
        '---',
        'title: Auth SAML SSO Guide',
        'type: note',
        '---',
        '# Auth SAML SSO Guide',
        '',
        'Enterprise auth supports SAML SSO assertions without third-party brokers.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/alpha-only', [
        '---',
        'title: Alpha Guide',
        'type: note',
        '---',
        '# Alpha Guide',
        '',
        'Alpha service deployment checklist.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/beta-only', [
        '---',
        'title: Beta Guide',
        'type: note',
        '---',
        '# Beta Guide',
        '',
        'Beta service deployment checklist.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/alpha-oauth', [
        '---',
        'title: Alpha OAuth Notes',
        'type: note',
        '---',
        '# Alpha OAuth Notes',
        '',
        'Alpha service using OAuth callbacks.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/cjk-release', [
        '---',
        'title: 认证发布规范',
        'type: note',
        '---',
        '# 认证发布规范',
        '',
        '生产环境认证服务正式发布流程与密钥轮换。',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/cjk-draft', [
        '---',
        'title: 认证草稿记录',
        'type: note',
        '---',
        '# 认证草稿记录',
        '',
        '这是一份认证系统的旧草稿设计笔记。',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/multichunk-auth', [
        '---',
        'title: Auth Multi-Section Handbook',
        'type: note',
        '---',
        '# Auth Multi-Section Handbook',
        '',
        '## Overview',
        '',
        'Auth session bootstrap handbook without third-party protocols. ' + 'Token rotation details. '.repeat(120),
        '',
        '## Appendix',
        '',
        'Historical note: legacy OAuth adapter was retired in v2. ' + 'Archive reference. '.repeat(80),
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'companies/acme-example', [
        '---',
        'title: Acme Example',
        'type: company',
        'aliases:',
        '  - "AcmeX"',
        '---',
        '# Acme Example',
        '',
        'Acme Example builds developer infrastructure.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/acmex-oauth', [
        '---',
        'title: AcmeX OAuth Memo',
        'type: note',
        '---',
        '# AcmeX OAuth Memo',
        '',
        'AcmeX experimental OAuth proxy prototype.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      await importFromContent(tx, 'docs/acmex-core', [
        '---',
        'title: AcmeX Core Memo',
        'type: note',
        '---',
        '# AcmeX Core Memo',
        '',
        'AcmeX signed-token architecture summary.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });

      // Vector-only OAuth page: contains ZERO "auth" keyword, so ONLY the vector arm can retrieve it for "auth".
      await importFromContent(tx, 'docs/vector-only-oauth', [
        '---',
        'title: Token Broker Design',
        'type: note',
        '---',
        '# Token Broker Design',
        '',
        'Third-party broker delegating identity via OAuth callbacks.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });

    // Store real pgvector embeddings so hybrid vector search ranks OAuth docs HIGHEST for "auth".
    const vectorAssignments: Array<[string, Float32Array]> = [
      ['docs/vector-only-oauth', unitVec(0.995, 0.10, 0)],
      ['docs/auth-oauth', unitVec(0.99, 0.14, 0)],
      ['docs/auth-core', unitVec(0.85, 0.52, 0)],
      ['docs/auth-sso', unitVec(0.80, 0.60, 0)],
      ['docs/alpha-only', unitVec(0.1, 0.99, 0)],
    ];
    for (const [slug, vec] of vectorAssignments) {
      const page = await engine.getPage(slug, { sourceId: 'default' });
      if (!page) continue;
      const vecLiteral = '[' + Array.from(vec).join(',') + ']';
      await engine.executeRaw(
        'UPDATE content_chunks SET embedding = $1::vector WHERE page_id = $2',
        [vecLiteral, page.id],
      );
    }

    // Add facts for recall + query facts-arm / saved_facts tests.
    await engine.insertFact({
      entity_slug: 'companies/acme-example',
      fact: 'Auth service at Acme Example uses short-lived signed JWTs.',
      kind: 'fact',
      visibility: 'world',
      source: 'manual',
      embedding: null,
    }, { source_id: 'default' });
    await engine.insertFact({
      entity_slug: 'companies/acme-example',
      fact: 'Auth service at Acme Example deprecated legacy OAuth tokens.',
      kind: 'fact',
      visibility: 'world',
      source: 'manual',
      embedding: null,
    }, { source_id: 'default' });
    await engine.insertFact({
      entity_slug: 'docs/cjk-release',
      fact: '生产认证方案正式版采用签名令牌。',
      kind: 'fact',
      visibility: 'world',
      source: 'manual',
      embedding: null,
    }, { source_id: 'default' });
    await engine.insertFact({
      entity_slug: 'docs/cjk-draft',
      fact: '生产认证旧草稿方案已废弃。',
      kind: 'fact',
      visibility: 'world',
      source: 'manual',
      embedding: null,
    }, { source_id: 'default' });
  }, 60_000);

  afterEach(() => {
    // Restore any spies per test inside each test's finally block.
  });

  afterAll(async () => {
    await engine.disconnect();
  }, 30_000);

  test('PGLite websearch_to_tsquery honors compiled literals, OR distribution, and stopword guard', async () => {
    const runFts = async (raw: string) => {
      const parsed = parseQueryOperators(raw);
      const rows = await engine.searchKeyword(parsed.compiledWebsearchQuery, { limit: 20 });
      return rows.map(r => r.slug).sort();
    };

    // Stopword-only + exclusion must NOT match every non-oauth page in the DB!
    expect(await runFts('the -oauth')).toEqual([]);

    // Numeric literal -5 and flag --flag match docs/auth-core positively instead of being negated.
    expect(await runFts('auth -5')).toContain('docs/auth-core');
    expect(await runFts('auth --flag')).toContain('docs/auth-core');

    // OR distribution excludes docs/alpha-oauth on BOTH branches.
    const orHits = await runFts('alpha OR beta -oauth');
    expect(orHits).toContain('docs/alpha-only');
    expect(orHits).toContain('docs/beta-only');
    expect(orHits).not.toContain('docs/alpha-oauth');
  });

  test('hybrid search embeds cleanQuery ("auth", never "auth -oauth") and vetoes highest-cosine OAuth doc', async () => {
    const embeddedTexts: string[] = [];
    const availSpy = spyOn(gateway, 'isAvailable').mockImplementation((cap: string) => cap === 'embedding');
    const embedSpy = spyOn(gateway, 'embedQuery').mockImplementation(async (text: string) => {
      embeddedTexts.push(text);
      return unitVec(1, 0, 0);
    });
    try {
      const { ctx, metas } = makeCtx(engine, { config: { engine: 'pglite', embedding_disabled: false } });
      // Control: plain "auth" retrieves docs/vector-only-oauth purely via the vector arm.
      const controlRows = await operationsByName.search.handler(ctx, { query: 'auth', limit: 5 }) as SearchResult[];
      expect(controlRows.some(r => r.slug === 'docs/vector-only-oauth')).toBe(true);
      embeddedTexts.length = 0;
      metas.length = 0;

      const searchRows = await operationsByName.search.handler(ctx, { query: 'auth -oauth', limit: 5 }) as SearchResult[];
      expect(embeddedTexts.length).toBeGreaterThan(0);
      expect(embeddedTexts.every(t => t === 'auth')).toBe(true);
      expect(embeddedTexts.some(t => t.includes('-oauth'))).toBe(false);
      expect(searchRows.some(r => r.slug === 'docs/vector-only-oauth')).toBe(false);
      expect(searchRows.some(r => r.slug === 'docs/auth-oauth')).toBe(false);
      expect(searchRows.some(r => r.slug === 'docs/auth-core')).toBe(true);
      expect(searchRows.some(r => r.slug === 'docs/auth-sso')).toBe(true);

      const retMeta = metas.find(m => m.key === 'retrieval')?.value as Record<string, unknown> | undefined;
      expect(retMeta?.vector_enabled).toBe(true);
      expect(retMeta?.operators).toEqual({ clean_query: 'auth', exclude_terms: ['oauth'] });
      expect(JSON.stringify(retMeta?.operators)).not.toContain('dropped');
      expect(retMeta?.term_evidence).toBeUndefined();

      // Saved facts attached to retrieval meta must also exclude OAuth.
      const savedFacts = (retMeta?.saved_facts as Array<{ fact: string }> | undefined) ?? [];
      expect(savedFacts.every(f => !/oauth/i.test(f.fact))).toBe(true);

      // Direct hybridSearchCached call also respects exclusions and embeds cleanQuery.
      embeddedTexts.length = 0;
      const directRows = await hybridSearchCached(engine, 'auth -oauth', { limit: 5, _embeddingOptedOut: false });
      expect(embeddedTexts.every(t => t === 'auth')).toBe(true);
      expect(directRows.some(r => r.slug === 'docs/auth-oauth')).toBe(false);
      expect(directRows.some(r => r.slug === 'docs/auth-core')).toBe(true);
    } finally {
      availSpy.mockRestore();
      embedSpy.mockRestore();
    }
  });

  test('query op filters facts-arm on raw authored c.fact, filters alias-fanout, and checks expanded evidence-delivery blocks', async () => {
    const { ctx, metas } = makeCtx(engine);

    // 1. query("auth -oauth") excludes OAuth from page rows, facts-arm rows, and saved_facts.
    const qRows = await operationsByName.query.handler(ctx, { query: 'auth -oauth', expand: false, limit: 10 }) as SearchResult[];
    expect(qRows.some(r => r.slug === 'docs/auth-oauth')).toBe(false);
    for (const r of qRows) {
      expect(/\boauth\b/i.test(r.title ?? '')).toBe(false);
      expect(/\boauth\b/i.test(r.chunk_text ?? '')).toBe(false);
    }
    const factRows = qRows.filter(r => r.result_type === 'fact');
    expect(factRows.every(r => !/oauth/i.test(r.chunk_text ?? ''))).toBe(true);

    // 2. Excluding -saved must NOT falsely drop facts-arm rows because of synthetic "Saved fact (...):" wrapper.
    const savedRows = await operationsByName.query.handler(ctx, { query: 'Acme Example JWTs -saved', expand: false, limit: 10 }) as SearchResult[];
    expect(savedRows.some(r => r.result_type === 'fact' && r.chunk_text.includes('JWTs'))).toBe(true);

    // 3. Alias fan-out on "Acme Example -oauth" must NOT splice docs/acmex-oauth while keeping docs/acmex-core.
    const fanRows = await operationsByName.search.handler(ctx, { query: 'Acme Example -oauth', limit: 10 }) as SearchResult[];
    expect(fanRows.some(r => r.slug === 'docs/acmex-oauth')).toBe(false);

    // 4. Evidence delivery return_unit: "page" drops docs/multichunk-auth once expanded page exposes Appendix OAuth text.
    const expanded = await operationsByName.query.handler(ctx, {
      query: 'bootstrap handbook -oauth',
      expand: false,
      return_unit: 'page',
      limit: 10,
    }) as SearchResult[];
    expect(expanded.some(r => r.slug === 'docs/multichunk-auth')).toBe(false);
    expect(metas.some(m => m.key === 'retrieval')).toBe(true);
  });

  test('keyless OR-fallback, degenerate OR normalization, and exact-lookup respect exclusions', async () => {
    const { ctx, notices } = makeCtx(engine);
    // Strict AND ("alpha beta -oauth") matches 0 docs -> keyless OR-fallback must match alpha-only + beta-only, NOT alpha-oauth!
    const orRows = await operationsByName.search.handler(ctx, { query: 'alpha beta -oauth', limit: 10 }) as SearchResult[];
    const slugs = orRows.map(r => r.slug);
    expect(slugs).toContain('docs/alpha-only');
    expect(slugs).toContain('docs/beta-only');
    expect(slugs).not.toContain('docs/alpha-oauth');

    // Degenerate OR ("auth OR -oauth") normalizes cleanly, emits query_operators_normalized notice, and excludes OAuth.
    notices.length = 0;
    const degRows = await operationsByName.search.handler(ctx, { query: 'auth OR -oauth', limit: 10 }) as SearchResult[];
    expect(notices.some(n => n.code === 'query_operators_normalized')).toBe(true);
    expect(degRows.some(r => r.slug === 'docs/auth-core')).toBe(true);
    expect(degRows.some(r => r.slug === 'docs/auth-oauth')).toBe(false);

    // Exact-lookup title injection must NOT re-inject an excluded page ("Auth OAuth Legacy Flow" with -oauth).
    const exactRows = await operationsByName.search.handler(ctx, { query: 'Auth Legacy Flow -oauth', limit: 10 }) as SearchResult[];
    expect(exactRows.some(r => r.slug === 'docs/auth-oauth')).toBe(false);
  });

  test('CJK hybrid exclusions work while CJK match:"keyword" with exclusions refuses with hybrid readFix', async () => {
    const { ctx } = makeCtx(engine);
    const cjkRows = await operationsByName.search.handler(ctx, { query: '认证 －草稿', limit: 10 }) as SearchResult[];
    expect(cjkRows.map(r => r.slug)).toContain('docs/cjk-release');
    expect(cjkRows.map(r => r.slug)).not.toContain('docs/cjk-draft');

    // CJK match: "keyword" with exclusions must refuse cleanly with invalid_params + hybrid readFix.
    let errCjk: unknown;
    try {
      await operationsByName.search.handler(ctx, { query: '认证 -草稿', match: 'keyword' });
    } catch (e) {
      errCjk = e;
    }
    expect(errCjk).toBeInstanceOf(OperationError);
    expect((errCjk as OperationError).code).toBe('invalid_params');
    expect((errCjk as OperationError).fix?.mcp?.tool).toBe('search');

    // Non-CJK query with CJK exclusion + match: "keyword" also refuses cleanly.
    let errCjkExcl: unknown;
    try {
      await operationsByName.search.handler(ctx, { query: 'auth -草稿', match: 'keyword' });
    } catch (e) {
      errCjkExcl = e;
    }
    expect(errCjkExcl).toBeInstanceOf(OperationError);
    expect((errCjkExcl as OperationError).code).toBe('invalid_params');

    // English match: "keyword" with -oauth succeeds with exact count excluding docs/auth-oauth.
    const { ctx: kwCtx, metas: kwMetas } = makeCtx(engine);
    const kwRows = await operationsByName.search.handler(kwCtx, { query: 'auth -oauth', match: 'keyword', limit: 20 }) as SearchResult[];
    expect(kwRows.some(r => r.slug === 'docs/auth-oauth')).toBe(false);
    expect(kwRows.some(r => r.slug === 'docs/auth-core')).toBe(true);
    const kwMeta = kwMetas.find(m => m.key === 'retrieval')?.value as Record<string, unknown> | undefined;
    expect(kwMeta?.total).toBe(kwRows.length);
  });

  test('Wave 1 refuses path: / -path: on search, query, and recall with actionable find_pages readFix', async () => {
    const { ctx } = makeCtx(engine);
    for (const [opName, params] of [
      ['search', { query: 'auth path:docs/*' }],
      ['query', { query: 'auth path:docs' }],
      ['query', { query: 'auth -path:archive/*' }],
      ['recall', { query: 'auth path:docs/*' }],
    ] as const) {
      let caught: unknown;
      try {
        await operationsByName[opName]!.handler(ctx, { ...params });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(OperationError);
      const oe = caught as OperationError;
      expect(oe.code).toBe('invalid_params');
      expect(oe.fix?.mcp?.tool).toBe('find_pages');
      expect(oe.fix?.argv?.[0]).toBe('gbrain');
      expect(oe.fix?.argv?.[1]).toBe('find');
    }
  });

  test('recall obeys inline exclusions across ranked facts, entity facts, hybrid pages, and keyless CJK pages (Decision E1)', async () => {
    const { ctx, metas } = makeCtx(engine);

    // Keyless recall({ query: 'auth -oauth' }) filters BOTH facts and page results.
    const rec = await operationsByName.recall.handler(ctx, { query: 'auth -oauth', limit: 10 }) as {
      facts: Array<{ fact: string }>;
      results?: Array<{ slug: string; chunk: string; title: string }>;
    };
    expect(rec.facts.some(f => f.fact.includes('JWTs'))).toBe(true);
    expect(rec.facts.some(f => /oauth/i.test(f.fact))).toBe(false);
    expect((rec.results ?? []).some(r => r.slug === 'docs/auth-oauth')).toBe(false);
    expect((rec.results ?? []).some(r => r.slug === 'docs/auth-core')).toBe(true);
    expect(metas.some(m => m.key === 'retrieval' && (m.value as Record<string, unknown>)?.operators !== undefined)).toBe(true);

    // Entity-scoped recall({ entity, query: 'auth -oauth' }) also filters facts before limit.
    const entRec = await operationsByName.recall.handler(ctx, { entity: 'companies/acme-example', query: 'auth -oauth', limit: 10 }) as {
      facts: Array<{ fact: string }>;
    };
    expect(entRec.facts.some(f => f.fact.includes('JWTs'))).toBe(true);
    expect(entRec.facts.some(f => /oauth/i.test(f.fact))).toBe(false);

    // Keyless CJK recall({ query: '认证 -草稿' }) filters both facts and pages.
    const cjkRec = await operationsByName.recall.handler(ctx, { query: '认证 -草稿', limit: 10 }) as {
      facts: Array<{ fact: string }>;
      results?: Array<{ slug: string }>;
    };
    expect(cjkRec.facts.some(f => f.fact.includes('草稿'))).toBe(false);
    expect((cjkRec.results ?? []).some(r => r.slug === 'docs/cjk-draft')).toBe(false);
    expect((cjkRec.results ?? []).some(r => r.slug === 'docs/cjk-release')).toBe(true);

    // recall({ query: 'auth -oauth' }) with embeddings enabled embeds cleanQuery ('auth') and drops OAuth facts + pages.
    const embedded: string[] = [];
    const availSpy = spyOn(gateway, 'isAvailable').mockImplementation((cap: string) => cap === 'embedding');
    const embedSpy = spyOn(gateway, 'embedQuery').mockImplementation(async (text: string) => {
      embedded.push(text);
      return unitVec(1, 0, 0);
    });
    try {
      const { ctx: embCtx } = makeCtx(engine, { config: { engine: 'pglite', embedding_disabled: false } });
      const qRec = await operationsByName.recall.handler(embCtx, { query: 'auth -oauth', limit: 10 }) as {
        facts: Array<{ fact: string }>;
        results?: Array<{ slug: string }>;
      };
      expect(embedded.length).toBeGreaterThan(0);
      expect(embedded.every(t => t === 'auth')).toBe(true);
      expect(qRec.facts.some(f => /oauth/i.test(f.fact))).toBe(false);
      expect((qRec.results ?? []).some(r => r.slug === 'docs/auth-oauth')).toBe(false);
    } finally {
      availSpy.mockRestore();
      embedSpy.mockRestore();
    }

    // Pass 1 finding (red-team#3): recall({ question }) is natural-language prose up to 2000 chars —
    // path:/usr/local, -based, and >16 bullet lines MUST NOT throw invalid_params.
    const longQuestion = 'Why did path:/usr/local fail on -based rules?\n' + Array.from({ length: 18 }, (_, idx) => `-item${idx}`).join('\n');
    const nlRec = await operationsByName.recall.handler(ctx, { question: longQuestion, limit: 5 }) as { facts: unknown[] };
    expect(Array.isArray(nlRec.facts)).toBe(true);
  });

  test('preserves raw non-NFKC characters (full-width, ligatures, subscripts, half-width katakana) on PGLite FTS & CJK LIKE', async () => {
    // Pass 1 finding (red-team#1): plain queries MUST NOT NFKC-mutate letters/ligatures/katakana,
    // and operator-bearing queries MUST keep positive tokens raw while normalizing operator punctuation.
    const plain = parseQueryOperators('ＡＩ strategy H₂O ﬁnance');
    expect(plain.cleanQuery).toBe('ＡＩ strategy H₂O ﬁnance');
    expect(plain.compiledWebsearchQuery).toBe('ＡＩ strategy H₂O ﬁnance');

    const cjkRaw = parseQueryOperators('ＡＩ戦略 ﾃｽﾄ');
    expect(cjkRaw.cleanQuery).toBe('ＡＩ戦略 ﾃｽﾄ');
    expect(cjkRaw.compiledWebsearchQuery).toBe('ＡＩ戦略 ﾃｽﾄ');

    const withOp = parseQueryOperators('ＡＩ戦略 －oauth');
    expect(withOp.cleanQuery).toBe('ＡＩ戦略');
    expect(withOp.excludeTerms).toEqual(['oauth']);

    await engine.transaction(async (tx) => {
      await importFromContent(tx, 'docs/nfkc-raw-page', '---\ntitle: ＡＩ戦略 ﾃｽﾄ ﬁnance\ntype: note\n---\n# ＡＩ戦略 ﾃｽﾄ\n\nＡＩ strategy H₂O ﬁnance and ＡＩ戦略の資料 clean release.\n', { sourceId: 'default', noEmbed: true, forceRechunk: true });
      await importFromContent(tx, 'docs/nfkc-raw-oauth', '---\ntitle: ＡＩ戦略 oauth\ntype: note\n---\n# ＡＩ戦略 oauth\n\nＡＩ戦略の資料 legacy oauth notes.\n', { sourceId: 'default', noEmbed: true, forceRechunk: true });
    });

    const { ctx } = makeCtx(engine);
    const plainFin = await operationsByName.search.handler(ctx, { query: 'ﬁnance', limit: 10 }) as Array<{ slug: string }>;
    expect(plainFin.some(r => r.slug === 'docs/nfkc-raw-page')).toBe(true);

    const plainCjk = await operationsByName.search.handler(ctx, { query: 'ＡＩ戦略', limit: 10 }) as Array<{ slug: string }>;
    expect(plainCjk.some(r => r.slug === 'docs/nfkc-raw-page')).toBe(true);

    const exclCjk = await operationsByName.search.handler(ctx, { query: 'ＡＩ戦略 －oauth', limit: 10 }) as Array<{ slug: string }>;
    expect(exclCjk.some(r => r.slug === 'docs/nfkc-raw-page')).toBe(true);
    expect(exclCjk.some(r => r.slug === 'docs/nfkc-raw-oauth')).toBe(false);
  });

  test('internal hybridSearch and hybridSearchCached free-text inputs never throw invalid_params', async () => {
    // Pass 1 findings (specialist-batched#1 + red-team#2): internal callers passing free text
    // with path:/usr/local/bin, >16 -line diff rows, or -ism MUST NOT throw invalid_params.
    const diff = 'fix this\n' + Array.from({ length: 17 }, (_, idx) => `-line${idx}`).join('\n');
    await expect(hybridSearch(engine, 'set path:/usr/local/bin in config', { limit: 5 })).resolves.toBeInstanceOf(Array);
    await expect(hybridSearch(engine, diff, { limit: 5 })).resolves.toBeInstanceOf(Array);
    await expect(hybridSearch(engine, '-ism', { limit: 5 })).resolves.toBeInstanceOf(Array);
    await expect(hybridSearchCached(engine, 'set path:/usr/local/bin in config', { limit: 5 })).resolves.toBeInstanceOf(Array);
    await expect(hybridSearchCached(engine, diff, { limit: 5 })).resolves.toBeInstanceOf(Array);

    // Internal prose callers tagged with withLiteralQueryOperators do not drop vector hits on "-oauth".
    const literalHits = await hybridSearch(
      engine,
      'auth -oauth',
      withLiteralQueryOperators({
        limit: 10,
        queryEmbedFn: async () => unitVec(1, 0, 0),
      }),
    );
    expect(literalHits.some(r => r.slug === 'docs/auth-oauth')).toBe(true);
  });

  test('bypasses SemanticQueryCache when hasOperators is true and keeps lean _meta.retrieval.operators', () => {
    const fakeHandle = {
      cache: { isEnabled: () => true } as unknown as SemanticCacheHandle['cache'],
      cacheKnobsHash: 'h',
      isNonDefaultColumn: false,
      providerProbe: undefined,
    };
    expect(semanticCacheSkipped({}, fakeHandle, parseQueryOperators('auth -oauth'))).toBe(true);
    expect(semanticCacheSkipped({}, fakeHandle, parseQueryOperators('auth'))).toBe(false);

    const projected = leanRetrievalMeta({
      operators: buildOperatorsMeta(parseQueryOperators('auth -oauth')),
      degraded: [],
    });
    expect(projected?.operators).toEqual({ clean_query: 'auth', exclude_terms: ['oauth'] });
  });

  test('filter-hint and term-evidence receive cleanQuery (no excluded terms hinted or flagged missing)', async () => {
    const hint = await filterHint({
      op: 'search',
      query: parseQueryOperators('auth -meeting -recent').cleanQuery,
      rows: [{ type: 'note' }],
      packTypes: ['meeting', 'note'],
      hasPages: async () => true,
      filtered: { types: false, dates: false },
    });
    expect(hint).toBeNull();

    // term-evidence uses query-operators single AST: -oauth and -"legacy pricing" excluded, -5 stays literal.
    expect(extractQueryContentTerms('auth -oauth -"legacy pricing"').map(t => t.term)).toEqual(['auth']);
    expect(extractQueryContentTerms('auth -5').map(t => t.term)).toEqual(['auth', '5']);
    expect(computeTermEvidence('auth -oauth', [{ title: 'Auth', chunk_text: 'Auth overview.' }]).meta).toBeUndefined();
  });

  test('R51 waiver hardening: bounds-before-compile DoS, zero secret echo in notice why, non-English FTS guard, stray quotes, CJK alias/egress consent, keyword evidence_omitted, and crag_think skip', async () => {
    // #1: Bounds validated BEFORE compiling + compiled output size bounded.
    const manyOrs = Array.from({ length: 120 }, (_, i) => `term${i}`).join(' OR ');
    const tooManyNegs = Array.from({ length: 20 }, (_, i) => `-neg${i}`).join(' ');
    const refusedOversized = parseQueryOperators(`${manyOrs} ${tooManyNegs}`);
    expect(refusedOversized.refusal?.kind).toBe('too_many_negatives');
    expect(refusedOversized.compiledWebsearchQuery).toBe('');
    expect(refusedOversized.compiledOrFallbackQuery).toBeNull();

    const longValidNegs = Array.from({ length: 16 }, (_, i) => `-${'x'.repeat(100)}${i}`).join(' ');
    const validWideOr = parseQueryOperators(`${manyOrs} ${longValidNegs}`);
    expect(validWideOr.refusal).toBeUndefined();
    expect(validWideOr.compiledWebsearchQuery.length).toBeLessThanOrEqual(4096);

    // #2 (multi-voice): query_operators_normalized notice.why MUST NOT echo query text / credentials.
    const fakeSecret = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
    const degNoticeOps = parseQueryOperators(`auth ${fakeSecret} OR -draft`);
    expect(degNoticeOps.notices.some(n => n.code === 'query_operators_normalized')).toBe(true);
    for (const n of degNoticeOps.notices) {
      expect(n.why ?? '').not.toContain(fakeSecret);
      expect(n.why ?? '').not.toContain('draft');
    }

    // #8 (Opus adversarial-native#2 + Astra narrow #8): stray '"' in unquoted positive token MUST NOT
    // swallow -x into a required phrase OR inject a new -operator from 'le"-archive'.
    const strayQuote = parseQueryOperators('foo"bar -x');
    const strayRows = await engine.executeRaw<{ tsq: string }>(
      "SELECT websearch_to_tsquery('english', $1)::text AS tsq",
      [strayQuote.compiledWebsearchQuery],
    );
    expect(strayRows[0]!.tsq).toContain("!'x'");
    const injectedDash = parseQueryOperators('le"-archive -draft');
    const injectedRows = await engine.executeRaw<{ tsq: string }>(
      "SELECT websearch_to_tsquery('english', $1)::text AS tsq",
      [injectedDash.compiledWebsearchQuery],
    );
    expect(injectedRows[0]!.tsq).not.toContain("!'archiv'");
    expect(injectedRows[0]!.tsq).toContain("!'draft'");

    // #5 + Astra narrow #1/#5: Non-English GBRAIN_FTS_LANGUAGE keeps compiledWebsearchQuery positive-only,
    // caps at 4096 chars, AND refuses match:"keyword" with exclusions instead of returning un-vetoed rows.
    const { ctx: frCtx } = makeCtx(engine);
    try {
      await withEnv({ GBRAIN_FTS_LANGUAGE: 'french' }, async () => {
        resetFtsLanguageCache();
        const fr = parseQueryOperators('le OR projet -brouillon');
        expect(fr.compiledWebsearchQuery).toBe('le OR projet');
        expect(fr.compiledWebsearchQuery).not.toContain('-brouillon');
        expect(matchesNegativeFilter('projet brouillon', fr)).toBe(true);
        const hugeFr = parseQueryOperators(`${'a'.repeat(4200)} -brouillon`);
        expect(hugeFr.compiledWebsearchQuery.length).toBeLessThanOrEqual(4096);
        let frKwErr: unknown;
        try {
          await operationsByName.search.handler(frCtx, { query: 'auth -oauth', match: 'keyword', source_id: '__all__' });
        } catch (e) {
          frKwErr = e;
        }
        expect(frKwErr).toBeInstanceOf(OperationError);
        expect((frKwErr as OperationError).fix?.ask_user).toBeUndefined();
        expect((frKwErr as OperationError).fix?.argv).toContain('--all-sources');
      });
    } finally {
      resetFtsLanguageCache();
    }

    // #4: CJK alias on ASCII entity MUST NOT silently drop exclusions in compileAliasOrWebsearchQuery or match:"keyword".
    const aliasCompiled = compileAliasOrWebsearchQuery(['Acme Corp', 'アクメ'], parseQueryOperators('acme -draft'));
    expect(aliasCompiled.query).toContain('-draft');
    expect(aliasCompiled.exclusionsOmitted).toBe(false);
    await engine.transaction(async (tx) => {
      await importFromContent(
        tx,
        'companies/cjk-alias-example',
        '---\ntitle: Nova Example\ntype: company\naliases: ["ノヴァ例"]\n---\n# Nova Example\n\nNova Example release notes.\n',
        { sourceId: 'default', noEmbed: true, forceRechunk: true },
      );
      await importFromContent(
        tx,
        'docs/kw-neighbor-draft',
        '---\ntitle: Keyword Neighbor Test\ntype: note\n---\n# Section One\n\n'
          + 'auth token rotation specification '.repeat(40)
          + '\n\n# Section Two\n\n'
          + 'legacy draft notes should never leak on expanded delivery '.repeat(40)
          + '\n',
        { sourceId: 'default', noEmbed: true, forceRechunk: true },
      );
    });
    const { ctx } = makeCtx(engine);
    let cjkAliasErr: unknown;
    try {
      await operationsByName.search.handler(ctx, { query: 'Nova Example -draft', match: 'keyword', source_id: 'default', type: 'note', limit: 7 });
    } catch (e) {
      cjkAliasErr = e;
    }
    expect(cjkAliasErr).toBeInstanceOf(OperationError);
    const cae = cjkAliasErr as OperationError;
    expect(cae.code).toBe('invalid_params');

    // #6: CJK match:"keyword" refusal fix runs without asking (the query may go to the user's own embedding provider) and preserves scope flags/args.
    expect(cae.fix?.ask_user).toBeUndefined();
    expect(cae.fix?.consent).toEqual([]);
    expect(cae.fix?.argv).toContain('--source-id');
    expect(cae.fix?.argv).toContain('default');
    expect(cae.fix?.argv).toContain('--type');
    expect(cae.fix?.argv).toContain('note');
    expect(cae.fix?.argv).toContain('--limit');
    expect(cae.fix?.argv).toContain('7');
    expect(cae.fix?.mcp?.arguments).toMatchObject({ source_id: 'default', type: 'note', limit: 7 });

    // #3: match:"keyword" expanded deliverEvidence hides excluded neighboring chunks via evidence_omitted:true while preserving enumerated row.
    const kwExpanded = await operationsByName.search.handler(ctx, {
      query: 'auth -draft',
      match: 'keyword',
      return_unit: 'page',
      limit: 20,
    }) as SearchResult[];
    const neighborRow = kwExpanded.find(r => r.slug === 'docs/kw-neighbor-draft');
    expect(neighborRow).toBeDefined();
    expect(neighborRow?.evidence_omitted).toBe(true);
    expect(neighborRow?.chunk_text ?? '').not.toMatch(/draft/i);

    // #7: search.crag_think auto-escalation is skipped when query operators are active.
    await engine.setConfig('search.crag_think', 'true');
    const { ctx: thinkCtx, metas: thinkMetas } = makeCtx(engine, { remote: false });
    try {
      await operationsByName.query.handler(thinkCtx, { query: 'zzznonexistenttoken999 -oauth', limit: 5 });
      const retMeta = thinkMetas.find(m => m.key === 'retrieval')?.value as Record<string, unknown> | undefined;
      const cragMeta = retMeta?.crag as Record<string, unknown> | undefined;
      expect(cragMeta?.think).toBeUndefined();
    } finally {
      await engine.setConfig('search.crag_think', 'false');
    }
  });

  test('Capy review hardening: stopword-only entity alias, >4096-char alias overflow refusal, and positive-only keyword_total suppression', async () => {
    await engine.transaction(async (tx) => {
      await importFromContent(
        tx,
        'people/william-example',
        '---\ntitle: William Example\ntype: person\naliases: ["Will"]\n---\n# William Example\n\nWilliam Example leads platform architecture.\n',
        { sourceId: 'default', noEmbed: true, forceRechunk: true },
      );
      await importFromContent(
        tx,
        'docs/william-draft',
        '---\ntitle: William Example Draft\ntype: note\n---\n# William Example Draft\n\nWilliam Example draft roadmap.\n',
        { sourceId: 'default', noEmbed: true, forceRechunk: true },
      );
      await importFromContent(
        tx,
        'docs/unrelated-garden',
        '---\ntitle: Garden Notes\ntype: note\n---\n# Garden Notes\n\nTomatoes and basil need sunlight.\n',
        { sourceId: 'default', noEmbed: true, forceRechunk: true },
      );
      await importFromContent(
        tx,
        'companies/overflow-example',
        '---\ntitle: Overflow Example\ntype: company\naliases: ["Overflow Co", "Overflow Corp"]\n---\n# Overflow Example\n\nOverflow Example status update.\n',
        { sourceId: 'default', noEmbed: true, forceRechunk: true },
      );
    });

    // 1. Stopword-only alias ("Will") MUST NOT receive -draft and turn OR into corpus-wide | !'draft'.
    const { ctx: willCtx } = makeCtx(engine);
    const willRows = await operationsByName.search.handler(willCtx, {
      query: 'William Example -draft',
      match: 'keyword',
      limit: 20,
    }) as SearchResult[];
    const willSlugs = willRows.map(r => r.slug);
    expect(willSlugs).toContain('people/william-example');
    expect(willSlugs).not.toContain('docs/william-draft');
    expect(willSlugs).not.toContain('docs/unrelated-garden');

    const willRes = compileAliasOrWebsearchQuery(['William Example', 'Will'], parseQueryOperators('William Example -draft'));
    expect(willRes).toEqual({ query: '"William Example" -draft', exclusionsOmitted: false });
    const allStopAlias = compileAliasOrWebsearchQuery(['Will', 'The'], parseQueryOperators('William -draft'));
    expect(allStopAlias.exclusionsOmitted).toBe(true);

    // 2. Alias expansion >4096 chars MUST flag exclusionsOmitted and refuse match:"keyword" instead of dropping exclusions.
    const longExclTokens = Array.from({ length: 16 }, (_, i) => `-${String.fromCharCode(97 + i)}${'x'.repeat(119)}`).join(' ');
    const longQuery = `Overflow Example ${longExclTokens}`;
    const longOps = parseQueryOperators(longQuery);
    expect(longOps.ftsExclusionsOmitted).toBe(false);
    const overflowCompiled = compileAliasOrWebsearchQuery(['Overflow Example', 'Overflow Co', 'Overflow Corp'], longOps);
    expect(overflowCompiled.exclusionsOmitted).toBe(true);

    let overflowErr: unknown;
    try {
      await operationsByName.search.handler(willCtx, {
        query: longQuery,
        match: 'keyword',
        source_id: 'default',
        limit: 10,
      });
    } catch (e) {
      overflowErr = e;
    }
    expect(overflowErr).toBeInstanceOf(OperationError);
    expect((overflowErr as OperationError).code).toBe('invalid_params');
    expect((overflowErr as OperationError).fix?.ask_user).toBeUndefined();
    expect((overflowErr as OperationError).fix?.consent).toEqual([]);

    // 3. Positive-only compiledWebsearchQuery (ftsExclusionsOmitted=true, e.g. CJK) MUST suppress inflated keyword_total on search, query, and mcp_keyword_only.
    const { ctx: cjkSearchCtx, metas: cjkSearchMetas } = makeCtx(engine);
    await operationsByName.search.handler(cjkSearchCtx, { query: '认证 -草稿', limit: 10 });
    const cjkSearchRet = cjkSearchMetas.find(m => m.key === 'retrieval')?.value as Record<string, unknown> | undefined;
    expect(cjkSearchRet?.keyword_total).toBeUndefined();
    expect(cjkSearchRet?.keyword_truncated).toBeUndefined();

    const { ctx: cjkQueryCtx, metas: cjkQueryMetas } = makeCtx(engine);
    await operationsByName.query.handler(cjkQueryCtx, { query: '认证 -草稿', limit: 10 });
    const cjkQueryRet = cjkQueryMetas.find(m => m.key === 'retrieval')?.value as Record<string, unknown> | undefined;
    expect(cjkQueryRet?.keyword_total).toBeUndefined();
    expect(cjkQueryRet?.keyword_truncated).toBeUndefined();

    await engine.setConfig('search.mcp_keyword_only', 'true');
    try {
      const { ctx: kwOnlyCtx, metas: kwOnlyMetas } = makeCtx(engine);
      await operationsByName.search.handler(kwOnlyCtx, { query: '认证 -草稿', limit: 10 });
      const kwOnlyRet = kwOnlyMetas.find(m => m.key === 'retrieval')?.value as Record<string, unknown> | undefined;
      expect(kwOnlyRet?.keyword_total).toBeUndefined();
      expect(kwOnlyRet?.keyword_truncated).toBeUndefined();
    } finally {
      await engine.setConfig('search.mcp_keyword_only', 'false');
    }

    // Sanity check: English FTS with pushed-down exclusions (ftsExclusionsOmitted=false) STILL reports exact keyword_total.
    const { ctx: enCtx, metas: enMetas } = makeCtx(engine);
    await operationsByName.search.handler(enCtx, { query: 'auth -oauth', limit: 10 });
    const enRet = enMetas.find(m => m.key === 'retrieval')?.value as Record<string, unknown> | undefined;
    expect(typeof enRet?.keyword_total).toBe('number');

    // 4. Synthetic callers without req.operators and spreadable LITERAL_QUERY_OPERATORS marker.
    const sampleRows = [{ title: 'Auth OAuth', chunk_text: 'auth oauth' }];
    expect(filterExcludedRows(sampleRows, undefined)).toBe(sampleRows);
    expect(compileVariantWebsearchQuery('auth token', undefined)).toBe('auth token');
    let literalMeta: Record<string, unknown> | undefined;
    const spreadOpts = {
      ...LITERAL_QUERY_OPERATORS,
      limit: 5,
      onMeta: (m: unknown) => { literalMeta = m as Record<string, unknown>; },
    };
    expect(Object.keys(spreadOpts)).toEqual(['limit', 'onMeta']);
    await hybridSearch(engine, 'auth -oauth', spreadOpts);
    expect(literalMeta?.operators).toBeUndefined();
  });

});

describe('sb2-09 PR 2: zero-existence-oracle two-principal equivalence and secret fail-closed meta', () => {
  let brainA: PGLiteEngine;
  let brainB: PGLiteEngine;

  beforeAll(async () => {
    const setupBrain = async (e: PGLiteEngine, withPrivateOAuth: boolean) => {
      await e.connect({});
      await e.initSchema();
      await e.transaction(async (tx) => {
        await importFromContent(tx, 'docs/public-auth', '---\ntitle: Public Auth\ntype: note\n---\n# Public Auth\n\nToken rotation spec.\n', { sourceId: 'default', noEmbed: true, forceRechunk: true });
        if (withPrivateOAuth) {
          await importFromContent(tx, 'docs/private-oauth', '---\ntitle: Private OAuth\ntype: note\nvisibility: private\n---\n# Private OAuth\n\nSecret auth oauth setup.\n', { sourceId: 'default', noEmbed: true, forceRechunk: true });
        }
      });
    };
    brainA = new PGLiteEngine();
    brainB = new PGLiteEngine();
    await setupBrain(brainA, true);
    await setupBrain(brainB, false);
  });

  afterAll(async () => {
    await brainA?.disconnect();
    await brainB?.disconnect();
  });

  test('remote reader sees byte-identical search output with or without private excluded pages, and secret queries fail-closed', async () => {
    const mcpOpts = { remote: true, sourceId: 'default', config: { engine: 'pglite' as const, embedding_disabled: true } };
    const resA = await dispatchToolCall(brainA, 'search', { query: 'auth -oauth' }, mcpOpts);
    const resB = await dispatchToolCall(brainB, 'search', { query: 'auth -oauth' }, mcpOpts);
    expect(resA.content).toEqual(resB.content);
    expect(resA._meta?.retrieval).toEqual(resB._meta?.retrieval);
    expect((resA._meta?.retrieval as Record<string, unknown>)?.operators).toEqual({
      clean_query: 'auth',
      exclude_terms: ['oauth'],
    });

    // Secret fail-closed: a query holding a recognized bearer secret omits _meta.retrieval.operators!
    const secretTok = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const secretRes = await dispatchToolCall(brainB, 'search', { query: `auth ${secretTok} -oauth` }, mcpOpts);
    expect((secretRes._meta?.retrieval as Record<string, unknown> | undefined)?.operators).toBeUndefined();
    expect(JSON.stringify(secretRes._meta ?? {})).not.toContain(secretTok);
  });
});
