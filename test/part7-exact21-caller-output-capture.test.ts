/**
 * Caller-output capture for the Exact-21 7.1 reconcile trio: the callers in
 * facts/reconcile-watermark.ts must reach the typed member with the exact
 * master argument vector and return its result unchanged. Cross-engine byte
 * identity of the members themselves is proven by test/engine-parity/part7-exact21.test.ts.
 */
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as reconcile from '../src/core/facts/reconcile-watermark.ts';
import * as gonePageFacts from '../src/core/facts/gone-page-facts.ts';
import * as heldMove from '../src/core/facts/held-fact-move.ts';
import * as writeback from '../src/core/facts/writeback-settings.ts';
import { runFactsPipeline } from '../src/core/facts/backstop.ts';

const hash = (value: unknown) => createHash('sha256').update(Buffer.from(JSON.stringify(value))).digest('hex');

test('settleFactsReconcile delegates to the typed member with the master argument vector', async () => {
  const typed: unknown[][] = [];
  const engine = { settleFactsReconcile: async (...args: unknown[]) => { typed.push(args); } } as never;
  await reconcile.settleFactsReconcile(engine, 'synthetic-source', 'notes/caller-output', 'complete', 'r1');
  await reconcile.settleFactsReconcile(engine, 'synthetic-source', 'notes/caller-output', 'deferred');
  expect(typed).toEqual([['synthetic-source', 'notes/caller-output', 'complete', 'r1'], ['synthetic-source', 'notes/caller-output', 'deferred', undefined]]);
});

test('lockReconcileRevision passes the typed boolean through unchanged', async () => {
  const typed: unknown[][] = [];
  const engine = { lockReconcileRevision: async (...args: unknown[]) => { typed.push(args); return true; } } as never;
  expect(await reconcile.lockReconcileRevision(engine, 'synthetic-source', 'notes/caller-output', 'r1')).toBe(true);
  expect(typed).toEqual([['synthetic-source', 'notes/caller-output', 'r1']]);
});

test('selectFactsReconcileDrain passes the typed slugs through unchanged', async () => {
  const typed: unknown[][] = [];
  const slugs = ['notes/caller-output-a', 'notes/caller-output-b'];
  const engine = { selectFactsReconcileDrain: async (...args: unknown[]) => { typed.push(args); return slugs; } } as never;
  const output = await reconcile.selectFactsReconcileDrain(engine, 'synthetic-source', { pageLimit: 2, budgetMs: 1_000 });
  expect(output).toBe(slugs);
  expect(hash(output)).toBe(hash(slugs));
  expect(typed).toEqual([['synthetic-source', { pageLimit: 2, budgetMs: 1_000 }]]);
});

test('selectFactsReconcileDrain forwards the empty default options object', async () => {
  const typed: unknown[][] = [];
  const engine = { selectFactsReconcileDrain: async (...args: unknown[]) => { typed.push(args); return []; } } as never;
  expect(await reconcile.selectFactsReconcileDrain(engine, 'synthetic-source', {})).toEqual([]);
  expect(typed).toEqual([['synthetic-source', {}]]);
});

// --- 7.1b: the purge expire, held-move reads and lock members ---

test('expireGonePageFacts delegates to the typed member with the paired source id and slug vectors', async () => {
  const typed: unknown[][] = [];
  const engine = { expireFactsOfGonePages: async (...args: unknown[]) => { typed.push(args); } } as never;
  await gonePageFacts.expireGonePageFacts(engine, [{ source_id: 's1', slug: 'notes/a' }, { source_id: 's2', slug: 'notes/b' }]);
  await gonePageFacts.expireGonePageFacts(engine, []); // no gone pages: the caller sends nothing
  expect(typed).toEqual([[['s1', 's2'], ['notes/a', 'notes/b']]]);
});

test('holdingHome reaches heldEntityPageDeleted with the master argument vector', async () => {
  const typed: unknown[][] = [];
  const engine = {
    kind: 'pglite',
    getWorktreeBinding: async () => ({ canonical_git: true }),
    getConfig: async () => 'true', // write-through on
    heldEntityPageDeleted: async (...args: unknown[]) => { typed.push(args); return true; },
  } as never;
  expect(await heldMove.holdingHome(engine, 'synthetic-source', 'people/example')).toBeNull(); // deleted page: its facts are not held
  expect(typed).toEqual([['synthetic-source', 'people/example']]);
});

test('heldFactTarget reaches heldTargetPageLive with the master argument vector', async () => {
  const typed: unknown[][] = [];
  const engine = { heldTargetPageLive: async (...args: unknown[]) => { typed.push(args); return true; } } as never;
  expect(await heldMove.heldFactTarget(engine, 'synthetic-source', 'people/example')).toEqual({ slug: 'people/example' });
  expect(typed).toEqual([['synthetic-source', 'people/example']]);
});

test('moveRuledSharedHeld reaches heldMoveDue with the master argument vector and moves nothing when not due', async () => {
  const typed: unknown[][] = [];
  const engine = { kind: 'pglite', getConfig: async () => undefined, heldMoveDue: async (...args: unknown[]) => { typed.push(args); return false; } } as never;
  expect(await heldMove.moveRuledSharedHeld(engine, 'synthetic-source')).toBeNull();
  expect(typed).toEqual([['synthetic-source']]);
});

test('writeAgentWriteback takes the typed advisory lock with the master key and writes through one transaction', async () => {
  const locked: unknown[][] = [];
  const written: Array<{ key: unknown; value: unknown }> = [];
  const engine = {
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(engine),
    lockAgentWritebackSetting: async (...args: unknown[]) => { locked.push(args); },
    getConfig: async () => null,
    setConfig: async (key: unknown, value: unknown) => { written.push({ key, value }); },
    executeRaw: async () => [], // the audit row's insert
  } as never;
  const { previous } = await writeback.writeAgentWriteback(engine, 'off', { actor: 'owner', client_id: null, transport: 'http' });
  expect(previous).toBeNull();
  expect(locked).toEqual([['memory.agent_writeback']]);
  expect(written).toEqual([{ key: 'memory.agent_writeback', value: 'off' }]);
});

test("the facts backstop's DB-only insert reaches lockSourceShared with the master source id", async () => {
  const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
  const { __setChatTransportForTests, resetGateway } = await import('../src/core/ai/gateway.ts');
  const { _resetWriteThroughCacheForTest } = await import('../src/core/write-through.ts');
  const { __resetFactsQueueForTests } = await import('../src/core/facts/queue.ts');
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    __setChatTransportForTests(async () => ({
      text: JSON.stringify({ facts: [{ fact: 'A subjectless exact-21 probe fact', kind: 'fact', entity: null, confidence: 1, notability: 'high' }] }),
      blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    }));
    const typed: unknown[][] = [];
    const proto = PGLiteEngine.prototype as unknown as { lockSourceShared: (...args: unknown[]) => Promise<unknown> };
    const originalLock = proto.lockSourceShared;
    proto.lockSourceShared = async (...args: unknown[]) => { typed.push(args); return []; };
    _resetWriteThroughCacheForTest();
    try {
      const result = await runFactsPipeline('turn text', { engine, sourceId: 'default', sessionId: null, source: 'sync:import', mode: 'inline', visibility: 'world' } as never);
      expect(result.inserted).toBe(1); // the DB-only fallback inserted through the gated writer
      expect(typed).toEqual([['default']]); // the shared row lock on the source, as master's executeRaw bound it
    } finally { proto.lockSourceShared = originalLock; }
  } finally {
    __setChatTransportForTests(null); resetGateway(); __resetFactsQueueForTests(); _resetWriteThroughCacheForTest();
    await engine.disconnect();
  }
});
