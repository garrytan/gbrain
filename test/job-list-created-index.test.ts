/**
 * Job listings read one page of minion_jobs from an index on (created_at DESC, id DESC).
 *
 * 1. Protects: `list_jobs` (listJobPage) walks the whole table by cursor in (created_at, id) order with no gap or
 *    repeat, and reads about one page of rows: the first page, and a page halfway down the table under its cursor.
 *    `gbrain jobs list` (MinionQueue.getJobs) reads about one page of rows from the same index.
 * 2. Fails when: the index is missing (every listing scans and sorts the whole table), or the cursor compares an
 *    expression of created_at (a deep page reads every row above it).
 * 3. No new seam: the real functions over PGLite, and over Postgres when DATABASE_URL is set. Plans come from
 *    EXPLAIN (ANALYZE) of the statement each function sent; no assertion depends on timing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { MIGRATIONS } from '../src/core/migrate.ts';
import { JobListCursorError, listJobPage, parseJobListCursor } from '../src/core/minions/job-list-page.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const INDEX = 'idx_minion_jobs_created_id';
const migration = MIGRATIONS.find(m => m.name === 'minion_jobs_created_id_index');

const ROWS = 6000;
const PAGE = 50;

interface Seen { id: number; micros: bigint; status: string; queue: string }

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

function flatten(raw: unknown): PlanNode[] {
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
  const nodes: PlanNode[] = [];
  const walk = (node: PlanNode) => {
    nodes.push(node);
    node.Plans?.forEach(walk);
  };
  walk(parsed[0]!.Plan);
  return nodes;
}

function rowsRead(nodes: readonly PlanNode[]): number {
  return nodes
    .filter(n => n['Relation Name'] === 'minion_jobs')
    .reduce((sum, n) => sum + ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0)) * (n['Actual Loops'] ?? 1), 0);
}

/** The engine, recording every statement sent through executeRaw. */
function recording(engine: BrainEngine, sent: Array<{ sql: string; params: unknown[] }>): BrainEngine {
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === 'executeRaw') {
        return (sql: string, params?: unknown[], opts?: unknown) => {
          sent.push({ sql, params: params ?? [] });
          return (target.executeRaw as (s: string, p?: unknown[], o?: unknown) => Promise<unknown>).call(target, sql, params, opts);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

describe('list_jobs cursor values', () => {
  test('a cursor past the exact-integer range of microseconds is a cursor error, not a SQL error', () => {
    expect(parseJobListCursor('1797500000123456:42')).toEqual({ micros: '1797500000123456', id: 42 });
    expect(() => parseJobListCursor('9999999999999999999:42')).toThrow(JobListCursorError);
  });
});

for (const backend of testBackends()) {
  describe(`[${backend}] job listings on (created_at, id)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let newestFirst: Seen[];

    beforeAll(async () => {
      if (backend === 'pglite') {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      } else {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      }
      // Groups of 37 jobs share one created_at; neighbouring groups are one microsecond or one second apart. created_at
      // does not follow id order, so an id-ordered or heap-ordered answer is wrong.
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, queue, status, submission_authority, data, created_at)
         SELECT 'listing-probe',
                CASE WHEN g % 3 = 0 THEN 'other' ELSE 'default' END,
                CASE WHEN g % 4 = 0 THEN 'failed' ELSE 'completed' END,
                '{"version":1,"kind":"application"}'::jsonb,
                jsonb_build_object('pad', repeat('x', 400)),
                timestamptz '2026-01-01 00:00:00+00'
                  + ((((g * 7919) % ${ROWS}) / 37) / 2) * interval '1 second'
                  + ((((g * 7919) % ${ROWS}) / 37) % 2) * interval '1 microsecond'
           FROM generate_series(1, ${ROWS}) g`,
      );
      await engine.executeRaw('ANALYZE minion_jobs');
      // The expected order is computed here, from the unordered rows.
      const rows = await engine.executeRaw<{ id: number | string; micros: string; status: string; queue: string }>(
        `SELECT id, (EXTRACT(EPOCH FROM created_at) * 1000000)::bigint::text AS micros, status, queue FROM minion_jobs`,
      );
      newestFirst = rows
        .map(r => ({ id: Number(r.id), micros: BigInt(r.micros), status: r.status, queue: r.queue }))
        .sort((a, b) => (a.micros === b.micros ? b.id - a.id : a.micros < b.micros ? 1 : -1));
    }, 180_000);

    afterAll(async () => { await close?.(); }, 60_000);

    async function walk(filter: { status?: string; queue?: string }, limit: number): Promise<number[]> {
      const ids: number[] = [];
      let cursor: string | undefined;
      do {
        const page = await listJobPage(engine, { ...filter, limit, ...(cursor ? { cursor } : {}) });
        ids.push(...page.jobs.map(j => j.id));
        cursor = page.next_cursor;
        if (ids.length > ROWS) break;
      } while (cursor);
      return ids;
    }

    async function planOf(run: (engine: BrainEngine) => Promise<unknown>): Promise<PlanNode[]> {
      const sent: Array<{ sql: string; params: unknown[] }> = [];
      await run(recording(engine, sent));
      const listing = sent.filter(s => /FROM minion_jobs/.test(s.sql));
      expect(listing).toHaveLength(1);
      const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${listing[0]!.sql}`, listing[0]!.params);
      return flatten(row!['QUERY PLAN']);
    }

    test('the fixture has created_at ties and microsecond neighbours', () => {
      expect(newestFirst).toHaveLength(ROWS);
      const times = [...new Set(newestFirst.map(r => r.micros))];
      expect(times.length).toBeLessThan(ROWS / 30);
      expect(times.some((t, i) => i > 0 && times[i - 1]! - t === 1n)).toBe(true);
    });

    test('cursor pages return every job once, in (created_at, id) order, with page boundaries inside ties', async () => {
      expect(await walk({}, 113)).toEqual(newestFirst.map(r => r.id));
    }, 180_000);

    test('cursor pages stay complete under a status and a queue filter', async () => {
      expect(await walk({ status: 'failed' }, 31)).toEqual(newestFirst.filter(r => r.status === 'failed').map(r => r.id));
      expect(await walk({ status: 'completed', queue: 'other' }, 41)).toEqual(newestFirst.filter(r => r.status === 'completed' && r.queue === 'other').map(r => r.id));
    }, 180_000);

    test('the first list_jobs page reads about one page of rows', async () => {
      const plan = await planOf(e => listJobPage(e, { limit: PAGE }));
      expect(plan.some(n => n['Index Name'] === INDEX)).toBe(true);
      expect(plan.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'minion_jobs')).toBe(false);
      expect(rowsRead(plan)).toBeLessThanOrEqual(PAGE * 3);
    });

    test('a list_jobs page halfway down the table reads about one page of rows', async () => {
      const at = newestFirst[ROWS / 2]!;
      const plan = await planOf(e => listJobPage(e, { limit: PAGE, cursor: `${at.micros}:${at.id}` }));
      expect(plan.some(n => n['Index Name'] === INDEX)).toBe(true);
      expect(plan.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'minion_jobs')).toBe(false);
      expect(rowsRead(plan)).toBeLessThanOrEqual(PAGE * 3);
    });

    test('getJobs reads about one page of rows', async () => {
      const plan = await planOf(e => new MinionQueue(e).getJobs({ limit: PAGE }));
      expect(plan.some(n => n['Index Name'] === INDEX)).toBe(true);
      expect(plan.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'minion_jobs')).toBe(false);
      expect(rowsRead(plan)).toBeLessThanOrEqual(PAGE * 3);
    });

    test('the index is valid, and the migration is a no-op when run again', async () => {
      expect(migration).toMatchObject({ idempotent: true, transaction: false, sql: '' });
      const read = () => engine.executeRaw<{ oid: string; valid: boolean; def: string }>(
        `SELECT indexrelid::oid::text AS oid, indisvalid AS valid, pg_get_indexdef(indexrelid) AS def
           FROM pg_index WHERE indexrelid = to_regclass($1)`, [INDEX]);
      const before = await read();
      expect(before).toHaveLength(1);
      expect(before[0]!.valid).toBe(true);
      expect(before[0]!.def).toContain('(created_at DESC, id DESC)');
      await migration!.handler!(engine);
      expect(await read()).toEqual(before);
    }, 120_000);
  });
}
