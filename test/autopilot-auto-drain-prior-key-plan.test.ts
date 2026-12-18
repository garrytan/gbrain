/**
 * The auto-drain's "did this source already drain today" read looks at today's jobs only.
 *
 * Protects: `submitAutoDrains` looks up the newest job holding today's key or one of its continuations among the jobs
 * created since the day before, and decides on it as before.
 * Fails when: the lookup has no bound on `created_at`: `starts_with(idempotency_key, ...)` cannot use an index under a
 * linguistic collation, so every source scans the whole job history on every autopilot tick.
 * Seams: none; the statement the pass sends is re-run under EXPLAIN ANALYZE on the real engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { submitAutoDrains } from '../src/commands/autopilot-dispatch.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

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

for (const backend of testBackends()) describe(`auto-drain prior key on a long history (${backend})`, () => {
  let engine: BrainEngine;
  let root: string;
  const today = new Date().toISOString().slice(0, 10);
  const KEY = `autopilot-extract-atoms-drain:notes:${today}`;
  const statements: Array<{ text: string; params: unknown[] }> = [];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-drain-prior-'));
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    await engine.executeRaw(
      `INSERT INTO minion_jobs (name, status, submission_authority, idempotency_key, created_at)
       SELECT (ARRAY['sync', 'extract-atoms-drain', 'facts-absorb'])[1 + g % 3], 'completed', '{"version":1,"kind":"application"}'::jsonb,
              'synthetic:' || g, now() - interval '3 days' - g * interval '4 minutes' FROM generate_series(1, 30000) g`);
    await engine.executeRaw('ANALYZE minion_jobs');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['notes', root]);
    for (let i = 0; i < 35; i++) {
      await engine.putPage(`notes/example-${i}`, {
        type: 'note', title: `Example ${i}`, timeline: '', frontmatter: {},
        compiled_truth: `A synthetic project records decisions about example ${i}. `.repeat(15),
      }, { sourceId: 'notes' });
    }
    await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at)
      SELECT 'managed-atoms', $1 || '-' || p.id, jsonb_build_array(jsonb_build_object('sourceId', s.id, 'incarnation', s.incarnation,
      'kind', 'page', 'pageId', p.id, 'contentHash', p.content_hash)), '2000-01-01'::timestamptz
      FROM pages p JOIN sources s ON s.id = p.source_id WHERE s.id = $1`, ['notes']);
    await engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at)
      VALUES('notes', 'world', '*', gbrain_fact_fingerprint('Synthetic claim withdrawn.'), '2000-01-02')`);
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  /** One autopilot pass, recording the prior-key lookups it sends; returns today's keys for the source afterwards. */
  async function tick(): Promise<string[]> {
    const recording = new Proxy(engine, {
      get(target, property) {
        if (property === 'executeRaw') return (text: string, params?: unknown[]) => {
          if (text.includes('starts_with(idempotency_key')) statements.push({ text, params: params ?? [] });
          return target.executeRaw(text, params);
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await withEnv({ GBRAIN_HOME: root, GBRAIN_SCHEMA_PACK: undefined }, () =>
      submitAutoDrains(recording, new MinionQueue(engine), { timeoutMs: 600_000, jsonMode: true }));
    return (await engine.executeRaw<{ key: string }>(
      `SELECT idempotency_key AS key FROM minion_jobs WHERE starts_with(idempotency_key, $1) ORDER BY id`, [KEY])).map(r => r.key);
  }
  const finish = (key: string, stopped: string) => engine.executeRaw(
    `UPDATE minion_jobs SET status = 'completed', attempts_started = 1, finished_at = now(),
            result = jsonb_build_object('stopped', $2::text, 'failure_count', 0) WHERE idempotency_key = $1`, [key, stopped]);

  test('no job today: the source is submitted and the lookup does not read the history', async () => {
    expect(await tick()).toEqual([KEY]);
    expect(statements).toHaveLength(1);
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statements[0]!.text}`, statements[0]!.params);
    const raw = row!['QUERY PLAN'];
    expect(rowsRead(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan)).toBeLessThan(2000);
  }, 180_000);

  test('a waiting drain holds the day, a clean window stop opens the next continuation', async () => {
    expect(await tick()).toEqual([KEY]);
    await finish(KEY, 'window');
    expect(await tick()).toEqual([KEY, `${KEY}:1`]);
  }, 120_000);

  test('the newest continuation decides', async () => {
    await finish(`${KEY}:1`, 'drained');
    expect(await tick()).toEqual([KEY, `${KEY}:1`]);
  }, 120_000);

  test('a job stamped shortly before midnight by a slower database clock is still found', async () => {
    await finish(`${KEY}:1`, 'window');
    await engine.executeRaw(`UPDATE minion_jobs SET created_at = $2::timestamptz - interval '90 seconds' WHERE starts_with(idempotency_key, $1)`, [KEY, `${today}T00:00:00Z`]);
    expect(await tick()).toEqual([KEY, `${KEY}:1`, `${KEY}:2`]);
  }, 120_000);
});
