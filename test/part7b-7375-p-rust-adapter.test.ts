/** Group p Rust adapters: a value the SQL engines would fail to bind is refused before the store is called; the wire shape is the store's. */
import { expect, test } from 'bun:test';
import * as adapters from '../src/core/rust-engine/store-members/part7b-7375-p.ts';

type Brain = Record<string, (...args: unknown[]) => Promise<unknown>>;
const ANSWERS: Record<string, unknown> = {
  countPurgedPageFacts: [true, false, false],
  listFileTombstones: [{ id: 3, slug: 'a', source_path: 'a.md', source_uri: null, deleted_at: '2026-01-02T03:04:05.678901+00:00', revision: '1', by_sync: false }],
  readSourceDeleteImpact: { id: 'w', name: null, pages: '2', chunks: 3, embeddings: '1', files: 0, facts: 4 },
  listVersionsByChangeReason: [{ id: '7', slug: 'a', source_path: undefined, reason: 'r' }],
};
const recording = () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const brain = new Proxy({}, { get: (_t, method: string) => async (...args: unknown[]) => { calls.push({ method, args }); return ANSWERS[method] ?? []; } }) as Brain;
  return { brain, calls };
};
const refused = async (call: () => Promise<unknown>) => { try { await call(); return 'answered'; } catch (error) { return (error as { code?: string }).code; } };
const run = adapters as unknown as Record<string, (b: Brain, ...a: unknown[]) => Promise<unknown>>;

/** What a call raises, as its code and message (the store is never reached). */
const failure = async (call: () => Promise<unknown>) => { try { await call(); return 'answered'; } catch (error) { return `${(error as { code?: string }).code}: ${(error as Error).message}`; } };

test('every adapter fails a value the SQL engines could not bind as they do, without calling the store', async () => {
  const { brain, calls } = recording();
  expect(await failure(() => run.countPurgedPageFacts!(brain, ['s'], 1.5))).toBe('22P02: invalid input syntax for type bigint: "2.5"');
  expect(await failure(() => run.countPurgedPageFacts!(brain, ['s'], Number.NaN))).toBe('22P02: invalid input syntax for type bigint: "NaN"');
  expect(await failure(() => run.countPurgedPageFacts!(brain, ['s'], -2))).toBe('2201W: LIMIT must not be negative');
  expect(await failure(() => run.listPurgedPageFactCandidates!(brain, ['s'], [1, 2.5]))).toBe('22P02: invalid input syntax for type bigint: "2.5"');
  expect(await failure(() => run.listActivePositionedFactIds!(brain, [Number.POSITIVE_INFINITY]))).toBe('22P02: invalid input syntax for type bigint: "Infinity"');
  expect(await refused(() => run.listVersionsByChangeReason!(brain, 's', ['ok', 7]))).toBe('engine_capability_missing');
  expect(calls).toEqual([]);
});

test('valid arguments reach the store in its wire shape and its answers read as the SQL engines read them', async () => {
  const { brain, calls } = recording();
  expect(await run.countPurgedPageFacts!(brain, ['s'], 2)).toEqual({ evidenced: 1, ambiguous: 1, capped: true });
  expect(await run.countPurgedPageFacts!(brain, ['s'], 3)).toEqual({ evidenced: 1, ambiguous: 2, capped: false });
  expect(await run.countPurgedPageFacts!(brain, ['s'], 0)).toEqual({ evidenced: 0, ambiguous: 0, capped: true });
  await run.listPurgedPageFactCandidates!(brain, ['s'], null);
  await run.listPurgedPageFactCandidates!(brain, ['s'], [4]);
  expect(await run.listVersionsByChangeReason!(brain, 's', ['r'])).toEqual([{ id: 7, slug: 'a', source_path: null, reason: 'r' }]);
  await run.listActivePositionedFactIds!(brain, [1, 2]);
  expect(await run.readSourceDeleteImpact!(brain, 'w')).toEqual({ id: 'w', name: 'w', pages: 2, chunks: 3, embeddings: 1, files: 0, facts: 4 });
  expect(await run.listFileTombstones!(brain, 'w', { before: 9.9, limit: 0 })).toEqual([
    { id: 3, slug: 'a', source_path: 'a.md', source_uri: null, deleted_at: '2026-01-02T03:04:05.678Z', revision: '1', by_sync: false },
  ]);
  await run.listFileTombstones!(brain, 'w', { before: null, limit: 5.7 });
  expect(calls.map(c => c.method)).toEqual(['countPurgedPageFacts', 'countPurgedPageFacts', 'countPurgedPageFacts', 'listPurgedPageFactCandidates', 'listPurgedPageFactCandidates',
    'listVersionsByChangeReason', 'listActivePositionedFactIds', 'readSourceDeleteImpact', 'listFileTombstones', 'listFileTombstones']);
  expect(calls[0]!.args).toEqual([{ sourceIds: ['s'], limit: 3 }]);
  expect(calls[3]!.args).toEqual([{ sourceIds: ['s'], ids: null }]);
  expect(calls[5]!.args).toEqual([{ sourceId: 's', reasons: ['r'] }]);
  expect(calls[6]!.args).toEqual([[1, 2]]);
  expect(calls[8]!.args).toEqual(['w', { before: 9, limit: 1 }]);
  expect(calls[9]!.args).toEqual(['w', { before: null, limit: 5 }]);
});

test('the replay schema is answered by the store only for its liveness check: every optional table is present, and a listed store is kept as to_regclass keeps it', async () => {
  const { brain, calls } = recording();
  expect(await run.readPurgeReplaySchema!(brain, ['pages', 'facts'])).toEqual({ stores: ['pages', 'facts'], changeReason: true, persistenceBrain: true, derivationInputs: true, beliefEvents: true });
  expect(calls).toEqual([{ method: 'pingStoreWith', args: [['pages', 'facts'], false] }]);
  expect((await run.readPurgeReplaySchema!(brain, ['PUBLIC.pages', 'no_such_table', '"facts"', ' pages_pkey ', '"PAGES"']) as { stores: string[] }).stores).toEqual(['PUBLIC.pages', '"facts"', ' pages_pkey ']);
  expect(await refused(() => run.readPurgeReplaySchema!(brain, ['pages', 'pg_catalog.pg_class']))).toBe('engine_capability_missing');
  expect(await refused(() => run.readPurgeReplaySchema!(brain, ['a.b.c.d']))).toBe('42601');
});
