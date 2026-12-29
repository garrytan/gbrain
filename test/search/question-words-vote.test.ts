/**
 * What a question's own words, its lower-case "or" and a page's folder weigh beside the vector arm, on PGLite here and
 * on PostgreSQL through test/e2e/question-words-vote-postgres.test.ts. Every page but the one asked for lies close to
 * the question's vector, so only its words can bring that page up.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const MODEL = 'openai:text-embedding-3-large';
const REMOTE = { requireSafeChunks: true, excludePrivate: true };

/** A unit vector whose cosine to the question's vector is `cosine`. */
function vector(cosine: number, spread = 1): number[] {
  const v = new Array<number>(1536).fill(0);
  v[0] = cosine;
  v[spread] = Math.sqrt(1 - cosine * cosine);
  return v;
}

for (const kind of testBackends()) {
  describe(`question words beside the vector arm (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      configureGateway({ embedding_model: MODEL, embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-fake' } });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => vector(1)), usage: { tokens: 1 } })) as never);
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
      __setEmbedTransportForTests(null);
      resetGateway();
    });

    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM pages');
    });

    async function page(slug: string, title: string, body: string, cosine: number, spread?: number) {
      await engine.putPage(slug, { type: 'note', title, compiled_truth: body });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth' }]);
      await engine.executeRaw(
        `UPDATE content_chunks SET embedding = $1::vector, model = $3, embedded_text_hash = md5(chunk_text) WHERE page_id = (SELECT id FROM pages WHERE slug = $2)`,
        [`[${vector(cosine, spread).join(',')}]`, slug, MODEL],
      );
    }

    async function nearPages() {
      for (let i = 1; i <= 40; i++) await page(`notes/near-${i}`, `Weekly notes ${i}`, `Notes ${i}: the team met in the spring about equipment and the budget.`, 0.7 - i * 0.002, i);
    }

    test('the page holding most of the question comes up although its vector is far off', async () => {
      await nearPages();
      await page('notes/lectern', 'Workshop invoice', 'Quill Harbour paid 340 for the walnut lectern, delivered to the chapel.', 0.1, 50);
      for (const opts of [{}, REMOTE]) {
        const rows = await hybridSearch(engine, 'What did Quill Harbour pay for the walnut lectern in October?', { ...opts, limit: 10, expansion: false, useCache: false });
        const found = rows.find(r => r.slug === 'notes/lectern');
        expect(found).toBeDefined();
        expect(found!.keyword_hit).not.toBe(true);
        expect(JSON.stringify(found)).not.toContain('word_vote');
      }
    }, 120_000);

    test('pages holding only common words of the question do not pass the ones found by meaning', async () => {
      await nearPages();
      for (let i = 1; i <= 12; i++) await page(`notes/common-${i}`, `Visit ${i}`, `Visit ${i}: we did visit the shop, and visit again.`, 0.1, 60 + i);
      const rows = await hybridSearch(engine, 'How many different doctors did I visit?', { limit: 10, expansion: false, useCache: false });
      expect(rows).toHaveLength(10);
      expect(rows.filter(r => r.slug.startsWith('notes/common-'))).toEqual([]);
    }, 120_000);

    test('a lower-case "or" inside a sentence is a word, not the search operator', async () => {
      await nearPages();
      await page('notes/timber', 'Supplier invoice', 'Acme ordered timber from the supplier Fernhill.', 0.1, 50);
      const q = 'Which suppliers did Acme order timber or equipment from in the spring?';
      const rows = await engine.searchKeyword(q, { limit: 10, orFallback: true });
      expect(rows[0]?.slug).toBe('notes/timber');
      expect(rows.every(r => r.keyword_relaxed === true)).toBe(true);
      const answers = await hybridSearch(engine, q, { limit: 10, expansion: false, useCache: false });
      expect(answers.map(r => r.slug)).toContain('notes/timber');
    }, 120_000);

    test('"or" stays the operator in a short query, in upper case and beside a quote', async () => {
      await page('notes/a', 'A', 'The quokka lives on the island.', 0.5, 2);
      await page('notes/b', 'B', 'The walrus lives on the ice.', 0.5, 3);
      for (const q of ['quokka or walrus', 'who studied the northern Greenland glacier OR walrus', '"quokka lives" or walrus studied near northern Greenland']) {
        const rows = await engine.searchKeyword(q, { limit: 10, orFallback: true });
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.some(r => r.keyword_relaxed)).toBe(false);
      }
    }, 120_000);

    test('a folder settles a near-tie and does not pass a better match', async () => {
      await page('originals/essay', 'Essay', 'An essay.', 0.6, 2);
      await page('daily/2026-03-04', 'Diary', 'A diary entry.', 0.8, 3);
      await page('people/alice-example', 'Alice Example', 'A person.', 0.7, 4);
      await page('notes/tie', 'Tie', 'A note.', 0.6, 5);
      const rows = await engine.searchVector(Float32Array.from(vector(1)), { limit: 10 });
      expect(rows.map(r => r.slug)).toEqual(['daily/2026-03-04', 'people/alice-example', 'originals/essay', 'notes/tie']);
    }, 120_000);
  });
}
