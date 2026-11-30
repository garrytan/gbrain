/**
 * Write sampling inside a transaction (ruling EMBER-lane12:0055-PST, option C): a pilot write made inside a transaction is booked uncomparable
 * (`in_transaction`) and runs exactly as with sampling off. Nothing holds its statements, no preimage savepoint is opened on its transaction, and the shadow
 * never reads a caller's value in a way the bare driver would not.
 * 1. Protects: an in-transaction write is never held or sampled; a tagged statement's bound value with a throwing `build` getter is sent as the driver
 *    sends it (fix-check p13 finding 6); a putPage whose options carry a getter has it read only by the primary (finding 7); a transaction whose
 *    savepoint never answers still ends (finding 9's hang is unreachable).
 * 2. Regression it catches: the in-transaction statement hold and preimage savepoint (red at c644fe07be: a nested savepoint was opened, the getter
 *    ran in the shadow, the getter was read twice, and the transaction never ended).
 * 3. Existing coverage: test/helpers/shadow-write-compare-scenarios.ts pins the booking on real engines; nothing pinned these four with a fake driver.
 * 4. Seam: a fake postgres-kind engine (records what reaches its driver), with the real wrapShadowEngine and createWriteSampler at rate 1.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { createWriteSampler, samplePgliteWritesForTests } from '../src/shadow/write-capture.ts';
import type { WriteEvent } from '../src/shadow/write-compare.ts';

// The fake engine reports no postgres_admin, so the sampler treats it as PGLite, whose write sampling ships off (write-capture.ts PGLITE_SAMPLING_OFF):
// the test-only switch turns it back on, so a write reaches the in-transaction rule these tests pin.
beforeAll(() => samplePgliteWritesForTests(true));
afterAll(() => samplePgliteWritesForTests(false));

interface Fake {
  engine: BrainEngine;
  /** Calls of `transaction`, nested ones (savepoints) included. */
  transactions: number;
  /** Values the driver's tagged template received, in order. */
  bound: unknown[][];
  /** Reads the shadow's preimage would make on the fake. */
  reads: string[];
}

/** A postgres-kind engine: `sql` is a tagged template that records its values; `hangNested` makes a nested transaction never answer. */
function fakeEngine(opts: { hangNested?: boolean } = {}): Fake {
  const fake: Fake = { engine: undefined as unknown as BrainEngine, transactions: 0, bound: [], reads: [] };
  let depth = 0;
  const sql = Object.assign((_strings: TemplateStringsArray, ...values: unknown[]) => { fake.bound.push(values); return Promise.resolve([]); }, { options: {} });
  const engine = {
    kind: 'postgres',
    capabilities: new Set<string>(),
    get sql() { return sql; }, // an accessor, as on the real engine: the driver client keeps its own properties
    async setPageEmbeddingSignature(slug: string, o: { sourceId?: string; signature: string }) { await sql`UPDATE pages SET embedding_signature = ${o.signature} WHERE slug = ${slug}`; },
    async putPage(slug: string, _page: unknown, o?: { sourceId?: string }) { const source = o?.sourceId ?? 'default'; await sql`SELECT ${slug}, ${source}`; return { slug, knowledge_revision: 'r1' }; },
    async getPage(slug: string) { fake.reads.push(`getPage:${slug}`); return null; },
    async getLinks(slug: string) { fake.reads.push(`getLinks:${slug}`); return []; },
    async executeRaw(text: string) { fake.reads.push(`executeRaw:${text.slice(0, 20)}`); return []; },
    async transaction<T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
      fake.transactions++;
      if (depth > 0 && opts.hangNested) return new Promise<T>(() => {});
      depth++;
      try { return await fn(engine as unknown as BrainEngine); } finally { depth--; }
    },
    registerBeforeDisconnect() { return () => {}; },
  };
  fake.engine = engine as unknown as BrainEngine;
  return fake;
}

function wired(fake: Fake, rate: 0 | 1) {
  const inbox: WriteEvent[] = [];
  const sampler = createWriteSampler({ rate, send: (line) => { inbox.push(JSON.parse(line)); return true; }, active: () => true });
  const scope = spyOn(sampler, 'scope');
  const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
  return { inbox, scope, wrapped: wrapShadowEngine(fake.engine, sink, { sampleRate: 0, writes: sampler }) as BrainEngine };
}
const verdicts = (inbox: WriteEvent[]) => inbox.map((e) => `${e.op}:${e.outcome}:${(e as { reason?: string }).reason ?? ''}`);
const within = <T>(p: Promise<T>, ms: number): Promise<T | 'timed out'> => Promise.race([p, new Promise<'timed out'>((r) => { setTimeout(() => r('timed out'), ms); })]);

describe('write sampling inside a transaction (option C)', () => {
  test('a pilot write inside a transaction is booked in_transaction: no sampler scope, no preimage savepoint, no preimage read', async () => {
    const fake = fakeEngine();
    const { inbox, scope, wrapped } = wired(fake, 1);
    await wrapped.transaction(async (tx) => { await tx.setPageEmbeddingSignature('companies/acme-example', { sourceId: 'default', signature: 'one' } as never); });
    expect(verdicts(inbox)).toEqual(['setPageEmbeddingSignature:uncomparable:in_transaction']);
    expect(scope).not.toHaveBeenCalled();
    expect(fake.transactions).toBe(1); // the caller's own; no savepoint
    expect(fake.reads).toEqual([]);
    expect(fake.bound).toEqual([['one', 'companies/acme-example']]);
  });

  test('a bound value whose build getter throws reaches the driver as it is, without the getter running (finding 6)', async () => {
    let ran = 0;
    const value = {};
    Object.defineProperty(value, 'build', { enumerable: false, get() { ran++; throw new Error('getter ran'); } });
    for (const rate of [0, 1] as const) {
      const fake = fakeEngine();
      const { wrapped } = wired(fake, rate);
      await wrapped.transaction(async (tx) => { await (tx as unknown as { sql: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> }).sql`UPDATE pages SET frontmatter = ${value}`; });
      expect(fake.bound).toEqual([[value]]);
      expect(fake.bound[0]![0]).toBe(value);
    }
    expect(ran).toBe(0);
  });

  test('a putPage whose sourceId is a getter has it read as often as with sampling off (finding 7)', async () => {
    const reads: Record<number, number> = {};
    for (const rate of [0, 1] as const) {
      let n = 0;
      const o = {};
      Object.defineProperty(o, 'sourceId', { enumerable: true, get() { n++; return n === 1 ? 'default' : 'other'; } });
      const fake = fakeEngine();
      const { inbox, wrapped } = wired(fake, rate);
      await wrapped.transaction(async (tx) => { await tx.putPage('companies/acme-example', { type: 'company', title: 'Acme', compiled_truth: '' } as never, o as never); });
      reads[rate] = n;
      expect(fake.bound).toEqual([['companies/acme-example', 'default']]);
      if (rate) expect(verdicts(inbox)).toEqual(['putPage:uncomparable:in_transaction']);
    }
    expect(reads[1]).toBe(reads[0]!);
  });

  test('a transaction whose savepoint would never answer still ends: nothing waits on a preimage read (finding 9)', async () => {
    const fake = fakeEngine({ hangNested: true });
    const { inbox, wrapped } = wired(fake, 1);
    const out = await within(wrapped.transaction(async (tx) => { void tx.setPageEmbeddingSignature('companies/acme-example', { sourceId: 'default', signature: 'one' } as never); return 'done'; }), 2_000);
    expect(out).toBe('done');
    expect(verdicts(inbox)).toEqual(['setPageEmbeddingSignature:uncomparable:in_transaction']);
  }, 10_000);
});
