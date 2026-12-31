/**
 * GST-6233 (GST-6139 Step A) — zero-LLM query-time retrieval bugfixes:
 *   B1: Default reranker topNIn tracks caller limit up to 50 (instead of clipping at 25).
 *   B2: Multi-chunk type='conversation' pages fetch bounded sibling chunks through
 *       authorized getChunkWindows, score in JS against queryEmbedding, pass up to
 *       2 chunks/page into applyReranker, and collapse back to the single
 *       highest-reranked chunk per conversation page before temporal boost & budget.
 *   B3: When reranker is enabled and strict keyword hits < 5, bounded rare-term
 *       lexical candidates (<= 6) enter reserved tail slots of the reranker input
 *       pool without voting in RRF (preserving #3617's LongMemEval invariant).
 *   Visibility parity: strict remote=true / excludePrivate / requireSafeChunks /
 *       quarantine / archived-source / cross-source isolation and fail-closed
 *       capability-refusal handling on sibling reads.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { dedupConversationChunks } from '../../src/core/search/dedup.ts';
import { selectRareLexRerankCandidates } from '../../src/core/search/keyword-or-rarity.ts';
import { assembleRerankPool, capConversationHead, resolveEffectiveRerankerOpts } from '../../src/core/search/hybrid/rank.ts';
import { knobsHash, resolveSearchMode } from '../../src/core/search/mode.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import {
  configureGateway,
  resetGateway,
  __setEmbedTransportForTests,
  __setRerankTransportForTests,
  type RerankInput,
  type RerankResult,
} from '../../src/core/ai/gateway.ts';
import type { HybridSearchMeta, SearchOpts, SearchResult } from '../../src/core/types.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';

const DIM = 1536;

/** Unit vector with weight `primary` on dim `d0` and residual on `d1`. */
function vec2(d0: number, primary: number, d1: number): Float32Array {
  const v = new Float32Array(DIM);
  v[d0] = primary;
  v[d1] = Math.sqrt(Math.max(0, 1 - primary * primary));
  return v;
}

function basis(dim: number): Float32Array {
  const v = new Float32Array(DIM);
  v[dim] = 1;
  return v;
}

describe('GST-6233 Step A — query-time multi-hop retrieval bugfixes (PGLite)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    configureGateway({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: DIM,
      env: { OPENAI_API_KEY: 'sk-test-step-a', VOYAGE_API_KEY: 'pa-test-step-a' },
    });
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
    await engine.executeRaw("UPDATE sources SET archived = false WHERE id = 'default'");
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'search.%' OR key LIKE 'decide.%'");
    configureGateway({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: DIM,
      env: { OPENAI_API_KEY: 'sk-test-step-a', VOYAGE_API_KEY: 'pa-test-step-a' },
    });
    __setEmbedTransportForTests(null);
    __setRerankTransportForTests(null);
  });

  afterEach(() => {
    __setEmbedTransportForTests(null);
    __setRerankTransportForTests(null);
    resetGateway();
  });

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    __setRerankTransportForTests(null);
    resetGateway();
    await engine.disconnect();
  });

  async function seedPage(
    slug: string,
    opts: {
      type?: 'conversation' | 'note';
      title?: string;
      sourceId?: string;
      frontmatter?: Record<string, unknown>;
      effectiveDate?: string;
      effectiveDateSource?: string;
      chunks: Array<{ text: string; embedding: Float32Array; chunk_source?: 'compiled_truth' | 'timeline' }>;
    },
  ) {
    const sourceId = opts.sourceId ?? 'default';
    const type = opts.type ?? 'conversation';
    const title = opts.title ?? slug;
    const body = opts.chunks.map((c) => c.text).join('\n\n');
    await engine.putPage(slug, {
      type,
      title,
      compiled_truth: body,
      timeline: '',
      frontmatter: opts.frontmatter ?? {},
    }, { sourceId });
    if (opts.effectiveDate) {
      await engine.executeRaw(
        `UPDATE pages SET effective_date = $1::text::timestamptz, effective_date_source = $2
         WHERE slug = $3 AND source_id = $4`,
        [opts.effectiveDate, opts.effectiveDateSource ?? 'date', slug, sourceId],
      );
    }
    await installFixtureChunks(
      engine,
      slug,
      opts.chunks.map((c, idx) => ({
        chunk_index: idx,
        chunk_text: c.text,
        chunk_source: c.chunk_source ?? 'compiled_truth',
        embedding: c.embedding,
      })),
      { sourceId },
    );
  }

  describe('B1: default reranker topNIn tracks caller limit (capped at 50)', () => {
    test('limit: 40 expands default balanced topNIn from 25 to 40, limit: 80 caps at 50, limit: 10 keeps 25', async () => {
      // Seed 55 distinct notes with strictly descending cosine similarity to basis(0).
      for (let i = 0; i < 55; i++) {
        const cos = 0.99 - i * 0.012;
        const marker = i === 29 ? 'target rank thirty gold answer' : `generic filler document ${i}`;
        await seedPage(`notes/item-${String(i).padStart(2, '0')}`, {
          type: 'note',
          title: `Item ${i}`,
          chunks: [{ text: marker, embedding: vec2(0, cos, 100 + i) }],
        });
      }

      const seenDocCounts: number[] = [];
      let receivedDocs: string[] = [];
      __setRerankTransportForTests(async (_url, init) => {
        const payload = JSON.parse(init.body as string) as { documents: string[] };
        seenDocCounts.push(payload.documents.length);
        receivedDocs = payload.documents;
        const results = payload.documents.map((doc, index) => ({
          index,
          relevance_score: doc.includes('target rank thirty gold answer') ? 0.99 : 0.1 - index * 0.001,
        }));
        results.sort((a, b) => b.relevance_score - a.relevance_score);
        return new Response(JSON.stringify({ results }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const queryEmbedFn = async () => basis(0);

      // limit: 40 -> default topNIn expands to 40 and promotes rank-30 gold to #1
      const res40 = await hybridSearch(engine, 'obscure nonmatching phrasing', {
        limit: 40,
        expansion: false,
        queryEmbedFn,
      });
      expect(seenDocCounts[0]).toBe(40);
      expect(receivedDocs.some((d) => d.includes('target rank thirty gold answer'))).toBe(true);
      expect(res40[0]?.slug).toBe('notes/item-29');

      // limit: 80 -> capped at 50
      await hybridSearch(engine, 'obscure nonmatching phrasing', {
        limit: 80,
        expansion: false,
        queryEmbedFn,
      });
      expect(seenDocCounts[1]).toBe(50);

      // limit: 10 -> stays at balanced floor 25
      await hybridSearch(engine, 'obscure nonmatching phrasing', {
        limit: 10,
        expansion: false,
        queryEmbedFn,
      });
      expect(seenDocCounts[2]).toBe(25);
    }, 60_000);
  });

  describe('B2: 2-chunk conversation sibling pre-rerank + 1-chunk post-rerank dedup', () => {
    test('multi-chunk conversation page: chunk 1 outscores chunk 0 at rerank and survives as the single post-rerank chunk', async () => {
      // Reproduce conv-49:q028:
      // chat/session-11 has chunk 0 (higher vector cosine 0.98, wrong topic)
      // and chunk 1 (lower vector cosine 0.90, exact answer "journal and creative writing").
      await seedPage('chat/session-11', {
        type: 'conversation',
        title: 'Session 11 - Alice and Bob',
        chunks: [
          { text: 'Alice: My knee hurts after running and I worked on landscape painting today.', embedding: vec2(1, 0.98, 200) },
          { text: 'Alice: I started keeping a daily journal and creative writing notebook every evening.', embedding: vec2(1, 0.90, 201) },
        ],
      });
      await seedPage('chat/session-06', {
        type: 'conversation',
        title: 'Session 06 - Alice and Bob',
        chunks: [
          { text: 'Alice: I love sketching portraits in charcoal at the studio.', embedding: vec2(1, 0.85, 202) },
        ],
      });

      let rerankDocs: string[] = [];
      const out = await hybridSearch(engine, 'What writing hobbies did Alice mention?', {
        limit: 10,
        expansion: false,
        queryEmbedFn: async () => basis(1),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rerankDocs = input.documents;
            return input.documents
              .map((doc, index) => ({
                index,
                relevanceScore: doc.includes('journal and creative writing')
                  ? 0.96
                  : doc.includes('sketching portraits')
                    ? 0.55
                    : 0.15,
              }))
              .sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      });

      // Pre-rerank: BOTH chunks of chat/session-11 entered applyReranker.
      expect(rerankDocs.some((d) => d.includes('landscape painting'))).toBe(true);
      expect(rerankDocs.some((d) => d.includes('journal and creative writing'))).toBe(true);

      // Post-rerank: collapsed to the SINGLE highest-reranked chunk for chat/session-11 (chunk 1).
      const s11Rows = out.filter((r) => r.slug === 'chat/session-11');
      expect(s11Rows).toHaveLength(1);
      expect(s11Rows[0]!.chunk_index).toBe(1);
      expect(s11Rows[0]!.chunk_text).toContain('journal and creative writing');
      expect(out[0]!.slug).toBe('chat/session-11');
      expect(out[1]!.slug).toBe('chat/session-06');
    }, 60_000);

    test('bounded sibling read (<= 6 chunks/page) picks highest-cosine sibling so at most 2 chunks/page reach reranker', async () => {
      // 8 chunks on one conversation page: chunk 0 is primary (0.98), chunk 4 is best sibling within [0..5] (0.92),
      // chunks 1,2,3,5 have lower cosines, and chunks 6,7 are beyond the 6-chunk cap.
      const chunks = [
        { text: 'Turn 0 primary greeting about weekend plans', embedding: vec2(2, 0.98, 210) },
        { text: 'Turn 1 filler weather chat', embedding: vec2(2, 0.40, 211) },
        { text: 'Turn 2 filler commute chat', embedding: vec2(2, 0.45, 212) },
        { text: 'Turn 3 filler lunch chat', embedding: vec2(2, 0.50, 213) },
        { text: 'Turn 4 best sibling about ceramic kiln glazing', embedding: vec2(2, 0.92, 214) },
        { text: 'Turn 5 filler movie chat', embedding: vec2(2, 0.35, 215) },
        { text: 'Turn 6 beyond six chunk cap', embedding: vec2(2, 0.95, 216) },
        { text: 'Turn 7 beyond six chunk cap', embedding: vec2(2, 0.94, 217) },
      ];
      await seedPage('chat/long-session', { type: 'conversation', title: 'Long Session', chunks });

      let rerankDocs: string[] = [];
      const out = await hybridSearch(engine, 'pottery technique', {
        limit: 10,
        expansion: false,
        queryEmbedFn: async () => basis(2),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rerankDocs = input.documents;
            return input.documents
              .map((doc, index) => ({
                index,
                relevanceScore: doc.includes('ceramic kiln glazing') ? 0.95 : 0.2,
              }))
              .sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      });

      // Exactly 2 chunks (chunk 0 + highest-cosine bounded sibling chunk 4) reached the reranker.
      expect(rerankDocs).toHaveLength(2);
      expect(rerankDocs.some((d) => d.includes('Turn 0 primary'))).toBe(true);
      expect(rerankDocs.some((d) => d.includes('Turn 4 best sibling'))).toBe(true);
      expect(rerankDocs.some((d) => d.includes('Turn 6 beyond'))).toBe(false);

      // Post-rerank collapsed to 1 chunk (Turn 4).
      expect(out).toHaveLength(1);
      expect(out[0]!.chunk_index).toBe(4);
    }, 60_000);

    test('fail-open when reranker errors: sibling chunks do NOT leak into unreranked output', async () => {
      await seedPage('chat/fail-open-session', {
        type: 'conversation',
        title: 'Fail Open Session',
        chunks: [
          { text: 'Primary chunk zero', embedding: vec2(3, 0.98, 220) },
          { text: 'Sibling chunk one', embedding: vec2(3, 0.90, 221) },
        ],
      });

      const out = await hybridSearch(engine, 'unrelated query', {
        limit: 10,
        expansion: false,
        queryEmbedFn: async () => basis(3),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async () => { throw new Error('simulated upstream timeout'); },
        },
      });

      expect(out).toHaveLength(1);
      expect(out[0]!.chunk_index).toBe(0);
    }, 60_000);
  });

  describe('B3: rare-term lexical tail admission without RRF distortion (#3617 guard)', () => {
    test('strict.length === 0: rare-term candidate never votes in RRF when reranker off, but enters reranker tail when enabled', async () => {
      // Seed 30 conversation distractors with high vector cosine to basis(4) and common word "house".
      for (let i = 0; i < 30; i++) {
        const cos = 0.98 - i * 0.01;
        await seedPage(`chat/distractor-${String(i).padStart(2, '0')}`, {
          type: 'conversation',
          title: `Distractor ${i}`,
          chunks: [{ text: `Alice and Bob talked about their house renovations item ${i}.`, embedding: vec2(4, cos, 300 + i) }],
        });
      }
      // Rare-term gold page sits way below vector top-25 (cosine 0.20) with rare term "floodinsurance"
      // and NO chunk holds both "house" and "floodinsurance" strictly -> strict.length === 0.
      await seedPage('chat/rare-insurance', {
        type: 'conversation',
        title: 'Flood Policy Session',
        chunks: [{ text: 'Bob signed up for coastal floodinsurance coverage after the storm.', embedding: vec2(4, 0.20, 350) }],
      });

      const query = 'house floodinsurance';
      const queryEmbedFn = async () => basis(4);

      // 1) Reranker OFF -> #3617 invariant: relaxed rows NEVER vote in RRF, meta.relaxed_dropped > 0,
      //    and chat/rare-insurance stays out of the top-25 fused ranking.
      let metaOff: HybridSearchMeta | undefined;
      const offRes = await hybridSearch(engine, query, {
        limit: 10,
        expansion: false,
        queryEmbedFn,
        reranker: { enabled: false, topNIn: 25, topNOut: null },
        onMeta: (m) => { metaOff = m; },
      });
      expect(metaOff?.relaxed_dropped ?? 0).toBeGreaterThan(0);
      expect(offRes.every((r) => r.keyword_relaxed === undefined)).toBe(true);
      expect(offRes.some((r) => r.slug === 'chat/rare-insurance')).toBe(false);

      // 2) Reranker ON (topNIn = 25) -> rare-term candidate enters reserved tail slot of rerankInput
      //    without voting in RRF, so Voyage promotes it to #1 while RRF scores stay unaltered.
      let metaOn: HybridSearchMeta | undefined;
      let rerankInputCount = 0;
      const onRes = await hybridSearch(engine, query, {
        limit: 10,
        expansion: false,
        queryEmbedFn,
        onMeta: (m) => { metaOn = m; },
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rerankInputCount = input.documents.length;
            return input.documents
              .map((doc, index) => ({
                index,
                relevanceScore: doc.includes('floodinsurance') ? 0.97 : 0.3 - index * 0.005,
              }))
              .sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      });
      expect(metaOn?.relaxed_dropped ?? 0).toBeGreaterThan(0);
      expect(rerankInputCount).toBe(25);
      expect(onRes[0]?.slug).toBe('chat/rare-insurance');
      // Non-rare top vector distractor keeps the exact same RRF score as when reranker was off.
      const d0Off = offRes.find((r) => r.slug === 'chat/distractor-00')!;
      const d0On = onRes.find((r) => r.slug === 'chat/distractor-00')!;
      expect(d0On.score).toBeCloseTo(d0Off.score, 6);
    }, 60_000);

    test('1 <= strict.length < 5: scarce strict matches still admit rare-term candidate into reranker tail without voting in RRF', async () => {
      // 30 distractors with high vector cosine; 2 of them match both "author" and "novel" strictly (strict.length = 2 < 5).
      for (let i = 0; i < 30; i++) {
        const cos = 0.98 - i * 0.01;
        const text = i < 2
          ? `Alice recommended an author novel book club pick ${i}.`
          : `Alice talked about routine weekend plans ${i}.`;
        await seedPage(`chat/book-distractor-${String(i).padStart(2, '0')}`, {
          type: 'conversation',
          title: `Book Distractor ${i}`,
          chunks: [{ text, embedding: vec2(5, cos, 400 + i) }],
        });
      }
      // Gold page has rare term "hobbitshire" (only 1 page in corpus) and low vector cosine (outside top-25).
      await seedPage('chat/rare-author', {
        type: 'conversation',
        title: 'Fantasy Reading Session',
        chunks: [{ text: 'Bob reread the hobbitshire trilogy last winter.', embedding: vec2(5, 0.15, 450) }],
      });

      const out = await hybridSearch(engine, 'author novel hobbitshire', {
        limit: 10,
        expansion: false,
        queryEmbedFn: async () => basis(5),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> =>
            input.documents
              .map((doc, index) => ({
                index,
                relevanceScore: doc.includes('hobbitshire') ? 0.96 : 0.25 - index * 0.005,
              }))
              .sort((a, b) => b.relevanceScore - a.relevanceScore),
        },
      });

      expect(out[0]?.slug).toBe('chat/rare-author');
    }, 60_000);

    test('after a few strict hits the any-word read starts beside the vector read and is asked once; without a reranker it is not asked', async () => {
      for (let i = 0; i < 12; i++) await seedPage(`chat/kiln-${i}`, {
        type: 'conversation', title: `Kiln ${i}`,
        chunks: [{ text: i === 0 ? 'The glazed quillwort kiln stands by the gate.' : `Kiln firing notes ${i}.`, embedding: vec2(8, 0.9 - i * 0.01, 640 + i) }],
      });
      const ask = async (enabled: boolean) => {
        let anyWord = 0, begun = () => {};
        const started = new Promise<void>(resolve => { begun = resolve; });
        const watched = new Proxy(engine, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== 'function') return value;
            if (prop === 'searchKeyword') return (query: string, opts?: { orFill?: boolean }) => { if (opts?.orFill) { anyWord++; begun(); } return target.searchKeyword(query, opts); };
            if (prop === 'searchVector' && enabled) return async (...args: Parameters<typeof target.searchVector>) => { await started; return target.searchVector(...args); };
            return value.bind(target);
          },
        });
        const rows = await hybridSearch(watched, 'quillwort kiln', {
          limit: 5, expansion: false, queryEmbedFn: async () => basis(8),
          reranker: { enabled, topNIn: 25, topNOut: null, rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.01 })) },
        });
        return { anyWord, first: rows[0]?.slug };
      };
      expect(await ask(true)).toEqual({ anyWord: 1, first: 'chat/kiln-0' });
      expect(await ask(false)).toEqual({ anyWord: 0, first: 'chat/kiln-0' });
    }, 60_000);

    test('rare-term admission is capped at <= 6 candidates', async () => {
      // 30 vector distractors + 10 rare-term pages outside top-25.
      for (let i = 0; i < 30; i++) {
        const cos = 0.98 - i * 0.01;
        await seedPage(`chat/cap-vec-${String(i).padStart(2, '0')}`, {
          type: 'conversation',
          title: `Vec ${i}`,
          chunks: [{ text: `Ordinary vector topic entry ${i}`, embedding: vec2(6, cos, 500 + i) }],
        });
      }
      for (let i = 0; i < 10; i++) {
        await seedPage(`chat/cap-rare-${String(i).padStart(2, '0')}`, {
          type: 'conversation',
          title: `Rare ${i}`,
          chunks: [{ text: `Unique rarequokka marker entry ${i}`, embedding: vec2(6, 0.10, 560 + i) }],
        });
      }

      let rareInRerank = 0;
      await hybridSearch(engine, 'topic rarequokka', {
        limit: 10,
        expansion: false,
        queryEmbedFn: async () => basis(6),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rareInRerank = input.documents.filter((d) => d.includes('rarequokka')).length;
            return input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.01 }));
          },
        },
      });

      expect(rareInRerank).toBeGreaterThan(0);
      expect(rareInRerank).toBeLessThanOrEqual(6);
    }, 60_000);
  });

  describe('Visibility parity on sibling reads (remote=true / private / quarantine / archived / safe-chunks / source scope)', () => {
    test('excludePrivate + requireSafeChunks never leaks private, quarantined, archived-source, unsealed, or cross-source sibling chunks', async () => {
      // Create a second active source and a source that will be archived after seeding.
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('source-b', 'Source B', false) ON CONFLICT (id) DO NOTHING`);
      await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('source-archived', 'Archived', false) ON CONFLICT (id) DO NOTHING`);

      // 1) Visible multi-chunk conversation in default source.
      await seedPage('chat/shared-session', {
        type: 'conversation',
        title: 'Shared Session',
        sourceId: 'default',
        chunks: [
          { text: 'Visible chunk zero about hiking trails', embedding: vec2(7, 0.98, 600) },
          { text: 'Visible chunk one about alpine gear checklist', embedding: vec2(7, 0.91, 601) },
        ],
      });

      // 2) Same slug in source-b with secret sibling chunk.
      await seedPage('chat/shared-session', {
        type: 'conversation',
        title: 'Source B Session',
        sourceId: 'source-b',
        chunks: [
          { text: 'SOURCEB_SECRET_CHUNK_ZERO', embedding: vec2(7, 0.97, 602) },
          { text: 'SOURCEB_SECRET_CHUNK_ONE', embedding: vec2(7, 0.96, 603) },
        ],
      });

      // 3) Private conversation page in default source.
      await seedPage('chat/private-session', {
        type: 'conversation',
        title: 'Private Session',
        frontmatter: { visibility: 'private' },
        chunks: [
          { text: 'PRIVATE_SECRET_CHUNK_ZERO', embedding: vec2(7, 0.99, 604) },
          { text: 'PRIVATE_SECRET_CHUNK_ONE', embedding: vec2(7, 0.98, 605) },
        ],
      });

      // 4) Quarantined conversation page in default source.
      await seedPage('chat/quarantined-session', {
        type: 'conversation',
        title: 'Quarantined Session',
        frontmatter: { quarantine: true },
        chunks: [
          { text: 'QUARANTINE_SECRET_CHUNK_ZERO', embedding: vec2(7, 0.99, 606) },
          { text: 'QUARANTINE_SECRET_CHUNK_ONE', embedding: vec2(7, 0.98, 607) },
        ],
      });

      // 5) Archived-source conversation page (archived immediately after seeding).
      await seedPage('chat/archived-session', {
        type: 'conversation',
        title: 'Archived Session',
        sourceId: 'source-archived',
        chunks: [
          { text: 'ARCHIVED_SECRET_CHUNK_ZERO', embedding: vec2(7, 0.99, 608) },
          { text: 'ARCHIVED_SECRET_CHUNK_ONE', embedding: vec2(7, 0.98, 609) },
        ],
      });
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = 'source-archived'`);

      // 6) Unsealed (below safe-chunk fence) conversation page in default source.
      await seedPage('chat/unsealed-session', {
        type: 'conversation',
        title: 'Unsealed Session',
        chunks: [
          { text: 'UNSEALED_SECRET_CHUNK_ZERO', embedding: vec2(7, 0.99, 610) },
          { text: 'UNSEALED_SECRET_CHUNK_ONE', embedding: vec2(7, 0.98, 611) },
        ],
      });
      await engine.executeRaw(`UPDATE pages SET chunker_version = 1 WHERE slug = 'chat/unsealed-session'`);

      let rerankDocs: string[] = [];
      const out = await hybridSearch(engine, 'alpine gear checklist', {
        limit: 10,
        sourceId: 'default',
        excludePrivate: true,
        requireSafeChunks: true,
        expansion: false,
        queryEmbedFn: async () => basis(7),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rerankDocs = input.documents;
            return input.documents
              .map((doc, index) => ({
                index,
                relevanceScore: doc.includes('alpine gear checklist') ? 0.95 : 0.2,
              }))
              .sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      });

      const allText = [...rerankDocs, ...out.map((r) => r.chunk_text)].join('\n');
      expect(allText).not.toContain('SOURCEB_SECRET');
      expect(allText).not.toContain('PRIVATE_SECRET');
      expect(allText).not.toContain('QUARANTINE_SECRET');
      expect(allText).not.toContain('ARCHIVED_SECRET');
      expect(allText).not.toContain('UNSEALED_SECRET');

      // Legitimate visible sibling STILL promoted cleanly under remote=true!
      expect(out).toHaveLength(1);
      expect(out[0]!.slug).toBe('chat/shared-session');
      expect(out[0]!.chunk_index).toBe(1);
      expect(out[0]!.chunk_text).toContain('alpine gear checklist');
    }, 60_000);

    test('capability refusal on getChunkWindows fails closed without crashing search or leaking siblings', async () => {
      await seedPage('chat/rust-cap-session', {
        type: 'conversation',
        title: 'Rust Cap Session',
        chunks: [
          { text: 'Primary authorized chunk zero', embedding: vec2(8, 0.98, 620) },
          { text: 'Sibling chunk one', embedding: vec2(8, 0.90, 621) },
        ],
      });

      const wrapped = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'getChunkWindows') {
            return async () => {
              const err = Object.assign(new Error('getChunkWindows refuses excludePrivate'), { code: 'engine_capability_missing' });
              throw err;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      let rerankDocs: string[] = [];
      const out = await hybridSearch(wrapped, 'authorized topic', {
        limit: 10,
        excludePrivate: true,
        requireSafeChunks: true,
        expansion: false,
        queryEmbedFn: async () => basis(8),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rerankDocs = input.documents;
            return input.documents.map((_, index) => ({ index, relevanceScore: 0.9 - index * 0.1 }));
          },
        },
      });

      expect(rerankDocs).toHaveLength(1);
      expect(rerankDocs[0]).toContain('Primary authorized chunk zero');
      expect(out).toHaveLength(1);
      expect(out[0]!.chunk_index).toBe(0);
    }, 60_000);

    test('negative query operator (-term) filters excluded sibling chunks before rerank', async () => {
      await seedPage('chat/op-session', {
        type: 'conversation',
        title: 'Operator Session',
        chunks: [
          { text: 'Alice talked about alpine camping gear.', embedding: vec2(9, 0.98, 630) },
          { text: 'Alice mentioned embargoed details in this turn.', embedding: vec2(9, 0.92, 631) },
        ],
      });

      let rerankDocs: string[] = [];
      const out = await hybridSearch(engine, 'alpine camping -embargoed', {
        limit: 10,
        expansion: false,
        queryEmbedFn: async () => basis(9),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rerankDocs = input.documents;
            return input.documents.map((_, index) => ({ index, relevanceScore: 0.9 - index * 0.1 }));
          },
        },
      });

      expect(rerankDocs.some((d) => d.includes('embargoed'))).toBe(false);
      expect(out).toHaveLength(1);
      expect(out[0]!.chunk_index).toBe(0);
    }, 60_000);

    test('post-rerank 1-chunk/conversation collapse runs BEFORE enforceTokenBudget and preserves room for next session', async () => {
      // Each chunk is ~107 tokens (char/4 + title); tokenBudget=240 fits 2 chunks (~214 tok)
      // but cannot fit 3 chunks (~321 tok). If session-1 kept both its winning chunk (0.98)
      // and distracting chunk (0.95) into enforceTokenBudget, budget-s2 (0.80) would be dropped.
      const pad = 'word '.repeat(75);
      await seedPage('chat/budget-s1', {
        type: 'conversation',
        title: 'Budget Session 1',
        chunks: [
          { text: `Primary distracting turn ${pad}`, embedding: vec2(10, 0.98, 640) },
          { text: `Winning answer turn about astronomy ${pad}`, embedding: vec2(10, 0.90, 641) },
        ],
      });
      await seedPage('chat/budget-s2', {
        type: 'conversation',
        title: 'Budget Session 2',
        chunks: [
          { text: `Second session answer turn about telescopes ${pad}`, embedding: vec2(10, 0.85, 642) },
        ],
      });

      let rerankDocCount = 0;
      const out = await hybridSearch(engine, 'astronomy and telescopes', {
        limit: 10,
        tokenBudget: 240,
        expansion: false,
        queryEmbedFn: async () => basis(10),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rerankDocCount = input.documents.length;
            return input.documents
              .map((doc, index) => ({
                index,
                relevanceScore: doc.includes('Winning answer turn')
                  ? 0.98
                  : doc.includes('Primary distracting turn')
                    ? 0.95
                    : 0.80,
              }))
              .sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      });

      expect(rerankDocCount).toBe(3);
      // Because post-rerank dedup dropped 'Primary distracting turn' (0.95) BEFORE enforceTokenBudget,
      // BOTH chat/budget-s1 (chunk 1) AND chat/budget-s2 fit inside the 240-token budget!
      expect(out.map((r) => `${r.slug}#${r.chunk_index}`)).toEqual(['chat/budget-s1#1', 'chat/budget-s2#0']);
    }, 60_000);

    test('strict.length >= 5 suppresses B3 rare-term tail admission', async () => {
      // 30 vector pages; first 6 match "alpha beta" strictly (strict.length = 6 >= 5).
      for (let i = 0; i < 30; i++) {
        const cos = 0.98 - i * 0.01;
        const text = i < 6
          ? `alpha beta strict hit number ${i}`
          : `ordinary filler document ${i}`;
        await seedPage(`chat/strict6-${String(i).padStart(2, '0')}`, {
          type: 'conversation',
          title: `Strict ${i}`,
          chunks: [{ text, embedding: vec2(11, cos, 650 + i) }],
        });
      }
      // Low-cosine page holding only "alpha" (not "beta") sits past vector top-25.
      await seedPage('chat/strict6-relaxed-only', {
        type: 'conversation',
        title: 'Relaxed Only',
        chunks: [{ text: 'alpha unmatched rare companion', embedding: vec2(11, 0.10, 699) }],
      });

      let rerankDocs: string[] = [];
      await hybridSearch(engine, 'alpha beta', {
        limit: 10,
        expansion: false,
        queryEmbedFn: async () => basis(11),
        reranker: {
          enabled: true,
          topNIn: 25,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rerankDocs = input.documents;
            return input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.01 }));
          },
        },
      });

      expect(rerankDocs.some((d) => d.includes('alpha unmatched rare companion'))).toBe(false);
    }, 60_000);
  });

  describe('Pass 1 review hardening — egress, trust, pagination, diverse_pool_depth, topNOut, rare-tail stamps', () => {
    test('minTrust and suppressFlagged skip B2 conversation sibling expansion cleanly', async () => {
      await seedPage('chat/constrained-conv', {
        type: 'conversation',
        title: 'Constrained Conv',
        chunks: [
          { text: 'Primary constrained chunk', embedding: basis(12) },
          { text: 'Sibling constrained chunk', embedding: vec2(12, 0.96, 701) },
        ],
      });

      let windowsCalled = 0;
      const origGetChunkWindows = engine.getChunkWindows.bind(engine);
      engine.getChunkWindows = async (reqs, opts) => {
        windowsCalled++;
        return origGetChunkWindows(reqs, opts);
      };
      try {
        await hybridSearch(engine, 'constrained query', {
          limit: 5,
          minTrust: 'user_confirmed',
          expansion: false,
          queryEmbedFn: async () => basis(12),
          reranker: {
            enabled: true,
            topNIn: 10,
            topNOut: null,
            rerankerFn: async (input: RerankInput): Promise<RerankResult[]> =>
              input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.01 })),
          },
        });
        await hybridSearch(engine, 'constrained query', {
          limit: 5,
          suppressFlagged: true,
          expansion: false,
          queryEmbedFn: async () => basis(12),
          reranker: {
            enabled: true,
            topNIn: 10,
            topNOut: null,
            rerankerFn: async (input: RerankInput): Promise<RerankResult[]> =>
              input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.01 })),
          },
        });
      } finally {
        engine.getChunkWindows = origGetChunkWindows;
      }

      expect(windowsCalled).toBe(0);
    }, 60_000);

    test('diverse_pool_depth > 0 preserves one row per session by skipping B2 sibling admission', async () => {
      await seedPage('chat/dpd-session', {
        type: 'conversation',
        title: 'DPD Session',
        chunks: [
          { text: 'Primary DPD session turn', embedding: basis(13) },
          { text: 'Sibling DPD session turn', embedding: vec2(13, 0.97, 702) },
        ],
      });
      await engine.setConfig('search.diverse_pool_depth', '10');
      let rerankDocs: string[] = [];
      try {
        await hybridSearch(engine, 'dpd session question', {
          limit: 5,
          expansion: false,
          queryEmbedFn: async () => basis(13),
          reranker: {
            enabled: true,
            topNIn: 10,
            topNOut: null,
            rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
              rerankDocs = input.documents;
              return input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.01 }));
            },
          },
        });
      } finally {
        await engine.setConfig('search.diverse_pool_depth', '0');
      }
      expect(rerankDocs.some((d) => d.includes('Primary DPD session turn'))).toBe(true);
      expect(rerankDocs.some((d) => d.includes('Sibling DPD session turn'))).toBe(false);
    }, 60_000);

    test('topNOut slices AFTER dedupConversationChunks so 2 winning chunks of one conversation never underfill', async () => {
      await seedPage('chat/topnout-multi', {
        type: 'conversation',
        title: 'Multi Conv',
        chunks: [
          { text: 'TopNOut primary chunk', embedding: basis(14) },
          { text: 'TopNOut sibling chunk', embedding: vec2(14, 0.97, 703) },
        ],
      });
      await seedPage('chat/topnout-p2', {
        type: 'conversation',
        title: 'Second Conv',
        chunks: [{ text: 'Second conversation chunk', embedding: vec2(14, 0.90, 704) }],
      });
      await seedPage('chat/topnout-p3', {
        type: 'conversation',
        title: 'Third Conv',
        chunks: [{ text: 'Third conversation chunk', embedding: vec2(14, 0.85, 705) }],
      });

      const out = await hybridSearch(engine, 'topnout test', {
        limit: 5,
        expansion: false,
        queryEmbedFn: async () => basis(14),
        reranker: {
          enabled: true,
          topNIn: 10,
          topNOut: 3,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> =>
            input.documents
              .map((doc, index) => ({
                index,
                relevanceScore: doc.includes('TopNOut sibling chunk')
                  ? 0.99
                  : doc.includes('TopNOut primary chunk')
                    ? 0.96
                    : doc.includes('Second conversation chunk')
                      ? 0.85
                      : doc.includes('Third conversation chunk')
                        ? 0.75
                        : 0.1,
              }))
              .sort((a, b) => b.relevanceScore - a.relevanceScore),
        },
      });

      expect(out.map((r) => `${r.slug}#${r.chunk_index}`)).toEqual([
        'chat/topnout-multi#1',
        'chat/topnout-p2#0',
        'chat/topnout-p3#0',
      ]);
    }, 60_000);

    test('pagination across offset > 0 keeps B3 rare-lex admissions consistent without skipping displaced rows', async () => {
      for (let i = 0; i < 6; i++) {
        await seedPage(`chat/page-ord-${i}`, {
          type: 'conversation',
          title: `Ord ${i}`,
          chunks: [{ text: `ordinary pagination filler ${i}`, embedding: vec2(15, 0.98 - i * 0.03, 720 + i) }],
        });
      }
      await seedPage('chat/page-rare-hit', {
        type: 'conversation',
        title: 'Rare Page Hit',
        chunks: [{ text: 'quixoticrareterm pagination needle', embedding: vec2(15, 0.05, 730) }],
      });

      const mkReranker = () => ({
        enabled: true,
        topNIn: 6,
        topNOut: null as null,
        rerankerFn: async (input: RerankInput): Promise<RerankResult[]> =>
          input.documents
            .map((doc, index) => ({
              index,
              relevanceScore: doc.includes('quixoticrareterm') ? 0.99 : 0.90 - index * 0.02,
            }))
            .sort((a, b) => b.relevanceScore - a.relevanceScore),
      });

      const page1 = await hybridSearch(engine, 'quixoticrareterm missingsecondword', {
        limit: 2,
        offset: 0,
        expansion: false,
        queryEmbedFn: async () => basis(15),
        reranker: mkReranker(),
      });
      const page2 = await hybridSearch(engine, 'quixoticrareterm missingsecondword', {
        limit: 2,
        offset: 2,
        expansion: false,
        queryEmbedFn: async () => basis(15),
        reranker: mkReranker(),
      });
      const combined = await hybridSearch(engine, 'quixoticrareterm missingsecondword', {
        limit: 4,
        offset: 0,
        expansion: false,
        queryEmbedFn: async () => basis(15),
        reranker: mkReranker(),
      });

      expect(page1[0]?.slug).toBe('chat/page-rare-hit');
      expect([...page1, ...page2].map((r) => r.slug)).toEqual(combined.map((r) => r.slug));
    }, 60_000);

    test('rare-tail admitted rows receive supersession and unverified extraction stamps', async () => {
      for (let i = 0; i < 6; i++) {
        await seedPage(`chat/stamp-bg-${i}`, {
          type: 'conversation',
          title: `BG ${i}`,
          chunks: [{ text: `unrelated background chatter ${i}`, embedding: vec2(16, 0.98 - i * 0.02, 740 + i) }],
        });
      }
      await seedPage('notes/canon-policy', {
        type: 'note',
        title: 'Canon Policy',
        chunks: [{ text: 'Current official rulebook', embedding: vec2(16, 0.04, 750) }],
      });
      await seedPage('notes/stale-policy', {
        type: 'note',
        title: 'Stale Policy',
        chunks: [{ text: 'zephyrsupersededtoken outdated policy text', embedding: vec2(16, 0.03, 751) }],
      });
      await engine.addLink('notes/canon-policy', 'notes/stale-policy', 'supersedes policy', 'supersedes');
      await seedPage('entities/unverified-rare', {
        type: 'note',
        title: 'Unverified Rare',
        frontmatter: { provenance: 'auto-extracted', status: 'unverified' },
        chunks: [{ text: 'zephyrsupersededtoken auto-extracted rumor', embedding: vec2(16, 0.02, 752) }],
      });

      const out = await hybridSearch(engine, 'zephyrsupersededtoken absentsecondtoken', {
        limit: 10,
        expansion: false,
        queryEmbedFn: async () => basis(16),
        reranker: {
          enabled: true,
          topNIn: 6,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> =>
            input.documents
              .map((doc, index) => ({
                index,
                relevanceScore: doc.includes('zephyrsupersededtoken') ? 0.99 : 0.40 - index * 0.02,
              }))
              .sort((a, b) => b.relevanceScore - a.relevanceScore),
        },
      });

      const staleRow = out.find((r) => r.slug === 'notes/stale-policy');
      const unverifiedRow = out.find((r) => r.slug === 'entities/unverified-rare');
      expect(staleRow?.superseded).toBe(true);
      expect(staleRow?.superseded_by).toBe('notes/canon-policy');
      expect(unverifiedRow?.unverified).toBe(true);
    }, 60_000);

    test('Jev egress deny check blocks denied tail source promoted into rerankInput before calling provider', async () => {
      await engine.executeRaw(
        `INSERT INTO sources (id, name, archived) VALUES ('denied-egress-src', 'Denied Egress', false) ON CONFLICT (id) DO NOTHING`,
      );
      await engine.setConfig('decide.egress.deny_sources', '["denied-egress-src"]');
      await engine.setConfig('search.subquery_fusion', 'max_rrf');
      for (let i = 0; i < 6; i++) {
        await seedPage(`chat/egress-ok-${i}`, {
          type: 'conversation',
          title: `OK ${i}`,
          chunks: [
            { text: `allowed source chatter ${i}`, embedding: vec2(17, 0.98 - i * 0.02, 760 + i) },
            ...(i === 0 ? [{ text: 'allowed source sibling turn', embedding: vec2(17, 0.95, 769) }] : []),
          ],
        });
      }
      await seedPage('chat/egress-denied-tail', {
        type: 'conversation',
        sourceId: 'denied-egress-src',
        title: 'Denied Tail',
        chunks: [{ text: 'subqueryneedle denied private chunk text', embedding: vec2(17, 0.05, 770) }],
      });

      let rerankDocs: string[] = [];
      let capturedDegraded: HybridSearchMeta['degraded'];
      try {
        await hybridSearch(engine, 'subqueryneedle allowed', {
          limit: 6,
          expansion: true,
          expandFn: async () => ['subqueryneedle'],
          queryEmbedFn: async () => basis(17),
          onMeta: (m) => { capturedDegraded = m.degraded; },
          reranker: {
            enabled: true,
            model: 'typesafe:jev-1.13.0',
            topNIn: 4,
            topNOut: null,
            rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
              rerankDocs = input.documents;
              return input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.01 }));
            },
          },
        });
      } finally {
        await engine.setConfig('decide.egress.deny_sources', '[]');
        await engine.setConfig('search.subquery_fusion', 'off');
      }

      expect(rerankDocs.some((d) => d.includes('denied private chunk text'))).toBe(false);
      expect(capturedDegraded?.some((d) => d.stage === 'reranker_skipped' && d.reason === 'egress_denied')).toBe(true);
    }, 60_000);
  });

  describe('Step 11 outside-voice fixes — keyword_fill strip, persisted top_n_in, generated provenance, conversation head cap', () => {
    test('public search and query operations preserve B3 orFill rare hit at rank 1 without keyword_fill stripping', async () => {
      // 1 strict hit matching all 3 query words (so 1 <= strict < 5 triggers orFill).
      await seedPage('chat/fill-strict-1', {
        type: 'conversation',
        title: 'Strict 1',
        chunks: [{ text: 'cobalt lantern quasarword brief note', embedding: vec2(18, 0.96, 800) }],
      });
      // Background vector pages push the rare page outside vector top-N.
      for (let i = 0; i < 6; i++) {
        await seedPage(`chat/fill-bg-${i}`, {
          type: 'conversation',
          title: `Fill BG ${i}`,
          chunks: [{ text: `background topic chatter ${i}`, embedding: vec2(18, 0.94 - i * 0.02, 801 + i) }],
        });
      }
      // Rare page holds only 'quasarword' (not 'cobalt' or 'lantern'), low vector cosine -> admitted only via orFill.
      await seedPage('chat/fill-rare-winner', {
        type: 'conversation',
        title: 'Rare Winner',
        chunks: [{ text: 'quasarword definitive answer details', embedding: vec2(18, 0.05, 820) }],
      });
      await engine.setConfig('search.reranker.enabled', 'true');
      await engine.setConfig('search.reranker.top_n_in', '6');
      __setEmbedTransportForTests(async ({ values }) => ({
        values,
        embeddings: values.map(() => Array.from(basis(18))),
        usage: { tokens: values.length },
        warnings: [],
      }));
      __setRerankTransportForTests(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { documents: string[] };
        const results = body.documents
          .map((doc, index) => ({
            index,
            relevance_score: doc.includes('quasarword definitive answer details') ? 0.99 : 0.40 - index * 0.02,
          }))
          .sort((a, b) => b.relevance_score - a.relevance_score);
        return new Response(JSON.stringify({ results }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      const ctx = {
        engine,
        remote: false,
        config: { engine: 'pglite' },
        dryRun: false,
        logger: { info() {}, warn() {}, error() {} },
      } as unknown as OperationContext;

      const searchOut = await operationsByName.search!.handler(ctx, {
        query: 'cobalt lantern quasarword',
        limit: 5,
        expand: false,
      }) as Array<{ slug: string; keyword_fill?: boolean }>;
      const queryOut = await operationsByName.query!.handler(ctx, {
        query: 'cobalt lantern quasarword',
        limit: 5,
        expand: false,
      }) as Array<{ slug: string; keyword_fill?: boolean }>;

      expect(searchOut[0]?.slug).toBe('chat/fill-rare-winner');
      expect(searchOut[0]?.keyword_fill).toBeUndefined();
      expect(queryOut[0]?.slug).toBe('chat/fill-rare-winner');
      expect(queryOut[0]?.keyword_fill).toBeUndefined();
    }, 60_000);

    test('persisted search.reranker.top_n_in config override is never overridden by large caller limit', async () => {
      for (let i = 0; i < 15; i++) {
        await seedPage(`chat/cap-cfg-${String(i).padStart(2, '0')}`, {
          type: 'conversation',
          title: `Cap Cfg ${i}`,
          chunks: [{ text: `persisted cap test document ${i}`, embedding: vec2(19, 0.98 - i * 0.01, 830 + i) }],
        });
      }
      await engine.setConfig('search.reranker.enabled', 'true');
      await engine.setConfig('search.reranker.top_n_in', '5');
      let seenDocs = 0;
      __setRerankTransportForTests(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { documents: string[] };
        seenDocs = body.documents.length;
        const results = body.documents.map((_, index) => ({ index, relevance_score: 1 - index * 0.01 }));
        return new Response(JSON.stringify({ results }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      await hybridSearch(engine, 'persisted cap test', {
        limit: 40,
        expansion: false,
        queryEmbedFn: async () => basis(19),
      });

      expect(seenDocs).toBe(5);
    }, 60_000);

    test('rare-tail admitted generated page receives provenance=generated stamp', async () => {
      for (let i = 0; i < 6; i++) {
        await seedPage(`chat/gen-bg-${i}`, {
          type: 'conversation',
          title: `Gen BG ${i}`,
          chunks: [{ text: `unrelated generated test background ${i}`, embedding: vec2(20, 0.98 - i * 0.02, 860 + i) }],
        });
      }
      await seedPage('notes/dream-generated-rare', {
        type: 'note',
        title: 'Dream Generated',
        frontmatter: { dream_generated: true },
        chunks: [{ text: 'solsticedreamtoken synthesized summary', embedding: vec2(20, 0.03, 870) }],
      });

      const out = await hybridSearch(engine, 'solsticedreamtoken unfoundcompanion', {
        limit: 10,
        expansion: false,
        queryEmbedFn: async () => basis(20),
        reranker: {
          enabled: true,
          topNIn: 6,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> =>
            input.documents
              .map((doc, index) => ({
                index,
                relevanceScore: doc.includes('solsticedreamtoken') ? 0.99 : 0.40 - index * 0.02,
              }))
              .sort((a, b) => b.relevanceScore - a.relevanceScore),
        },
      });

      const genRow = out.find((r) => r.slug === 'notes/dream-generated-rare');
      expect(genRow?.provenance).toBe('generated');
    }, 60_000);

    test('pre-existing >2 chunks of one conversation page are capped to 2ch/page in rerank head with backfill', async () => {
      await seedPage('chat/over-chunked-conv', {
        type: 'conversation',
        title: 'Over Chunked',
        chunks: [
          { text: 'Over chunk 0', embedding: vec2(21, 0.99, 880) },
          { text: 'Over chunk 1', embedding: vec2(21, 0.98, 881) },
          { text: 'Over chunk 2', embedding: vec2(21, 0.97, 882) },
          { text: 'Over chunk 3', embedding: vec2(21, 0.96, 883) },
        ],
      });
      await seedPage('notes/backfill-a', {
        type: 'note',
        title: 'Backfill A',
        chunks: [{ text: 'Backfill note alpha', embedding: vec2(21, 0.90, 884) }],
      });
      await seedPage('notes/backfill-b', {
        type: 'note',
        title: 'Backfill B',
        chunks: [{ text: 'Backfill note beta', embedding: vec2(21, 0.85, 885) }],
      });

      let rerankDocs: string[] = [];
      await hybridSearch(engine, 'over chunked backfill', {
        limit: 4,
        expansion: false,
        dedupOpts: { maxPerPage: 4 },
        queryEmbedFn: async () => basis(21),
        reranker: {
          enabled: true,
          topNIn: 4,
          topNOut: null,
          rerankerFn: async (input: RerankInput): Promise<RerankResult[]> => {
            rerankDocs = input.documents;
            return input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.01 }));
          },
        },
      });

      const overConvDocs = rerankDocs.filter((d) => d.includes('Over chunk'));
      expect(overConvDocs.length).toBe(2);
      expect(rerankDocs.some((d) => d.includes('Backfill note alpha'))).toBe(true);
      expect(rerankDocs.some((d) => d.includes('Backfill note beta'))).toBe(true);
    }, 60_000);

    test('keyless reranker skips B2/B3 pre-rerank DB round-trips while preserving reranker_skipped:no_key', async () => {
      await seedPage('chat/keyless-conv', {
        type: 'conversation',
        title: 'Keyless Conv',
        chunks: [
          { text: 'widget pricing primary turn', embedding: basis(22) },
          { text: 'widget pricing sibling turn', embedding: vec2(22, 0.96, 890) },
        ],
      });
      // Embeddings configured (OpenAI), NO VOYAGE_API_KEY -> balanced mode reranker skips with no_key.
      configureGateway({
        embedding_model: 'openai:text-embedding-3-large',
        embedding_dimensions: DIM,
        env: { OPENAI_API_KEY: 'sk-test-keyless-rerank' },
      });

      let keywordCalls = 0;
      let windowCalls = 0;
      const origKw = engine.searchKeyword.bind(engine);
      const origWin = engine.getChunkWindows.bind(engine);
      engine.searchKeyword = (async (...args: Parameters<typeof origKw>) => {
        keywordCalls++;
        return origKw(...args);
      }) as typeof engine.searchKeyword;
      engine.getChunkWindows = (async (...args: Parameters<typeof origWin>) => {
        windowCalls++;
        return origWin(...args);
      }) as typeof engine.getChunkWindows;
      let capturedDegraded: HybridSearchMeta['degraded'];
      try {
        await hybridSearch(engine, 'widget pricing', {
          limit: 10,
          expansion: false,
          queryEmbedFn: async () => basis(22),
          onMeta: (m) => { capturedDegraded = m.degraded; },
        });
      } finally {
        engine.searchKeyword = origKw;
        engine.getChunkWindows = origWin;
      }

      expect(keywordCalls).toBe(1);
      expect(windowCalls).toBe(0);
      expect(capturedDegraded?.some((d) => d.stage === 'reranker_skipped' && d.reason === 'no_key')).toBe(true);
    }, 60_000);
  });
});

describe('GST-6233 Step A — pure helper invariants (B1, B2, B3, cache key)', () => {
  test('resolveEffectiveRerankerOpts tracks req.limit up to 50 when topNIn is unset and honors explicit overrides', () => {
    const balanced = resolveSearchMode({ mode: 'balanced' });
    expect(resolveEffectiveRerankerOpts({ opts: undefined, resolvedMode: balanced, limit: 40 }).topNIn).toBe(40);
    expect(resolveEffectiveRerankerOpts({ opts: undefined, resolvedMode: balanced, limit: 80 }).topNIn).toBe(50);
    expect(resolveEffectiveRerankerOpts({ opts: undefined, resolvedMode: balanced, limit: 10 }).topNIn).toBe(25);
    expect(
      resolveEffectiveRerankerOpts({
        opts: { reranker: { enabled: true, topNIn: 15, topNOut: null } },
        resolvedMode: balanced,
        limit: 40,
      }).topNIn,
    ).toBe(15);
    const diverse = resolveSearchMode({ mode: 'balanced', overrides: { diverse_pool_depth: 60 } });
    expect(resolveEffectiveRerankerOpts({ opts: undefined, resolvedMode: diverse, limit: 40 }).topNIn).toBe(60);
  });

  test('knobsHash distinguishes limit: 10 vs limit: 40 so cached results never cross-serve across topNIn expansion', () => {
    const h10 = knobsHash(resolveSearchMode({ mode: 'balanced', perCall: { searchLimit: 10 } }));
    const h40 = knobsHash(resolveSearchMode({ mode: 'balanced', perCall: { searchLimit: 40 } }));
    expect(h10).not.toBe(h40);
  });

  test('dedupConversationChunks collapses duplicate conversation chunks by composite (source_id, slug) and leaves notes untouched', () => {
    const row = (slug: string, type: 'conversation' | 'note', chunk_index: number, source_id = 'default'): SearchResult => ({
      slug,
      page_id: 1,
      title: slug,
      type,
      source_id,
      chunk_id: chunk_index + 1,
      chunk_index,
      chunk_text: `${slug}#${chunk_index}`,
      chunk_source: 'compiled_truth',
      score: 1,
      stale: false,
    });
    const out = dedupConversationChunks([
      row('chat/s1', 'conversation', 1, 'default'),
      row('notes/n1', 'note', 0, 'default'),
      row('chat/s1', 'conversation', 0, 'default'),
      row('chat/s1', 'conversation', 0, 'source-b'),
      row('notes/n1', 'note', 1, 'default'),
    ]);
    expect(out.map((r) => `${r.source_id}:${r.slug}#${r.chunk_index}`)).toEqual([
      'default:chat/s1#1',
      'default:notes/n1#0',
      'source-b:chat/s1#0',
      'default:notes/n1#1',
    ]);
  });

  test('selectRareLexRerankCandidates skips existing keys, ignores non-relaxed rows, deduplicates across sources, and caps at 6', () => {
    const candidates = Array.from({ length: 10 }, (_, i) => ({
      slug: `chat/r-${i}`,
      source_id: 'default',
      keyword_relaxed: i !== 1,
    }));
    candidates.push({ slug: 'chat/r-0', source_id: 'default', keyword_relaxed: true });
    const picked = selectRareLexRerankCandidates({
      relaxedCandidates: candidates,
      existingPageKeys: new Set(['default:chat/r-0']),
    });
    expect(picked.map((r) => r.slug)).toEqual([
      'chat/r-2',
      'chat/r-3',
      'chat/r-4',
      'chat/r-5',
      'chat/r-6',
      'chat/r-7',
    ]);
  });

  test('resolveEffectiveRerankerOpts preserves persisted modeInput.overrides.reranker_top_n_in cap', () => {
    const capped = resolveSearchMode({ mode: 'balanced', overrides: { reranker_top_n_in: 5 } });
    expect(
      resolveEffectiveRerankerOpts({
        opts: undefined,
        resolvedMode: capped,
        modeInput: { overrides: { reranker_top_n_in: 5 } },
        limit: 40,
      }).topNIn,
    ).toBe(5);
  });

  test('assembleRerankPool preserves unrelated chunk_id=0 tail rows and enforces session cap across head+tail', () => {
    const mk = (slug: string, chunk_id: number, type: 'conversation' | 'note' = 'note', relaxed = false): SearchResult => ({
      slug,
      page_id: 1,
      title: slug,
      type,
      source_id: 'default',
      chunk_id,
      chunk_index: 0,
      chunk_text: slug,
      chunk_source: 'compiled_truth',
      score: 1,
      stale: false,
      ...(relaxed ? { keyword_relaxed: true as const } : {}),
    });
    // chunk_id=0 in both head and tail on different pages: tail row MUST survive.
    const dedupedZero = [mk('notes/title-head', 0), mk('notes/body-1', 10), mk('notes/title-tail', 0)];
    const resZero = assembleRerankPool(dedupedZero, 2, [], [mk('notes/rare-1', 99, 'note', true)], () => true, false);
    expect(resZero.pool.map((r) => r.slug)).toContain('notes/title-tail');

    // capSessions=true: rare admission from session 'chat/s1' drops any tail row also in session 'chat/s1'.
    const dedupedSess = [
      mk('chat/s0/p1', 1, 'conversation'),
      mk('chat/s2/p1', 2, 'conversation'),
      mk('chat/s3/p1', 3, 'conversation'),
      mk('chat/s4/p1', 4, 'conversation'),
      mk('chat/s1/tail', 5, 'conversation'),
    ];
    const resSess = assembleRerankPool(dedupedSess, 4, [], [mk('chat/s1/rare', 6, 'conversation', true)], () => true, true);
    expect(resSess.pool.filter((r) => r.slug.startsWith('chat/s1/')).map((r) => r.slug)).toEqual(['chat/s1/rare']);
  });

  test('capConversationHead caps pre-existing >2 chunks per conversation and backfills freed slots', () => {
    const mk = (slug: string, chunk_id: number, type: 'conversation' | 'note'): SearchResult => ({
      slug,
      page_id: 1,
      title: slug,
      type,
      source_id: 'default',
      chunk_id,
      chunk_index: chunk_id,
      chunk_text: `${slug}#${chunk_id}`,
      chunk_source: 'compiled_truth',
      score: 1,
      stale: false,
    });
    const rows = [
      mk('chat/c1', 1, 'conversation'),
      mk('chat/c1', 2, 'conversation'),
      mk('chat/c1', 3, 'conversation'),
      mk('chat/c1', 4, 'conversation'),
      mk('notes/n1', 5, 'note'),
      mk('notes/n2', 6, 'note'),
    ];
    const capped = capConversationHead(rows, 4);
    expect(capped.slice(0, 4).map((r) => `${r.slug}#${r.chunk_id}`)).toEqual([
      'chat/c1#1',
      'chat/c1#2',
      'notes/n1#5',
      'notes/n2#6',
    ]);
    expect(capped.slice(4).map((r) => `${r.slug}#${r.chunk_id}`)).toEqual(['chat/c1#3', 'chat/c1#4']);
  });
});
