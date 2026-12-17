/**
 * `gbrain sources writer status` reads the unfinished, blocked and failed requests of a journal without reading the
 * finished ones.
 *
 * 1. Protects: the per-worktree counts and last committed sequence, the blocker list and the recent failures are what
 *    the request rows say, and each of the three statements behind them reads a handful of rows out of thousands.
 * 2. Fails when: the worktree counts are aggregated over every request of the worktree, the newest committed sync
 *    receipt is found by reading all of them, or `blocked_reason` or `error_detail` loses its partial index (the OR
 *    then scans the table, and the newest-failures read walks all of it backwards).
 * 3. No new seam: the real diagnostics over PGLite, and over Postgres when DATABASE_URL is set. Plans come from
 *    EXPLAIN (ANALYZE) of the statements the diagnostics sent; no assertion depends on timing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { MIGRATIONS } from '../src/core/migrate.ts';
import { readWriterDiagnostics } from '../src/core/persistence/diagnostics.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const INDEXES = ['persistence_requests_blocked', 'persistence_requests_error_detail', 'persistence_requests_sync_committed_sequence'];
const migration = MIGRATIONS.find(m => m.name === 'persistence_writer_status_indexes');

const ROWS = 6000;
/** A handful of rows are unfinished, blocked or failed; a statement that reads the history reads thousands. */
const FEW = 100;
/** A owns foreground and sync receipts, B only sync receipts (its newest receipt is found by the sync index), C none. */
const WORKTREES = { a: '00000000-0000-4000-8000-00000000000a', b: '00000000-0000-4000-8000-00000000000b', c: '00000000-0000-4000-8000-00000000000c' };

interface Stored {
  request_id: string; worktree_id: string; state: string; sequence: string; created_at: Date | string;
  blocked: boolean; failed: boolean;
}
interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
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

function requestRowsRead(nodes: readonly PlanNode[]): number {
  return nodes
    .filter(n => n['Relation Name'] === 'persistence_requests')
    .reduce((sum, n) => sum + ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Index Recheck'] ?? 0)) * (n['Actual Loops'] ?? 1), 0);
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

const iso = (value: unknown) => value === null || value === undefined ? null : new Date(value as string | Date).toISOString();

for (const backend of testBackends()) {
  describe(`[${backend}] writer status reads`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let stored: Stored[];
    let status: Awaited<ReturnType<typeof readWriterDiagnostics>>;
    const sent: Array<{ sql: string; params: unknown[] }> = [];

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
      await engine.executeRaw('INSERT INTO persistence_worktrees(id) SELECT unnest($1::uuid[])', [Object.values(WORKTREES)]);
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug,
             worktree_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome, blocked_reason, error_detail, created_at, completed_at)
           SELECT 'application', 'status-probe', gen_random_uuid(), 'put_page', s.id, s.incarnation, 'page-' || g,
             CASE WHEN g % 3 = 0 THEN $2::uuid ELSE $1::uuid END,
             md5(g::text),
             CASE WHEN g % 3 = 0 OR g % 5 < 4 THEN jsonb_build_object('kind', 'managed_sync_import', 'path', 'page-' || g) ELSE jsonb_build_object('body', g) END,
             '{}'::jsonb, 1, 16384,
             CASE g WHEN 700 THEN 'queued' WHEN 902 THEN 'deferred' WHEN 1501 THEN 'running' WHEN 5202 THEN 'recovering'
                    WHEN 100 THEN 'failed' WHEN 2000 THEN 'conflict' WHEN 4500 THEN 'failed' ELSE 'committed' END,
             jsonb_build_object('pad', repeat('x', 400)),
             CASE WHEN g IN (301, 3102) THEN 'writer_pool_capacity' END,
             CASE WHEN g IN (100, 2000, 4500) THEN jsonb_build_object('origin', 'owner_exception') END,
             timestamptz '2026-01-01 00:00:00+00' + g * interval '1 second',
             timestamptz '2026-01-01 00:00:01+00' + g * interval '1 second'
           FROM generate_series(1, ${ROWS}) g CROSS JOIN sources s WHERE s.id = 'default' ORDER BY g`,
          [WORKTREES.a, WORKTREES.b]);
      });
      await engine.executeRaw('ANALYZE persistence_requests');
      stored = await engine.executeRaw<Stored & Record<string, unknown>>(
        `SELECT request_id::text AS request_id, worktree_id::text AS worktree_id, state, r.sequence::text AS sequence, created_at,
                blocked_reason IS NOT NULL AS blocked, error_detail IS NOT NULL AS failed FROM persistence_requests r`);
      stored.sort((x, y) => Number(x.sequence) - Number(y.sequence));
      status = await readWriterDiagnostics(recording(engine, sent));
    }, 180_000);

    afterAll(async () => { await close?.(); }, 60_000);

    async function rowsReadBy(statement: RegExp): Promise<number> {
      const matching = sent.filter(s => statement.test(s.sql));
      expect(matching).toHaveLength(1);
      const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${matching[0]!.sql}`, matching[0]!.params);
      return requestRowsRead(flatten(row!['QUERY PLAN']));
    }

    test('each worktree reports the counts, oldest unfinished request and newest committed sequence of its rows', () => {
      expect(stored).toHaveLength(ROWS);
      const expected = Object.values(WORKTREES).map(id => {
        const rows = stored.filter(row => row.worktree_id === id);
        const open = rows.filter(row => ['queued', 'deferred', 'running', 'recovering'].includes(row.state));
        const oldest = open.map(row => new Date(row.created_at).getTime()).sort((x, y) => x - y)[0];
        return { id, queued: rows.filter(row => row.state === 'queued').length, running: rows.filter(row => row.state === 'running').length,
          recovering: rows.filter(row => row.state === 'recovering').length,
          oldest_request_at: oldest === undefined ? null : new Date(oldest).toISOString(),
          last_completed_sequence: rows.filter(row => row.state === 'committed').at(-1)?.sequence ?? null };
      });
      expect(expected.map(w => w.last_completed_sequence === null)).toEqual([false, false, true]);
      const reported = (status.worktrees as Array<Record<string, unknown>>).map(w => ({ id: String(w.id), queued: w.queued, running: w.running,
        recovering: w.recovering, oldest_request_at: iso(w.oldest_request_at), last_completed_sequence: w.last_completed_sequence }));
      expect(reported).toEqual(expected);
    });

    test('blockers are the unfinished and blocked requests, oldest first', () => {
      const expected = stored.filter(row => ['queued', 'deferred', 'running', 'recovering'].includes(row.state) || row.blocked).map(row => row.request_id);
      expect(expected).toHaveLength(6);
      expect(status.blockers.map(row => row.request_id)).toEqual(expected);
    });

    test('recent failures are the requests with an error detail, newest first', () => {
      const expected = stored.filter(row => row.failed).map(row => row.request_id).reverse();
      expect(expected).toHaveLength(3);
      expect(status.recent_failures.map(row => row.request_id)).toEqual(expected);
    });

    test('the worktree statement does not read the committed history', async () => {
      expect(await rowsReadBy(/AS recovering_effects/)).toBeLessThanOrEqual(FEW);
    });

    test('the blocker statement does not read the committed history', async () => {
      expect(await rowsReadBy(/OR blocked_reason IS NOT NULL OR recovery IS NOT NULL/)).toBeLessThanOrEqual(FEW);
    });

    test('the recent-failures statement does not read the committed history', async () => {
      expect(await rowsReadBy(/WHERE error_detail IS NOT NULL/)).toBeLessThanOrEqual(FEW);
    });

    test('the indexes are valid, and the migration is a no-op when run again', async () => {
      expect(migration).toMatchObject({ idempotent: true, transaction: false, sql: '' });
      const read = () => engine.executeRaw<{ name: string; oid: string; valid: boolean }>(
        `SELECT c.relname AS name, i.indexrelid::oid::text AS oid, i.indisvalid AS valid
           FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ANY($1::text[]) ORDER BY c.relname`, [INDEXES]);
      const before = await read();
      expect(before.map(index => [index.name, index.valid])).toEqual(INDEXES.map(name => [name, true]));
      await migration!.handler!(engine);
      expect(await read()).toEqual(before);
    }, 120_000);
  });
}
