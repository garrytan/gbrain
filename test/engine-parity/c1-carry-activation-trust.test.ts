/**
 * C1 carry parity: activation control (eligibility/activation.ts) reads each candidate row's trust through the typed
 * members `readPageTrustRows` and `readRowTrustRows`, so proactive surfaces keep the same facts and pages on every engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `activationVerdicts` returns a verdict for each named fact and page, with `fenced` and its page slug on a
 *    fence row of `## Facts`; `partitionForActivation` keeps the named fact and page ids; the hot-memory read a tool
 *    call carries (facts/meta-hook.ts) shows the same fact ids. The same ids on PGLite, Postgres and Rust.
 *  - Regression: activationVerdicts ran its own SQL text through `executeRaw`; a Rust brain refuses raw SQL, and
 *    partitionForActivation turned that refusal into "keep nothing", so hot memory on Rust was always empty with no sign.
 *  - Why existing coverage misses it: the activation tests run on PGLite and Postgres only, where raw SQL serves.
 *  - Seam: the three exports alone, then getBrainHotMemoryMeta as a tool call reaches it.
 *
 * Named limit (Rust, journal-owned): a local `remember` stops before it writes, on the raw SQL of the write-request
 * identity check (persistence/journal.ts assertPageRequestIdentity), so the remember-then-forget case ends on that typed
 * refusal on Rust until the journal lane's tree merges; there it must match PGLite.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { activationVerdicts, partitionForActivation } from '../../src/core/eligibility/activation.ts';
import { __resetHotMemoryCacheForTests, getBrainHotMemoryMeta } from '../../src/core/facts/meta-hook.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
afterAll(() => resetGateway());

const ALICE = 'people/alice-example';
const CHAT = 'meetings/chat-a';
// Two fence rows of the chat page's `## Facts` table and one fact with no fence row.
const TEA = 'Prefers green tea in the morning.';
const BOAT = 'Owns a small sailing boat.';
const BIKE = 'Rides a bike to work.';

interface Seeded { alice: number; chat: number; tea: number; boat: number; bike: number }

async function seed(engine: BrainEngine): Promise<Seeded> {
  await engine.putPage(ALICE, { type: 'person' as const, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', timeline: '' });
  await engine.putPage(CHAT, { type: 'note', title: 'Chat A', compiled_truth: 'Chat notes.', timeline: '', frontmatter: {} });
  const fence = (text: string, row: number) => ({ fact: text, entity_slug: ALICE, visibility: 'world', source: 'fixture', embedding: null,
    valid_from: new Date('2024-03-01T00:00:00Z'), source_markdown_slug: CHAT, row_num: row }) as never;
  const { ids: [tea, boat] } = await engine.insertFacts([fence(TEA, 1), fence(BOAT, 2)], { source_id: 'default' });
  const { id: bike } = await engine.insertFact({ fact: BIKE, entity_slug: ALICE, visibility: 'world', source: 'fixture' } as never, { source_id: 'default' });
  const alice = (await engine.getPage(ALICE, { sourceId: 'default' }))!.id;
  const chat = (await engine.getPage(CHAT, { sourceId: 'default' }))!.id;
  return { alice: Number(alice), chat: Number(chat), tea: tea!, boat: boat!, bike };
}

/** Each id named by its row, so a test reads which row an arm kept, not only that the arms agree. */
const names = (s: Seeded) => new Map<number | string, string>([[`facts:${s.tea}`, 'tea'], [`facts:${s.boat}`, 'boat'], [`facts:${s.bike}`, 'bike'],
  [`pages:${s.alice}`, 'alice'], [`pages:${s.chat}`, 'chat']]);

describe('engine parity: activation control reads row trust through typed members', () => {
  parityTest('activationVerdicts gives each named fact and page its verdict, with the fence row and its page on a fenced fact', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'getPage', 'readRowTrustRows', 'readPageTrustRows'],
  }, async (engine) => {
    const s = await seed(engine);
    const verdicts = await activationVerdicts(engine, [{ table: 'facts', id: s.tea }, { table: 'facts', id: s.boat }, { table: 'facts', id: s.bike },
      { table: 'pages', id: s.alice }, { table: 'pages', id: s.chat }], {});
    const byName = Object.fromEntries([...verdicts].map(([key, v]) => [names(s).get(key) ?? key, v]));
    expect(Object.keys(byName).sort()).toEqual(['alice', 'bike', 'boat', 'chat', 'tea']);
    const fenceOf = (n: string) => ({ fenced: byName[n]!.fenced, slug: byName[n]!.sourceMarkdownSlug, suppressed: byName[n]!.suppressed, belowFloor: byName[n]!.belowFloor });
    expect({ tea: fenceOf('tea'), boat: fenceOf('boat'), bike: fenceOf('bike'), alice: fenceOf('alice') }).toEqual({
      tea: { fenced: true, slug: CHAT, suppressed: false, belowFloor: false },
      boat: { fenced: true, slug: CHAT, suppressed: false, belowFloor: false },
      bike: { fenced: undefined, slug: undefined, suppressed: false, belowFloor: false },
      alice: { fenced: undefined, slug: undefined, suppressed: false, belowFloor: false },
    });
    return byName;
  });

  parityTest('partitionForActivation keeps the named fact and page ids, in order, and withholds none', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'getPage', 'readRowTrustRows', 'readPageTrustRows'],
  }, async (engine) => {
    const s = await seed(engine);
    const facts = await partitionForActivation(engine, [s.bike, s.tea, s.boat], id => ({ table: 'facts', id }), {});
    const pages = await partitionForActivation(engine, [s.chat, s.alice], id => ({ table: 'pages', id }), {});
    const got = {
      facts: facts.kept.map(k => ({ id: k.item, fenced: k.fenced ?? false, slug: k.sourceMarkdownSlug ?? null })), factsWithheld: facts.withheld,
      pages: pages.kept.map(k => k.item), pagesWithheld: pages.withheld,
    };
    expect(got).toEqual({
      facts: [{ id: s.bike, fenced: false, slug: null }, { id: s.tea, fenced: true, slug: CHAT }, { id: s.boat, fenced: true, slug: CHAT }], factsWithheld: 0,
      pages: [s.chat, s.alice], pagesWithheld: 0,
    });
    return { facts: got.facts.map(f => ({ ...f, id: names(s).get(`facts:${f.id}`) })), pages: got.pages.map(id => names(s).get(`pages:${id}`)) };
  });

  parityTest('the hot memory a tool call carries shows the same saved fact ids on every engine', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'getPage', 'setConfig', 'listFactsSince', 'readRowTrustRows'],
  }, async (engine) => {
    const s = await seed(engine);
    // A fresh brain has a trust policy generation; the reset brain gets one from the default activation setting.
    await engine.setConfig('trust.agent_activation', 'allow');
    __resetHotMemoryCacheForTests();
    const ctx = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default',
      logger: { info() {}, warn() {}, error() {} }, emitNotice: () => {} } as unknown as OperationContext;
    const meta = await getBrainHotMemoryMeta('search', ctx, { ttlMs: 0 });
    const facts = ((meta?.brain_hot_memory as { facts?: Array<{ id: number }> } | undefined)?.facts ?? []).map(f => f.id).sort((a, b) => a - b);
    expect(facts).toEqual([s.tea, s.boat, s.bike].sort((a, b) => a - b));
    return facts.map(id => names(s).get(`facts:${id}`));
  });

  parityTest('a local remember, then forget of the saved fact: the SQL engines expire it; Rust stops on the journal write-request read', {
    methods: ['putPage', 'executeRaw'],
  }, async (engine, backend) => {
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    await registerLocalWriter(engine, 'cli');
    await engine.putPage(ALICE, { type: 'person' as const, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', timeline: '' });
    // Each refused raw SQL read with the function that sent it (the direct, synchronous caller frame) and its table.
    const rawRefusals: Array<{ error: unknown; caller: string; table: string }> = [];
    const watched = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== 'executeRaw' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return (sql: string, params?: unknown[]) => {
        const caller = /at (?:async )?(\w+) /.exec(String(new Error().stack).split('\n').slice(2).join('\n'))?.[1] ?? '';
        return Promise.resolve().then(() => value.call(target, sql, params)).catch((error: unknown) => {
          rawRefusals.push({ error, caller, table: /FROM (\w+)/.exec(sql)?.[1] ?? '' });
          throw error;
        });
      };
    } });
    const ctx = { engine: watched, remote: false, sourceId: 'default', config: { engine: backend, embedding_disabled: true }, dryRun: false,
      logger: { info() {}, warn() {}, error() {} }, emitNotice: () => {} } as unknown as OperationContext;
    const call = (name: string, params: Record<string, unknown>) =>
      operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, unknown>>;
    try {
      const saved = await call('remember', { fact: TEA, entity: ALICE, provenance: 'parity fixture' }).catch((error: unknown) => {
        if (backend !== 'rust') throw error;
        // The verb answers `unavailable`; the refusal under it names the journal read it stopped on.
        expect({ code: (error as { code?: string }).code, names: /executeRaw/.test(String((error as Error).message)),
          refused: rawRefusals.map(r => ({ code: (r.error as { code?: string }).code, caller: r.caller, table: r.table })) })
          .toEqual({ code: 'unavailable', names: true,
            refused: [{ code: 'engine_capability_missing', caller: 'assertPageRequestIdentity', table: 'persistence_topology_changes' }] });
        throw rawRefusals[0]!.error;
      });
      if (backend === 'rust') throw new Error('Rust remember now writes: replace this limit with the PGLite answer');
      const id = String(saved.fact_id ?? saved.id);
      const forgot = await call('forget', { fact_id: id });
      const after = await engine.listFactsSince('default', new Date(0), { activeOnly: true, limit: 10 });
      expect({ status: saved.status, forgot: forgot.expired ?? forgot.status, active: after.map(f => f.fact) }).toEqual({ status: 'inserted', forgot: true, active: [] });
      return { status: saved.status, active: after.length };
    } finally { await disposePersistenceConsumer(engine).catch(() => {}); }
  });
});

test('the Rust arm compares every activation case with PGLite and refuses only the journal-owned remember', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-activation-trust.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 1, diverged: 0 });
});
