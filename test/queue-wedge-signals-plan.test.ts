/**
 * Every job submit probes its queue (probeQueueState -> readWedgeSignals), and nothing prunes completed jobs
 * automatically. Written as one aggregate over the queue, that read visits every job the queue ever ran. This
 * captures the statement readWedgeSignals sends, explains it on a queue holding 20,000 completed jobs, and counts
 * the minion_jobs rows it reads.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const COMPLETED = 20_000;
const AUTHORITY = '{"version":1,"kind":"application"}';
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(
    `INSERT INTO minion_jobs (name, queue, status, submission_authority, data, created_at, updated_at, finished_at)
     SELECT (ARRAY['autopilot-cycle', 'embed', 'sync'])[1 + g % 3], 'default', 'completed', $1::jsonb, '{}'::jsonb,
            now() - make_interval(secs => g), now() - make_interval(secs => g), now() - make_interval(secs => g)
       FROM generate_series(1, $2::int) g`, [AUTHORITY, COMPLETED]);
  await engine.executeRaw(
    `INSERT INTO minion_jobs (name, queue, status, submission_authority, data, delay_until) VALUES
       ('embed', 'default', 'waiting', $1::jsonb, '{}', NULL),
       ('sync', 'default', 'delayed', $1::jsonb, '{}', now() - interval '1 minute'),
       ('embed', 'default', 'delayed', $1::jsonb, '{}', now() + interval '1 hour')`, [AUTHORITY]);
  await engine.executeRaw('ANALYZE minion_jobs');
}, 120_000);

afterAll(async () => { await engine.disconnect(); });

interface PlanNode { 'Relation Name'?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[] }
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];

describe('queue wedge signals on a queue with a long history', () => {
  test('read the queue by status, not every job it ever ran', async () => {
    let sent: [string, unknown[]] | undefined;
    const real = engine.executeRaw.bind(engine);
    const spy = spyOn(engine, 'executeRaw').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (/FROM minion_jobs/.test(sql) && /AS stalled/.test(sql)) sent ??= [sql, params ?? []];
      return real(sql, params);
    }) as typeof engine.executeRaw);
    let signals: Awaited<ReturnType<PGLiteEngine['readWedgeSignals']>>;
    try {
      signals = await engine.readWedgeSignals('default', ['embed', 'sync']);
    } finally {
      spy.mockRestore();
    }
    expect(signals).toMatchObject({ stalled: 0, activeHealthy: 0, waiting: 1, waitingClaimable: 2 });
    expect(signals.lastCompleted).toBeInstanceOf(Date);
    expect(signals.lastCompletedClaimable).toBeInstanceOf(Date);

    expect(sent).toBeDefined();
    const [text, params] = sent!;
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
    const read = walk(row!['QUERY PLAN'][0]!.Plan)
      .filter(node => node['Relation Name'] === 'minion_jobs')
      .reduce((sum, node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 1), 0);
    expect(read).toBeLessThan(100);
  }, 120_000);
});
