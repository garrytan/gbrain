/**
 * A submission with `maxWaiting` or `maxPending` counts the jobs of its own name, queue and source only.
 *
 * Protects: the backpressure counts of `admitJob` read the waiting jobs in the submission's scope, and count and
 * coalesce exactly as before for a named source, for no source, and with live and expired active jobs.
 * Fails when: the counts have no index on (name, queue, source) of waiting jobs, or compare the source with
 * `IS NOT DISTINCT FROM`, which no index serves. Every capped submission then reads every waiting job.
 * Seams: none; the statements admission sends are re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { testBackends } from './helpers/test-backends.ts';

interface PlanNode {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

function rowsRead(node: PlanNode): number {
  const own = node['Relation Name'] === 'minion_jobs'
    ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1)
    : 0;
  return own + (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0);
}

type Statement = { text: string; params: unknown[] };

for (const backend of testBackends()) describe(`backpressure counts on a waiting backlog (${backend})`, () => {
  let engine: BrainEngine;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  /** `call` on an engine that records the job-table statements it sends. */
  async function recorded<T>(call: (e: BrainEngine) => Promise<T>): Promise<{ result: T; statements: Statement[] }> {
    const statements: Statement[] = [];
    const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
      get(inner, property) {
        if (property === 'executeRaw') return (text: string, params?: unknown[]) => {
          if (text.includes('minion_jobs') && !text.includes('pg_advisory')) statements.push({ text, params: params ?? [] });
          return inner.executeRaw(text, params);
        };
        if (property === 'transaction') return (fn: (tx: BrainEngine) => Promise<unknown>) => inner.transaction(tx => fn(wrap(tx)));
        const value = Reflect.get(inner, property);
        return typeof value === 'function' ? value.bind(inner) : value;
      },
    });
    const result = await call(wrap(engine));
    return { result, statements };
  }

  /** Rows of minion_jobs the statement reads on this data. */
  async function read(statement: Statement): Promise<number> {
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.text}`, statement.params);
    const raw = row!['QUERY PLAN'];
    return rowsRead(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan);
  }

  const APP = `'{"version":1,"kind":"application"}'::jsonb`;

  const queue = (e: BrainEngine) => new MinionQueue(e);
  const counts = (statements: Statement[]) => statements.filter(s => /count\(\*\)/.test(s.text));
  const insert = async (name: string, status: string, data: string, lock = 'NULL') => (await engine.executeRaw<{ id: number }>(
    `INSERT INTO minion_jobs (name, status, submission_authority, data, lock_until) VALUES ($1, $2, ${APP}, $3::text::jsonb, ${lock}) RETURNING id`, [name, status, data]))[0]!.id;

  test('a source with nothing queued is admitted without reading the backlog', async () => {
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority, data)
       SELECT (ARRAY['other', 'probe'])[1 + g % 2], 'waiting', ${APP}, jsonb_build_object('sourceId', 'src-' || (g % 40))
         FROM generate_series(1, 30000) g`);
    await engine.executeRaw('ANALYZE minion_jobs');
    for (const opts of [{ maxWaiting: 1 }, { maxPending: 1 }]) {
      const { result, statements } = await recorded(e => queue(e).add('probe', { sourceId: `idle-${Object.keys(opts)[0]}` }, opts));
      expect(result.coalesced).toBeFalsy();
      const sent = counts(statements);
      expect(sent).toHaveLength(1);
      expect(await read(sent[0]!)).toBeLessThan(100);
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = $1`, [result.id]);
    }
  }, 180_000);

  test('maxWaiting coalesces onto the waiting job of the same source, in either spelling', async () => {
    const id = await insert('probe', 'waiting', '{"source_id":"notes"}');
    const hit = await queue(engine).add('probe', { sourceId: 'notes' }, { maxWaiting: 1 });
    expect({ id: hit.id, coalesced: hit.coalesced }).toEqual({ id, coalesced: true });
    const miss = await queue(engine).add('probe', { sourceId: 'mail' }, { maxWaiting: 1 });
    expect(miss.coalesced).toBeFalsy();
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [[id, miss.id]]);
  }, 120_000);

  test('maxPending counts a live active job and not an expired one', async () => {
    const expired = await insert('probe', 'active', '{"sourceId":"cal"}', `now() - interval '1 hour'`);
    const admitted = await queue(engine).add('probe', { sourceId: 'cal' }, { maxPending: 1 });
    expect(admitted.coalesced).toBeFalsy();
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = $1`, [admitted.id]);
    const live = await insert('probe', 'active', '{"sourceId":"cal"}', `now() + interval '1 hour'`);
    const hit = await queue(engine).add('probe', { sourceId: 'cal' }, { maxPending: 1 });
    expect({ id: hit.id, coalesced: hit.coalesced }).toEqual({ id: live, coalesced: true });
    await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = ANY($1::int[])`, [[expired, live]]);
  }, 120_000);

  test('with no source, maxWaiting counts every source and maxPending only sourceless jobs', async () => {
    const waiting = await queue(engine).add('probe', {}, { maxWaiting: 1 });
    expect(waiting.coalesced).toBe(true);
    const pending = await queue(engine).add('probe', {}, { maxPending: 1 });
    expect(pending.coalesced).toBeFalsy();
    const again = await queue(engine).add('probe', {}, { maxPending: 1 });
    expect({ id: again.id, coalesced: again.coalesced }).toEqual({ id: pending.id, coalesced: true });
  }, 120_000);
});
