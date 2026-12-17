/**
 * A segmented page is embedded one batch of rows at a time: the provider call, on a metered page the settlement of its
 * reservation, then the install transaction. A connection dropped in either database step threw the batch's vectors
 * away, and the next run bought the same rows again. Runs on PGLite, and on Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { embedSegmentedPage, readSegmentedEmbedPage } from '../../src/core/page-body/segmented-embedding.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { segmentPage, unitVector } from '../helpers/segmented-chunks-fixture.ts';
import { testBackends } from '../helpers/test-backends.ts';

const SLUG = 'notes/segmented-connection-loss';
const ROWS = ['first row', 'second row', 'third row'];

const failure = (code: string, message = `write ${code} 192.0.2.1:5432`) => Object.assign(new Error(message), { code, errno: code, address: '192.0.2.1', port: 5432 });
const dropped = () => failure('CONNECTION_CLOSED');

type Member = 'transaction' | 'settlePageEmbeddingReservation';
/** What fails once the provider has answered: `times` calls of `member`, each before it runs or after it ran. */
interface Fault { member: Member; times: number; ran: boolean; error: () => Error }

for (const kind of testBackends()) describe(`segmented embedding across a lost connection [${kind}]`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      close = () => engine.disconnect();
    }
  }, 120_000);
  afterAll(async () => { await close?.(); });
  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw('DELETE FROM page_segment_texts');
    await engine.executeRaw('DELETE FROM page_embedding_budget');
    await engine.executeRaw("DELETE FROM gbrain_cycle_locks WHERE id LIKE 'embed-page:%'");
  });

  async function seed(bodyBytes?: number) {
    await segmentPage(engine, SLUG, { generation: 1, ...(bodyBytes ? { bodyBytes } : {}),
      occurrences: ROWS.map((text, i) => ({ id: i + 1, byteStart: i * 4096, genFrom: 1, chunks: [{ text: `The ${text}: herons wade in the marsh at dawn.` }] })) });
    return (await readSegmentedEmbedPage(engine, { sourceId: 'default', slug: SLUG }))!;
  }

  /**
   * Embeds the page one row per provider call, with `fault` armed by the first answer. A run that throws is followed by
   * another, as the effect's next claim would be. Reports what was bought and how each run ended.
   */
  async function embed(fault: Fault, bodyBytes?: number) {
    const page = await seed(bodyBytes);
    let left = 0, faults = 0;
    const flaky = new Proxy(engine, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop !== fault.member) return value.bind(target);
        return async (...args: unknown[]) => {
          if (!left) return value.apply(target, args);
          left--; faults++;
          if (fault.ran) await value.apply(target, args);
          throw fault.error();
        };
      },
    }) as BrainEngine;
    const bought: string[] = [];
    const vector = Float32Array.from(await unitVector(engine, 3));
    const embedFn = async (texts: string[]) => {
      if (!bought.length) left = fault.times;
      bought.push(...texts.map(text => ROWS.find(row => text.includes(row))!));
      return texts.map(() => vector);
    };
    const runs: unknown[] = [];
    for (let run = 0; run < 3; run++) {
      try {
        runs.push(await embedSegmentedPage(flaky, page, { embedFn, batchRows: 1 }));
        break;
      } catch (error) {
        runs.push((error as { code?: string }).code);
      }
    }
    const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM content_chunks WHERE page_id = $1 AND embedding IS NOT NULL', [page.id]);
    return { bought: bought.sort(), runs, faults, vectors: row!.n };
  }

  const once = [...ROWS].sort();
  const clean = { bought: once, runs: [{ embedded: 3, complete: true }], vectors: 3 };

  test('one drop before the install runs', async () => {
    expect(await embed({ member: 'transaction', times: 1, ran: false, error: dropped })).toEqual({ ...clean, faults: 1 });
  }, 120_000);

  test('two drops in a row before the install runs', async () => {
    expect(await embed({ member: 'transaction', times: 2, ran: false, error: dropped })).toEqual({ ...clean, faults: 2 });
  }, 120_000);

  test('an install that committed and lost its reply is recognised as done, and the later batches still run', async () => {
    expect(await embed({ member: 'transaction', times: 1, ran: true, error: dropped })).toEqual({ ...clean, faults: 1 });
  }, 120_000);

  test('an install that committed, lost its reply, and then met another drop', async () => {
    let calls = 0;
    const error = () => (++calls, dropped());
    expect(await embed({ member: 'transaction', times: 2, ran: true, error })).toEqual({ ...clean, faults: 2 });
  }, 120_000);

  const METERED = 4 * 1024 * 1024;
  test('on a metered page, a drop before the settlement of the call', async () => {
    expect(await embed({ member: 'settlePageEmbeddingReservation', times: 1, ran: false, error: dropped }, METERED)).toEqual({ ...clean, faults: 1 });
  }, 120_000);

  test('on a metered page, a settlement that committed and lost its reply is not sent again', async () => {
    expect(await embed({ member: 'settlePageEmbeddingReservation', times: 1, ran: true, error: dropped }, METERED)).toEqual({ ...clean, faults: 1 });
  }, 120_000);

  test('an install that fails for a reason of its own is not offered again', async () => {
    const result = await embed({ member: 'transaction', times: 1, ran: false, error: () => failure('23505', 'duplicate key') });
    expect(result).toEqual({ bought: [...ROWS, 'third row'].sort(), runs: ['23505', { embedded: 3, complete: true }], faults: 1, vectors: 3 });
  }, 120_000);

  test('a settlement that fails for a reason of its own still fails the run', async () => {
    const result = await embed({ member: 'settlePageEmbeddingReservation', times: 1, ran: false, error: () => failure('42501', 'permission denied') }, METERED);
    expect(result.runs[0]).toBe('42501');
    expect(result.vectors).toBe(3);
  }, 120_000);
});
