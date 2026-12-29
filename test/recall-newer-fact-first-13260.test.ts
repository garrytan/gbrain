/**
 * #13260: two open facts about one person or company answer the same question ("Alice works at Acme", then "Alice is at
 * Globex these days"). Recall's question ranking and search's saved facts put the newer one first, also with `limit: 1`
 * and when it shares no word with the question; an unrelated newer fact stays below, and so does any newer fact when the
 * question is about the past or about the older value by name.
 * PGLite (no git), and Postgres through test/e2e/recall-newer-fact-first-13260-postgres.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { newerValuesFirst } from '../src/core/facts/newer-value.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { matchingSavedFacts } from '../src/core/search/saved-facts-match.ts';
import { isolatedPersistencePostgres, persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PERSON = 'people/alice-example';
const COMPANY = 'companies/acme-example';
interface Topic { entity: string; dimension: string; value: string; fact: string; asks: string; asksWithoutName: string }
const JOB: Topic = { entity: PERSON, dimension: 'employer', value: 'Initech', fact: 'Alice Example works at Initech.', asks: 'Where does Alice Example work?', asksWithoutName: 'Where does she work?' };
const HOME: Topic = { entity: PERSON, dimension: 'location', value: 'Berlin', fact: 'Alice Example lives in Berlin.', asks: 'Where does Alice Example live?', asksWithoutName: 'Where does she live?' };
const HQ: Topic = { entity: COMPANY, dimension: 'location', value: 'Berlin', fact: 'Acme Example is headquartered in Berlin.', asks: 'Where is Acme Example headquartered?', asksWithoutName: 'Where is it headquartered?' };
const PLAN: Topic = { entity: COMPANY, dimension: 'plan', value: 'Enterprise', fact: 'Acme Example is on the Enterprise plan.', asks: 'What plan is Acme Example on?', asksWithoutName: 'What plan is it on?' };
const TITLE: Topic = { entity: PERSON, dimension: 'role', value: 'VP of Sales', fact: 'Alice Example is VP of Sales.', asks: 'What is the role of Alice Example?', asksWithoutName: 'What is her role?' };
const BOSS: Topic = { entity: PERSON, dimension: 'manager', value: 'Bob Example', fact: 'Alice Example reports to Bob Example.', asks: 'Who does Alice Example report to?', asksWithoutName: 'Who does she report to?' };
const TEAM: Topic = { entity: PERSON, dimension: 'team', value: 'Growth', fact: 'Alice Example is on the Growth team.', asks: 'What team is Alice Example on?', asksWithoutName: 'What team is she on?' };
const STAGE: Topic = { entity: COMPANY, dimension: 'status', value: 'Seed', fact: 'Acme Example is at the Seed stage.', asks: 'What stage is Acme Example at?', asksWithoutName: 'What stage is it at?' };
const VENDOR: Topic = { entity: COMPANY, dimension: 'vendor', value: 'Stripe', fact: 'Stripe is the main vendor of Acme Example.', asks: 'What vendor does Acme Example use?', asksWithoutName: 'What vendor does it use?' };
const LEAD: Topic = { entity: COMPANY, dimension: 'lead', value: 'Dana Example', fact: 'Dana Example leads Acme Example.', asks: 'Who leads Acme Example?', asksWithoutName: 'Who leads it?' };
const PAY: Topic = { entity: PERSON, dimension: 'compensation', value: '$100k', fact: 'The salary of Alice Example is $100k.', asks: 'What is the salary of Alice Example?', asksWithoutName: 'What is her salary?' };

const NEWER_ANSWERS: Array<[Topic, string[]]> = [
  [JOB, [
    'Alice Example is at Globex these days.', 'Globex hired Alice Example.', 'Alice Example started at Globex this week.', 'Alice Example joined Globex in Berlin.', 'She joined Globex.',
    'Alice Example works at Globex with her friend Bob.', 'Alice Example left Initech.', 'Alice Example no longer works at Initech.',
  ]],
  [HOME, ['Alice Example bought a flat in Lisbon and settled there.', 'Alice Example moved to Lisbon for a new role.', 'Alice Example is based in Lisbon.']],
  [HQ, ['Acme Example moved to Lisbon.', "Acme Example's headquarters are in Lisbon."]],
  [PLAN, ['Acme Example is on Pro as of this month.', 'Acme Example is on the Pro plan.']],
  [TITLE, ['Alice Example is the new CRO.', 'Alice Example is now a director at Initech.']],
  [BOSS, ['Alice Example reports to Carol Example.', "Alice Example's manager is Carol Example."]],
  [TEAM, ['Alice Example is part of the Platform team.', 'Alice Example joined the Platform team working on search.']],
  [STAGE, ['Acme Example raised its Series A.', 'Acme Example is now in beta.']],
  [VENDOR, ['Acme Example now uses Adyen.', 'Adyen is the main vendor of Acme Example.']],
  [LEAD, ['Carol Example leads Acme Example.', 'Acme Example is led by Carol Example.']],
  [PAY, ['Alice Example earns $140k.', 'Her salary is $140k.']],
];
const NEWER_BUT_UNRELATED: Array<[Topic, string[]]> = [
  [JOB, [
    'Alice Example left Monday for Porto.', 'Alice Example joined Carol Example for dinner.', 'Alice Example works on Saturdays.', 'Alice Example worked at Hooli in 2019.', 'Alice Example joined Hooli in 2019.',
    'Alice Example might join Globex.', 'Alice Example will join Globex in May.', "Alice Example's sister works at Globex.", 'Alice Example met Bob, who works at Globex.', 'Alice Example said Bob works at Globex.', 'Alice Example hired Bob Example.',
  ]],
  [HOME, ['Alice Example travelled to Lisbon.', "Alice Example's brother lives in Lisbon.", "Alice Example's team is based in Lisbon.", 'Alice Example moved to Lisbon for the summer.']],
  [HQ, ['Acme Example moved to Google Workspace.', 'Acme Example has customers based in Lisbon.']],
  [PLAN, ['Acme Example switched to free shipping.', 'Acme Example is on the marathon training plan.']],
  [TITLE, ['Alice Example was named Employee of the Year.', 'Alice Example is hiring an engineer.', "Alice Example is Bob's manager."]],
  [BOSS, ["Alice Example's manager is on holiday.", 'Alice Example now reports to work at nine.', 'Bob Example reports to Alice Example.']],
  [TEAM, ['Alice Example is on the debate team.', 'Alice Example joined the Platform team for lunch.', 'Alice Example is in the same division as Bob.']],
  [STAGE, ['Acme Example is closed on Sundays.', 'Acme Example is active on social media.']],
  [VENDOR, ['Acme Example now uses Slack.', 'Acme Example uses English at work.']],
  [LEAD, ['Acme Example leads the market.', 'Dana Example leads the weekly call.']],
  [PAY, ['Alice Example makes 20 cakes a week.', "Bob Example's salary is $90k."]],
];

const row = (id: number, topic: Topic, fact: string, on: string, more: Record<string, unknown> = {}) =>
  ({ id, source_id: 'default', entity_slug: topic.entity as string | null, fact, valid_from: on, dimension: null as string | null, ...more });
const order = (question: string, older: ReturnType<typeof row>, ...newer: Array<ReturnType<typeof row>>) => newerValuesFirst(question, [older, ...newer]).map(f => f.id);

describe('#13260 newerValuesFirst', () => {
  for (const [topic, sentences] of NEWER_ANSWERS) for (const later of sentences) test('newer answer first: ' + later, () => {
    for (const dimension of [topic.dimension, null]) expect(order(topic.asks, row(1, topic, topic.fact, '2026-01-10', { dimension }), row(2, topic, later, '2026-03-10'))).toEqual([2, 1]);
  });
  for (const [topic, sentences] of NEWER_BUT_UNRELATED) for (const later of sentences) test('unrelated fact stays below: ' + later, () => {
    for (const dimension of [topic.dimension, null]) expect(order(topic.asks, row(1, topic, topic.fact, '2026-01-10', { dimension }), row(2, topic, later, '2026-03-10'))).toEqual([1, 2]);
  });

  const old = row(1, JOB, JOB.fact, '2026-01-10');
  const now = 'Alice Example is at Globex these days.';
  test('several newer answers come newest first, and a fact the ranking left out joins at its place', () => {
    const between = row(2, JOB, 'Alice Example joined Hooli.', '2026-02-10'), latest = row(3, JOB, now, '2026-03-10');
    expect(order(JOB.asks, old, between, latest)).toEqual([3, 2, 1]);
    expect(newerValuesFirst(JOB.asks, [old, between], [latest]).map(f => f.id)).toEqual([3, 2, 1]);
    expect(newerValuesFirst(JOB.asks, [old], [row(4, JOB, 'Alice Example left Monday for Porto.', '2026-04-10')]).map(f => f.id)).toEqual([1]);
  });
  test('an older fact, another entity, another source, lower trust or an assistant guess never goes first', () => {
    expect(order(JOB.asks, old, row(2, JOB, now, '2025-12-10'))).toEqual([1, 2]);
    expect(order(JOB.asks, old, row(2, JOB, now, '2026-03-10', { entity_slug: 'people/bob-example' }))).toEqual([1, 2]);
    expect(order(JOB.asks, old, row(2, JOB, now, '2026-03-10', { source_id: 'other' }))).toEqual([1, 2]);
    expect(order(JOB.asks, { ...old, trust_tier: 'operator_curated' } as typeof old, row(2, JOB, now, '2026-03-10', { trust_tier: 'external_untrusted' }))).toEqual([1, 2]);
    expect(order(JOB.asks, old, row(2, JOB, now, '2026-03-10', { attributed_to: 'assistant' }))).toEqual([1, 2]);
  });
  test('a question that names the older value keeps it first', () => {
    expect(order('When did Alice Example join Initech?', old, row(2, JOB, now, '2026-03-10'))).toEqual([1, 2]);
  });
  const both = 'Alice Example works at Initech and lives in Berlin.';
  for (const dimension of ['employer', 'location', null]) test('only a newer answer to what was asked goes first, slot on the older fact: ' + dimension, () => {
    const older = row(1, JOB, both, '2026-01-10', { dimension }), job = row(2, JOB, now, '2026-03-10'), home = row(3, JOB, 'Alice Example is based in Lisbon.', '2026-03-11');
    for (const asks of [JOB.asks, JOB.asksWithoutName, "What is Alice Example's job?", 'Which company does Alice Example work for?']) expect(order(asks, older, home, job), asks).toEqual([2, 1, 3]);
    for (const asks of [HOME.asks, HOME.asksWithoutName, 'Which city is Alice Example in?']) expect(order(asks, older, job, home), asks).toEqual([3, 1, 2]);
    for (const asks of ['Which town is Alice Example in?', 'What school did Alice Example attend?', 'What is the salary of Alice Example?']) expect(order(asks, older, job), asks).toEqual([1, 2]);
  });
  test('an older fact that says something else the question asks about keeps its place', () => {
    const dog = row(1, JOB, 'Alice Example works at Initech and has a dog named Rex.', '2026-01-10');
    for (const asks of ["What is the name of Alice Example's dog?", 'What dogs does Alice Example have?']) expect(order(asks, dog, row(2, JOB, now, '2026-03-10')), asks).toEqual([1, 2]);
    expect(order(JOB.asks, dog, row(2, JOB, now, '2026-03-10'))).toEqual([2, 1]);
  });
  test('a question that names no attribute gets the newer answer first', () => {
    for (const asks of ['Tell me about Alice Example.', 'What does Alice Example do for work?', "What's new with Alice Example?"]) expect(order(asks, old, row(2, JOB, now, '2026-03-10')), asks).toEqual([2, 1]);
    expect(order('What does Alice Example earn?', row(1, PAY, 'Alice Example earns $100k.', '2026-01-10'), row(2, PAY, 'Her salary is $140k.', '2026-03-10'))).toEqual([2, 1]);
  });
  test('stays cheap on many facts and hostile text', () => {
    const started = performance.now();
    const many = Array.from({ length: 300 }, (_, i) => row(i + 2, JOB, i % 2 ? 'Alice Example joined Company' + i + '.' : 'is a new '.repeat(110), '2026-02-' + String(1 + (i % 28)).padStart(2, '0')));
    newerValuesFirst(JOB.asks, [old, ...many]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

for (const backend of testBackends()) {
  describe('#13260 recall and search (' + backend + ')', () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    let dispose: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const template = await persistencePostgresTemplate(requirePostgresTestDatabase());
        const clone = await template.clone();
        engine = clone.engine; close = clone.close; dispose = template.dispose;
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      await engine.putPage(PERSON, { type: 'person' as never, title: 'Alice Example', compiled_truth: '# Alice Example', timeline: '', frontmatter: {} });
      await engine.putPage(COMPANY, { type: 'company' as never, title: 'Acme Example', compiled_truth: '# Acme Example', timeline: '', frontmatter: {} });
    }, 180_000);
    afterAll(async () => { await close?.(); await dispose?.(); }, 60_000);
    beforeEach(async () => { await engine.executeRaw('DELETE FROM facts', []); });

    async function say(topic: Topic, day: string, fact: string, more: { slot?: boolean; visibility?: string } = {}): Promise<void> {
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, confidence, notability, source, valid_from, dimension, value, value_hash, dim_status, attributed_to, source_markdown_slug) " +
        "VALUES ('default', $1, $2, $3, $4, 1, 'high', 'cli:extract-conversation-facts', $5::timestamptz, $6, $7, $8, $9, 'user', $10)",
        [topic.entity, fact, more.slot ? 'fact' : 'event', more.visibility ?? 'world', day + 'T10:00:00Z', more.slot ? topic.dimension : null, more.slot ? topic.value : null, more.slot ? valueHash(topic.value) : null, more.slot ? 'active' : null,
          topic.entity]);
    }
    const ctx = (remote: boolean): OperationContext => ({
      engine, config: { engine: engine.kind } as never, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, dryRun: false, sourceId: 'default', remote, emitResponseMeta() {},
    });
    /** A remote reader gets a fact from a conversation page inside a quote fence. */
    const unquoted = (fact: string) => /```text\n([\s\S]*?)\n```/.exec(fact)?.[1] ?? fact;
    const recall = async (params: Record<string, unknown>, remote = false) =>
      ((await operationsByName.recall!.handler(ctx(remote), params)) as { facts: Array<{ fact: string }> }).facts.map(f => unquoted(f.fact));
    const search = async (words: string, remote = false) => (await matchingSavedFacts(ctx(remote), { sourceId: 'default' }, words)).facts.map(f => f.fact);

    for (const [topic, later] of [[JOB, 'Alice Example is at Globex these days.'], [HOME, 'Alice Example bought a flat in Lisbon and settled there.'], [HQ, 'Acme Example moved to Lisbon.'], [PLAN, 'Acme Example is on Pro as of this month.']] as const) {
      for (const slot of [true, false]) test('the newer answer comes first, ' + (slot ? 'with' : 'without') + ' a slot on the older one: ' + later, async () => {
        await say(topic, '2026-01-10', topic.fact, { slot });
        await say(topic, '2026-03-10', later);
        for (const remote of [false, true]) {
          expect(await recall({ question: topic.asks }, remote)).toEqual([later, topic.fact]);
          expect(await recall({ question: topic.asks, limit: 1 }, remote)).toEqual([later]);
          expect(await recall({ entity: topic.entity, question: topic.asksWithoutName }, remote)).toEqual([later, topic.fact]);
          expect(await recall({ entity: topic.entity, question: topic.asksWithoutName, limit: 1 }, remote)).toEqual([later]);
          expect(await search(topic.asks, remote)).toEqual([later, topic.fact]);
        }
      }, 60_000);
    }

    test('newer answers that the words did not match all come back, not one in place of the others', async () => {
      await say(JOB, '2026-01-10', JOB.fact);
      await say(HOME, '2026-01-11', HOME.fact);
      await say(JOB, '2026-03-10', 'She joined Globex.');
      await say(HOME, '2026-03-11', 'She settled in Lisbon.');
      const asks = 'Where does Alice Example work, and where does Alice Example live?';
      for (const remote of [false, true]) {
        expect((await search(asks, remote)).sort()).toEqual([HOME.fact, JOB.fact, 'She joined Globex.', 'She settled in Lisbon.'].sort());
        expect((await recall({ entity: PERSON, question: asks }, remote)).sort()).toEqual([HOME.fact, JOB.fact, 'She joined Globex.', 'She settled in Lisbon.'].sort());
      }
    }, 60_000);

    test('a newer job does not push down the only fact that names the city', async () => {
      const both = 'Alice Example works at Initech and lives in Berlin.';
      await say(JOB, '2026-01-10', both);
      await say(JOB, '2026-03-10', 'Alice Example is at Globex these days.');
      for (const remote of [false, true]) {
        expect(await recall({ question: HOME.asks, limit: 1 }, remote)).toEqual([both]);
        expect((await search(HOME.asks, remote))[0]).toBe(both);
        expect(await recall({ question: JOB.asks, limit: 1 }, remote)).toEqual(['Alice Example is at Globex these days.']);
      }
    }, 60_000);

    test('an unrelated newer fact does not push the answer down', async () => {
      await say(JOB, '2026-01-10', JOB.fact, { slot: true });
      await say(JOB, '2026-03-10', 'Alice Example left Monday for Porto.');
      expect(await recall({ question: JOB.asks, limit: 1 })).toEqual([JOB.fact]);
      expect(await recall({ entity: PERSON, question: JOB.asksWithoutName })).toEqual([JOB.fact]);
      expect(await search(JOB.asks)).toEqual([JOB.fact]);
    }, 60_000);

    test('a question about the past keeps its order', async () => {
      await say(JOB, '2026-01-10', JOB.fact);
      await say(JOB, '2026-03-10', 'Alice Example is at Globex these days.');
      expect((await recall({ entity: PERSON, question: 'Where did Alice Example work before?', limit: 1 }))).toEqual([JOB.fact]);
    }, 60_000);

    test('a newer private fact stays hidden from a remote reader, who gets the older answer', async () => {
      await say(JOB, '2026-01-10', JOB.fact);
      await say(JOB, '2026-03-10', 'Alice Example is at Globex these days.', { visibility: 'private' });
      expect(await recall({ entity: PERSON, question: JOB.asksWithoutName }, true)).toEqual([JOB.fact]);
      expect(await search(JOB.asks, true)).toEqual([JOB.fact]);
      expect(await recall({ entity: PERSON, question: JOB.asksWithoutName, limit: 1 })).toEqual(['Alice Example is at Globex these days.']);
    }, 60_000);

    test('a newer fact outside the caller\'s filters is not added', async () => {
      await say(JOB, '2026-01-10', JOB.fact);
      await say(JOB, '2026-03-10', 'Alice Example is at Globex these days.');
      expect(await recall({ entity: PERSON, question: JOB.asks, grep: 'initech' })).toEqual([JOB.fact]);
    }, 60_000);
  });

  describe('#13260 through the CLI (' + backend + ')', () => {
    test('two remembered jobs: recall answers with the newer one and shows both dates', async () => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-13260-'));
      const postgres = backend === 'postgres' ? await isolatedPersistencePostgres(requirePostgresTestDatabase()) : undefined;
      const gbrain = async (...args: string[]) => {
        const r = await runCli(args, { home, cwd: home, timeoutMs: 120_000 });
        expect(r.exitCode, args[0] + '\n' + (postgres ? r.stderr.replaceAll(postgres.databaseUrl, '<database>') : r.stderr)).toBe(0);
        return r.stdout;
      };
      try {
        await gbrain('init', ...(postgres ? ['--url', postgres.databaseUrl] : ['--pglite']), '--no-embedding', '--non-interactive');
        await gbrain('remember', JOB.fact, '--entity', PERSON, '--provenance', 'fixture', '--valid-from', '2026-01-10');
        await gbrain('remember', 'Alice Example is at Globex these days.', '--entity', PERSON, '--provenance', 'fixture', '--valid-from', '2026-03-10');
        const top = JSON.parse(await gbrain('recall', PERSON, '--question', JOB.asksWithoutName, '--limit', '1', '--json')) as { facts: Array<{ fact: string; valid_from: string }> };
        expect(top.facts.map(f => [f.fact, f.valid_from.slice(0, 10)])).toEqual([['Alice Example is at Globex these days.', '2026-03-10']]);
        const text = await gbrain('recall', PERSON, '--question', JOB.asks);
        expect(text).toMatch(/\[2026-03-10\][^\n]*Globex these days[\s\S]*\[2026-01-10\][^\n]*works at Initech/);
      } finally {
        await postgres?.close();
        rmSync(home, { recursive: true, force: true });
      }
    }, 300_000);
  });
}
