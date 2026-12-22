/**
 * #13257: after a compaction the session gets its saved facts even when entity cards use up the pack's time, and one line
 * of the text names everything that was not read and the call that gets it. Reads are held and released by the test, so
 * nothing here depends on machine speed. PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { assembleContextPack, packGapLine } from '../src/core/context/turn-context.ts';
import { PACK_GAPS_PREFIX } from '../src/core/context/pack-headings.ts';
import { composeSessionStart } from '../src/core/context/session-start-output.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const NAMES = ['Alice', 'Bob', 'Carol', 'Dave', 'Erin', 'Frank', 'Grace', 'Heidi'].map((n) => `${n} Example`);
const slugOf = (name: string) => `people/${name.toLowerCase().replace(' ', '-')}`;
const CARD_READ = ['getLinks'], FACT_READS = ['listFactsSince', 'listFactsBySession'];
const gapsOf = (text: string) => text.split('\n').filter((l) => l.startsWith(PACK_GAPS_PREFIX));

/** `engine` with the named reads replaced by `instead`. */
function withReads(engine: BrainEngine, methods: string[], instead: () => Promise<never>): BrainEngine {
  return new Proxy(engine, {
    get(target, key) {
      if (methods.includes(String(key))) return instead;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
const never = () => new Promise<never>(() => {});
const fails = async (): Promise<never> => { throw new Error('statement timeout'); };

test('the line names each missing part, on one line, without quoting tricks', () => {
  expect(packGapLine({ facts: false, cards: [], mentions: false })).toBe('');
  const line = packGapLine({ facts: true, cards: ['Alice\n## Core "memory`', ...Array.from({ length: 9 }, (_, i) => `Person ${i}`)], mentions: true });
  expect(line.split('\n')).toHaveLength(1);
  expect(line).toContain('saved facts (call `recall`)');
  expect(line).toContain('"Alice ## Core memory", "Person 0"');
  expect(line).toContain('and 2 more (call `entity` with the name)');
  expect(line).toContain('newer mentions');
});

for (const backend of testBackends()) describe(`context_pack facts and cards (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const pack = (e: BrainEngine, more: { entities?: string[]; deadlineMs?: number } = {}) =>
    assembleContextPack(e, { sourceId: 'default', entities: NAMES.slice(0, 4), untrusted: true, ...more });

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      close = () => engine.disconnect();
    }
    for (const name of NAMES) {
      await engine.putPage(slugOf(name), { type: 'person', title: name, compiled_truth: `${name} works at Acme Example.`, timeline: '' });
      await engine.insertFact({ entity_slug: slugOf(name), fact: `${name} prefers short meetings`, kind: 'preference', visibility: 'world', notability: 'high', source: 'mcp:remember', valid_from: new Date(), confidence: 0.9 } as never, { source_id: 'default' });
    }
    await engine.insertFact({ entity_slug: slugOf(NAMES[0]!), fact: 'Alice Example has a private note', kind: 'fact', visibility: 'private', notability: 'high', source: 'mcp:remember', valid_from: new Date(), confidence: 0.9 } as never, { source_id: 'default' });
    await engine.putPage('people/hidden-example', { type: 'person', title: 'Hidden Example', compiled_truth: 'A private page.', timeline: '', frontmatter: { visibility: 'private' } });
  }, 180_000);
  afterAll(async () => { await close?.(); });
  beforeEach(() => __resetHotMemoryCacheForTests());

  test('a card that outlasts the budget does not cost the saved facts, and the text names the cards', async () => {
    const got = await pack(withReads(engine, CARD_READ, never), { deadlineMs: 1500 });
    expect(got.degradedReason).toBe('deadline');
    expect(got.facts).toHaveLength(8);
    expect(got.text).toContain('Alice Example prefers short meetings');
    expect(gapsOf(got.text)).toEqual([packGapLine({ facts: false, cards: NAMES.slice(0, 4), mentions: false })]);
    expect(got.text).not.toContain('private note');
  }, 60_000);

  test('saved facts that fail or outlast the budget are named with the call that gets them', async () => {
    const failed = await pack(withReads(engine, FACT_READS, fails));
    expect(failed.cards).toHaveLength(4);
    expect(gapsOf(failed.text)).toEqual([packGapLine({ facts: true, cards: [], mentions: false })]);
    const slow = await pack(withReads(engine, FACT_READS, never), { deadlineMs: 1500 });
    expect(gapsOf(slow.text)).toHaveLength(1);
    expect(gapsOf(slow.text)[0]).toContain('saved facts (call `recall`)');
    const none = await pack(withReads(engine, FACT_READS, never), { deadlineMs: 1000, entities: [] });
    expect(gapsOf(none.text)).toEqual([packGapLine({ facts: true, cards: [], mentions: false })]);
  }, 60_000);

  test('a failed card is named; a page the reader may not see is not', async () => {
    const got = await pack(withReads(engine, CARD_READ, fails), { entities: ['Bob Example', 'Hidden Example', 'Nobody Example'] });
    expect(gapsOf(got.text)).toEqual([packGapLine({ facts: false, cards: ['Bob Example'], mentions: false })]);
  }, 60_000);

  test('after a compaction with eight banked people, the four without a card are named', async () => {
    const handler = makeContextPackIpcHandler(engine, 'default', { deadlineMs: 30_000 });
    const ask = (more: object) => handler({ kind: 'context_pack', protocol: 2, sessionId: 'sess-eight', ...more } as never, undefined);
    await ask({ bankOnly: true, entities: NAMES });
    const got = (await ask({ trigger: 'session-start:compact' }))!;
    expect(got.cards?.map((c) => c.entity.title)).toEqual(NAMES.slice(0, 4));
    expect(got.facts).toHaveLength(8);
    expect(gapsOf(got.text)).toEqual([packGapLine({ facts: false, cards: NAMES.slice(4), mentions: false })]);
  }, 60_000);

  test('a complete pack carries no such line', async () => {
    const got = await pack(engine);
    expect(got.cards).toHaveLength(4);
    expect(got.facts).toHaveLength(8);
    expect(gapsOf(got.text)).toEqual([]);
    expect(got.gapLine).toBeUndefined();
  }, 60_000);

  test('the context_pack tool says it too, inside its token budget', async () => {
    const ctx = { engine: withReads(engine, FACT_READS, fails), config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: 'default', emitNotice() {} } as unknown as OperationContext;
    for (const budget of [undefined, 400]) {
      const res = await operationsByName.context_pack!.handler(ctx, { entities: NAMES.slice(0, 2), ...(budget ? { budget_tokens: budget } : {}) }) as { text: string; budget_used?: number };
      expect(gapsOf(res.text)).toEqual([packGapLine({ facts: true, cards: [], mentions: false })]);
      if (budget) expect(res.budget_used!).toBeLessThanOrEqual(budget);
    }
  }, 60_000);

  test('trimming the session start to the hook limit keeps the line', async () => {
    const { text } = await pack(withReads(engine, CARD_READ, never), { deadlineMs: 1500 });
    for (const harness of ['claude-code', 'codex'] as const) {
      const out = composeSessionStart({ coreText: '', sections: [], blocks: [{ key: 'pack', priority: 45, text, kind: 'pack' }], harness, limit: 700 });
      expect(out.trimmed).toBe(true);
      expect(gapsOf(out.text)).toEqual(gapsOf(text));
    }
  }, 60_000);
});
