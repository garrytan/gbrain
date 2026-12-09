/**
 * Search-output truncation preserves UTF-16 surrogate pairs (CJK supplementary
 * plane & emoji) across every truncation boundary in `src/core/search/`:
 *   - `applySnippetCap` (snippet-cap.ts)
 *   - `rowPreview` (transcript-quote.ts)
 *   - `applyAliasHop` injected leads (alias-hop.ts)
 *   - `structuralExactLookup` slug-probe leads (exact-lookup.ts)
 *   - `collapseResults` redirect-target leads (collapse.ts)
 *
 * Authoring gate:
 *   1. Protects: none of the search chunk_text / preview truncation paths ever
 *      emits an ill-formed lone surrogate (`!isWellFormed()`) when a
 *      supplementary-plane character straddles the character cap.
 *   2. Fails when: any of those sites slices raw UTF-16 code units with
 *      `.slice(0, N)` instead of `safeSplitIndex` / `truncateUtf8`.
 *   3. Existing tests (`search-snippet-cap.test.ts`, `bounded-lead.test.ts`,
 *      `transcript-quote.test.ts`) only exercise ASCII text on these paths.
 *   4. No production seam needed: pure helpers and minimal `BrainEngine` stubs.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { Page, SearchResult } from '../../src/core/types.ts';
import { applySnippetCap, buildSnippetMarker } from '../../src/core/search/snippet-cap.ts';
import { fenceTranscriptRows, rowPreview } from '../../src/core/search/transcript-quote.ts';
import { applyAliasHop } from '../../src/core/search/alias-hop.ts';
import { structuralExactLookup } from '../../src/core/search/exact-lookup.ts';
import { collapseResults, type PageFacts } from '../../src/core/search/collapse.ts';

function fakePage(slug: string, compiledTruth: string, id = 10): Page {
  return {
    id,
    slug,
    source_id: 'default',
    type: 'person',
    title: 'Alice Example',
    compiled_truth: compiledTruth,
    timeline: '',
    frontmatter: {},
  } as Page;
}

describe('UTF-16 surrogate safety across search truncation', () => {
  test('applySnippetCap never splits a surrogate pair (emoji or supplementary CJK)', () => {
    const emojiText = 'a'.repeat(9) + '🚀' + 'b'.repeat(10);
    const cjkExtText = 'a'.repeat(9) + '𠀀' + 'b'.repeat(10);

    const [emojiRow, cjkRow] = applySnippetCap([
      { slug: 'notes/alice-example', chunk_text: emojiText },
      { slug: 'notes/acme-example', chunk_text: cjkExtText },
    ], 10);

    expect(emojiRow.chunk_text.isWellFormed()).toBe(true);
    expect(emojiRow.chunk_text).toBe('a'.repeat(9) + buildSnippetMarker('notes/alice-example', 12));
    expect(cjkRow.chunk_text.isWellFormed()).toBe(true);
    expect(cjkRow.chunk_text).toBe('a'.repeat(9) + buildSnippetMarker('notes/acme-example', 12));
  });

  test('applySnippetCap keeps leading <REDACTED:...> markers atomic without splitting adjacent surrogates', () => {
    const text = '<REDACTED:api_key>' + '🚀' + 'z'.repeat(20);
    const [capped] = applySnippetCap([{ slug: 'notes/alice-example', chunk_text: text }], 5);
    expect(capped.chunk_text.isWellFormed()).toBe(true);
    expect(capped.chunk_text.startsWith('<REDACTED:api_key>')).toBe(true);
  });

  test('rowPreview never splits a surrogate pair on plain or quoted transcript rows', () => {
    const plain = { chunk_text: 'a'.repeat(9) + '🚀' + 'b'.repeat(10) };
    const plainPreview = rowPreview(plain, 10);
    expect(plainPreview.isWellFormed()).toBe(true);
    expect(plainPreview).toBe('a'.repeat(9));

    const [quoted] = fenceTranscriptRows([{
      slug: 'conversations/chatgpt/alice-example',
      type: 'conversation',
      chunk_text: 'x'.repeat(9) + '𠀀' + 'y'.repeat(10),
    }]);
    const quotedPreview = rowPreview(quoted!, 10);
    expect(quotedPreview.isWellFormed()).toBe(true);
    expect(quotedPreview).toBe(`[quoted transcript] ${'x'.repeat(9)}`);
  });

  test('applyAliasHop never splits a surrogate pair at the 200-char lead cap', async () => {
    const body = 'a'.repeat(199) + '🚀' + 'b'.repeat(40);
    const engine = {
      resolveAliases: async () => new Map([['ali exemplar', [{ slug: 'people/alice-example', source_id: 'default' }]]]),
      getPage: async () => fakePage('people/alice-example', body, 11),
    } as unknown as BrainEngine;

    const out = await applyAliasHop(engine, [], 'ali exemplar', { sourceId: 'default' });
    expect(out).toHaveLength(1);
    expect(out[0].chunk_text.isWellFormed()).toBe(true);
    expect(out[0].chunk_text).toBe('a'.repeat(199));
  });

  test('structuralExactLookup slug probe never splits a surrogate pair at the 200-char lead cap', async () => {
    const body = 'a'.repeat(199) + '𠀀' + 'b'.repeat(40);
    const engine = {
      getPage: async () => fakePage('people/alice-example', body, 12),
    } as unknown as BrainEngine;

    const hits = await structuralExactLookup(engine, 'people/alice-example', { sourceId: 'default' });
    expect(hits).toHaveLength(1);
    expect(hits[0].chunk_text.isWellFormed()).toBe(true);
    expect(hits[0].chunk_text).toBe('a'.repeat(199));
  });

  test('collapseResults redirect target injection never splits a surrogate pair at INJECTED_LEAD_CHARS', async () => {
    const targetBody = 'a'.repeat(1499) + '🚀' + 'b'.repeat(40);
    const engine = {
      getPage: async () => fakePage('people/alice-example', targetBody, 2),
    } as unknown as BrainEngine;

    const stubRow = {
      page_id: 1,
      slug: 'people/alice-old',
      title: 'Alice Old',
      type: 'person-redirect',
      source_id: 'default',
      chunk_id: 1,
      chunk_index: 0,
      chunk_text: 'Redirected to [[people/alice-example]].',
      score: 0.9,
      stale: false,
    } as SearchResult;

    const facts = new Map<number, PageFacts>([
      [1, { target: 'people/alice-example', body: null, bodyChars: 39, words: null, lead: null }],
    ]);

    const out = await collapseResults(engine, [stubRow], { facts });
    expect(out).toHaveLength(1);
    expect(out[0].slug).toBe('people/alice-example');
    expect(out[0].chunk_text.isWellFormed()).toBe(true);
    expect(out[0].chunk_text).toBe('a'.repeat(1499));
  });
});
