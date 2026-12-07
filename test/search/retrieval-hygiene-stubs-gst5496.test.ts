/**
 * GST-5496 (Track B): Retrieval hygiene for merged redirect stubs, thin
 * contact-only stubs on non-contact topical queries, and facts backfill
 * visibility propagation audit.
 *
 * Strictly synthetic fixtures (alice-example, bob-example, carol-example,
 * dana-example, acme-example, topic-example). Hermetic PGLite + pure unit
 * checks; network disabled.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { collapseResults } from '../../src/core/search/collapse.ts';
import { applyPostCollapseStubPriors, applyRankPriors, rankPriors, REDIRECT_STUB_PRIOR, THIN_CONTACT_STUB_PRIOR } from '../../src/core/search/rank-priors.ts';
import { scoresFollowRank } from '../../src/core/search/score-contract.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { fnv1a } from '../../src/eval/deterministic-embed.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { runFactsBackstop } from '../../src/core/facts/backstop.ts';
import { runExtractConversationFactsCore } from '../../src/commands/extract-conversation-facts.ts';
import { FACTS_DEFAULT_VISIBILITY_KEY } from '../../src/core/facts/visibility.ts';
import { __setChatTransportForTests } from '../../src/core/ai/gateway.ts';
import { markShortLivedCliProcess, __resetShortLivedCliForTests } from '../../src/core/facts/cli-process-mode.ts';
import type { SearchResult } from '../../src/core/types.ts';

const DIM = 1536;
function hashEmbed(text: string): Float32Array {
  const v = new Float32Array(DIM);
  for (const tok of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    const h = fnv1a(tok);
    v[Math.abs(h) % DIM] += (h & 1) === 0 ? 1 : -1;
  }
  let norm = 0;
  for (let i = 0; i < DIM; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < DIM; i++) v[i] /= norm;
  return v;
}

const row = (slug: string, type: string, extra: Partial<SearchResult> = {}): SearchResult => ({
  slug,
  type: type as SearchResult['type'],
  title: extra.title ?? slug.split('/').pop()!,
  page_id: extra.page_id ?? 1,
  chunk_id: extra.chunk_id ?? 1,
  chunk_index: 0,
  chunk_text: extra.chunk_text ?? slug,
  chunk_source: 'compiled_truth',
  score: extra.score ?? 0.5,
  stale: false,
  source_id: extra.source_id ?? 'default',
  ...extra,
});

describe('Item 1: merged redirect stub down-ranking and target folding', () => {
  test('targetless and plain-name merged redirect stubs drop cleanly below real topical pages', () => {
    const targetlessStub = row('people/alice-merged-old', 'person', {
      title: 'Alice Example',
      chunk_text: '# Alice Example\n\nThis page has been merged.',
      rerank_score: 0.85,
    });
    const plainNameStub = row('people/bob-merged-old', 'person', {
      title: 'Bob Example',
      chunk_text: 'This page has been merged into Bob Example.',
      rerank_score: 0.84,
    });
    const unresolvedRedirect = row('concepts/topic-old', 'concept-redirect', {
      title: 'Topic Example',
      chunk_text: 'Moved.',
      redirect_to: 'concepts/topic-missing',
      rerank_score: 0.83,
    });
    const realMedia = row('media/solar-interview-example', 'media', {
      title: 'Solar Manufacturing Interview',
      chunk_text: 'Long-form public interview on solar manufacturing and grid storage.',
      rerank_score: 0.42,
    });
    const realNote = row('notes/solar-memo-example', 'note', {
      title: 'Solar Memo',
      chunk_text: 'Analysis of solar manufacturing supply chains and policy.',
      rerank_score: 0.35,
    });

    const out = applyRankPriors(
      [targetlessStub, plainNameStub, unresolvedRedirect, realMedia, realNote],
      'Alice Example interview solar manufacturing',
    );
    expect(out.slice(0, 2).map(x => x.slug)).toEqual([
      'media/solar-interview-example',
      'notes/solar-memo-example',
    ]);
    for (const stub of out.slice(2)) {
      expect(stub.rank_prior).toBe(REDIRECT_STUB_PRIOR);
    }
    expect(REDIRECT_STUB_PRIOR).toBeLessThanOrEqual(0.2);
  });

  test('real content mentioning a corporate merge is not down-ranked as a redirect stub', () => {
    const meeting = row('meetings/2026-04-01-ops-review', 'meeting', {
      title: 'Ops Review',
      chunk_text: 'Ops review. The old service was merged into Acme Core last quarter after customer review.',
      rerank_score: 0.82,
    });
    const note = row('notes/other-example', 'note', {
      title: 'Other Note',
      chunk_text: 'Brief note on quarterly operations.',
      rerank_score: 0.70,
    });
    expect(rankPriors([meeting, note], 'ops review service merge')).toEqual([1, 1]);
  });

  test('explicit exact-slug lookup on a redirect stub is not demoted by rank priors', () => {
    const exactSlugStub = row('people/alice-merged-old', 'person', {
      title: 'Alice Example',
      chunk_text: '# Alice Example\n\nThis page has been merged.',
      exact_lookup: 'slug',
      score: 0.9,
    });
    const other = row('notes/other', 'note', { title: 'Other', chunk_text: 'Unrelated note.', score: 0.8 });
    expect(rankPriors([exactSlugStub, other], 'people/alice-merged-old')).toEqual([1, 1]);
  });
});

describe('Item 2: thin contact-only stub down-ranking + contact-lookup guardrails (pure)', () => {
  const googleContactStub = row('contacts/alice-example', 'person', {
    title: 'Alice Example',
    chunk_text: '# Alice Example\n\nContact: alice@example.com, +1 555-555-0142. [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_',
    rerank_score: 0.86,
  });
  const appleContactStub = row('contacts/bob-example', 'person', {
    title: 'Bob Example',
    chunk_text: '# Bob Example\n\nPartner at Acme Example. Contact: bob@example.com (work). [Source: Apple Contacts]\n\n## Open Threads\n\n_none yet_',
    rerank_score: 0.84,
  });
  const bareEmailStub = row('people/carol-stub', 'person', {
    title: 'Carol Example',
    chunk_text: '# Carol Example\n\nEmail: carol@example.com | @carol_ex',
    rerank_score: 0.82,
  });
  const substantivePerson = row('people/dana-example', 'person', {
    title: 'Dana Example',
    chunk_text: '# Dana Example\n\nContact: dana@example.com.\nDana Example researches solar manufacturing, led grid storage policy studies, and spoke in the interview.',
    rerank_score: 0.65,
  });
  const mediaPage = row('media/solar-interview-example', 'media', {
    title: 'Solar Manufacturing Interview',
    chunk_text: 'Full interview discussing solar manufacturing, permitting reform, and grid storage.',
    rerank_score: 0.60,
  });
  const notePage = row('notes/grid-policy-example', 'note', {
    title: 'Grid Policy Note',
    chunk_text: 'Policy memo on grid storage deployment and energy infrastructure.',
    rerank_score: 0.55,
  });

  test('non-contact topical queries demote 1-line contact-only stubs below media, notes, and substantive person pages', () => {
    const out = applyRankPriors(
      [googleContactStub, appleContactStub, bareEmailStub, substantivePerson, mediaPage, notePage],
      'Alice Example interview solar manufacturing',
    );
    expect(out.slice(0, 3).map(x => x.slug)).toEqual([
      'people/dana-example',
      'media/solar-interview-example',
      'notes/grid-policy-example',
    ]);
    // Substantive person page with an email header is NOT penalized.
    expect(out[0].rank_prior).toBeUndefined();
    // All three thin contact-only stubs are penalized and drop below substantive results.
    for (const stub of out.slice(3)) {
      expect(stub.rank_prior).toBeLessThan(0.5);
    }
  });

  test('guardrail: exact person-name, email, phone, contact-intent, slug, and person-only type queries do NOT degrade contact stubs', () => {
    const pool = [googleContactStub, mediaPage];
    for (const q of [
      'Alice Example',
      'Alice',
      'Who is Alice Example?',
      'Tell me about Alice Example',
      'alice@example.com',
      '+1 555-555-0142',
      'Alice Example email',
      'contact info for Alice Example',
      'how to reach Alice Example',
      'contacts/alice-example',
    ]) {
      expect(rankPriors(pool, q)).toEqual([1, 1]);
      expect(applyRankPriors(pool, q).map(x => x.slug)).toEqual(['contacts/alice-example', 'media/solar-interview-example']);
    }
    // Explicit --types '["person"]' filter preserves contact stubs even on topical wording.
    expect(rankPriors([googleContactStub, substantivePerson], 'Alice Example solar manufacturing', { types: ['person'] })).toEqual([1, 1]);
  });
});

describe('End-to-end PGLite retrieval hygiene: query, search, collapse, privacy, whois, entity', () => {
  let engine: PGLiteEngine;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = (async () => { throw new Error('network disabled in test'); }) as unknown as typeof fetch;
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('contacts-example', 'contacts-example') ON CONFLICT (id) DO NOTHING`);

    const seedPage = async (
      slug: string,
      type: string,
      title: string,
      body: string,
      opts: { sourceId?: string; frontmatter?: Record<string, unknown>; aliases?: string[]; chunks?: string[] } = {},
    ) => {
      const sourceId = opts.sourceId ?? 'default';
      await engine.putPage(slug, {
        type: type as SearchResult['type'],
        title,
        compiled_truth: body,
        ...(opts.frontmatter ? { frontmatter: opts.frontmatter } : {}),
      }, { sourceId });
      await installFixtureChunks(
        engine,
        slug,
        (opts.chunks ?? [body]).map((text, i) => ({
          chunk_index: i,
          chunk_text: text,
          chunk_source: 'compiled_truth' as const,
          embedding: hashEmbed(text),
          token_count: text.split(/\s+/).length,
        })),
        { sourceId },
      );
      if (opts.aliases?.length) await engine.setPageAliases(slug, sourceId, opts.aliases);
    };

    // 1. Thin Google Contacts stub in a contacts source (matches Alice Example alias + name)
    await seedPage(
      'contacts/alice-example',
      'person',
      'Alice Example',
      '# Alice Example\n\nContact: alice@example.com, +1 555-555-0142. [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_',
      {
        sourceId: 'contacts-example',
        frontmatter: { emails: ['alice@example.com'], phones: ['+1 555-555-0142'], google_contact_id: 'people/c-alice' },
        aliases: ['alice', 'Alice Example', 'alice@example.com'],
      },
    );

    // 2. Stale targetless merged redirect stub
    await seedPage(
      'people/alice-merged-old',
      'person',
      'Alice Example',
      '# Alice Example\n\nThis page has been merged.',
      { aliases: ['alice-old'] },
    );

    // 3. Backtick-slug merged redirect stub -> folds cleanly into canonical page
    await seedPage(
      'concepts/helix-old',
      'concept',
      'Helix Grid',
      'This page has been merged into `concepts/helix-grid`.',
    );
    await seedPage(
      'concepts/helix-grid',
      'concept',
      'Helix Grid',
      'Helix Grid is a synthetic transmission architecture for long-distance renewable power routing and substation balancing.',
    );

    // 4. Two-sentence merged redirect stub -> folds cleanly
    await seedPage(
      'concepts/quartz-old',
      'concept',
      'Quartz Policy',
      'This page has been merged. See [[concepts/quartz-policy]].',
    );
    await seedPage(
      'concepts/quartz-policy',
      'concept',
      'Quartz Policy',
      'Quartz Policy outlines permitting timelines, zoning reform, and municipal housing throughput metrics.',
    );

    // 5. Private redirect target + public stub pointing at it -> MUST NEVER leak private target
    await seedPage(
      'private-notes/cobalt-secret',
      'note',
      'Cobalt Secret',
      'CONFIDENTIAL_COBALT_PAYLOAD solar manufacturing roadmap.',
      { frontmatter: { visibility: 'private' } },
    );
    await seedPage(
      'concepts/cobalt-old',
      'concept',
      'Cobalt Roadmap',
      'This page has been merged into `cobalt-secret`.',
    );
    await seedPage(
      'media/cobalt-public-talk',
      'media',
      'Cobalt Public Talk',
      'Public keynote talk on cobalt battery recycling, solar manufacturing, and industrial supply chains.',
    );

    // 6. Substantive media page and substantive person page on solar manufacturing
    await seedPage(
      'media/alice-solar-interview',
      'media',
      'Alice Example Interview on Solar Manufacturing',
      'Public interview hosted by Alice Example with Dana Example covering solar manufacturing economics, grid storage, and permitting policy.',
    );
    await seedPage(
      'people/dana-example',
      'person',
      'Dana Example',
      '# Dana Example\n\nDana Example authored a book on solar manufacturing and joined Alice Example for a public interview on grid storage and industrial policy.',
    );
  }, 120_000);

  afterEach(async () => {
    await engine.unsetConfig('search.collapse');
    await engine.unsetConfig('search.alias_token_hop');
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await engine.disconnect();
  });

  test('backtick-slug and two-sentence merged stubs fold into their live targets in hybridSearch', async () => {
    const helix = await hybridSearch(engine, 'helix grid transmission', { limit: 10, queryEmbedFn: hashEmbed });
    expect(helix.some(r => r.slug === 'concepts/helix-grid')).toBe(true);
    expect(helix.some(r => r.slug === 'concepts/helix-old')).toBe(false);

    const quartz = await hybridSearch(engine, 'quartz policy permitting', { limit: 10, queryEmbedFn: hashEmbed });
    expect(quartz.some(r => r.slug === 'concepts/quartz-policy')).toBe(true);
    expect(quartz.some(r => r.slug === 'concepts/quartz-old')).toBe(false);
  });

  test('private merge target is NEVER leaked to excludePrivate callers and stub drops below public topical pages', async () => {
    const rows = await hybridSearch(engine, 'cobalt roadmap talk', {
      limit: 10,
      excludePrivate: true,
      queryEmbedFn: hashEmbed,
    });
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('private-notes/cobalt-secret');
    expect(serialized).not.toContain('CONFIDENTIAL_COBALT_PAYLOAD');
    const talkIdx = rows.findIndex(r => r.slug === 'media/cobalt-public-talk');
    const stubIdx = rows.findIndex(r => r.slug === 'concepts/cobalt-old');
    expect(talkIdx).toBeGreaterThanOrEqual(0);
    if (stubIdx >= 0) expect(talkIdx).toBeLessThan(stubIdx);
  });

  test('topical query with aliasTokenHop on does NOT let thin contact stub or merged stub beat real media/person pages', async () => {
    const rows = await hybridSearch(engine, 'Alice Example interview solar manufacturing', {
      limit: 5,
      aliasTokenHop: true,
      queryEmbedFn: hashEmbed,
    });
    const scored = scoresFollowRank(rows);
    expect(scored[0]?.slug).toBe('media/alice-solar-interview');
    const mediaIdx = scored.findIndex(r => r.slug === 'media/alice-solar-interview');
    const danaIdx = scored.findIndex(r => r.slug === 'people/dana-example');
    const contactIdx = scored.findIndex(r => r.slug === 'contacts/alice-example');
    const mergedIdx = scored.findIndex(r => r.slug === 'people/alice-merged-old');
    expect(mediaIdx).toBeGreaterThanOrEqual(0);
    expect(danaIdx).toBeGreaterThanOrEqual(0);
    if (contactIdx >= 0) {
      expect(mediaIdx).toBeLessThan(contactIdx);
      expect(danaIdx).toBeLessThan(contactIdx);
    }
    if (mergedIdx >= 0) {
      expect(mediaIdx).toBeLessThan(mergedIdx);
      expect(danaIdx).toBeLessThan(mergedIdx);
    }
  });

  test('keyless search (no embeddings) also demotes merged redirect & thin contact stubs on topical queries', async () => {
    const rows = await hybridSearch(engine, 'Alice Example interview solar manufacturing', {
      limit: 5,
      _embeddingOptedOut: true,
      aliasTokenHop: true,
    });
    const mediaIdx = rows.findIndex(r => r.slug === 'media/alice-solar-interview');
    const contactIdx = rows.findIndex(r => r.slug === 'contacts/alice-example');
    const mergedIdx = rows.findIndex(r => r.slug === 'people/alice-merged-old');
    expect(mediaIdx).toBeGreaterThanOrEqual(0);
    if (contactIdx >= 0) expect(mediaIdx).toBeLessThan(contactIdx);
    if (mergedIdx >= 0) expect(mediaIdx).toBeLessThan(mergedIdx);
  });

  test('guardrails: whois, entity, exact-name, email, phone, explicit --types person, get_page, and find_pages stay intact', async () => {
    // 1. whois exact email & exact name
    const whoisEmail = await dispatchToolCall(engine, 'whois', { query: 'alice@example.com', source_id: 'contacts-example' }, { remote: false });
    expect(whoisEmail.isError).toBeFalsy();
    expect(whoisEmail.content[0]?.text).toContain('contacts/alice-example');

    const whoisName = await dispatchToolCall(engine, 'whois', { query: 'Alice Example', source_id: 'contacts-example' }, { remote: false });
    expect(whoisName.isError).toBeFalsy();
    expect(whoisName.content[0]?.text).toContain('contacts/alice-example');

    // 2. entity lookup
    const entityRes = await dispatchToolCall(engine, 'entity', { name: 'contacts/alice-example', source_id: 'contacts-example' }, { remote: false });
    expect(entityRes.isError).toBeFalsy();
    expect(entityRes.content[0]?.text).toContain('Alice Example');

    // 3. exact-name hybridSearch
    const exactName = await hybridSearch(engine, 'Alice Example', { limit: 5, sourceId: 'contacts-example', queryEmbedFn: hashEmbed });
    expect(exactName[0]?.slug).toBe('contacts/alice-example');
    expect(exactName[0]?.rank_prior).toBeUndefined();

    // 4. email hybridSearch
    const byEmail = await hybridSearch(engine, 'alice@example.com', { limit: 5, sourceId: 'contacts-example', queryEmbedFn: hashEmbed });
    expect(byEmail[0]?.slug).toBe('contacts/alice-example');
    expect(byEmail[0]?.rank_prior).toBeUndefined();

    // 5. phone hybridSearch
    const byPhone = await hybridSearch(engine, '+1 555-555-0142', { limit: 5, sourceId: 'contacts-example', queryEmbedFn: hashEmbed });
    expect(byPhone[0]?.slug).toBe('contacts/alice-example');
    expect(byPhone[0]?.rank_prior).toBeUndefined();

    // 6. explicit --types '["person"]'
    const personOnly = await hybridSearch(engine, 'Alice Example solar', {
      limit: 5,
      types: ['person'],
      sourceId: 'contacts-example',
      queryEmbedFn: hashEmbed,
    });
    expect(personOnly[0]?.slug).toBe('contacts/alice-example');
    expect(personOnly[0]?.rank_prior).toBeUndefined();

    // 7. explicit get_page and find_pages on merged redirect stub still work
    const gotStub = await dispatchToolCall(engine, 'get_page', { slug: 'concepts/helix-old' }, { remote: false, sourceId: 'default' });
    expect(gotStub.isError).toBeFalsy();
    expect(gotStub.content[0]?.text).toContain('concepts/helix-old');

    const foundStub = await dispatchToolCall(engine, 'find_pages', { pattern: 'helix-old' }, { remote: false, sourceId: 'default' });
    expect(foundStub.isError).toBeFalsy();
    expect(foundStub.content[0]?.text).toContain('concepts/helix-old');

    // 8. exact-slug search on a live merged redirect stub preserves the stub at rank 1 without folding it away
    const exactSlugStub = await hybridSearch(engine, 'concepts/helix-old', { limit: 5, queryEmbedFn: hashEmbed });
    expect(exactSlugStub[0]?.slug).toBe('concepts/helix-old');
    expect(exactSlugStub[0]?.exact_lookup).toBe('slug');
    expect(exactSlugStub[0]?.rank_prior).toBeUndefined();
  });

  test('post-rerank injected unresolved redirect & thin contact stubs drop cleanly with monotonic scoresFollowRank', () => {
    const injectedRedirect = row('people/alice-merged-old', 'person', {
      title: 'Alice Example',
      chunk_text: 'This page has been merged.',
      score: 0.0401,
      alias_hit: true,
    });
    const injectedContact = row('contacts/alice-example', 'person', {
      title: 'Alice Example',
      chunk_text: '# Alice Example\n\nContact: alice@example.com. [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_',
      score: 0.0400,
      alias_hit: true,
    });
    const media = row('media/alice-solar-interview', 'media', {
      title: 'Alice Example Solar Manufacturing Interview',
      chunk_text: 'Full interview transcript on solar manufacturing.',
      score: 0.038,
      rerank_score: 0.78,
    });
    const note = row('notes/solar-memo-example', 'note', {
      title: 'Solar Manufacturing Notes',
      chunk_text: 'Detailed solar manufacturing analysis.',
      score: 0.032,
      rerank_score: 0.64,
    });

    const out = applyPostCollapseStubPriors(
      [injectedRedirect, injectedContact, media, note],
      'Alice Example interview solar manufacturing',
    );
    expect(out.slice(0, 2).map(r => r.slug)).toEqual(['media/alice-solar-interview', 'notes/solar-memo-example']);
    expect(out[2]?.rank_prior).toBeLessThan(1);
    expect(out[3]?.rank_prior).toBeLessThan(1);
    const scored = scoresFollowRank(out);
    expect(scored[0]?.score).toBe(0.78);
    expect(scored[1]?.score).toBe(0.64);
    expect(scored[2]?.score).toBeLessThan(scored[1]!.score);
    expect(scored[3]?.score).toBeLessThanOrEqual(scored[2]!.score);
  });

  test('substantive multi-chunk person page whose chunk 0 starts with Contact: is NOT demoted when page facts confirm long body', () => {
    const longPerson = row('people/henry-example', 'person', {
      page_id: 901,
      title: 'Henry Example',
      chunk_text: '# Henry Example\n\nContact: henry@example.com. [Source: Google Contacts]',
      rerank_score: 0.85,
    });
    const thinContact = row('contacts/alice-example', 'person', {
      page_id: 902,
      title: 'Alice Example',
      chunk_text: '# Alice Example\n\nContact: alice@example.com. [Source: Google Contacts]',
      rerank_score: 0.84,
    });
    const media = row('media/solar-talk', 'media', {
      page_id: 903,
      title: 'Solar Talk',
      chunk_text: 'Solar grid discussion.',
      rerank_score: 0.75,
    });
    const facts = new Map([
      [901, { bodyChars: 1850, lead: longPerson.chunk_text }],
      [902, { bodyChars: 92, lead: thinContact.chunk_text }],
      [903, { bodyChars: 900, lead: media.chunk_text }],
    ]);

    const out = applyRankPriors([longPerson, thinContact, media], 'Henry Alice solar interview', { facts });
    expect(out.map(r => r.slug)).toEqual(['people/henry-example', 'media/solar-talk', 'contacts/alice-example']);
    expect(out[0]?.rank_prior).toBeUndefined();
    expect(out[2]?.rank_prior).toBe(THIN_CONTACT_STUB_PRIOR);
  });

  test('MCP query and search ops (remote: true & false) down-rank stubs, fold merged targets, and never leak private redirect targets', async () => {
    // Enable keyless mode for deterministic MCP dispatch without an external embedding provider.
    await engine.setConfig('embedding.provider', 'none');
    try {
      const qRes = await dispatchToolCall(
        engine,
        'query',
        { query: 'Alice Example solar manufacturing interview', limit: 5 },
        { remote: true, sourceId: 'default', transport: 'http' } as never,
      );
      expect(qRes.isError, qRes.content[0]?.text).toBeFalsy();
      const qText = qRes.content[0]?.text ?? '';
      expect(qText).toContain('media/alice-solar-interview');
      const mediaPos = qText.indexOf('media/alice-solar-interview');
      const mergedPos = qText.indexOf('people/alice-merged-old');
      if (mergedPos >= 0) expect(mediaPos).toBeLessThan(mergedPos);

      const sRes = await dispatchToolCall(
        engine,
        'search',
        { query: 'cobalt roadmap public', limit: 5 },
        { remote: true, sourceId: 'default', transport: 'http' } as never,
      );
      expect(sRes.isError, sRes.content[0]?.text).toBeFalsy();
      const sText = sRes.content[0]?.text ?? '';
      expect(sText).toContain('media/cobalt-public-talk');
      expect(sText).not.toContain('private-notes/cobalt-secret');
      expect(sText).not.toContain('CONFIDENTIAL_COBALT_PAYLOAD');
      const pubPos = sText.indexOf('media/cobalt-public-talk');
      const cobaltOldPos = sText.indexOf('concepts/cobalt-old');
      if (cobaltOldPos >= 0) expect(pubPos).toBeLessThan(cobaltOldPos);

      // Multi-source MCP query keeps media ahead of thin contact stub in contacts-example
      const multiQ = await dispatchToolCall(
        engine,
        'query',
        { query: 'Alice Example solar manufacturing interview', source_ids: ['default', 'contacts-example'], limit: 5 },
        { remote: false },
      );
      expect(multiQ.isError, multiQ.content[0]?.text).toBeFalsy();
      const multiText = multiQ.content[0]?.text ?? '';
      expect(multiText).toContain('media/alice-solar-interview');
      const mPos = multiText.indexOf('media/alice-solar-interview');
      const cPos = multiText.indexOf('contacts/alice-example');
      if (cPos >= 0) expect(mPos).toBeLessThan(cPos);

      // Person-only filter through MCP search still surfaces contact stub cleanly
      const pRes = await dispatchToolCall(
        engine,
        'search',
        { query: 'Alice Example', types: ['person'], source_ids: ['default', 'contacts-example'], limit: 5 },
        { remote: false },
      );
      expect(pRes.isError).toBeFalsy();
      expect(pRes.content[0]?.text ?? '').toContain('contacts/alice-example');
    } finally {
      await engine.unsetConfig('embedding.provider');
    }
  });

  test('collapseResults handles unresolved backtick redirect safely without leaking private target', async () => {
    const rows = [
      row('concepts/cobalt-old', 'concept', {
        title: 'Cobalt Roadmap',
        chunk_text: 'This page has been merged into `cobalt-secret`.',
        page_id: (await engine.getPage('concepts/cobalt-old', { sourceId: 'default' }))!.id,
        score: 0.9,
      }),
    ];
    const collapsed = await collapseResults(engine, rows, { excludePrivate: true });
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.slug).toBe('concepts/cobalt-old');
    expect(collapsed[0]?.redirect_to).toBe('cobalt-secret');
    expect(JSON.stringify(collapsed)).not.toContain('private-notes/cobalt-secret');
  });
});

describe('Item 3: facts backfill & backstop visibility propagation audit', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    __setChatTransportForTests(async () => ({
      text: JSON.stringify({
        facts: [{ fact: 'Dana Example discussed solar manufacturing in a public interview', kind: 'event', entity: 'people/dana-example', confidence: 0.95, notability: 'high' }],
      }),
      blocks: [{ type: 'text', text: JSON.stringify({ facts: [{ fact: 'Dana Example discussed solar manufacturing in a public interview', kind: 'event', entity: 'people/dana-example', confidence: 0.95, notability: 'high' }] }) }],
      stopReason: 'end' as const,
      usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-sonnet-4-6',
      providerId: 'anthropic',
    }));
  }, 120_000);

  afterEach(async () => {
    __resetShortLivedCliForTests();
    await engine.unsetConfig(FACTS_DEFAULT_VISIBILITY_KEY);
    await engine.unsetConfig('facts.extraction_enabled');
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'facts-absorb'`).catch(() => {});
    await engine.executeRaw(`DELETE FROM facts`).catch(() => {});
    await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'extract-conversation-facts'`).catch(() => {});
  });

  afterAll(async () => {
    __setChatTransportForTests(null);
    await engine.disconnect();
  });

  test('runFactsBackstop inherits world visibility for public media pages under facts.default_visibility=world and stays fail-closed private for private pages or unset default', async () => {
    const publicMediaBody = 'Public video interview with Dana Example covering solar manufacturing economics, permitting reform, and grid storage capacity across regions.';
    const submitAndRead = async (slug: string, frontmatter: Record<string, unknown>) => {
      markShortLivedCliProcess();
      const res = await runFactsBackstop(
        { slug, type: 'media', compiled_truth: publicMediaBody, frontmatter },
        { engine, sourceId: 'default', sessionId: null, source: 'mcp:put_page', mode: 'queue' },
      );
      expect(res.mode).toBe('queue');
      const rows = await engine.executeRaw<{ data: unknown }>(`SELECT data FROM minion_jobs WHERE name = 'facts-absorb'`);
      const match = rows.map(r => (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) as { slug: string; visibility: string }).find(d => d.slug === slug);
      expect(match).toBeDefined();
      return match!.visibility;
    };

    // Unset facts.default_visibility -> fail-closed 'private'
    expect(await submitAndRead('media/public-interview-unset', { visibility: 'world' })).toBe('private');

    // facts.default_visibility = 'world' -> public media page inherits 'world'
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');
    expect(await submitAndRead('media/public-interview-world', { visibility: 'world' })).toBe('world');
    expect(await submitAndRead('media/public-interview-default', {})).toBe('world');

    // Private page stays 'private' even when facts.default_visibility = 'world'
    expect(await submitAndRead('media/private-draft-interview', { visibility: 'private' })).toBe('private');
  });

  test('extract-conversation-facts inherits world for open conversations under facts.default_visibility=world while strictly keeping private chat sources private', async () => {
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig(FACTS_DEFAULT_VISIBILITY_KEY, 'world');

    const chatBody = [
      '**Alice Example** (2026-05-10 9:00 AM): Did you watch the public solar manufacturing interview with Dana Example?',
      '**Bob Example** (2026-05-10 9:02 AM): Yes, Dana Example discussed solar manufacturing economics and grid storage in detail.',
    ].join('\n');

    await engine.putPage('people/dana-example', { type: 'person', title: 'Dana Example', compiled_truth: '# Dana Example\n\nResearcher.' });
    await engine.putPage('conversations/public-forum-example', {
      type: 'conversation',
      title: 'Public Forum Discussion',
      compiled_truth: chatBody,
      frontmatter: { visibility: 'world' },
    });
    await engine.putPage('conversations/private-dm-example', {
      type: 'conversation',
      title: 'Private DM Discussion',
      compiled_truth: chatBody,
      frontmatter: { visibility: 'private' },
    });

    const pubRes = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/public-forum-example',
      sleepMs: 0,
      noEmbed: true,
      extractor: async () => [{ fact: 'Dana Example discussed solar manufacturing in a public interview', kind: 'event', entity_slug: 'people/dana-example', source: 'cli:extract-conversation-facts', confidence: 0.95, notability: 'high' }],
    });
    expect(pubRes.facts_inserted).toBe(1);

    const privRes = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/private-dm-example',
      sleepMs: 0,
      noEmbed: true,
      extractor: async () => [{ fact: 'Dana Example sent private follow-up notes after the solar interview', kind: 'event', entity_slug: 'people/dana-example', source: 'cli:extract-conversation-facts', confidence: 0.95, notability: 'high' }],
    });
    expect(privRes.facts_inserted).toBe(1);

    const rows = await engine.executeRaw<{ source_markdown_slug: string; visibility: string }>(
      `SELECT source_markdown_slug, visibility FROM facts WHERE source = 'cli:extract-conversation-facts' ORDER BY source_markdown_slug`,
    );
    expect(rows).toEqual([
      { source_markdown_slug: 'conversations/private-dm-example', visibility: 'private' },
      { source_markdown_slug: 'conversations/public-forum-example', visibility: 'world' },
    ]);
  });
});
