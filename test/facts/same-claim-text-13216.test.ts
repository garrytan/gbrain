/**
 * #13216, #13167: a page save and the nightly consolidate merged two different facts whose embeddings were close, and one
 * was lost: "leaves before breakfast" and "leaves after breakfast", or two people swapped, in every language. They now
 * merge only the same text. The cost is that rewordings stay as two facts; a last test records how many.
 *
 * Seam: the embedding transport puts every claim at cosine 0.99 of the others, as voyage-4 does for these pairs.
 * `test/fixtures/facts/close-pairs.tsv` is made up.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { runPhaseConsolidate } from '../../src/core/cycle/phases/consolidate.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { checkFactAgainstSaved, runFactsBackstop } from '../../src/core/facts/backstop.ts';
import { sameClaimText } from '../../src/core/facts-fence.ts';
import { runFactsRelink } from '../../src/core/facts/relink.ts';
import { decideSingleFact } from '../../src/core/facts/single-prepare.ts';
import { runLoopsExtract } from '../../src/core/google/loops-extract.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { operationsByName, type OperationError } from '../../src/core/operations.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../../src/core/persistence/context.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { handleToolCall } from '../../src/mcp/server.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { managedSource, PERSON } from '../pathological/managed-fixture.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from '../helpers/write-attribution.ts';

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
    await engine.executeRaw('DELETE FROM fact_withdrawals');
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

  test('consolidate ends no fact whose recorded value was edited after it read the group', async () => {
    await insert(UNRELATED, 96);
    const ids: number[] = [];
    for (const hoursAgo of [72, 48]) ids.push((await insert('Acme Example quoted the price.', hoursAgo)).id);
    await engine.executeRaw('UPDATE facts SET claim_value = 5 WHERE id = ANY($1::bigint[])', [ids]);
    const real = engine.executeRaw;
    let edits = 0;
    engine.executeRaw = (async function (this: BrainEngine, sql: string, params?: unknown[]) {
      const rows = await real.call(this, sql, params);
      if (edits === 0 && sql.startsWith('SELECT id, claim_value, claim_metric')) { edits++; await real.call(this, 'UPDATE facts SET claim_value = 7 WHERE id = $1', [ids[1]]); }
      return rows;
    }) as typeof engine.executeRaw;
    try { expect((await runPhaseConsolidate(engine, {})).details).toMatchObject({ facts_consolidated: 0, takes_written: 0, buckets_failed: 1 }); }
    finally { engine.executeRaw = real; }
    expect(edits).toBe(1);
    expect((await active()).length).toBe(3);
    expect(await engine.executeRaw('SELECT id FROM takes')).toEqual([]);
  }, 60_000);

  test('a save drops the same text even when an older fact shares its fingerprint', async () => {
    for (const claim of ['The temperature is 5 degrees.', 'The temperature is -5 degrees.', 'The temperature is -5 degrees.']) await savePage(claim);
    expect(await active()).toEqual(['The temperature is 5 degrees.', 'The temperature is -5 degrees.']);
  }, 60_000);

  // Page saves now keep these pairs apart, and a forget matches a claim without its punctuation other than signs (forget-signs.test.ts).
  const PUNCTUATED = [['Bob Example likes cooking, his dogs and hiking.', 'Bob Example likes cooking his dogs and hiking.'], ['The room is for 5, 12 is too many.', 'The room is for 5 12 is too many.'], ['Alice Example said no, more tests are needed.', 'Alice Example said no more tests are needed.']] as const;
  const forget = (id: number, more: Record<string, unknown> = {}, ctx?: { remote: true }) => (ctx
    ? operationsByName.forget!.handler({ engine, config: { engine: engine.kind }, remote: true, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never, { id: String(id), ...more })
    : handleToolCall(engine, 'forget', { id: String(id), ...more }));
  const saved = () => engine.executeRaw<{ id: number; fact: string }>('SELECT id::int AS id, fact FROM facts WHERE expired_at IS NULL ORDER BY id');
  for (const pair of PUNCTUATED) for (const target of [0, 1] as const) test(`a forget never ends a different fact unasked: "${pair[target]}" beside "${pair[1 - target]}"`, async () => {
    for (const claim of pair) await savePage(claim);
    const rows = await saved(), own = rows[target]!, other = rows[1 - target]!;
    expect(rows.map(row => row.fact)).toEqual([...pair]);
    const refusal = await forget(own.id).then(() => null, (error: OperationError) => error);
    expect(refusal?.message).toContain(`would also end #${other.id}`);
    expect(refusal?.message).not.toContain(other.fact);
    expect(refusal?.fix).toMatchObject({ ask_user: true, argv: ['gbrain', 'forget', String(own.id), '--source', 'default', '--also', String(other.id)] });
    expect(await active()).toEqual([...pair]);
    await expect(forget(own.id, { also: ['999999'] })).rejects.toThrow('claim_similar');
    expect(await active()).toEqual([...pair]);
    // Keeping the other one: its text changes first.
    await handleToolCall(engine, 'remember', { fact: `Checked again by Bob Example: ${target ? 'plus five' : 'the second reading'}.`, replaces: String(other.id), entity: ENTITY, provenance: 'the user said so' });
    expect(await forget(own.id)).toMatchObject({ expired: true });
    expect(await active()).toEqual([expect.stringContaining('Checked again by Bob Example')]);
  }, 60_000);

  test('a forget ends both facts when the user agreed to both', async () => {
    for (const claim of PUNCTUATED[0]) await savePage(claim);
    const [first, second] = await saved();
    expect(await forget(second!.id, { also: [String(first!.id)] })).toMatchObject({ expired: true });
    expect(await active()).toEqual([]);
  }, 60_000);

  test('a purge preview names the different fact it would remove too', async () => {
    for (const claim of PUNCTUATED[0]) await savePage(claim);
    const [first, second] = await saved();
    expect(await handleToolCall(engine, 'purge_fact', { id: second!.id, dry_run: true })).toMatchObject({ next: [expect.stringContaining(`This also removes #${first!.id}`), expect.anything()] });
    await engine.executeRaw('DELETE FROM facts WHERE id = $1', [first!.id]);
    expect(await handleToolCall(engine, 'purge_fact', { id: second!.id, dry_run: true })).toMatchObject({ next: [expect.stringContaining('Review the residuals')] });
  }, 60_000);

  test('a forget and a purge preview name a different fact that a later one closed, and one forgotten before', async () => {
    for (const claim of PUNCTUATED[0]) await savePage(claim);
    const [first, second] = await saved();
    const state = async () => (await engine.executeRaw<{ expired: boolean }>('SELECT expired_at IS NOT NULL AS expired FROM facts ORDER BY id')).map(row => row.expired);
    await engine.executeRaw("UPDATE facts SET valid_until = now() - interval '1 day' WHERE id = $1", [first!.id]);
    await expect(forget(second!.id)).rejects.toThrow(`would also end #${first!.id}`);
    await expect(forget(second!.id, { only_copy: true })).rejects.toThrow(`would also end #${first!.id}`);
    expect(await state()).toEqual([false, false]);
    await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [first!.id]);
    expect(await handleToolCall(engine, 'purge_fact', { id: second!.id, dry_run: true })).toMatchObject({ next: [expect.stringContaining(`This also removes #${first!.id}`), expect.anything()] });
    expect(await forget(second!.id)).toMatchObject({ expired: true });
  }, 60_000);

  test('an agent cannot end a fact the user confirmed by naming it in also', async () => {
    for (const claim of PUNCTUATED[0]) await savePage(claim);
    const [first, second] = await saved();
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE facts SET trust_tier = 'user_confirmed' WHERE id = $1", [first!.id])), TEST_WRITE_ATTRIBUTION));
    for (const more of [{}, { also: [String(first!.id)] }]) await expect(forget(second!.id, more, { remote: true })).rejects.toThrow(`#${first!.id}, which is user_confirmed; an agent cannot forget it`);
    expect(await active()).toEqual([...PUNCTUATED[0]]);
    expect(await engine.executeRaw('SELECT id FROM trust_proposals')).toEqual([]);
    expect(await forget(second!.id, { also: [String(first!.id)] })).toMatchObject({ expired: true });
    expect(await active()).toEqual([]);
  }, 60_000);

  for (const claims of [['Acme Example measured 5 degrees.', 'Acme Example measured -5 degrees.'], ['Acme Example said no, more tests are needed.', 'Acme Example said no more tests are needed.']]) test(`facts relink ends no fact as the copy of a different one: "${claims[1]}"`, async () => {
    const unlinked = async (fact: string) => (await engine.insertFact({ fact, kind: 'fact', entity_slug: null, visibility: 'world', source: 'chat' }, { source_id: 'default' })).id;
    const measured = async () => (await active()).filter(fact => fact.startsWith(claims[0]!.split(' ').slice(0, 3).join(' ')));
    for (const claim of claims) {
      await unlinked(claim);
      expect(await runFactsRelink(engine, { sourceId: 'default', config: { engine: engine.kind } as never, llm: false })).toMatchObject({ linked: 1, deduped: 0 });
    }
    expect(await measured()).toEqual(claims);
    await unlinked(claims[1]!);
    expect(await runFactsRelink(engine, { sourceId: 'default', config: { engine: engine.kind } as never, llm: false })).toMatchObject({ linked: 0, deduped: 1 });
    expect(await measured()).toEqual(claims);
  }, 60_000);

  // A promise gbrain reads in an email took the place of the closest saved one: the invoice for April ended the one for March.
  const PROMISES = ['Pay Acme Example the invoice for March 2026.', 'Pay Acme Example the invoice for April 2026.', 'Pay Acme Example the invoice for April 2026.'];
  type Brain = { engine: BrainEngine; sourceId: string; put: (slug: string, content: string) => Promise<unknown> };
  async function readEmail({ engine: brain, sourceId, put }: Brain, thread: number, text: string, quote = text, body = quote) {
    configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-key', ANTHROPIC_API_KEY: 'test-key' } });
    const slug = `emails/invoice-${thread}`;
    await put(slug, `---\ntype: email\ntitle: Invoice ${thread}\nthread_id: thread-${thread}\ndate: 2026-08-20T10:00:00Z\n---\n\nFrom: billing@acme-example.com\n\n${body}\n`);
    __setChatTransportForTests((async () => ({ text: JSON.stringify({ commitments: [{ direction: 'owed_by_me', text, counterparty_name: 'Acme Example', counterparty_email: null, due_iso: null, quote }], decisions_pending: [] }), blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 } })) as never);
    const result = await runLoopsExtract(brain, { sourceId, slug });
    expect(result.status).toBe('extracted');
    return result.loop_ids[0]!;
  }
  const promises = async (brain: BrainEngine) => (await brain.executeRaw<{ fact: string }>("SELECT fact FROM facts WHERE kind = 'commitment' AND expired_at IS NULL ORDER BY id")).map(row => row.fact);
  const local = (brain: BrainEngine, sourceId: string) => ({ engine: brain, sourceId, remote: false as const, config: { engine: brain.kind, embedding_model: MODEL, embedding_dimensions: DIMS }, dryRun: false, logger: { info() {}, warn() {}, error() {} } }) as never;
  async function onBrain(managed: boolean, run: (brain: Brain) => Promise<void>) {
    if (!managed) {
      await engine.executeRaw('DELETE FROM open_loops');
      return run({ engine, sourceId: 'default', put: (slug, content) => importFromContent(engine, slug, content, { noEmbed: true, sourceId: 'default' }) });
    }
    await managedSource(backend === 'postgres' ? process.env.DATABASE_URL : undefined, async s => { await s.put(ENTITY, PERSON('Acme Example', 'A synthetic company.')); }, async s => {
      await s.engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${MODEL}@${DIMS}`]: 0.95 }));
      // The fixture's own `put` turns embeddings off for the brain's writer.
      await run({ engine: s.engine, sourceId: s.sourceId, put: async (slug, content) => submitPageMutation(local(s.engine, s.sourceId), { operation: 'put_page', params: { slug, content, request_id: randomUUID(),
        expected_revision: (await s.engine.readPageSnapshot(slug, { sourceId: s.sourceId }))?.revision } }) });
    });
  }
  for (const managed of [false, true]) {
    const where = managed ? 'on a managed brain' : 'on an unmanaged brain';
    for (const veto of ['on', 'off']) test(`promises read in two emails both stay, and the same promise is saved once, ${where} with facts.dedup_veto ${veto}`, async () => {
      await onBrain(managed, async brain => {
        await brain.engine.setConfig('facts.dedup_veto', veto);
        for (const [i, text] of PROMISES.entries()) await readEmail(brain, i, text);
        expect(await promises(brain.engine)).toEqual(PROMISES.slice(0, 2));
      });
    }, 180_000);

    test(`a promise worded differently when its thread is read again replaces only its own older wording, ${where}`, async () => {
      await onBrain(managed, async brain => {
        // A fact the user saved stays, also when an email promises the same.
        const own = 'Return the ladder to Acme Example.', reworded = 'Return the ladder to Acme Example soon.', ladder = 'The ladder comes back soon.';
        await operationsByName.remember!.handler(local(brain.engine, brain.sourceId), { fact: own, entity: 'Acme Example', kind: 'commitment', visibility: 'private', provenance: 'user' });
        await readEmail(brain, 9, own, ladder);
        await readEmail(brain, 9, reworded, ladder, `${ladder}\n\nThanks!`);
        expect(await promises(brain.engine)).toEqual([own, reworded]);
        await readEmail(brain, 0, PROMISES[0]!);
        const quote = 'I will pay it next week.', words = ['Pay Acme Example the invoice for May 2026.', 'Pay the May 2026 invoice of Acme Example.'];
        const first = await readEmail(brain, 1, words[0]!, quote);
        const again = await readEmail(brain, 1, words[1]!, quote, `${quote}\n\nThanks!`);
        expect(again).toBe(first);
        expect((await promises(brain.engine)).slice(2)).toEqual([PROMISES[0]!, words[1]!]);
        // One sentence can hold two promises, and a later read can pick the other one.
        const pairs = [['Pay Acme Example the invoice for June 2026.', 'Pay Acme Example the invoice for July 2026.'], ['Alice will send the report.', 'Bob will send the report.'], ['Pay Acme Example the deposit.', 'Pay Acme Example the balance.']];
        for (const [i, pair] of pairs.entries()) {
          const both = `We will do both on day ${i + 1}.`;
          await readEmail(brain, i + 2, pair[0]!, both);
          await readEmail(brain, i + 2, pair[1]!, both, `${both}\n\nThanks!`);
        }
        expect((await promises(brain.engine)).slice(4)).toEqual(pairs.flat());
        // A finished promise leaves no wording behind.
        expect(await operationsByName.loops_close!.handler(local(brain.engine, brain.sourceId), { id: again, status: 'done' })).toMatchObject({ closed: true, fact_expired: true });
        expect((await promises(brain.engine)).slice(2)).toEqual([PROMISES[0]!, ...pairs.flat()]);
      });
    }, 180_000);
  }

  test('a remote forget is refused without naming a fact its caller cannot read', async () => {
    for (const claim of PUNCTUATED[0]) await savePage(claim);
    const [first, second] = await saved();
    await engine.putPage('people/hidden-example', { type: 'person', title: 'Hidden Example', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } });
    await engine.executeRaw("UPDATE facts SET source_markdown_slug = 'people/hidden-example' WHERE id = $1", [first!.id]);
    const refusal = await forget(second!.id, {}, { remote: true }).then(() => null, (error: OperationError) => error);
    expect(refusal?.message).toMatch(/^claim_(similar|linked): /);
    expect(refusal?.message).not.toContain(`#${first!.id}`);
    await expect(forget(second!.id, { also: [String(first!.id)] }, { remote: true })).rejects.toThrow(/^claim_(similar|linked): /);
    expect(await active()).toEqual([...PUNCTUATED[0]]);
  }, 60_000);

  test('control: a forget still ends a copy that differs only in quote marks or the closing period', async () => {
    for (const claim of ['Alice Example calls it "Atlas".', 'Alice Example calls it \u201cAtlas\u201d']) await savePage(claim);
    const [first] = await saved();
    expect(await active()).toHaveLength(2);
    expect(await forget(first!.id)).toMatchObject({ expired: true });
    expect(await active()).toEqual([]);
  }, 60_000);

  test('control: facts.dedup_veto = off still merges by closeness alone', async () => {
    await engine.setConfig('facts.dedup_veto', 'off');
    await savePage('Alice Example likes green tea.');
    await savePage('Alice Example enjoys green tea.');
    expect(await active()).toEqual(['Alice Example likes green tea.']);
  }, 60_000);
});
