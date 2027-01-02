/** #14551: when a type or date filter gets the index walk, and what the walk's outcomes mean. */
import { describe, expect, test } from 'bun:test';
import { filteredWalkRunsFirst, filterSampleLoader, sampledFilterShare, searchFilteredWalk, type FilterSampleRow } from '../../src/core/search/filtered-walk.ts';
import { createVectorCascadeState, VectorFallbackAdmission, type VectorPoolAttempt, type VectorPoolBatch } from '../../src/core/search/vector-pool.ts';
import { buildVectorSearchStatement } from '../../src/core/search/vector-statement.ts';
import type { SearchOpts } from '../../src/core/types.ts';

const column = { name: 'embedding', type: 'vector' as const, dimensions: 1536, embeddingModel: 'test:model' };
const build = (opts: SearchOpts, filterShare?: number, dialect: 'postgres' | 'pglite' = 'postgres') =>
  buildVectorSearchStatement({ dialect, embedding: new Float32Array([1, 0, 0]), limit: 50, offset: 0, opts: { embeddingColumn: column, ...opts }, filterShare });
const batch = (rows: number, candidatePool: number): VectorPoolBatch => ({ rows: Array.from({ length: rows }, (_, i) => ({ page_id: i })), candidatePool });
const timeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

describe('#14551 which filtered searches walk', () => {
  test('a filter that keeps enough of the chunks walks first; a narrower one keeps the joined statement first', () => {
    expect([0.5, 0.1, 0.05].map(share => filteredWalkRunsFirst(build({ types: ['note'] }, share)))).toEqual([true, true, true]);
    expect([0.02, 0.001, undefined].map(share => filteredWalkRunsFirst(build({ types: ['note'] }, share)))).toEqual([false, false, false]);
    expect([0.5, 0.1, 0.05, 0.001].map(share => build({ types: ['note'] }, share).indexWalkOverfetch)).toEqual([80, 80, 80, 80]);
  });

  test('the walk joins the other statements without changing them', () => {
    for (const opts of [{ types: ['note'] }, { afterDate: '2026-01-01' }] as SearchOpts[]) {
      const without = build(opts), walked = build(opts, 0.1);
      expect(without.filteredWalkSql).toBeUndefined();
      expect(walked.filteredWalkSql).toBeDefined();
      expect(walked.indexWalkSql).toBeUndefined();
      expect([walked.sql, walked.exactSql, walked.params, walked.dateFilterMaterialOff]).toEqual([without.sql, without.exactSql, without.params, without.dateFilterMaterialOff]);
      expect(build(opts, 0.1, 'pglite').filteredWalkSql).toBeUndefined();
    }
    expect(build({}, 0.1).filteredWalkSql).toBeUndefined();
    expect(build({ types: ['note'], where: { status: ['open'] } }, 0.1).filteredWalkSql).toBeUndefined();
  });

  test('dates that keep a small part of the chunks have those scored first, all of them', () => {
    const dated = (opts: SearchOpts, share?: number, brainChunks?: number, dialect: 'postgres' | 'pglite' = 'postgres') => {
      const stmt = buildVectorSearchStatement({ dialect, embedding: new Float32Array([1, 0, 0]), limit: 50, offset: 0, opts: { embeddingColumn: column, ...opts }, filterShare: share, brainChunks });
      return [stmt.datedScan === true, stmt.sql.includes('scope_scan'), filteredWalkRunsFirst(stmt)];
    };
    const since: SearchOpts = { afterDate: '2026-01-01' }, SCAN = [true, true, false], JOINED = [false, false, false], WALK = [false, false, true];
    for (const opts of [since, { beforeDate: '2020-01-01' }, { ...since, types: ['note'] }, { ...since, sourceIds: ['default'], excludePrivate: true }] as SearchOpts[]) {
      expect(dated(opts, 0.02, 1_000_000)).toEqual(SCAN);
    }
    expect(dated(since, 0.029, 1_000_000)).toEqual(SCAN);
    expect(dated(since, 0.02)).toEqual(SCAN);
    expect(dated(since, 0.03, 1_000_000)).toEqual(WALK);
    expect(dated(since, 0.02, 10_000_000)).toEqual(JOINED);
    expect(dated(since, undefined, 1_000_000)).toEqual(JOINED);
    expect(dated({ types: ['note'] }, 0.02, 1_000_000)).toEqual(JOINED);
    expect(dated(since, 0.02, 1_000_000, 'pglite')).toEqual(JOINED);
  });

  const page = (type: string, day: string | null, source_id = 'default'): FilterSampleRow => ({ type, source_id, effective_date: day, updated_at: '2026-06-01T00:00:00Z', created_at: '2026-06-01T00:00:00Z' });
  const sample = [page('note', '2026-01-10T00:00:00Z'), page('note', '2025-01-10T00:00:00Z'), page('person', null), page('person', '2026-01-10T00:00:00Z', 'side')];

  test('the share counts what the type, date and source filters keep together', () => {
    expect(sampledFilterShare(sample, { types: ['note'] })).toBe(0.5);
    expect(sampledFilterShare(sample, { type: 'note', afterDate: '2026-01-01' })).toBe(0.25);
    expect(sampledFilterShare(sample, { afterDate: '2026-01-01' })).toBe(0.75);
    expect(sampledFilterShare(sample, { afterDate: '2026-01-01', sourceIds: ['side'] })).toBe(0.25);
    expect(sampledFilterShare(sample, { types: ['meeting'] })).toBeUndefined();
    expect(sampledFilterShare([], { types: ['note'] })).toBeUndefined();
    expect(sampledFilterShare(sample, { types: ['note'], language: 'typescript' })).toBeUndefined();
    expect(sampledFilterShare(sample, {})).toBeUndefined();
  });

  test('the sample is read once, only for a filtered search, never in a transaction, and a failed read is survived', async () => {
    let reads = 0;
    const share = filterSampleLoader(), read = async () => { reads++; return sample; };
    expect(await share({}, read)).toBeUndefined();
    expect(await share({ types: ['note'] })).toBeUndefined();
    expect(reads).toBe(0);
    expect(await share({ types: ['note'] }, read)).toBe(0.5);
    expect(await share({ types: ['person'] }, read)).toBe(0.5);
    expect(await share({ types: ['note'] })).toBe(0.5);
    expect(reads).toBe(1);
    const failing = filterSampleLoader();
    expect(await failing({ types: ['note'] }, async () => { throw timeout(); })).toBeUndefined();
    let finish!: (rows: FilterSampleRow[]) => void;
    const slow = filterSampleLoader(), slowRead = () => new Promise<FilterSampleRow[]>(resolve => { finish = resolve; });
    expect(await slow({ types: ['note'] }, slowRead)).toBeUndefined();
    finish(sample); await new Promise(resolve => setImmediate(resolve));
    expect(await slow({ types: ['note'] }, slowRead)).toBe(0.5);
  });
});

describe('#14551 what a walk answers', () => {
  const stmt = { filterShare: 0.1, innerLimit: 250 };
  const run = async (outcomes: Array<VectorPoolBatch | Error>, over: Partial<typeof stmt> = {}) => {
    const attempts: VectorPoolAttempt[] = [];
    const cascade = createVectorCascadeState(new VectorFallbackAdmission());
    const { rows, complete } = await searchFilteredWalk({ ...stmt, ...over }, 50, async attempt => {
      attempts.push(attempt);
      const next = outcomes.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }, cascade);
    return { rows: rows.length, complete, windows: attempts.map(a => a.innerLimit), kept: cascade.partialRows.length, cascade };
  };

  test('the quick walks come first, and a full window that fills the limit is the answer', async () => {
    expect(await run([batch(20, 50), batch(40, 100), batch(50, 250)])).toMatchObject({ rows: 50, complete: true, windows: [50, 100, 250] });
    expect(await run([batch(50, 250)], { filterShare: 0.5 })).toMatchObject({ rows: 50, complete: true, windows: [250] });
  });

  test('a window crowded by long pages widens once', async () => {
    expect(await run([batch(9, 50), batch(12, 100), batch(30, 250), batch(50, 700)])).toMatchObject({ rows: 50, complete: true, windows: [50, 100, 250, 1000] });
    expect(await run([batch(9, 50), batch(12, 100), batch(30, 250), batch(42, 1000)])).toMatchObject({ rows: 42, complete: false, windows: [50, 100, 250, 1000], kept: 42 });
  });

  test('a short window goes on to the joined statement', async () => {
    expect(await run([batch(20, 50), batch(40, 80), batch(50, 249)])).toMatchObject({ rows: 50, complete: false, windows: [50, 100, 250] });
  });

  test('a timeout keeps the quick walks\' pages and never arms the unfiltered walk\'s cooldown', async () => {
    const late = await run([batch(20, 50), batch(40, 100), timeout()]);
    expect(late).toMatchObject({ rows: 40, complete: false, windows: [50, 100, 250], kept: 40 });
    expect(late.cascade.walkTimedOut).toBeFalsy();
    expect(late.cascade.admission.isWalkBypassActive()).toBe(false);
    expect(await run([timeout()])).toMatchObject({ rows: 0, complete: false, windows: [50], kept: 0 });
  });

  test('any other error is the caller\'s', async () => {
    await expect(run([new Error('connection lost')])).rejects.toThrow('connection lost');
  });
});
