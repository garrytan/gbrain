/**
 * #13216: gbrain matched facts without their punctuation, so "margin was -12%" and "margin was 12%", or "< 18 degrees" and
 * "> 18 degrees", counted as one. `remember` answered "already knew this" and stored nothing, a capture hook dropped the
 * second fact, linking a fact ended the opposite one, and `recall` listed only one of two saved facts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { applyCaptureDedup } from '../../src/core/facts/capture-dedup.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../../src/core/facts/audit-sources.ts';
import { replaceConversationFacts } from '../../src/core/facts/conversation-publication.ts';
import { claimMarks } from '../../src/core/facts/claim-marks.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { paramCallable } from '../../src/mcp/surface.ts';
import { handleToolCall } from '../../src/mcp/server.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const ENTITY = 'companies/acme-example', DIMS = 1536, MODEL = 'openai:text-embedding-3-large';
const DIFFERENT = [
  ['Operating margin was -12% in 2026', 'Operating margin was 12% in 2026'],
  ['The room must stay <18 degrees', 'The room must stay >18 degrees'],
  ['Churn must stay < 5%', 'Churn must stay > 5%'],
  ['The partner discount is $20', 'The partner discount is 20%'],
  ['The partner discount is 20', 'The partner discount is 20%'],
  ['The shift is 9-5', 'The shift is 9/5'],
  ['The loss was -$5 per seat', 'The loss was $5 per seat'],
  ['The quarter closed at -\u20ac5M', 'The quarter closed at \u20ac5M'],
  ['The quarter closed at -USD 5M', 'The quarter closed at USD 5M'],
  ['Operating margin (12%)', 'Operating margin 12%'],
  ['The bond is rated BBB-', 'The bond is rated BBB'],
  ['The tube is 5\' long', 'The tube is 5" long'],
] as const;
const SAME = [
  ['Alice Example calls it "Atlas".', 'alice example calls it \u201cAtlas\u201d'],
  ['Acme Example, a client, renewed in 2026.', 'Acme Example (a client) renewed in 2026'],
  ['The seed round (2026) closed', 'The seed round, 2026, closed'],
  ['Open 9-5', 'Open 9 \u2013 5.'],
  ['Alice Example is a part-time cook', 'Alice Example is a part time cook'],
  ['The COVID-19 clinic closed', 'The COVID 19 clinic closed'],
  ['The size is 5\u2019 6\u201d', 'The size is 5\' 6"'],
  ['The BBB-rated bond matured', 'The BBB rated bond matured'],
] as const;

describe('claimMarks', () => {
  for (const [a, b] of [...DIFFERENT, ['Up to 1,000 or 2 units', 'Up to 1 000 or 2 units'], ['a != b', 'a = b'], ['5 <= x', '5 < x'], ['-5 and 5', '5 and -5'], ['The meeting is at 10:30', 'The meeting is at 10-30']] as const) {
    test(`differ: ${a} | ${b}`, () => { expect(claimMarks(a)).not.toBe(claimMarks(b)); });
  }
  test('a long run of marks or spaces takes no longer than its length', () => {
    const started = performance.now();
    for (const part of ['%', '- ', '(', '5-', '$5 ', '-        ', "5'", 'A-', '(5 ', '- 5']) claimMarks(part.repeat(100_000));
    claimMarks(`is -${' '.repeat(200_000)}x`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
  for (const [a, b] of SAME) test(`agree: ${a} | ${b}`, () => { expect(claimMarks(a)).toBe(claimMarks(b)); });
});

for (const backend of testBackends()) describe(`#13216 facts that differ in a sign stay two facts (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      close = () => engine.disconnect();
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.putPage(ENTITY, { type: 'company', title: 'Acme Example', compiled_truth: 'A synthetic company.', timeline: '', frontmatter: {} });
  }, 180_000);
  beforeEach(async () => { await engine.executeRaw('DELETE FROM facts'); await engine.executeRaw('DELETE FROM fact_withdrawals'); });
  afterEach(() => { __setEmbedTransportForTests(null); resetGateway(); });
  afterAll(async () => { await close?.(); }, 60_000);

  const remember = (fact: string, more: Record<string, unknown> = {}) =>
    handleToolCall(engine, 'remember', { fact, entity: ENTITY, provenance: 'the user said so', ...more }) as Promise<{ id: string; status: string }>;
  const active = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY id')).map(row => row.fact);
  const recalled = async () => ((await handleToolCall(engine, 'recall', { entity: ENTITY, limit: 50 }) as { facts: Array<{ fact: string }> }).facts).map(row => row.fact).sort();

  for (const pair of DIFFERENT) for (const [first, second] of [pair, [pair[1], pair[0]] as const]) {
    test(`remember saves both and recall lists both: "${first}", then "${second}"`, async () => {
      expect([(await remember(first)).status, (await remember(second)).status, (await remember(second)).status]).toEqual(['inserted', 'inserted', 'duplicate']);
      expect(await active()).toEqual([first, second]);
      expect(await recalled()).toEqual([first, second].sort());
    }, 60_000);
  }

  for (const [first, second] of SAME) test(`control: still one fact: "${first}" and "${second}"`, async () => {
    expect([(await remember(first)).status, (await remember(second)).status]).toEqual(['inserted', 'duplicate']);
    expect(await active()).toEqual([first]);
  }, 60_000);

  test('remember does not end the opposite fact as an older version when their embeddings are close', async () => {
    configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test-key' } });
    await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${MODEL}@${DIMS}`]: 0.95 }));
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => [1, ...new Array<number>(DIMS - 1).fill(0)]) })) as never);
    const [first, second] = DIFFERENT[0];
    expect([(await remember(first)).status, (await remember(second)).status]).toEqual(['inserted', 'inserted']);
    expect(await active()).toEqual([first, second]);
    // Control: another number is still taken for the newer version, as before.
    expect(await remember('Operating margin was 15% in 2026')).toMatchObject({ status: 'superseded' });
  }, 60_000);

  test('a remote agent saves and recalls both too', async () => {
    const ctx = { engine, config: { engine: engine.kind }, remote: true, dryRun: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} } } as never;
    const pair = DIFFERENT[1];
    for (const fact of pair) expect(await operationsByName.remember!.handler(ctx, { fact, entity: ENTITY, provenance: 'the user said so' })).toMatchObject({ status: 'inserted' });
    const { facts } = await operationsByName.recall!.handler(ctx, { entity: ENTITY, limit: 50 }) as { facts: Array<{ fact: string }> };
    expect(facts).toHaveLength(2);
    for (const fact of pair) expect(facts.filter(row => row.fact.includes(fact))).toHaveLength(1);
  }, 60_000);

  test('an agent on the small tool lists can end both once the user agreed', async () => {
    // A forget tells signs apart (forget-signs.test.ts), not a comma. `remember` takes these two for one, so they are inserted.
    const pair = ['Alice Example said no, more tests are needed.', 'Alice Example said no more tests are needed.'] as const;
    const insert = (fact: string) => engine.insertFact({ fact, kind: 'fact', entity_slug: ENTITY, visibility: 'world', source: 'user-manual' }, { source_id: 'default' });
    const [first, second] = [String((await insert(pair[0])).id), String((await insert(pair[1])).id)];
    for (const surface of ['starter', 'core'] as const) {
      const call = (more: Record<string, unknown>) => dispatchToolCall(engine, 'forget', { fact_id: first, ...more }, { remote: true, transport: 'stdio', surface, sourceId: 'default' } as never);
      const refused = await call({});
      expect([surface, refused.isError, JSON.stringify(refused.content).includes('claim_similar')]).toEqual([surface, true, true]);
      if (surface === 'starter') expect(await active()).toEqual([...pair]);
      else {
        expect((await call({ also: [second] })).isError ?? false).toBe(false);
        expect(await active()).toEqual([]);
      }
    }
    expect(paramCallable(operationsByName.forget!, 'also', 'starter')).toBe(true);
  }, 60_000);

  test('remember with replaces corrects a wrong sign', async () => {
    const [wrong, right] = DIFFERENT[0];
    const { id } = await remember(wrong);
    expect(await remember(right, { replaces: id })).toMatchObject({ status: 'superseded', superseded_fact_id: id });
    expect(await active()).toEqual([right]);
  }, 60_000);

  test('a fact with an entity replaces its own unlinked copy, never the opposite one', async () => {
    const [first, second] = DIFFERENT[0];
    await remember(first, { entity: undefined });
    expect(await remember(second)).toMatchObject({ status: 'inserted' });
    expect(await active()).toEqual([first, second]);
    expect(await remember(first)).toMatchObject({ status: 'superseded' });
    expect(await active()).toEqual([second, first]);
  }, 60_000);

  test('a capture hook keeps the opposite fact and drops a copy', async () => {
    const [first, second] = DIFFERENT[0];
    await remember(first);
    const kept = await applyCaptureDedup({ engine, sourceId: 'default', lane: 'hook:writeback', sessionId: null, anchor: new Date() },
      [second, first].map(fact => ({ fact, entity_slug: ENTITY })), 'world', async entity => entity ?? null);
    expect(kept.kept.map(row => row.fact)).toEqual([second]);
    expect(kept.duplicateIds).toHaveLength(1);
  }, 60_000);

  test('reading a conversation again keeps a fact whose opposite was replaced earlier', async () => {
    const [replaced, opposite] = DIFFERENT[0];
    const row = (fact: string) => ({ fact, kind: 'fact' as const, entity_slug: ENTITY, visibility: 'world' as const, source: CONVERSATION_FACTS_SOURCE_PREFIX, confidence: 1, valid_from: null });
    const { ids: [newer] } = await engine.insertFacts([{ ...row('Alice Example checked the margin'), row_num: 1, source_markdown_slug: ENTITY }], { source_id: 'default' });
    const { ids: [old] } = await engine.insertFacts([{ ...row(replaced), row_num: 1, source_markdown_slug: 'conversations/margin' }], { source_id: 'default' });
    await engine.executeRaw('UPDATE facts SET expired_at = now(), superseded_by = $2 WHERE id = $1', [old, newer]);
    const result = await engine.transaction(tx => replaceConversationFacts(tx, 'default', 'conversations/margin', [row(replaced), row(opposite)] as never));
    expect([result.inserted, [...result.superseded]]).toEqual([1, [0]]);
    expect(await active()).toEqual(['Alice Example checked the margin', opposite]);
  }, 60_000);
});
