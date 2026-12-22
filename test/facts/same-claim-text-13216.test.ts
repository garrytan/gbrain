/**
 * #13216, #13167: a page save and the nightly consolidate merged two different facts whose embeddings were close, and one
 * was lost: "leaves before breakfast" and "leaves after breakfast", or two people swapped, in every language. They now
 * merge only the same text. The cost is that rewordings stay as two facts; a last test records how many.
 *
 * Seam: the embedding transport puts every claim at cosine 0.99 of the others, as voyage-4 does for these pairs.
 * `test/fixtures/facts/close-pairs.tsv` is made up.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { runPhaseConsolidate } from '../../src/core/cycle/phases/consolidate.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { checkFactAgainstSaved, runFactsBackstop } from '../../src/core/facts/backstop.ts';
import { sameClaimText } from '../../src/core/facts-fence.ts';
import { decideSingleFact } from '../../src/core/facts/single-prepare.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const DIMS = 1536, MODEL = 'openai:text-embedding-3-large', ENTITY = 'companies/acme-example';
/** Consolidate leaves an entity with fewer than three facts alone. */
const UNRELATED = 'Harbor tea is green.';
const PAIRS = readFileSync(join(import.meta.dir, '..', 'fixtures', 'facts', 'close-pairs.tsv'), 'utf8').split('\n')
  .filter(line => line && !line.startsWith('#')).map(line => line.split('\t') as [string, 'different' | 'reworded', string, string]);

const DIFFERENT: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['English, before and after', ['Alice Example takes her pill before breakfast.', 'Alice Example takes her pill after breakfast.']],
  ['English, people swapped', ['Alice Example lent Bob Example a tent.', 'Bob Example lent Alice Example a tent.']],
  ['English, one word added', ['The app lets managers approve expenses.', 'The app lets only managers approve expenses.']],
  ['English, a phrase moved into another clause', ['In March Alice Example said Bob Example quit.', 'Alice Example said Bob Example quit in March.']],
  ['English, three in a row', ['Alice Example drinks tea at work.', 'Alice Example drinks coffee at work.', 'Alice Example drinks water at work.']],
  ['French', ["Alice Example prend son cachet avant le petit-déjeuner.", 'Alice Example prend son cachet après le petit-déjeuner.']],
  ['German', ['Alice Beispiel arbeitet seit dem Umzug zu Hause.', 'Alice Beispiel arbeitet bis zum Umzug zu Hause.']],
  ['Spanish, one letter', ['Bob Ejemplo llamó a Alice Ejemplo.', 'Bob Ejemplo llamó Alice Ejemplo.']],
  ['Japanese', ['アリスは朝食の前に薬を飲む。', 'アリスは朝食の後に薬を飲む。']],
  ['Finnish that a simple check takes for English', ['Alice on Bob Example Oy:n asiakas.', 'Alice on Bob Example Oy:n omistaja.']],
  ['mixed languages', ['Alice Example has the Vertrag signed vor Friday.', 'Alice Example has the Vertrag signed nach Friday.']],
  ['short', ['Likes tea.', 'Likes coffee.']],
];
/** The same text; the third form has a space at the end that the save's exact-text lookup does not strip. */
const SAME: ReadonlyArray<readonly [string, string, string]> = [
  ['English', 'Alice Example runs the “Berlin” office.', 'Alice Example runs the “Berlin” office.'],
  ['German', 'Alice Beispiel arbeitet zu Hause.', ' Alice Beispiel arbeitet zu Hause.\u00a0'],
];

describe('sameClaimText', () => {
  for (const [name, claims] of DIFFERENT) test(`keeps apart: ${name}`, () => {
    for (const a of claims) for (const b of claims) expect([a, b, sameClaimText(a, b)]).toEqual([a, b, a === b]);
  });
  for (const [name, a, b] of SAME) test(`the same: ${name}`, () => { expect([sameClaimText(a, b), sameClaimText(b, a)]).toEqual([true, true]); });

  test('a word that changes the claim is never dropped or moved', () => {
    for (const [a, b] of [
      ['Alice Example has little time.', 'Alice Example has a little time.'],
      ['Alice Example likes tea.', 'Alice Example likes tea?'],
      ['On Friday Alice Example promised to call Bob Example.', 'Alice Example promised to call Bob Example on Friday.'],
      ['In May Alice Example hired a cook who trained in Rome.', 'Alice Example hired a cook who trained in Rome in May.'],
      ['On Monday Alice Example swims and Bob Example runs.', 'Alice Example swims and Bob Example runs on Monday.'],
      ['On Monday Alice Example denied leaving.', 'Alice Example denied leaving on Monday.'],
      ['In maggio Alice ha negato di partire.', 'Alice ha negato di partire in maggio.'],
      ['Alice Example is in the red.', 'Alice Example is in red.'],
      ['The team uses C++.', 'The team uses C.'],
      ['No, more tests are needed.', 'No more tests are needed.'],
      ['The model accepts x².', 'The model accepts x2.'],
      ['Alice Example wants to polish the table.', 'Alice Example wants to Polish the table.'],
      ['Alice Example is a re-former.', 'Alice Example is a reformer.'],
      ['', '.'],
    ] as const) expect([a, sameClaimText(a, b), sameClaimText(b, a)]).toEqual([a, false, false]);
  });

  test('no pair of different facts in the comparison set is the same wording, and what that costs is known', () => {
    const count = (label: string, english: boolean) => PAIRS.filter(([lang, kind]) => kind === label && (lang === 'en') === english);
    expect(PAIRS.filter(([, kind, a, b]) => kind === 'different' && (sameClaimText(a, b) || sameClaimText(b, a)))).toEqual([]);
    expect([count('different', true).length, count('different', false).length]).toEqual([46, 72]);
    const stillMerged = (rows: typeof PAIRS) => rows.filter(([, , a, b]) => sameClaimText(a, b)).length;
    expect([stillMerged(count('reworded', true)), stillMerged(count('reworded', false))]).toEqual([0, 0]);
  });
});

for (const backend of testBackends()) describe(`#13216 a saved fact is never merged into a different one (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const vectors = new Map<string, number[]>();
  /** Unit vectors at cosine 0.99 of each other. */
  function vectorOf(claim: string): number[] {
    if (claim === UNRELATED) return [0, 1, ...new Array<number>(DIMS - 2).fill(0)];
    let vector = vectors.get(claim);
    if (!vector) {
      vector = new Array<number>(DIMS).fill(0);
      vector[0] = Math.sqrt(0.99);
      vector[vectors.size + 2] = Math.sqrt(0.01);
      vectors.set(claim, vector);
    }
    return vector;
  }

  beforeAll(async () => {
    configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-key' } });
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      close = () => engine.disconnect();
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${MODEL}@${DIMS}`]: 0.95 }));
    await engine.putPage(ENTITY, { type: 'company', title: 'Acme Example', compiled_truth: 'A synthetic company.', timeline: '', frontmatter: {} });
  }, 180_000);
  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw('DELETE FROM takes');
    await engine.executeRaw("DELETE FROM config WHERE key = 'facts.dedup_veto'");
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vectorOf) })) as never);
  });
  afterEach(() => { __setChatTransportForTests(null); __setEmbedTransportForTests(null); });
  afterAll(async () => { resetGateway(); await close?.(); }, 60_000);

  let seq = 0;
  async function savePage(fact: string) {
    __setChatTransportForTests((async () => ({ text: JSON.stringify({ facts: [{ fact, kind: 'fact', entity: ENTITY, confidence: 1, notability: 'high' }] }), blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 } })) as never);
    const slug = `meetings/kickoff-${++seq}`;
    await runFactsBackstop({ slug, type: 'meeting', compiled_truth: 'Notes of a synthetic meeting that are longer than eighty characters. '.repeat(2), frontmatter: {} } as never,
      { engine, sourceId: 'default', sessionId: `sync:${slug}`, source: 'sync:import', mode: 'inline', visibility: 'world' });
  }
  const insert = (fact: string, hoursAgo: number) => engine.insertFact({ fact, kind: 'fact', entity_slug: ENTITY, visibility: 'world', source: 'sync:import', confidence: 1,
    valid_from: new Date(Date.now() - hoursAgo * 3_600_000), embedding: Float32Array.from(vectorOf(fact)), embedding_model: MODEL }, { source_id: 'default' });
  const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL AND valid_until IS NULL ORDER BY id')).map(row => row.fact);

  for (const [name, claims] of DIFFERENT) for (const order of [claims, [...claims].reverse()]) {
    test(`page saves and consolidate keep every fact: ${name}, "${order[0]}" first`, async () => {
      for (const claim of order) await savePage(claim);
      expect(await active()).toEqual([...order]);
      await engine.executeRaw('DELETE FROM facts');
      await insert(UNRELATED, 96);
      for (const [i, claim] of order.entries()) await insert(claim, 72 - i);
      await runPhaseConsolidate(engine, {});
      expect(await active()).toEqual([UNRELATED, ...order]);
    }, 60_000);
  }

  test('the checks before a queued and a managed save keep a different fact too', async () => {
    for (const [, claims] of DIFFERENT) {
      await engine.executeRaw('DELETE FROM facts');
      await insert(claims[0]!, 1);
      const fact = { fact: claims[1]!, kind: 'fact' as const, visibility: 'world' as const, entity_slug: ENTITY };
      const embedding = Float32Array.from(vectorOf(fact.fact));
      expect((await checkFactAgainstSaved(engine, 'default', { ...fact, embedding, embedding_model: MODEL }, { source: 'sync:import' })).verdict).toBe('new');
      expect((await decideSingleFact(engine, 'default', fact, embedding, MODEL, 'sync:import', { dropOnly: true })).status).toBe('inserted');
    }
  }, 60_000);

  for (const [name, a, b] of SAME) test(`control: the same wording still merges: ${name}`, async () => {
    await savePage(a);
    await savePage(b);
    expect(await active()).toEqual([a]);
    await engine.executeRaw('DELETE FROM facts');
    await insert(UNRELATED, 96);
    await insert(a, 48);
    await insert(b, 24);
    expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 2, takes_written: 1 });
    expect(await active()).toEqual([UNRELATED, a, b]);
  }, 60_000);

  // Three claims in a row where the outer two are close to the middle one and not to each other: keeping the middle one
  // must not give the third something to merge into.
  const near = (angle: number) => [Math.cos(angle), Math.sin(angle), ...new Array<number>(DIMS - 2).fill(0)];
  const MIDDLE = 'Alice Example wrote “No more tests are needed.”';
  for (const [name, claims, angles] of [
    ['a comma', ['Alice Example wrote “No, more tests are needed.”', MIDDLE, 'Alice Example wrote “No more tests are required.”'], [-0.02, 0, Math.acos(0.952)]],
    ['a superscript', ['The model allows x2.', 'The model accepts x2.', 'The model accepts x².'], [Math.acos(0.952), 0, -0.02]],
    ['a minus the exact-text lookup ignores', ['The temperature reads 5 degrees.', 'The temperature is 5 degrees.', 'The temperature is -5 degrees.'], [Math.acos(0.952), 0, -0.02]],
  ] as const) test(`a kept rewording gives the next fact nothing to merge into: ${name}`, async () => {
    for (const [i, claim] of claims.entries()) vectors.set(claim, near(angles[i]!));
    for (const claim of claims) await savePage(claim);
    expect(await active()).toEqual([...claims]);
    await engine.executeRaw('DELETE FROM facts');
    for (const [i, claim] of claims.entries()) await insert(claim, 72 - i);
    await runPhaseConsolidate(engine, {});
    expect(await active()).toEqual([...claims]);
  }, 60_000);

  test('consolidate keeps two facts with the same text and different recorded values, with no metric named', async () => {
    await insert(UNRELATED, 96);
    for (const [hoursAgo, value] of [[72, 5], [48, 7], [24, 7]] as const) {
      const { id } = await insert('Acme Example quoted the price.', hoursAgo);
      await engine.executeRaw('UPDATE facts SET claim_value = $2 WHERE id = $1', [id, value]);
    }
    expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 2 });
    expect((await active()).length).toBe(4);
  }, 60_000);

  test('a save drops the same text even when an older fact shares its fingerprint', async () => {
    for (const claim of ['The temperature is 5 degrees.', 'The temperature is -5 degrees.', 'The temperature is -5 degrees.']) await savePage(claim);
    expect(await active()).toEqual(['The temperature is 5 degrees.', 'The temperature is -5 degrees.']);
  }, 60_000);

  test('control: facts.dedup_veto = off still merges by closeness alone', async () => {
    await engine.setConfig('facts.dedup_veto', 'off');
    await savePage('Alice Example likes green tea.');
    await savePage('Alice Example enjoys green tea.');
    expect(await active()).toEqual(['Alice Example likes green tea.']);
  }, 60_000);
});
