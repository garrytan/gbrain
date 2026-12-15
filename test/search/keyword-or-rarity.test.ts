/**
 * Rare words in the keyword arm's OR fallback (search/keyword-or-rarity.ts),
 * on PGLite here and on PostgreSQL through
 * test/e2e/keyword-or-rarity-postgres.test.ts. When no chunk holds every
 * query word, ts_rank ranked every chunk naming the common word several times
 * above the one page holding the rare word.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { ENGLISH_FTS_STOPWORDS, RARITY_MAX_KEYWORD_TERMS, RARITY_MAX_TERMS, rankOrFallbackByRarity, rareTermPagesSql, rareTermsToRead, selectRarityCandidateTerms } from '../../src/core/search/keyword-or-rarity.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const REMOTE = { requireSafeChunks: true, excludePrivate: true };

for (const kind of testBackends()) {
  describe(`keyword OR fallback rarity (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
    }, 120_000);

    afterAll(async () => {
      await close?.();
      resetGateway();
    });

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM pages');
    });

    async function page(slug: string, title: string, body: string) {
      await engine.putPage(slug, { type: 'note', title, compiled_truth: body });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth' }]);
    }

    async function seed() {
      for (let i = 1; i <= 40; i++) await page(`notes/acme-sync-${i}`, `Acme weekly sync ${i}`, `Acme sync ${i}: the Acme team reviewed the Acme roadmap.`);
      await page('notes/quokka', 'Quokka', 'Field notes about the quokka.');
    }

    test('the page holding the rare word ranks first in the keyword arm and end to end', async () => {
      await seed();
      for (const opts of [{}, REMOTE]) {
        const rows = await engine.searchKeyword('Acme Quokka', { ...opts, limit: 10, orFallback: true });
        expect(rows[0]?.slug).toBe('notes/quokka');
        expect(rows.every((r) => r.keyword_relaxed === true)).toBe(true);
        expect(rows.length).toBe(10);
        const results = await hybridSearch(engine, 'Acme Quokka', { ...opts, limit: 5, expansion: false });
        expect(results[0]?.slug).toBe('notes/quokka');
      }
    }, 120_000);

    test('a question of more than four words ranks the page holding its rare word first (#7491)', async () => {
      await seed();
      const q = 'What did the Acme team say about the quokka?';
      for (const opts of [{}, REMOTE]) {
        const rows = await engine.searchKeyword(q, { ...opts, limit: 10, orFallback: true });
        expect(rows[0]?.slug).toBe('notes/quokka');
        expect(rows.every((r) => r.keyword_relaxed === true)).toBe(true);
      }
    }, 120_000);

    test('a rare page past the retry limit comes back', async () => {
      await seed();
      const rows = await engine.searchKeyword('Acme Quokka', { limit: 3, orFallback: true });
      expect(rows.map((r) => r.slug)).toContain('notes/quokka');
      expect(rows.length).toBe(3);
    }, 120_000);

    test('with no rare word the retry keeps its order', async () => {
      await seed();
      const strictOr = await engine.searchKeyword('acme OR roadmap', { limit: 10 });
      const relaxed = await engine.searchKeyword('acme roadmap zebra', { limit: 10, orFallback: true });
      expect(relaxed.map((r) => r.slug)).toEqual(strictOr.map((r) => r.slug));
    }, 120_000);

    test('a paged retry (offset) keeps its order', async () => {
      await seed();
      const rows = await engine.searchKeyword('Acme Quokka', { limit: 5, offset: 5, orFallback: true });
      expect(rows.map((r) => r.slug)).not.toContain('notes/quokka');
    }, 120_000);

    test('GST-6937 A1: 19-24 raw-token query with stopwords still invokes rarity ranking and stamps keyword_rarity_ranked', async () => {
      await seed();
      // 21 distinct raw tokens (> RARITY_MAX_KEYWORD_TERMS=12), of which 11 are English stopwords and 10 are content words.
      const q = 'What did the Acme team in their weekly sync say about our roadmap and whether this plan for a project covers your quokka?';
      for (const analyze of kind === 'postgres' ? [false, true] : [false]) {
        if (analyze) await engine.executeRaw('ANALYZE content_chunks');
        for (const opts of [{}, REMOTE]) {
          const rows = await engine.searchKeyword(q, { ...opts, limit: 10, orFallback: true });
          expect(rows[0]?.slug).toBe('notes/quokka');
          expect(rows[0]?.keyword_relaxed).toBe(true);
          expect((rows[0] as { keyword_rarity_ranked?: boolean }).keyword_rarity_ranked).toBe(true);
        }
      }
    }, 120_000);

    test('GST-6937 A1: >12 surviving non-stopword tokens prioritize identifier-derived and longest terms', async () => {
      await seed();
      await page('notes/err-4029', 'Incident ERR-4029', 'Runbook for ERR-4029 circuit breaker outage.');
      // 24 distinct raw tokens with >12 non-stopword terms and a short identifier ERR-4029 at the end.
      // recallProbes: false isolates the OR-fallback rarity path (without selective probe catching ERR-4029 first).
      const q = 'During the weekly Acme sync team members reviewed roadmap milestones, budget, hiring, goals, decks, notes, tasks, logs, metrics, alerts, and ERR-4029';
      const rows = await engine.searchKeyword(q, { limit: 10, orFallback: true, recallProbes: false });
      expect(rows[0]?.slug).toBe('notes/err-4029');
      expect(rows[0]?.keyword_relaxed).toBe(true);
      expect(rows[0]?.keyword_rarity_ranked).toBe(true);
    }, 120_000);

    test('GST-6937 A1: ENGLISH_FTS_STOPWORDS matches SQL websearch_to_tsquery(english) stopword set exactly', async () => {
      const words = [...ENGLISH_FTS_STOPWORDS];
      const rows = await engine.executeRaw<{ term: string; n: number }>(
        "SELECT u.term, numnode(websearch_to_tsquery('english', u.term))::int AS n FROM unnest($1::text[]) AS u(term)",
        [words],
      );
      expect(rows.length).toBe(127);
      expect(rows.every((r) => Number(r.n) === 0)).toBe(true);
    }, 120_000);

    test('GST-6937 A1: rareTermPagesSql filters language-native Spanish stopwords before capping at RARITY_MAX_KEYWORD_TERMS', async () => {
      for (let i = 1; i <= 5; i++) await page(`notes/es-common-${i}`, `Nota ${i}`, `informe semanal equipo proyecto presupuesto estrategia ${i}`);
      await page('notes/es-quokka', 'Quokka', 'observaciones de campo sobre quokka');
      // 12 Spanish stopwords ahead of 12 informative tokens including rare 'quokka' at index 23.
      const terms = [
        'el', 'la', 'los', 'las', 'de', 'del', 'para', 'sobre', 'con', 'una', 'por', 'que',
        'informe', 'semanal', 'equipo', 'proyecto', 'presupuesto', 'estrategia',
        'reunion', 'metas', 'datos', 'planes', 'notas', 'quokka',
      ];
      const rows = await engine.executeRaw<{ term: string; chunks: number | string; page_ids: unknown[] }>(
        rareTermPagesSql('spanish'),
        [terms, 400],
      );
      expect(rows.length).toBeLessThanOrEqual(RARITY_MAX_KEYWORD_TERMS);
      expect(rows.map((r) => r.term)).toContain('quokka');
      expect(rows.map((r) => r.term)).not.toContain('el');
      expect(rows.map((r) => r.term)).not.toContain('para');
    }, 120_000);
  });
}

describe('GST-6937 A1 pure unit contracts (keyword-or-rarity)', () => {
  test('rareTermsToRead filters common terms before checking RARITY_MAX_KEYWORD_TERMS', () => {
    const common = new Set(['acme', 'team', 'weekly', 'sync', 'roadmap', 'review', 'notes', 'status']);
    // 16 distinct raw tokens: 8 common + 8 informative -> must NOT return null.
    const q = 'acme team weekly sync roadmap review notes status alpha beta gamma delta epsilon zeta eta quokka';
    const picked = rareTermsToRead(q, 0, common);
    expect(picked).not.toBeNull();
    expect(picked).toContain('quokka');
    expect(picked!.length).toBeLessThanOrEqual(RARITY_MAX_KEYWORD_TERMS);
    for (const c of common) expect(picked).not.toContain(c);
  });

  test('rankOrFallbackByRarity stamps keyword_rarity_ranked even when rare row is already at index 0', async () => {
    const rows = [
      { page_id: 1, chunk_id: 10, slug: 'notes/quokka' },
      { page_id: 2, chunk_id: 20, slug: 'notes/common' },
    ];
    const out = await rankOrFallbackByRarity({
      query: 'acme quokka',
      rows,
      limit: 5,
      offset: 0,
      readTermPages: async () => [{ term: 'quokka', chunks: 1, page_ids: [1] }],
      runRare: async () => [],
    });
    expect(out[0]?.slug).toBe('notes/quokka');
    expect((out[0] as { keyword_rarity_ranked?: boolean }).keyword_rarity_ranked).toBe(true);
    expect((out[1] as { keyword_rarity_ranked?: boolean }).keyword_rarity_ranked).toBeUndefined();
  });

  test('selectRarityCandidateTerms prioritizes untracked then lowest share on Postgres shares', () => {
    const tokens = Array.from({ length: 16 }, (_, i) => `tok${i}`);
    const shares = [
      { token: 'the', lexemes: 0, share: null, rows: 100_000, analyzed: true },
      ...tokens.map((token, i) => ({
        token,
        lexemes: 1,
        share: i >= 14 ? null : (16 - i) * 0.0001,
        rows: 100_000,
        analyzed: true,
      })),
    ];
    const picked = selectRarityCandidateTerms(`the ${tokens.join(' ')}`, {
      common: new Set(['tok0']),
      shares,
      maxTerms: RARITY_MAX_KEYWORD_TERMS,
    });
    expect(picked).not.toBeNull();
    expect(picked!.length).toBe(RARITY_MAX_KEYWORD_TERMS);
    // Untracked tokens lead, then lowest share, with stopwords and common dropped.
    expect(picked!.slice(0, 2)).toEqual(['tok14', 'tok15']);
    expect(picked).not.toContain('the');
    expect(picked).not.toContain('tok0');
  });

  test('selectRarityCandidateTerms Rust English mode mirrors PGLite stopword-first 12-term priority', () => {
    const q = 'What did the Acme team in their weekly sync say about our roadmap milestones budget hiring goals decks notes tasks logs metrics alerts and ERR-4029';
    const picked = selectRarityCandidateTerms(q, {
      stopwords: ENGLISH_FTS_STOPWORDS,
      maxTerms: RARITY_MAX_KEYWORD_TERMS,
    });
    expect(picked).not.toBeNull();
    expect(picked!.length).toBe(RARITY_MAX_KEYWORD_TERMS);
    expect(picked!.slice(0, 2)).toEqual(['4029', 'ERR']);
    for (const sw of ['What', 'did', 'the', 'in', 'their', 'about', 'our']) {
      expect(picked).not.toContain(sw);
    }
  });

  test('selectRarityCandidateTerms breaks ties among >12 untracked Postgres shares by identifier then length', () => {
    const words = ['alpha', 'beta', 'gamma', 'delta', 'zeta', 'eta', 'theta', 'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'omicron', 'ERR-4029'];
    const shares = words.flatMap((w) =>
      w === 'ERR-4029'
        ? [
            { token: 'ERR', lexemes: 1, share: null, rows: 100_000, analyzed: true },
            { token: '4029', lexemes: 1, share: null, rows: 100_000, analyzed: true },
          ]
        : [{ token: w, lexemes: 1, share: null, rows: 100_000, analyzed: true }],
    );
    const picked = selectRarityCandidateTerms(words.join(' '), { shares, maxTerms: RARITY_MAX_KEYWORD_TERMS });
    expect(picked).not.toBeNull();
    expect(picked!.length).toBe(RARITY_MAX_KEYWORD_TERMS);
    expect(picked!.slice(0, 2)).toEqual(['4029', 'ERR']);
    expect(picked).toContain('omicron');
  });

  test('selectRareLexRerankCandidates excludes saturated keyword_probe rows and prefers keyword_rarity_ranked rows', async () => {
    const { selectRareLexRerankCandidates } = await import('../../src/core/search/keyword-or-rarity.ts');
    const picked = selectRareLexRerankCandidates({
      relaxedCandidates: [
        { slug: 'notes/rare', source_id: 'default', keyword_relaxed: true, keyword_rarity_ranked: true },
        { slug: 'notes/high-df-relaxed', source_id: 'default', keyword_relaxed: true },
        { slug: 'notes/saturated-probe', source_id: 'default', keyword_relaxed: true, keyword_probe: true },
      ],
      existingPageKeys: new Set<string>(),
      maxCandidates: 6,
    });
    expect(picked.map((r) => r.slug)).toEqual(['notes/rare']);
    // Even if rare row is already in headKeys, unranked high-DF noise and saturated probes are not admitted.
    const alreadyInHead = selectRareLexRerankCandidates({
      relaxedCandidates: [
        { slug: 'notes/rare', source_id: 'default', keyword_relaxed: true, keyword_rarity_ranked: true },
        { slug: 'notes/high-df-relaxed', source_id: 'default', keyword_relaxed: true },
        { slug: 'notes/saturated-probe', source_id: 'default', keyword_relaxed: true, keyword_probe: true },
      ],
      existingPageKeys: new Set(['default:notes/rare']),
      maxCandidates: 6,
    });
    expect(alreadyInHead).toEqual([]);
    // Explicit requireRarityRanked=true prevents unranked common-word rows from leaking in even when upstream filtering stripped the rare row.
    const postFilter = selectRareLexRerankCandidates({
      relaxedCandidates: [
        { slug: 'notes/high-df-relaxed-1', source_id: 'default', keyword_relaxed: true },
        { slug: 'notes/high-df-relaxed-2', source_id: 'default', keyword_relaxed: true },
      ],
      existingPageKeys: new Set<string>(),
      maxCandidates: 6,
      requireRarityRanked: true,
    });
    expect(postFilter).toEqual([]);
  });

  test('title-arm RARITY_MAX_TERMS stays unchanged at 4', () => {
    expect(RARITY_MAX_TERMS).toBe(4);
  });
});
