/**
 * #13236: a fact saved in an Indic script is found when it is asked back, by recall's `question` and by the saved facts of
 * `search`. These scripts write vowels as combining marks, and a word pattern of letters and digits alone cut every word
 * into pieces that match nothing Postgres indexed. Text in other scripts keeps exactly the words it had.
 *
 * PGLite always, Postgres when DATABASE_URL is set. The embedder is a fixed vector: every fact sits at cosine 0.4 to every
 * question, under the 0.5 that admits a fact on similarity alone, so only its words can bring it in.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { configureGateway, getEmbeddingModel, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { claimNamesEntity } from '../src/core/facts/capture-dedup.ts';
import { matchUnbackedKey, queryTerms } from '../src/core/search/fact-relevance.ts';
import { fallbackSlugify } from '../src/core/entities/resolve.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

/** "The shop is closed on Monday", and "shop Monday". */
const SHOP: Record<string, [fact: string, question: string]> = {
  Hindi: ['दुकान सोमवार को बंद रहती है।', 'दुकान सोमवार'],
  Bengali: ['দোকান সোমবার বন্ধ থাকে।', 'দোকান সোমবার'],
  Punjabi: ['ਦੁਕਾਨ ਸੋਮਵਾਰ ਨੂੰ ਬੰਦ ਹੈ।', 'ਦੁਕਾਨ ਸੋਮਵਾਰ'],
  Gujarati: ['દુકાન સોમવારે બંધ રહે છે.', 'દુકાન સોમવારે'],
  Odia: ['ଦୋକାନ ସୋମବାର ବନ୍ଦ ରହେ।', 'ଦୋକାନ ସୋମବାର'],
  Tamil: ['கடை திங்கட்கிழமை மூடப்படும்.', 'கடை திங்கட்கிழமை'],
  Telugu: ['దుకాణం సోమవారం మూసి ఉంటుంది.', 'దుకాణం సోమవారం'],
  Kannada: ['ಅಂಗಡಿ ಸೋಮವಾರ ಮುಚ್ಚಿರುತ್ತದೆ.', 'ಅಂಗಡಿ ಸೋಮವಾರ'],
  Malayalam: ['പീടിക തിങ്കളാഴ്ച അടച്ചിരിക്കും.', 'പീടിക തിങ്കളാഴ്ച'],
  // ශ්‍රී is written with a zero-width joiner.
  Sinhala: ['ශ්\u200Dරී කඩය සඳුදා වසා ඇත.', 'ශ්\u200Dරී සඳුදා'],
};
const OTHERS: Record<string, [fact: string, question: string]> = {
  English: ['The shop is closed on Monday.', 'shop Monday'],
  Russian: ['Магазин закрыт в понедельник.', 'магазин понедельник'],
  Korean: ['가게는 월요일에 닫습니다.', '가게는 월요일에'],
  Persian: ['فروشگاه دوشنبه بسته است.', 'فروشگاه دوشنبه'],
};

test('words in Indic scripts stay whole; other text keeps the words it had', () => {
  for (const [, question] of Object.values(SHOP)) expect(queryTerms(question)).toEqual(question.split(' '));
  for (const [text, terms] of [
    ['The café in Orléans', ['café', 'orléans']],
    ['Le café fermé'.normalize('NFD'), ['cafe', 'ferme']],
    ['المتجر مغلق غد\u064Bا', ['المتجر', 'مغلق']],
    ['商店星期一关门', ['商店星期一关门']],
    ['データベース設計', ['データベース設計']],
    ['월요일에 회의', ['월요일에']],
    ['ประชุมวันอังคาร', ['ประช', 'งคาร']],
    ['1\uFE0F\u20E3 paint \u2764\uFE0F', ['paint']],
    // A zero-width non-joiner still separates outside these scripts, and marks with no letter are no word.
    ['می\u200Cروند خانه', ['روند', 'خانه']],
    ['\u093E\u093F\u0940 \u200D\u200D', []],
  ] as Array<[string, string[]]>) expect(queryTerms(text), text).toEqual(terms);
});

test('a claim names a person only by the whole name, so the same words about two people stay two facts', () => {
  expect(claimNamesEntity('राम दिल्ली गया।', ['राम'])).toBe(true);
  // रीम and राम differ only in a vowel sign.
  expect(claimNamesEntity('रीम दिल्ली गया।', ['राम'])).toBe(false);
  expect(claimNamesEntity('Alice Example moved.', ['alice example'])).toBe(true);
});

for (const kind of testBackends()) describe(`saved facts in Indic scripts #13236 (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let dims = 0;
  const at = (c: number) => { const v = new Array<number>(dims).fill(0); v[0] = c; v[1] = Math.sqrt(1 - c * c); return v; };
  const gateway = (embeddings: boolean) => {
    __setEmbedTransportForTests(embeddings ? (async (args: { values: string[] }) => ({ embeddings: args.values.map(() => at(1)) })) as never : null);
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: dims, env: embeddings ? { OPENAI_API_KEY: 'sk-fake' } : {} });
  };
  const recall = async (question: string) => {
    const ctx = { engine, config: {} as GBrainConfig, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, transport: 'stdio', sourceId: 'default', emitNotice() {} } as unknown as OperationContext;
    return ((await operationsByName.recall!.handler(ctx, { question })) as { facts: Array<{ fact: string }> }).facts.map(f => f.fact);
  };
  /** What a remote reader's `search` returns under "Saved facts", out of its quote fence. */
  const search = async (query: string) => {
    const auth = { token: 't', clientId: 'indic', clientName: 'indic', scopes: ['read'], expiresAt: Date.now() / 1000 + 3600 };
    const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () => dispatchToolCall(engine, 'search', { query }, { remote: true, transport: 'http', sourceId: 'default', auth }));
    return ((res._meta?.retrieval as { saved_facts?: Array<{ fact: string }> } | undefined)?.saved_facts ?? []).map(f => /```text\n([^]*?)\n```/.exec(f.fact)?.[1] ?? f.fact);
  };
  const save = (fact: string, entity: string | null = null) => engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source, embedding, embedding_model, embedded_text_hash, embedded_at)
     VALUES ('default', $1, $2, 'fact', 'world', '2026-01-01', 'test', $3::text::vector, $4, md5($2), now())`, [entity, fact, `[${at(0.4).join(',')}]`, getEmbeddingModel()]);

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
    for (const [fact] of [...Object.values(SHOP), ...Object.values(OTHERS)]) await save(fact);
    await save('कार्यालय मुंबई में है।');
    await save('Prefers tea.', fallbackSlugify('मोहन उदाहरण'));
  }, 180_000);
  afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await close?.(); }, 60_000);

  for (const embeddings of [false, true]) test(`recall and search find the fact, and only that one, ${embeddings ? 'with embeddings' : 'by words alone'}`, async () => {
    gateway(embeddings);
    for (const [language, [fact, question]] of Object.entries({ ...SHOP, ...OTHERS })) {
      expect(await recall(question), `${language}: recall`).toEqual([fact]);
      expect(await recall(fact), `${language}: recall, word for word`).toEqual([fact]);
      expect(await search(question), `${language}: search`).toEqual([fact]);
    }
    // "book library" and "The office is in Mumbai" share only the piece लय.
    expect(await recall('किताब पुस्तकालय')).toEqual([]);
  }, 120_000);

  test('a name in the question finds the facts kept under that name when it has no page', async () => {
    const hit = await matchUnbackedKey(engine, 'मोहन उदाहरण क्या पसंद करते हैं', { sourceIds: ['default'], worldOnly: false, excludePrivate: false });
    expect(hit?.entity_slug).toBe(fallbackSlugify('मोहन उदाहरण')!);
  });
});
