/**
 * GST-5496 (Track B): Retrieval hygiene for merged redirect stubs and thin
 * contact-only stubs on non-contact topical queries (query + search + keyless
 * + vector fallback + alias hops + collapse privacy + CJK block pagination).
 *
 * Strictly synthetic fixtures (alice-example, bob-example, carol-example,
 * dana-example, acme-example, topic-example). Hermetic PGLite + pure unit
 * checks; network disabled.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { collapseResults } from '../../src/core/search/collapse.ts';
import { applyAliasHop } from '../../src/core/search/alias-hop.ts';
import {
  applyPostCollapseStubPriors,
  applyRankPriors,
  rankPriors,
  REDIRECT_STUB_PRIOR,
  THIN_CONTACT_STUB_PRIOR,
} from '../../src/core/search/rank-priors.ts';
import {
  extractRedirectTargetFromBody,
  isContactOrIdentifierQuery,
  isMergedRedirectStubBody,
  isMergedRedirectStubRow,
  isThinContactStubRow,
  isThinContactStubText,
} from '../../src/core/search/stub-hygiene.ts';
import { scoresFollowRank } from '../../src/core/search/score-contract.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { fnv1a } from '../../src/eval/deterministic-embed.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import type { Page, SearchResult } from '../../src/core/types.ts';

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
  score: extra.score ?? 0.6,
  stale: false,
  source_id: extra.source_id ?? 'default',
  ...extra,
});

describe('Item 1: merged redirect stub down-ranking and target folding (pure)', () => {
  test('targetless and plain-name merged redirect stubs drop cleanly below real topical pages', () => {
    const targetlessStub = row('people/alice-merged-old', 'person', {
      title: 'Alice Example',
      chunk_text: '# Alice Example\n\nThis page has been merged.',
      rerank_score: 0.92,
    });
    const plainNameStub = row('people/bob-merged-old', 'person', {
      title: 'Bob Example',
      chunk_text: '# Bob Example\n\nMerged into Bob Example canonical profile.',
      rerank_score: 0.88,
    });
    const unresolvedRedirect = row('concepts/topic-old', 'concept-redirect', {
      title: 'Solar Manufacturing',
      chunk_text: 'Redirected to topic-example.',
      redirect_to: 'topic-example',
      rerank_score: 0.90,
    });
    const realMedia = row('media/solar-interview-example', 'media', {
      title: 'Alice Example Interview on Solar Manufacturing',
      chunk_text: 'Full public interview covering solar manufacturing, grid storage, and permitting.',
      rerank_score: 0.42,
    });
    const realNote = row('notes/solar-memo-example', 'note', {
      title: 'Solar Manufacturing Policy Memo',
      chunk_text: 'Detailed analysis of domestic solar panel manufacturing economics.',
      rerank_score: 0.36,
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
  });

  test('real content mentioning a corporate merge or personal relocation is not classified as a redirect stub', () => {
    const corpMerge = row('meetings/2026-04-01-ops-review', 'meeting', {
      title: 'Acme Merger Review',
      chunk_text: 'The operations division was merged into Acme Example Core in Q1 after the regional supply chain audit concluded. '.repeat(8),
      rerank_score: 0.85,
    });
    const relocatedBio = row('people/bob-relocated', 'person', {
      title: 'Bob Example',
      chunk_text: '# Bob Example\n\nBattery systems engineer.\nMoved to San Francisco in 2024 to lead grid storage hardware.',
      rerank_score: 0.83,
    });
    const other = row('notes/other-example', 'note', {
      chunk_text: 'Unrelated operational notes.',
      rerank_score: 0.70,
    });

    expect(isMergedRedirectStubBody(relocatedBio.chunk_text)).toBe(false);
    expect(rankPriors([corpMerge, relocatedBio, other], 'Bob Example battery storage')).toEqual([1, 1, 1]);
  });

  test('explicit exact-slug lookup on a redirect stub is not demoted by rank priors', () => {
    const stub = row('people/alice-merged-old', 'person', {
      title: 'Alice Example',
      chunk_text: '# Alice Example\n\nThis page has been merged.',
      exact_lookup: 'slug',
      rerank_score: 0.90,
    });
    const other = row('media/solar-interview-example', 'media', { rerank_score: 0.80 });
    expect(rankPriors([stub, other], 'people/alice-merged-old')).toEqual([1, 1]);
  });
});

describe('Item 2: thin contact-only stub down-ranking + contact-lookup guardrails (pure)', () => {
  const googleContactStub = row('contacts/alice-example', 'person', {
    title: 'Alice Example',
    source_id: 'contacts-example',
    chunk_text: '# Alice Example\n\nContact: alice@example.com, 555-0142. [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_',
    rerank_score: 0.88,
  });
  const appleContactStub = row('contacts/bob-example', 'person', {
    title: 'Bob Example',
    source_id: 'contacts-example',
    chunk_text: '# Bob Example\n\nPartner at Acme Example. Contact: bob@example.com (work). [Source: Apple Contacts]\n\n## Open Threads\n\n_none yet_',
    rerank_score: 0.86,
  });
  const bareEmailStub = row('people/carol-stub', 'person', {
    title: 'Carol Example',
    chunk_text: '# Carol Example\n\nEmail: carol@example.com | @carol_ex',
    rerank_score: 0.84,
  });
  const substantivePerson = row('people/dana-example', 'person', {
    title: 'Dana Example',
    chunk_text: '# Dana Example\n\nContact: dana@example.com.\nDana Example leads renewable grid research at Acme Example, published three books on solar manufacturing, and testified on permitting reform in 2026.',
    rerank_score: 0.65,
  });
  const mediaPage = row('media/solar-interview-example', 'media', {
    title: 'Alice Example Solar Manufacturing Interview',
    chunk_text: 'Full interview discussing solar manufacturing and grid scale batteries.',
    rerank_score: 0.62,
  });
  const notePage = row('notes/grid-policy-example', 'note', {
    title: 'Grid Policy Brief',
    chunk_text: 'Summary of transmission siting reforms and interconnection queues.',
    rerank_score: 0.58,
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
    for (const stub of out.slice(3)) {
      expect(stub.rank_prior).toBe(THIN_CONTACT_STUB_PRIOR);
    }
    expect(out[0]?.rank_prior).toBeUndefined();
  });

  test('guardrail: exact person-name, email, phone, contact-intent, slug, and person-only type queries do NOT degrade contact stubs', () => {
    const preservedQueries = [
      'Alice Example',
      'Who is Alice Example?',
      'alice@example.com',
      '555-0142',
      'Alice Example email',
      'Alice Example phone number',
      'contact Alice Example',
      'contacts/alice-example',
    ];
    for (const q of preservedQueries) {
      const out = applyRankPriors([googleContactStub, mediaPage], q);
      expect(out[0]?.slug, `query=${q}`).toBe('contacts/alice-example');
      expect(out[0]?.rank_prior, `query=${q}`).toBeUndefined();
    }

    const personFiltered = applyRankPriors(
      [googleContactStub, substantivePerson],
      'Alice Example interview solar manufacturing',
      { types: ['person'] },
    );
    expect(personFiltered[0]?.slug).toBe('contacts/alice-example');
    expect(personFiltered[0]?.rank_prior).toBeUndefined();
  });

  test('guardrail: ReDoS-safe contact query scan, timeline chunk protection, and CJK person bio protection', () => {
    // 60 KB dot-delimited input must stay linear and return false (no catastrophic backtracking).
    expect(isContactOrIdentifierQuery('a.'.repeat(30000))).toBe(false);
    expect(isContactOrIdentifierQuery('alice@example.com')).toBe(true);
    expect(isContactOrIdentifierQuery('555-0142')).toBe(true);

    // Substantive CJK person bio with email is NOT a thin contact stub.
    expect(
      isThinContactStubText(
        '# 张伟\n\nEmail: zhang@example.com\n\n张伟是太阳能制造和电网储能政策的首席研究员，曾主导多个大型能源基础设施项目。',
        '张伟',
        'people/zhang-wei',
      ),
    ).toBe(false);
    // Genuine CJK thin contact stub IS detected.
    expect(
      isThinContactStubText(
        '# 张伟\n\nContact: zhang@example.com [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_',
        '张伟',
        'contacts/zhang-wei',
        'contacts-example',
      ),
    ).toBe(true);

    // Contact-header person page matched via a timeline chunk is NOT a thin contact stub.
    const timelineRow = row('people/alice-timeline', 'person', {
      page_id: 777,
      title: 'Alice Example',
      chunk_source: 'timeline',
      chunk_text: '2026-05-10: Spoke on solar manufacturing inverters and domestic cell supply.',
    });
    expect(
      isThinContactStubRow(timelineRow, {
        bodyChars: 96,
        lead: '# Alice Example\n\nContact: alice@example.com. [Source: Google Contacts]',
      }),
    ).toBe(false);
  });

  test('applyPostCollapseStubPriors drops penalized stubs below leading unscored entity and reranked rows without flattening scores', () => {
    const stubTitleHit = row('people/alice-merged-old', 'person', {
      title: 'Alice Example',
      chunk_text: '# Alice Example\n\nThis page has been merged.',
      score: 0.041,
      exact_lookup: 'title',
    });
    const aliasEntityNoRerank = row('companies/acme-example', 'company', {
      title: 'Acme Example',
      chunk_text: 'Acme Example manufactures utility-scale solar inverters and grid storage.',
      score: 0.040,
      alias_hit: true,
    });
    const rerankedMedia = row('media/alice-solar-interview', 'media', {
      title: 'Alice Example Solar Manufacturing Interview',
      chunk_text: 'Full interview transcript on solar manufacturing.',
      score: 0.038,
      rerank_score: 0.85,
    });
    const rerankedNote = row('notes/solar-memo-example', 'note', {
      title: 'Solar Manufacturing Notes',
      chunk_text: 'Detailed solar manufacturing analysis.',
      score: 0.032,
      rerank_score: 0.70,
    });

    const out = applyPostCollapseStubPriors(
      [stubTitleHit, aliasEntityNoRerank, rerankedMedia, rerankedNote],
      'Alice Example solar manufacturing',
    );
    expect(out.slice(0, 3).map(r => r.slug)).toEqual([
      'companies/acme-example',
      'media/alice-solar-interview',
      'notes/solar-memo-example',
    ]);
    expect(out[3]?.slug).toBe('people/alice-merged-old');
    expect(out[3]?.rank_prior).toBe(REDIRECT_STUB_PRIOR);

    const scored = scoresFollowRank(out);
    expect(scored[1]?.score).toBe(0.85);
    expect(scored[2]?.score).toBe(0.70);
    expect(scored[3]?.score).toBeLessThan(0.70);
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
});

describe('End-to-end PGLite retrieval hygiene: query, search, collapse, privacy, alias hops, pagination', () => {
  let engine: PGLiteEngine;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = (async () => { throw new Error('test: network disabled'); }) as unknown as typeof fetch;
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('contacts-example', 'contacts-example') ON CONFLICT (id) DO NOTHING`);

    const seedPage = async (
      slug: string,
      type: string,
      title: string,
      body: string,
      opts: {
        sourceId?: string;
        frontmatter?: Record<string, unknown>;
        aliases?: string[];
        chunks?: Array<{ text: string; source?: 'compiled_truth' | 'timeline' }>;
      } = {},
    ) => {
      const sourceId = opts.sourceId ?? 'default';
      await engine.putPage(slug, {
        type,
        title,
        compiled_truth: body,
        ...(opts.frontmatter ? { frontmatter: opts.frontmatter } : {}),
      }, { sourceId });
      const chunkDefs = opts.chunks ?? [{ text: body, source: 'compiled_truth' as const }];
      await installFixtureChunks(
        engine,
        slug,
        chunkDefs.map((c, i) => ({
          chunk_index: i,
          chunk_text: c.text,
          chunk_source: c.source ?? 'compiled_truth',
          embedding: hashEmbed(c.text),
          token_count: c.text.split(/\s+/).length,
        })),
        { sourceId },
      );
      if (opts.aliases?.length) await engine.setPageAliases(slug, sourceId, opts.aliases);
    };

    // 1. Thin Google Contacts stub in contacts-example source
    await seedPage(
      'contacts/alice-example',
      'person',
      'Alice Example',
      '# Alice Example\n\nContact: alice@example.com, 555-0142. [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_',
      {
        sourceId: 'contacts-example',
        frontmatter: { emails: ['alice@example.com'], phones: ['555-0142'], google_contact_id: 'people/c-alice' },
        aliases: ['alice', 'Alice Example', 'alice@example.com', 'alice solar panel'],
      },
    );

    // 2. Stale targetless merged redirect stub (shares keyword overlap so it enters keyword & hybrid pools)
    await seedPage(
      'people/alice-merged-old',
      'person',
      'Alice Example',
      '# Alice Example\n\nThis page has been merged.',
      { aliases: ['alice-old', 'alice old archive'] },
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

    // 7. Contact-seeded person page WITH rich timeline history (must NOT be demoted!)
    await seedPage(
      'people/erin-timeline-example',
      'person',
      'Erin Example',
      '# Erin Example\n\nContact: erin@example.com. [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_',
      {
        aliases: ['erin-timeline', 'erin timeline benchmarks'],
        chunks: [
          { text: '# Erin Example\n\nContact: erin@example.com. [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_', source: 'compiled_truth' },
          { text: '2026-05-12: Erin Example presented inverter efficiency benchmarks and utility solar storage economics at the spring energy symposium.', source: 'timeline' },
        ],
      },
    );

    // 8. Thin contact stubs with declared aliases sharing zero words with canonical title/slug + competing organic doc
    // (a) Absent from vector arm (no vector chunk, mirroring a >top-N corpus) -> injected by full-query alias hop
    await engine.putPage(
      'people/elena-example',
      {
        type: 'person',
        title: 'Elena Example',
        compiled_truth: '# Elena Example\n\nContact: elena@example.com. [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_',
      },
      { sourceId: 'default' },
    );
    await engine.setPageAliases('people/elena-example', 'default', ['starlight']);
    // (b) Present in vector arm -> exercises pass-1 rankPriors full-query alias exemption
    await seedPage(
      'people/fiona-example',
      'person',
      'Fiona Example',
      '# Fiona Example\n\nContact: fiona@example.com. [Source: Google Contacts]\n\n## Open Threads\n\n_none yet_',
      { aliases: ['sunbeam'] },
    );
    await seedPage(
      'notes/starlight-brief',
      'note',
      'Starlight Operations Brief',
      'Starlight and sunbeam quarterly operations brief covering regional logistics, depot routing, and harbor crew schedules.',
    );

    // 9. Short substantive note mentioning a service move (must NOT collapse into services/billing-v2!)
    await seedPage(
      'services/billing-v2',
      'concept',
      'Billing V2 Service',
      'Billing V2 service architecture, invoice webhooks, and regional failover workers.',
    );
    await seedPage(
      'notes/q4-migration-checklist',
      'note',
      'Q4 Migration Checklist',
      '# Q4 Migration Checklist\n\nDuring Q4 cleanup, the billing config was moved to `services/billing-v2`. Rotate staging webhook secrets before cutover.',
    );
  }, 120_000);

  afterEach(async () => {
    await engine.unsetConfig('search.collapse');
    await engine.unsetConfig('search.qualified_aliases');
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await engine.disconnect();
  });

  test('backtick-slug and two-sentence merged stubs fold into their live targets in hybridSearch', async () => {
    const helix = await hybridSearch(engine, 'helix grid transmission', { limit: 10, queryEmbedFn: hashEmbed });
    expect(helix.some(r => r.slug === 'concepts/helix-grid')).toBe(true);
    expect(helix.some(r => r.slug === 'concepts/helix-old')).toBe(false);
    const keptHelix = helix.find(r => r.slug === 'concepts/helix-grid')!;
    expect(keptHelix.collapsed).toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: 'concepts/helix-old', reason: 'redirect' })]),
    );

    const quartz = await hybridSearch(engine, 'quartz policy permitting', { limit: 10, queryEmbedFn: hashEmbed });
    expect(quartz.some(r => r.slug === 'concepts/quartz-policy')).toBe(true);
    expect(quartz.some(r => r.slug === 'concepts/quartz-old')).toBe(false);
  });

  test('private merge target is NEVER leaked to excludePrivate callers and stub unconditionally ranks below public topical talk', async () => {
    const rows = await hybridSearch(engine, 'cobalt roadmap', {
      limit: 15,
      excludePrivate: true,
      queryEmbedFn: hashEmbed,
    });
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('private-notes/cobalt-secret');
    expect(serialized).not.toContain('CONFIDENTIAL_COBALT_PAYLOAD');
    const talkIdx = rows.findIndex(r => r.slug === 'media/cobalt-public-talk');
    const stubIdx = rows.findIndex(r => r.slug === 'concepts/cobalt-old');
    expect(talkIdx).toBeGreaterThanOrEqual(0);
    expect(stubIdx).toBeGreaterThanOrEqual(0);
    expect(talkIdx).toBeLessThan(stubIdx);
  });

  test('topical query unconditionally ranks media and substantive person above both stubs', async () => {
    const rows = await hybridSearch(engine, 'Alice Example interview solar manufacturing', {
      limit: 15,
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
    expect(contactIdx).toBeGreaterThan(danaIdx);
    expect(mergedIdx).toBeGreaterThan(danaIdx);
  });

  test('keyless search (no embeddings) and vector-failure fallback unconditionally demote both stubs below real pages', async () => {
    // Keyless path (keyword-only.ts searchWithoutEmbeddings) with anyWordFill so both stubs enter the pool alongside media
    const keyless = await hybridSearch(engine, 'Alice Example solar', {
      limit: 15,
      _embeddingOptedOut: true,
      anyWordFill: true,
    });
    const kMediaIdx = keyless.findIndex(r => r.slug === 'media/alice-solar-interview');
    const kMergedIdx = keyless.findIndex(r => r.slug === 'people/alice-merged-old');
    const kContactIdx = keyless.findIndex(r => r.slug === 'contacts/alice-example');
    expect(kMediaIdx).toBeGreaterThanOrEqual(0);
    expect(kMergedIdx).toBeGreaterThan(kMediaIdx);
    expect(kContactIdx).toBeGreaterThan(kMediaIdx);

    // Vector-failure fallback path (keyword-only.ts searchVectorFallback) when queryEmbedFn throws:
    // the qualified alias 'alice old archive' injects the merged redirect stub post-prioritize; prioritizePostCollapse demotes it below media.
    await engine.setConfig('search.qualified_aliases', 'true');
    const fallback = await hybridSearch(engine, 'alice old archive solar', {
      limit: 15,
      queryEmbedFn: async () => { throw new Error('simulated embed outage'); },
    });
    const fMediaIdx = fallback.findIndex(r => r.slug === 'media/alice-solar-interview');
    const fMergedIdx = fallback.findIndex(r => r.slug === 'people/alice-merged-old');
    expect(fMediaIdx).toBeGreaterThanOrEqual(0);
    expect(fMergedIdx).toBeGreaterThan(fMediaIdx);
  });

  test('contact-seeded person page with substantive timeline chunk is NOT demoted in hybridSearch or skipped by alias hop', async () => {
    const rows = await hybridSearch(engine, 'Erin Example inverter efficiency benchmarks', {
      limit: 10,
      queryEmbedFn: hashEmbed,
    });
    const erin = rows.find(r => r.slug === 'people/erin-timeline-example');
    expect(erin).toBeDefined();
    expect(erin?.rank_prior).toBeUndefined();

    // The qualified alias hop does NOT skip Erin (she has a substantive timeline chunk)
    const hopped = await applyAliasHop(
      engine,
      [row('notes/brief-note', 'note', { title: 'Brief Note', chunk_text: 'Short energy note.', score: 0.4 })],
      'erin timeline benchmarks for inverters',
      { qualified: true },
    );
    expect(hopped[0]?.slug).toBe('people/erin-timeline-example');

    // Full hybridSearch with search.qualified_aliases: Erin is injected via alias hop (only her short contact lead
    // is emitted on the injected row), and prioritizePostCollapse MUST NOT re-demote her via 0.2 stub penalty.
    await engine.setConfig('search.qualified_aliases', 'true');
    const hybridHopped = await hybridSearch(engine, 'erin timeline benchmarks solar manufacturing', {
      limit: 5,
      queryEmbedFn: hashEmbed,
    });
    const erinHopped = hybridHopped.find(r => r.slug === 'people/erin-timeline-example');
    expect(erinHopped).toBeDefined();
    expect(erinHopped?.qualified_alias_hit).toBe(true);
    expect(erinHopped?.rank_prior).toBeUndefined();

    // requireSafeChunks forwarding: getChunks receives requireSafeChunks from IdentityTierOpts so
    // unsafe/unsealed timeline chunks cannot influence remote alias-hop visibility.
    let seenRequireSafeChunks: boolean | undefined;
    const thinContactPage = await engine.getPage('people/erin-timeline-example', { sourceId: 'default' });
    const safeStubEngine = {
      resolveAliases: async () => new Map([['erin safe records', [{ slug: 'people/erin-timeline-example', source_id: 'default' }]]]),
      getPage: async () => thinContactPage,
      getChunks: async (_slug: string, opts?: { requireSafeChunks?: boolean }) => {
        seenRequireSafeChunks = opts?.requireSafeChunks;
        return opts?.requireSafeChunks ? [] : [{ chunk_source: 'timeline', chunk_text: 'Hidden unsealed timeline chunk.' }];
      },
      getPageSnapshot: async () => null,
      readPageSnapshotsBatch: async () => ({ snapshots: new Map() }),
      executeRaw: async () => [],
    } as unknown as PGLiteEngine;

    const remoteHop = await applyAliasHop(
      safeStubEngine,
      [row('media/alice-solar-interview', 'media', { title: 'Solar Interview', chunk_text: 'Solar discussion.', score: 0.6 })],
      'erin safe records solar manufacturing',
      { qualified: true, excludePrivate: false, requireSafeChunks: true },
    );
    expect(seenRequireSafeChunks).toBe(true);
    expect(remoteHop.map(r => r.slug)).toEqual(['media/alice-solar-interview']);
  });

  test('qualified alias hop skips absent thin contact stub on topical query and handles segmented person page safely', async () => {
    const baseResults = [
      row('media/alice-solar-interview', 'media', {
        title: 'Alice Example Interview on Solar Manufacturing',
        chunk_text: 'Full interview on solar manufacturing.',
        score: 0.55,
      }),
    ];
    // Qualified alias 'alice solar panel' (3 content tokens) points to thin contact stub contacts/alice-example
    const qualifiedOut = await applyAliasHop(
      engine,
      baseResults,
      'alice solar panel permitting policy interview',
      { qualified: true },
    );
    expect(qualifiedOut.map(r => r.slug)).toEqual(['media/alice-solar-interview']);

    // Segmented person page (body_storage='segmented' + throwing compiled_truth getter) must never throw or be skipped
    const segmentedPage = {
      id: 888,
      slug: 'people/seg-example',
      title: 'Seg Example',
      type: 'person',
      source_id: 'default',
      body_storage: 'segmented',
      body_bytes: 120_000,
      truth_lead: '# Seg Example\n\nLong segmented dossier.',
      frontmatter: {},
      get compiled_truth(): string { throw new Error('page_body_segmented: getter must not be touched'); },
      get timeline(): string { throw new Error('page_body_segmented: getter must not be touched'); },
    } as unknown as Page;

    const segStubEngine = {
      resolveAliases: async () => new Map([['seg example dossier', [{ slug: 'people/seg-example', source_id: 'default' }]]]),
      getPage: async () => segmentedPage,
      getPageSnapshot: async () => null,
      readPageSnapshotsBatch: async () => ({ snapshots: new Map() }),
      executeRaw: async () => [],
    } as unknown as PGLiteEngine;

    const segOut = await applyAliasHop(
      segStubEngine,
      baseResults,
      'seg example dossier solar manufacturing',
      { qualified: true },
    );
    expect(segOut[0]?.slug).toBe('people/seg-example');
  });

  test('guardrails: whois, entity, exact-name, email, phone, explicit --types person, get_page, find_pages, and exact-slug stub lookup stay intact', async () => {
    const whoisEmail = await dispatchToolCall(engine, 'whois', { query: 'alice@example.com', source_id: 'contacts-example' }, { remote: false });
    expect(whoisEmail.isError).toBeFalsy();
    expect(whoisEmail.content[0]?.text).toContain('contacts/alice-example');

    const whoisName = await dispatchToolCall(engine, 'whois', { query: 'Alice Example', source_id: 'contacts-example' }, { remote: false });
    expect(whoisName.isError).toBeFalsy();
    expect(whoisName.content[0]?.text).toContain('contacts/alice-example');

    const entityRes = await dispatchToolCall(engine, 'entity', { name: 'contacts/alice-example', source_id: 'contacts-example' }, { remote: false });
    expect(entityRes.isError).toBeFalsy();
    expect(entityRes.content[0]?.text).toContain('Alice Example');

    const exactName = await hybridSearch(engine, 'Alice Example', { limit: 5, sourceId: 'contacts-example', queryEmbedFn: hashEmbed });
    expect(exactName[0]?.slug).toBe('contacts/alice-example');
    expect(exactName[0]?.rank_prior).toBeUndefined();

    const byEmail = await hybridSearch(engine, 'alice@example.com', { limit: 5, sourceId: 'contacts-example', queryEmbedFn: hashEmbed });
    expect(byEmail[0]?.slug).toBe('contacts/alice-example');
    expect(byEmail[0]?.rank_prior).toBeUndefined();

    const byPhone = await hybridSearch(engine, '555-0142', { limit: 5, sourceId: 'contacts-example', queryEmbedFn: hashEmbed });
    expect(byPhone[0]?.slug).toBe('contacts/alice-example');
    expect(byPhone[0]?.rank_prior).toBeUndefined();

    const personOnly = await hybridSearch(engine, 'Alice Example interview solar manufacturing', {
      limit: 5,
      types: ['person'],
      sourceId: 'contacts-example',
      queryEmbedFn: hashEmbed,
    });
    expect(personOnly[0]?.slug).toBe('contacts/alice-example');
    expect(personOnly[0]?.rank_prior).toBeUndefined();

    const gotStub = await dispatchToolCall(engine, 'get_page', { slug: 'concepts/helix-old' }, { remote: false, sourceId: 'default' });
    expect(gotStub.isError).toBeFalsy();
    expect(gotStub.content[0]?.text).toContain('concepts/helix-old');

    const foundStub = await dispatchToolCall(engine, 'find_pages', { pattern: 'helix-old' }, { remote: false, sourceId: 'default' });
    expect(foundStub.isError).toBeFalsy();
    expect(foundStub.content[0]?.text).toContain('concepts/helix-old');

    const exactSlugStub = await hybridSearch(engine, 'concepts/helix-old', { limit: 5, queryEmbedFn: hashEmbed });
    expect(exactSlugStub[0]?.slug).toBe('concepts/helix-old');
    expect(exactSlugStub[0]?.exact_lookup).toBe('slug');
    expect(exactSlugStub[0]?.rank_prior).toBeUndefined();
  });

  test('MCP query and search ops (remote: true & false) unconditionally down-rank stubs and never leak private redirect targets', async () => {
    await engine.setConfig('embedding.provider', 'none');
    try {
      const qRes = await dispatchToolCall(
        engine,
        'query',
        { query: 'Alice Example solar', limit: 15 },
        { remote: true, sourceId: 'default', transport: 'http' } as never,
      );
      expect(qRes.isError, qRes.content[0]?.text).toBeFalsy();
      const qText = qRes.content[0]?.text ?? '';
      const mediaPos = qText.indexOf('media/alice-solar-interview');
      const mergedPos = qText.indexOf('people/alice-merged-old');
      expect(mediaPos).toBeGreaterThanOrEqual(0);
      expect(mergedPos).toBeGreaterThan(mediaPos);

      const sRes = await dispatchToolCall(
        engine,
        'search',
        { query: 'cobalt', limit: 15 },
        { remote: true, sourceId: 'default', transport: 'http' } as never,
      );
      expect(sRes.isError, sRes.content[0]?.text).toBeFalsy();
      const sText = sRes.content[0]?.text ?? '';
      expect(sText).not.toContain('private-notes/cobalt-secret');
      expect(sText).not.toContain('CONFIDENTIAL_COBALT_PAYLOAD');
      const pubPos = sText.indexOf('media/cobalt-public-talk');
      const cobaltOldPos = sText.indexOf('concepts/cobalt-old');
      expect(pubPos).toBeGreaterThanOrEqual(0);
      expect(cobaltOldPos).toBeGreaterThan(pubPos);

      const multiQ = await dispatchToolCall(
        engine,
        'query',
        { query: 'Alice Example solar', source_ids: ['default', 'contacts-example'], limit: 15 },
        { remote: false },
      );
      expect(multiQ.isError, multiQ.content[0]?.text).toBeFalsy();
      const multiText = multiQ.content[0]?.text ?? '';
      const mPos = multiText.indexOf('media/alice-solar-interview');
      const cPos = multiText.indexOf('contacts/alice-example');
      expect(mPos).toBeGreaterThanOrEqual(0);
      expect(cPos).toBeGreaterThan(mPos);

      const pRes = await dispatchToolCall(
        engine,
        'search',
        { query: 'Alice Example', types: ['person'], source_ids: ['default', 'contacts-example'], limit: 10 },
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

  test('Pass-3 fix 1: collapseResults and rank priors never extract redirect_to from raw unprojected fact.lead', async () => {
    const safeRow = row('notes/public-harbor-note', 'note', {
      page_id: 9501,
      title: 'Public Harbor Note',
      chunk_text: '# Public Harbor Note\n\nPublic harbor scheduling and berth assignments for spring.',
      score: 0.9,
    });
    const peerRow = row('notes/peer-harbor-note', 'note', {
      page_id: 9502,
      title: 'Peer Harbor Note',
      chunk_text: '# Peer Harbor Note\n\nSecondary harbor scheduling memorandum.',
      score: 0.7,
    });
    // Raw unprojected lead contains withdrawn/protected redirect text absent from caller-visible chunk_text
    const facts = new Map([
      [9501, { target: null, body: null, bodyChars: 96, words: null, lead: 'This page has been merged into [[private-area/secret-vault]].' }],
      [9502, { target: null, body: null, bodyChars: 120, words: null, lead: peerRow.chunk_text }],
    ]);
    const collapsed = await collapseResults(engine, [safeRow, peerRow], { excludePrivate: true, facts, skipRedirectReads: true });
    expect(collapsed[0]?.slug).toBe('notes/public-harbor-note');
    expect(collapsed[0]?.redirect_to).toBeUndefined();
    expect(JSON.stringify(collapsed)).not.toContain('secret-vault');
    expect(isMergedRedirectStubRow(safeRow, facts.get(9501))).toBe(false);
    expect(rankPriors([safeRow, peerRow], 'harbor scheduling', { facts })).toEqual([1, 1]);
  });

  test('Pass-3 fix 2: short substantive notes mentioning a move are neither collapsed nor classified as redirect stubs', async () => {
    const moveNote = '# Q4 Migration Checklist\n\nDuring Q4 cleanup, the billing config was moved to `services/billing-v2`. Rotate staging webhook secrets before cutover.';
    const leadingWithProse = '# Q4 Deployment Notes\n\nMoved to `services/billing-v2` after the outage. We added idempotency keys and fixed three webhook retry race conditions.';
    const barePathNoSubject = 'The legacy worker queue was moved to ops/worker-v2.';
    const dnsIncident = 'The DNS record was moved to `zones/example`. DNSSEC broke.';
    const thisRecordIncident = 'This record was moved to `zones/example`. DNSSEC broke.';
    const reasonBeforeSee = 'This record was moved because DNSSEC broke. See `incidents/dnssec`.';
    const plainWithSecondSentence = 'This page was merged into Billing. Refunds fail.';
    const plainWithSecondLine = 'This page was merged into Billing\nRefunds fail.';
    const conditionalInstruction = 'When this page is moved to `docs/new`, use the new version.';
    const subsequentHeading = 'This page has been merged into `services/billing-v2`\n\n## Refunds are failing in production';
    const gitStatusNote = 'Merged into main and CI failed.';
    const gitStatusShort = 'Merged into main.';
    expect(extractRedirectTargetFromBody(moveNote)).toBeNull();
    expect(extractRedirectTargetFromBody(leadingWithProse)).toBeNull();
    expect(extractRedirectTargetFromBody(barePathNoSubject)).toBeNull();
    expect(extractRedirectTargetFromBody(dnsIncident)).toBeNull();
    expect(extractRedirectTargetFromBody(thisRecordIncident)).toBeNull();
    expect(extractRedirectTargetFromBody(reasonBeforeSee)).toBeNull();
    expect(extractRedirectTargetFromBody(plainWithSecondSentence)).toBeNull();
    expect(extractRedirectTargetFromBody(plainWithSecondLine)).toBeNull();
    expect(extractRedirectTargetFromBody(conditionalInstruction)).toBeNull();
    expect(extractRedirectTargetFromBody(subsequentHeading)).toBeNull();
    expect(extractRedirectTargetFromBody(gitStatusNote)).toBeNull();
    expect(extractRedirectTargetFromBody(gitStatusShort)).toBeNull();
    expect(isMergedRedirectStubBody(moveNote)).toBe(false);
    expect(isMergedRedirectStubBody(leadingWithProse)).toBe(false);
    expect(isMergedRedirectStubBody(barePathNoSubject)).toBe(false);
    expect(isMergedRedirectStubBody(dnsIncident)).toBe(false);
    expect(isMergedRedirectStubBody(thisRecordIncident)).toBe(false);
    expect(isMergedRedirectStubBody(reasonBeforeSee)).toBe(false);
    expect(isMergedRedirectStubBody(plainWithSecondSentence)).toBe(false);
    expect(isMergedRedirectStubBody(plainWithSecondLine)).toBe(false);
    expect(isMergedRedirectStubBody(conditionalInstruction)).toBe(false);
    expect(isMergedRedirectStubBody(subsequentHeading)).toBe(false);
    expect(isMergedRedirectStubBody(gitStatusNote)).toBe(false);
    expect(isMergedRedirectStubBody(gitStatusShort)).toBe(false);

    // Multi-chunk page (including out-of-order search result chunks with an H2 heading): must NOT fold in collapseResults
    const multiChunkFacts = new Map([
      [9601, { target: null, body: null, bodyChars: 140, words: null, lead: null }],
    ]);
    const multiChunkOut = await collapseResults(
      engine,
      [
        row('notes/multi-chunk-move', 'note', { page_id: 9601, chunk_index: 1, chunk_text: '## Refunds are failing in production', score: 0.95 }),
        row('notes/multi-chunk-move', 'note', { page_id: 9601, chunk_index: 0, chunk_text: 'Moved to services/billing-v2', score: 0.8 }),
      ],
      { facts: multiChunkFacts, skipRedirectReads: true },
    );
    expect(multiChunkOut[0]?.slug).toBe('notes/multi-chunk-move');
    expect(multiChunkOut[0]?.redirect_to).toBeUndefined();

    // Real explicit-subject and leading-directive stubs still resolve cleanly
    expect(extractRedirectTargetFromBody('This page has been merged into `concepts/helix-grid`.')).toBe('`concepts/helix-grid`');
    expect(extractRedirectTargetFromBody('# Old Name\n\nMerged into companies/acme-example.')).toBe('companies/acme-example');

    // End-to-end collapse keeps notes/q4-migration-checklist in results instead of folding it into services/billing-v2
    const rows = await hybridSearch(engine, 'Q4 Migration Checklist rotate staging webhook secrets', {
      limit: 10,
      queryEmbedFn: hashEmbed,
    });
    const noteRow = rows.find(r => r.slug === 'notes/q4-migration-checklist');
    expect(noteRow).toBeDefined();
    expect(noteRow?.redirect_to).toBeUndefined();
  });

  test('Pass-3 fix 3: exact full-query alias lookup on a thin contact stub wins rank 1 while sub-query topical hops stay demoted', async () => {
    // Hybrid path, limit: 1 — exact full-query alias "Starlight" injects people/elena-example at rank 1 without 0.2x demotion
    const hybridLimit1 = await hybridSearch(engine, 'Starlight', {
      limit: 1,
      queryEmbedFn: hashEmbed,
    });
    expect(hybridLimit1[0]?.slug).toBe('people/elena-example');
    expect(hybridLimit1[0]?.alias_hit).toBe(true);
    expect(hybridLimit1[0]?.rank_prior).toBeUndefined();

    // Hybrid path, present in organic pool — pass-1 rankPriors must NOT stamp 0.2x on full-query alias hit "Sunbeam"
    const hybridPresent = await hybridSearch(engine, 'Sunbeam', {
      limit: 10,
      queryEmbedFn: hashEmbed,
    });
    const fiona = hybridPresent.find(r => r.slug === 'people/fiona-example');
    expect(fiona).toBeDefined();
    expect(fiona?.alias_hit).toBe(true);
    expect(fiona?.rank_prior).toBeUndefined();

    // Keyless path, limit: 1 — same exact full-query alias contract
    const keylessLimit1 = await hybridSearch(engine, 'Starlight', {
      limit: 1,
      _embeddingOptedOut: true,
    });
    expect(keylessLimit1[0]?.slug).toBe('people/elena-example');
    expect(keylessLimit1[0]?.alias_hit).toBe(true);
    expect(keylessLimit1[0]?.rank_prior).toBeUndefined();

    // Topical query containing "Starlight" as a sub-query token still prefers the substantive brief over the thin contact stub
    const topical = await hybridSearch(engine, 'Starlight regional logistics depot routing', {
      limit: 5,
      queryEmbedFn: hashEmbed,
    });
    expect(topical[0]?.slug).toBe('notes/starlight-brief');
    const briefIdx = topical.findIndex(r => r.slug === 'notes/starlight-brief');
    const contactIdx = topical.findIndex(r => r.slug === 'people/elena-example');
    expect(briefIdx).toBe(0);
    expect(contactIdx === -1 || contactIdx > briefIdx).toBe(true);
  });
});

describe('Keyless CJK block-stable pagination preserves block boundaries with prioritizePostCollapse', () => {
  let cjkEngine: PGLiteEngine;

  beforeAll(async () => {
    cjkEngine = new PGLiteEngine();
    await cjkEngine.connect({});
    await cjkEngine.initSchema();
    // 5 real block-0 pages + 45 merged stubs in block 0 (matching both terms 太阳能 储能)
    // + 15 partial real notes in block 1 (matching only 太阳能)
    const add = async (slug: string, type: string, title: string, body: string, aliases?: string[]) => {
      await cjkEngine.putPage(slug, { type, title, compiled_truth: body }, { sourceId: 'default' });
      await installFixtureChunks(
        cjkEngine,
        slug,
        [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', embedding: hashEmbed(body), token_count: 20 }],
        { sourceId: 'default' },
      );
      if (aliases?.length) await cjkEngine.setPageAliases(slug, 'default', aliases);
    };
    for (let i = 0; i < 5; i++) {
      await add(`notes/cjk-real-${i}`, 'note', `太阳能储能报告${i}`, `太阳能和储能系统的工程分析报告第${i}期，涵盖电网调度与成本。`);
    }
    for (let i = 0; i < 45; i++) {
      await add(
        `concepts/cjk-stub-${i}`,
        i % 2 === 0 ? 'concept' : 'decision',
        `太阳能储能旧页${i}`,
        `# 太阳能储能旧页${i}\n\nThis page has been merged.`,
        i === 0 ? ['太阳能'] : undefined,
      );
    }
    for (let i = 0; i < 15; i++) {
      await add(`notes/cjk-partial-${i}`, 'note', `太阳能专题${i}`, `太阳能制造工艺与光伏组件测试记录第${i}份。`);
    }
    // Block-1 organic merged stub that ALSO matches alias '储能': injected outside shallow block-0 pool at offset=0,
    // organically fetched in block 1 at deeper offsets — must keep one stable offset-invariant slot between blocks 0 and 1.
    await add(
      'concepts/cjk-block1-alias-stub',
      'concept',
      '太阳能旧词条',
      '# 太阳能旧词条\n\nThis page has been merged.',
      ['储能'],
    );
  }, 120_000);

  afterAll(async () => {
    await cjkEngine.disconnect();
  });

  test('paginating across PRE_FUSION_POOL_FLOOR does not repeat block-0 stubs or drop block-1 real pages', async () => {
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (let offset = 0; offset <= 60; offset += 10) {
      const page = await hybridSearch(cjkEngine, '太阳能 储能', {
        limit: 10,
        offset,
        _embeddingOptedOut: true,
        });
      if (offset === 0) {
        // Real block-0 pages must lead page 0 ahead of the 45 merged stubs
        expect(page.slice(0, 5).every(r => r.slug.startsWith('notes/cjk-real-'))).toBe(true);
      }
      for (const r of page) {
        if (seen.has(r.slug)) duplicates.push(r.slug);
        seen.add(r.slug);
      }
    }
    expect(duplicates).toEqual([]);
    expect(seen.has('concepts/cjk-block1-alias-stub')).toBe(true);
    for (let i = 0; i < 15; i++) {
      expect(seen.has(`notes/cjk-partial-${i}`)).toBe(true);
    }
  });
});
