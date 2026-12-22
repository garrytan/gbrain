/**
 * Questions and searches in Indic scripts find saved facts. These scripts write vowels as combining marks (\p{M}), and a
 * word pattern of letters and digits alone cut दुकान ("shop") into single letters, so recall's `question` and the saved
 * facts of `search` had no words to match. Text whose marks are optional spelling, or whose words have no space between
 * them (Arabic, decomposed Latin and Japanese, Thai, emoji), keeps the terms it had.
 *
 * PGLite always, Postgres when DATABASE_URL is set. Keyless: the embedder is a fixed vector.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, getEmbeddingModel, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { laterRetractions, queryTerms, type FactCandidate } from '../src/core/search/fact-relevance.ts';
import { readSlotHistory } from '../src/core/search/slot-history.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

// "The shop is closed on Monday", and "shop Monday", in each language.
const SHOP: Record<string, { fact: string; question: string }> = {
  Hindi: { fact: 'दुकान सोमवार को बंद रहती है।', question: 'दुकान सोमवार' },
  Bengali: { fact: 'দোকান সোমবার বন্ধ থাকে।', question: 'দোকান সোমবার' },
  Punjabi: { fact: 'ਦੁਕਾਨ ਸੋਮਵਾਰ ਨੂੰ ਬੰਦ ਹੈ।', question: 'ਦੁਕਾਨ ਸੋਮਵਾਰ' },
  Gujarati: { fact: 'દુકાન સોમવારે બંધ રહે છે.', question: 'દુકાન સોમવારે' },
  Odia: { fact: 'ଦୋକାନ ସୋମବାର ବନ୍ଦ ରହେ।', question: 'ଦୋକାନ ସୋମବାର' },
  Tamil: { fact: 'கடை திங்கட்கிழமை மூடப்படும்.', question: 'கடை திங்கட்கிழமை' },
  Telugu: { fact: 'దుకాణం సోమవారం మూసి ఉంటుంది.', question: 'దుకాణం సోమవారం' },
  Kannada: { fact: 'ಅಂಗಡಿ ಸೋಮವಾರ ಮುಚ್ಚಿರುತ್ತದೆ.', question: 'ಅಂಗಡಿ ಸೋಮವಾರ' },
  Malayalam: { fact: 'പീടിക തിങ്കളാഴ്ച അടച്ചിരിക്കും.', question: 'പീടിക തിങ്കളാഴ്ച' },
  Sinhala: { fact: 'කඩය සඳුදා වසා ඇත.', question: 'කඩය සඳුදා' },
};
const CONTROLS: Record<string, { fact: string; question: string }> = {
  English: { fact: 'The shop is closed on Monday.', question: 'shop Monday' },
  Russian: { fact: 'Магазин закрыт в понедельник.', question: 'магазин понедельник' },
};

describe('question terms', () => {
  for (const [language, { question }] of Object.entries(SHOP)) {
    test(`${language} words stay whole`, () => { expect(queryTerms(question)).toEqual(question.split(' ')); });
  }

  test('other text keeps its terms: optional marks, unspaced scripts, variation selectors, a mark alone', () => {
    expect(queryTerms('The café in Orléans')).toEqual(['café', 'orléans']);
    expect(queryTerms('Le café fermé'.normalize('NFD'))).toEqual(['cafe', 'ferme']);
    expect(queryTerms('Магазин закрыт в понедельник')).toEqual(['магазин', 'закрыт', 'понедельник']);
    expect(queryTerms('فروشگاه دوشنبه بسته')).toEqual(['فروشگاه', 'دوشنبه', 'بسته']);
    // "The shop is closed tomorrow": the last word carries an optional mark, so it still counts toward nothing.
    expect(queryTerms('المتجر مغلق غد\u064Bا')).toEqual(['المتجر', 'مغلق']);
    expect(queryTerms('商店星期一关门')).toEqual(['商店星期一关门']);
    expect(queryTerms('データベース設計'.normalize('NFD'))).toEqual(['ータヘ', 'ース設計']);
    expect(queryTerms('ประชุมวันอังคาร')).toEqual(['ประช', 'งคาร']);
    expect(queryTerms('1\uFE0F\u20E3 paint \u2764\uFE0F')).toEqual(['paint']);
    expect(queryTerms('\u093E\u093F\u0940 \u0902\u0902\u0902')).toEqual([]);
  });
});

for (const kind of testBackends()) {
  describe(`saved facts in Indic scripts (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let dims = 0;
    const ids: Record<string, number> = {};
    /** A unit vector at cosine `c` to the question's. */
    const at = (c: number) => { const v = new Array<number>(dims).fill(0); v[0] = c; v[1] = Math.sqrt(1 - c * c); return v; };
    const gateway = (keyed: boolean) => {
      __setEmbedTransportForTests(keyed ? (async (args: { values: string[] }) => ({ embeddings: args.values.map(() => at(1)) })) as never : null);
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: dims, env: keyed ? { OPENAI_API_KEY: 'sk-fake' } : {} });
    };
    const recall = async (question: string) => {
      const ctx = { engine, config: {} as GBrainConfig, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, transport: 'stdio', sourceId: 'default', emitNotice() {} } as unknown as OperationContext;
      const r = (await operationsByName.recall.handler(ctx, { question })) as { facts: Array<{ fact: string }> };
      return r.facts.map(f => f.fact);
    };
    const savedFacts = async (query: string) => {
      const auth = { token: 't', clientId: 'indic', clientName: 'indic', scopes: ['read'], expiresAt: Date.now() / 1000 + 3600 };
      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(engine, 'search', { query }, { remote: true, transport: 'http', sourceId: 'default', auth }));
      return ((res._meta?.retrieval as { saved_facts?: Array<{ fact: string }> } | undefined)?.saved_facts ?? [])
        // A remote reader gets the fact inside a quote fence.
        .map(f => /```text\n([^]*?)\n```/.exec(f.fact)?.[1] ?? f.fact);
    };
    const save = async (text: string, cosine: number, entity: string | null = null, day = '2026-01-01') => {
      const [row] = await engine.executeRaw<{ id: string | number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source, embedding, embedding_model, embedded_text_hash, embedded_at)
         VALUES ('default', $1, $2, 'fact', 'world', $3::text::timestamptz, 'test', $4::text::vector, $5, md5($2), now()) RETURNING id`,
        [entity, text, day, `[${at(cosine).join(',')}]`, getEmbeddingModel()]);
      return Number(row!.id);
    };

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      const [col] = await engine.executeRaw<{ dims: number }>(`SELECT a.atttypmod AS dims FROM pg_attribute a WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding'`);
      dims = Number(col!.dims);
      gateway(true);
      // Every fact sits at cosine 0.4 to every question: below the 0.5 that admits a fact on similarity alone.
      for (const { fact } of [...Object.values(SHOP), ...Object.values(CONTROLS)]) await save(fact, 0.4);
      ids.trip = await save('मोहन plans a trip to Lisbon.', 0, 'people/मोहन-उदाहरण', '2026-02-01');
      await save('मोहन cancelled.', 0, 'people/मोहन-उदाहरण', '2026-02-02');
      await engine.putPage('people/bob-example', { type: 'person', title: 'Bob Example', compiled_truth: 'Bob is in the address book.' });
      // "The office was in Delhi", "The office is in Mumbai", and a newer dated fact about something else.
      await save('कार्यालय दिल्ली में था।', 0, 'people/bob-example', '2024-01-01');
      await save('कार्यालय मुंबई में है।', 0, 'people/bob-example', '2025-01-01');
      await save('Bob Example adopted a dog.', 0, 'people/bob-example', '2026-01-02');
    }, 180_000);
    afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await close?.(); });
    beforeEach(() => gateway(false));

    for (const [language, { fact, question }] of Object.entries({ ...CONTROLS, ...SHOP })) {
      test(`${language}: recall and search find the fact by its words, without embeddings and with a weak similarity`, async () => {
        for (const keyed of [false, true]) {
          gateway(keyed);
          expect(await recall(question)).toEqual([fact]);
          expect(await savedFacts(question)).toEqual([fact]);
        }
      });
    }

    test('a question about something else finds nothing', async () => {
      for (const keyed of [false, true]) {
        gateway(keyed);
        expect(await recall('किताब पुस्तकालय')).toEqual([]);
        expect(await savedFacts('किताब पुस्तकालय')).toEqual([]);
      }
    });

    test('sharing only the name of the person does not call a fact off', async () => {
      const rows = await engine.executeRaw<FactCandidate>('SELECT * FROM facts WHERE id = $1', [ids.trip]);
      const off = await laterRetractions(engine, { sourceIds: ['default'], worldOnly: false, excludePrivate: false }, rows);
      expect([...off.values()].flat().map(f => f.fact)).toEqual([]);
    });

    test('a history question picks the dated facts that hold its word', async () => {
      const h = await readSlotHistory(engine, 'How did the कार्यालय of Bob Example change over time?', { sourceIds: ['default'], worldOnly: false, excludePrivate: false }, { sourceIds: ['default'] });
      expect(h?.rows.map(r => r.fact)).toEqual(['कार्यालय मुंबई में है।', 'कार्यालय दिल्ली में था।']);
    });
  });
}
