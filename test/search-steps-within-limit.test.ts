/**
 * A search step that runs out of time answers from what it has, instead of losing its results.
 *
 * Contract protected, on Postgres: the keyword step ranks from `chunk_fts` before it looks up pages and returns exactly
 * the rows of the statement that looks up every page; when the full statement hits the statement timeout, the step
 * still answers (and says it is incomplete), so does the next identical search while the full statement is skipped,
 * and so do the title and the vector step. No such answer shows a private, deleted or quarantined page to a caller who
 * may not see it. Regression that fails it: master returned no keyword or title rows at all after a timeout, and then
 * skipped the keyword statement for ten minutes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { answerWithinLimit, partialTimeout } from '../src/core/postgres-engine/answer-within-limit.ts';
import { peekChunkFtsRouting } from '../src/core/postgres-engine/chunk-fts-readiness.ts';
import { KeywordSkippedAfterTimeoutError, KeywordTimeoutNegativeCache } from '../src/core/postgres-engine/keyword-timeout-cache.ts';
import { USE_CHUNK_FTS_KEY } from '../src/core/search/chunk-fts-config.ts';
import { leadingMatchesReachCap } from '../src/core/search/chunk-fts-statement.ts';
import type { SearchOpts } from '../src/core/types.ts';
import { _resetWarnOnceForTests, warnOncePerMinute } from '../src/core/utils.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const timeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

describe('answerWithinLimit', () => {
  function steps(over: Partial<Parameters<typeof answerWithinLimit<string>>[0]> = {}) {
    const calls: string[] = [];
    return {
      calls,
      run: () => answerWithinLimit<string>({
        leading: async retry => { calls.push(retry ? 'leading again' : 'leading'); return { rows: ['lead'], settled: false }; },
        full: async () => { calls.push('full'); return ['full']; },
        partial: async () => { calls.push('partial'); return ['part']; },
        guarded: run => run(),
        onIncomplete: () => { calls.push('incomplete'); },
        onUnanswered: () => { calls.push('unanswered'); },
        ...over,
      }),
    };
  }
  const late = async () => { throw timeout(); };

  test('settled leading rows are the answer; unsettled ones wait for the full statement', async () => {
    const settled = steps({ leading: async () => ({ rows: ['lead'], settled: true }) });
    expect(await settled.run()).toEqual(['lead']);
    expect(settled.calls).toEqual([]);
    const open = steps();
    expect(await open.run()).toEqual(['full']);
    expect(open.calls).toEqual(['leading', 'full']);
  });

  test('a timeout answers from the leading rows, or else from the partial statement, and says so', async () => {
    const lead = steps({ full: late });
    expect(await lead.run()).toEqual(['lead']);
    expect(lead.calls).toEqual(['leading', 'incomplete']);
    for (const leading of [late, async () => null]) {
      const part = steps({ leading, full: late });
      expect(await part.run()).toEqual(['part']);
      expect(part.calls).toEqual(['partial', 'incomplete']);
    }
  });

  test('a skipped statement still answers', async () => {
    const skipped = steps({ guarded: async () => { throw new KeywordSkippedAfterTimeoutError(60); } });
    expect(await skipped.run()).toEqual(['lead']);
    expect(skipped.calls).toEqual(['leading again', 'incomplete']);
  });

  test('the first timeout is what the caller sees when nothing answers; any other error passes through', async () => {
    const cause = timeout();
    const nothing = steps({ leading: async () => null, full: async () => { throw cause; }, partial: late });
    await expect(nothing.run()).rejects.toBe(cause);
    expect(nothing.calls).toEqual(['unanswered']);
    const empty = steps({ leading: async () => null, full: async () => { throw cause; }, partial: async () => [] });
    await expect(empty.run()).rejects.toBe(cause);
    expect(empty.calls).toEqual([]);
    const paused = new KeywordSkippedAfterTimeoutError(60, true);
    const pausing = steps({ guarded: async () => { throw paused; } });
    await expect(pausing.run()).rejects.toBe(paused);
    expect(pausing.calls).toEqual([]);
    const broken = Object.assign(new Error('relation does not exist'), { code: '42P01' });
    const failed = steps({ full: async () => { throw broken; } });
    await expect(failed.run()).rejects.toBe(broken);
    expect(failed.calls).toEqual(['leading']);
    const cancelled = Object.assign(new Error('canceling statement due to user request'), { code: '57014' });
    await expect(steps({ full: async () => { throw cancelled; } }).run()).rejects.toBe(cancelled);
  });
});

test('a key nothing answered pauses the partial statement for seconds, not for the whole skip', async () => {
  let clock = 0;
  const cache = new KeywordTimeoutNegativeCache(() => clock);
  const db = { executeRaw: async () => [] as never[] };
  const skip = () => cache.run(true, db, ['q'], async () => 'ran').catch((e: KeywordSkippedAfterTimeoutError) => e.unanswered);
  await cache.run(true, db, ['q'], () => Promise.reject(timeout())).catch(() => {});
  expect(await skip()).toBe(false);
  cache.noteUnanswered(['q']);
  expect(await skip()).toBe(true);
  clock = 10_000;
  expect(await skip()).toBe(false);
});

describe('failure lines', () => {
  afterEach(() => _resetWarnOnceForTests());

  test('one line a minute, and the next one counts what it held back', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const at of [0, 1_000, 59_000, 60_000, 61_000, 200_000]) warnOncePerMinute('k', 'step late', at);
      expect(warn.mock.calls.map(c => c[0])).toEqual(['step late', 'step late (and 2 more since the last line)', 'step late (and 1 more since the last line)']);
    } finally {
      warn.mockRestore();
    }
  });
});

test('the partial statement never gets more time than the owner allowed the step', () => {
  expect(partialTimeout('8000ms')).toBe('2000ms');
  expect(partialTimeout('1000ms')).toBe('1000ms');
  expect(partialTimeout('0')).toBe('2000ms');
});

test('the planner estimate of the matches decides whether a word is too common for the leading statement', () => {
  const plan = (rows: number) => [{ Plan: { 'Node Type': 'Sort', 'Plan Rows': 1, Plans: [{ 'Subplan Name': 'CTE matched', 'Node Type': 'Limit', 'Plan Rows': rows }] } }];
  expect(leadingMatchesReachCap(plan(50_000), 50_000)).toBe(true);
  expect(leadingMatchesReachCap(plan(49_999), 50_000)).toBe(false);
  expect(leadingMatchesReachCap(JSON.stringify(plan(50_000)), 50_000)).toBe(true);
  expect(leadingMatchesReachCap(undefined, 50_000)).toBe(false);
});

if (testBackends().includes('postgres')) {
  describe('postgres', () => {
    let engine: PostgresEngine;
    let close: () => Promise<void>;
    const REMOTE: SearchOpts = { excludePrivate: true, requireSafeChunks: true };
    let dimensions = 0;
    /** Direction `angle` in the first two dimensions: a smaller difference is a nearer page. */
    const vector = (angle: number) => Float32Array.from({ length: dimensions }, (_, i) => i === 0 ? Math.cos(angle) : i === 1 ? Math.sin(angle) : 0);
    const HIDDEN = ['notes/secret', 'notes/gone', 'notes/held'];

    beforeAll(async () => {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      Object.assign(engine, { leadingMinChunks: 0 });
      const [column] = await engine.executeRaw<{ n: number }>(`SELECT atttypmod AS n FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`);
      dimensions = Number(column.n);
      const prefixes = ['notes', 'originals', 'people', 'daily', 'openclaw/chat', 'media/x'];
      const add = async (slug: string, text: string, frontmatter: Record<string, unknown> = {}, angle = 1) => {
        await engine.putPage(slug, { type: 'note', title: `Harbor report ${slug.replace(/\W+/g, ' ')}`, compiled_truth: text, frontmatter });
        await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth', embedding: vector(angle) }, { chunk_index: 1, chunk_text: `${text} harbor`, chunk_source: 'compiled_truth', embedding: vector(angle) }]);
      };
      for (let i = 0; i < 120; i++) {
        await add(`${prefixes[i % prefixes.length]}/p${i}`, `${'harbor '.repeat(1 + (i * 7) % 11)}${'filler '.repeat((i * 5) % 9)}lantern crane ${i}`,
          i % 17 === 0 ? { provenance: 'auto-extracted', status: 'unverified' } : {}, 1.2 + i / 100);
      }
      await add('notes/secret', 'harbor '.repeat(12), { visibility: 'private' });
      await add('notes/gone', 'harbor '.repeat(12));
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/gone'`);
      await add('notes/held', 'harbor '.repeat(12), { quarantine: { reason: 'test' } });
      await engine.executeRaw('ANALYZE');
    }, 180_000);
    afterAll(async () => { await close?.(); });

    /** Every statement whose text matches `late` hits the statement timeout, as on a disk too slow for it. */
    async function withLate<T>(late: (sql: string) => boolean, run: (ran: string[]) => Promise<T>): Promise<T> {
      const target = engine as unknown as { withScopedReadTransaction: (ids: unknown, id: unknown, cb: (tx: object) => unknown, opts?: unknown) => unknown };
      const own = target.withScopedReadTransaction;
      const ran: string[] = [];
      target.withScopedReadTransaction = function (ids, id, cb, opts) {
        return own.call(this, ids, id, tx => cb(new Proxy(tx, {
          get(sqlTag, key) {
            const value = Reflect.get(sqlTag, key);
            if (key !== 'unsafe') return value;
            return (sql: string, params?: unknown) => {
              ran.push(sql);
              return late(sql) ? Promise.reject(timeout()) : (value as (s: string, p?: unknown) => unknown).call(sqlTag, sql, params);
            };
          },
        })), opts);
      };
      try { return await run(ran); } finally { delete (target as { withScopedReadTransaction?: unknown }).withScopedReadTransaction; }
    }
    const rowsOf = (rows: Awaited<ReturnType<PostgresEngine['searchKeyword']>>) => rows.map(r => [r.slug, r.chunk_id, r.score]);

    test('the leading statement returns the rows of the statement that looks up every page', async () => {
      const settled: string[] = [];
      for (const opts of [{ limit: 5 }, { limit: 5, offset: 5 }, { limit: 3, detail: 'high' as const }, { limit: 200 }, { limit: 5, types: ['note'] }]) {
        for (const visibility of [{}, REMOTE]) {
          for (const query of ['harbor', 'harbor lantern', 'crane OR filler', '"lantern crane"', 'nothinghere']) {
            const now = await withLate(() => false, async ran => {
              const rows = rowsOf(await engine.searchKeyword(query, { ...opts, ...visibility }));
              if (!ran.some(sql => /WITH ranked_chunks/.test(sql))) settled.push(query);
              return rows;
            });
            expect(peekChunkFtsRouting(engine)?.active).toBe(true);
            await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
            try {
              const reference = await withLate(() => false, async ran => {
                const rows = rowsOf(await engine.searchKeyword(query, { ...opts, ...visibility }));
                expect(ran.some(sql => /FROM chunk_fts/.test(sql))).toBe(false);
                return rows;
              });
              expect(now).toEqual(reference);
            } finally {
              await engine.unsetConfig(USE_CHUNK_FTS_KEY);
            }
          }
        }
      }
      expect(settled.length).toBeGreaterThan(40);
    }, 120_000);

    test('a small brain runs one keyword statement and never the leading one', async () => {
      Object.assign(engine, { leadingMinChunks: 20_000 });
      try {
        await withLate(() => false, async ran => {
          await engine.searchKeyword('harbor', { limit: 5 });
          expect(ran.filter(sql => /websearch_to_tsquery/.test(sql))).toHaveLength(1);
          expect(ran.filter(sql => /WITH ranked_chunks/.test(sql))).toHaveLength(1);
        });
      } finally {
        Object.assign(engine, { leadingMinChunks: 0 });
      }
    });

    test('keyword rows after a timeout, again while the statement is skipped, and never a hidden page', async () => {
      const everyPage = (sql: string) => /WITH ranked_chunks/.test(sql) || /first_matches AS/.test(sql);
      for (const visibility of [{}, REMOTE]) {
        await withLate(everyPage, async () => {
          for (let round = 0; round < 3; round++) {
            const incomplete: string[] = [];
            const rows = await engine.searchKeyword('harbor', { limit: 10, keywordTimeoutCache: true, ...visibility, onKeywordIncomplete: reason => incomplete.push(reason) });
            expect(rows).toHaveLength(10);
            expect(incomplete).toEqual(['timeout']);
            const hidden = visibility === REMOTE ? HIDDEN : HIDDEN.slice(1);
            expect(rows.filter(r => hidden.includes(r.slug))).toEqual([]);
          }
        });
      }
    }, 60_000);

    test('title rows after a timeout, never a hidden page', async () => {
      const incomplete: string[] = [];
      const rows = await withLate(sql => /top_pages AS/.test(sql) && !/partial_candidates/.test(sql),
        () => engine.searchTitles('harbor report notes', { limit: 100, ...REMOTE, onKeywordIncomplete: reason => incomplete.push(reason) }));
      expect(rows.length).toBe(20);
      expect(rows.filter(r => HIDDEN.includes(r.slug))).toEqual([]);
      expect(incomplete).toEqual(['timeout']);
    }, 60_000);

    test('the nearest vector rows after a missed deadline, never a hidden page', async () => {
      const target = engine as unknown as { runVectorAttempt: (forms: unknown, attempt: { innerLimit: number; indexWalk?: boolean }, ...rest: unknown[]) => unknown };
      const own = target.runVectorAttempt;
      const limit = 10;
      const complete = new Map((await engine.searchVector(vector(1), { limit: 100, ...REMOTE })).map(r => [r.slug, r.score]));
      let near = 0;
      target.runVectorAttempt = function (forms, attempt, ...rest) {
        if (!attempt.indexWalk || attempt.innerLimit !== limit) return Promise.reject(timeout());
        near++;
        return own.call(this, forms, attempt, ...rest);
      };
      try {
        const reasons: unknown[] = [];
        const rows = await engine.searchVector(vector(1), { limit, ...REMOTE, onVectorPoolMeta: meta => reasons.push(meta.reason) });
        expect(near).toBe(1);
        expect(rows.length).toBeGreaterThan(1);
        for (const row of rows) expect(row.score).toBe(complete.get(row.slug)!);
        expect(rows.filter(r => HIDDEN.includes(r.slug))).toEqual([]);
        expect(reasons).toContain('deadline');
      } finally {
        delete (target as { runVectorAttempt?: unknown }).runVectorAttempt;
      }
    }, 60_000);
  });
}
