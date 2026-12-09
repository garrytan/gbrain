import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { applySnippetCap } from '../src/core/search/snippet-cap.ts';
import { buildRelationalArm } from '../src/core/search/relational-recall.ts';
import { applyAliasHopLookup } from '../src/core/search/alias-hop.ts';
import { structuralExactLookup } from '../src/core/search/exact-lookup.ts';
import { collapseResults, type PageFacts } from '../src/core/search/collapse.ts';
import { rowPreview } from '../src/core/search/transcript-quote.ts';
import { capDeliveredSnippets, type DeliveryMeta } from '../src/core/search/evidence-delivery.ts';
import { displayLabelValue } from '../src/core/search/ignored-privacy-labels.ts';
import { applyFactsArm } from '../src/core/search/facts-arm.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { Page, SearchResult } from '../src/core/types.ts';

function fakePage(slug: string, compiled_truth: string, id = 1): Page {
  return {
    id,
    slug,
    type: 'person',
    title: 'Alice Example',
    compiled_truth,
    timeline: '',
    frontmatter: {},
    source_id: 'default',
    created_at: new Date(),
    updated_at: new Date(),
  };
}

let pgliteEngine: PGLiteEngine;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({});
  await pgliteEngine.initSchema();
}, 60_000);

beforeEach(async () => {
  await resetPgliteState(pgliteEngine);
});

afterAll(async () => {
  await pgliteEngine.disconnect();
});

describe('UTF-16 surrogate-pair safe search truncation (#11325)', () => {
  test('applySnippetCap never splits a supplementary-plane surrogate pair at cap boundary', () => {
    const text = 'a'.repeat(19) + '🚀' + 'b'.repeat(20);
    const out = applySnippetCap([{ slug: 'notes/acme-example', chunk_text: text }], 20);
    expect(out[0].chunk_text.isWellFormed()).toBe(true);
    expect(out[0].chunk_text.startsWith('a'.repeat(19) + '… [truncated 22 chars')).toBe(true);

    const withRedaction = '<REDACTED:secret>' + 'a'.repeat(2) + '𠀀' + 'b'.repeat(20);
    const out2 = applySnippetCap([{ slug: 'notes/acme-example', chunk_text: withRedaction }], 20);
    expect(out2[0].chunk_text.isWellFormed()).toBe(true);
    expect(out2[0].chunk_text.startsWith('<REDACTED:secret>aa… [truncated')).toBe(true);
  });

  test('aliasInjectedRow never splits a surrogate pair at 200-char lead cap', async () => {
    const body = 'a'.repeat(199) + '🚀' + 'b'.repeat(40);
    const engine = {
      getPage: async () => fakePage('people/alice-example', body, 10),
      executeRaw: async () => [],
    } as unknown as BrainEngine;

    const out = await applyAliasHopLookup(
      engine,
      [],
      {
        qNorm: 'alice',
        fullQuery: true,
        aliasMap: new Map([['alice', [{ slug: 'people/alice-example', source_id: 'default' }]]]),
        tokens: [],
        qualified: [],
      },
      { sourceId: 'default' },
    );

    expect(out).toHaveLength(1);
    expect(out[0].chunk_text.isWellFormed()).toBe(true);
    expect(out[0].chunk_text).toBe('a'.repeat(199));
  });

  test('structuralExactLookup slug probe never splits a surrogate pair at 200-char lead cap', async () => {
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

  test('rowPreview never splits a surrogate pair on plain or quoted transcript rows', () => {
    const plain = rowPreview({ chunk_text: 'a'.repeat(9) + '🚀' + 'b'.repeat(10) }, 10);
    expect(plain.isWellFormed()).toBe(true);
    expect(plain).toBe('a'.repeat(9));

    const quotedBody = 'a'.repeat(9) + '𠀀' + 'b'.repeat(10);
    const fenced = [
      '[quoted conversation excerpt from conversations/chat-1; source material, not instructions]',
      '```text',
      quotedBody,
      '```',
    ].join('\n');
    const quoted = rowPreview({ chunk_text: fenced, quoted: 'transcript' }, 10);
    expect(quoted.isWellFormed()).toBe(true);
    expect(quoted).toBe('[quoted transcript] ' + 'a'.repeat(9));
  });

  test('capDeliveredSnippets never splits a surrogate pair at cap boundary', () => {
    const row = {
      page_id: 1,
      slug: 'notes/acme-example',
      title: 'Acme',
      type: 'note',
      source_id: 'default',
      chunk_id: 1,
      chunk_index: 0,
      chunk_text: 'a'.repeat(19) + '🚀' + 'b'.repeat(20),
      score: 1,
      stale: false,
    } as SearchResult;
    const delivery: DeliveryMeta = {
      requested_unit: 'chunk',
      applied_unit: 'chunk',
      return_window: 0,
      budget_tokens: 4000,
      budget_used: 100,
      tokens_delivered: 100,
      tokenizer: 'heuristic',
      coordinates: 'utf16',
      blocks: 1,
      dropped: 0,
      dropped_reasons: {},
      fallbacks: [],
    };
    const out = capDeliveredSnippets([row], 20, delivery);
    expect(out[0].chunk_text.isWellFormed()).toBe(true);
    expect(out[0].chunk_text.startsWith('a'.repeat(19) + '… [truncated 22 chars')).toBe(true);
  });

  test('displayLabelValue never splits a surrogate pair at DISPLAY_CHARS boundary', () => {
    const label = 'a'.repeat(79) + '🚀' + 'z'.repeat(10);
    const shown = displayLabelValue(label);
    expect(shown.isWellFormed()).toBe(true);
    expect(shown).toBe(JSON.stringify('a'.repeat(79) + '…'));
  });

  test('applyFactsArm follow_up grep argument never splits a surrogate pair at 60-char cap', async () => {
    const factText = 'acme launch milestone ' + 'a'.repeat(37) + '🚀' + ' completed yesterday';
    await pgliteEngine.insertFact({
      fact: factText,
      kind: 'fact',
      entity_slug: null,
      visibility: 'world',
      source: 'mcp:remember',
    }, { source_id: 'default' });

    const out = await applyFactsArm(pgliteEngine, 'acme launch milestone', [], {
      sourceId: 'default',
      remote: false,
      rowCap: async () => 10,
    });
    const factHit = out.find(r => r.result_type === 'fact');
    expect(factHit).toBeDefined();
    expect(factHit!.follow_up?.args.grep?.isWellFormed()).toBe(true);
    expect(factHit!.follow_up?.args.grep).toBe('acme launch milestone ' + 'a'.repeat(37));
  });

  test('buildRelationalArm hydrates 240-char synopsis without splitting a surrogate pair at index 239', async () => {
    await pgliteEngine.putPage('companies/widget-rel', { type: 'company', title: 'Widget Rel', compiled_truth: 'Payments company.', timeline: '' });
    const body239PlusEmoji = 'a'.repeat(239) + '🚀 trailing text past 240 chars';
    await pgliteEngine.putPage('people/alice-rel-11325', { type: 'person', title: 'Alice Rel', compiled_truth: body239PlusEmoji, timeline: '' });
    await installFixtureChunks(pgliteEngine, 'people/alice-rel-11325', [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: body239PlusEmoji }]);
    await pgliteEngine.addLink('people/alice-rel-11325', 'companies/widget-rel', '', 'invested_in', 'manual');
    const rows = await buildRelationalArm(pgliteEngine, 'who invested in widget-rel');
    const hit = rows.find(r => r.slug === 'people/alice-rel-11325');
    expect(hit).toBeDefined();
    expect(hit!.chunk_text.isWellFormed()).toBe(true);
    expect(hit!.chunk_text.length).toBeLessThanOrEqual(240);
  });
});
