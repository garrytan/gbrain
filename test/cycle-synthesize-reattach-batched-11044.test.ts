/**
 * #11044: a managed run re-attaches the completed children of already-synthesized transcripts for postprocessing.
 * It used to find them with one prefix query per transcript (`left(idempotency_key, ...)`), which no index serves, so
 * each lookup scanned all of minion_jobs. The lookup is now one exact-key query over the keys the phase already
 * loaded, whatever the transcript count.
 */

import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { managedSynthesisFixture } from './helpers/managed-synthesis-fixture.ts';
import { freezeCorpusSessions } from './helpers/frozen-corpus.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
let dataDir: string;
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gbrain-synth-reattach-'));
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: join(dataDir, 'pglite') });
    await engine.initSchema();
    engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  for (const engine of engines) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  await closePostgres?.();
  rmSync(dataDir, { recursive: true, force: true });
});

const v2Key = (identity: string, name: string, hash16: string) =>
  `dream:synth-v2:${encodeURIComponent(identity)}:filename:${encodeURIComponent(name)}:${hash16}`;

const flat = (params: unknown[] | undefined): unknown[] => (params ?? []).flatMap(p => Array.isArray(p) ? p : [p]);

test('#11044 a managed run re-attaches completed children with one exact-key lookup, not one scan per transcript', async () => {
  await managedSynthesisFixture(engines, async ({ engine, sourceId, root, calls }) => {
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
    const identity = `${sourceId}/${incarnation}`;
    const corpus = join(root, '..', 'corpus');
    mkdirSync(corpus);
    const write = (name: string) => {
      const content = `User: notes about ${name}.\n${'Assistant: Discuss the long term roadmap.\n'.repeat(15)}`;
      writeFileSync(join(corpus, name), content);
      return { name, prefix: v2Key(identity, name, createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16)) };
    };
    const job = async (key: string) => (await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'dream-inline-done', 'completed',
               jsonb_build_object('source_id', $1::text), $2, now()) RETURNING id`, [sourceId, key]))[0].id;
    const single = write('2026-09-01-single.txt');
    const chunked = write('2026-09-02-chunked.txt');
    const pruned = write('2026-09-03-pruned.txt');
    const singleId = Number(await job(single.prefix));
    const chunkIds: number[] = [];
    for (const i of [0, 1, 2]) chunkIds.push(Number(await job(`${chunked.prefix}:c${i}of3`)));
    await job(v2Key(identity, single.name, 'ffffffffffffffff'));
    await engine.executeRaw('INSERT INTO dream_synthesis_completions (source_id, idempotency_key) VALUES ($1, $2)', [sourceId, pruned.prefix]);
    freezeCorpusSessions(corpus, sourceId);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    const jobsBefore = await engine.executeRaw('SELECT id FROM minion_jobs ORDER BY id');

    // Statements over minion_jobs that name a transcript key of this run (the key-family LIKE loads do not).
    const runKeys = `dream:synth-v2:${encodeURIComponent(identity)}:filename:`;
    const lookups: Array<{ sql: string; params: unknown[] }> = [];
    const executeRaw = engine.executeRaw as (this: unknown, ...args: unknown[]) => unknown;
    const spy = spyOn(engine, 'executeRaw').mockImplementation((function (this: unknown, sql: string, params?: unknown[], ...rest: unknown[]) {
      if (/\bminion_jobs\b/.test(sql) && flat(params).some(p => typeof p === 'string' && p.startsWith(runKeys))) {
        lookups.push({ sql, params: params ?? [] });
      }
      return executeRaw.call(this, sql, params, ...rest);
    }) as typeof engine.executeRaw);
    let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
    try { result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false }); }
    finally { spy.mockRestore(); }

    expect(result.status).not.toBe('fail');
    expect(result.details.synthesis_state).toEqual({ candidates: 0, already_synthesized: 3 });
    const attached = (result.details.child_outcomes as Array<{ jobId: number | string }>).map(o => Number(o.jobId)).sort((a, b) => a - b);
    expect(attached).toEqual([singleId, ...chunkIds].sort((a, b) => a - b));
    expect(result.details.children_submitted).toBe(4);
    expect(calls()).toBe(0);
    expect(await engine.executeRaw('SELECT id FROM minion_jobs ORDER BY id')).toEqual(jobsBefore);

    expect(lookups.filter(l => l.sql.includes('left(idempotency_key'))).toEqual([]);
    expect(lookups).toHaveLength(1);
    expect(new Set(flat(lookups[0].params))).toEqual(new Set([single.prefix, ...[0, 1, 2].map(i => `${chunked.prefix}:c${i}of3`), pruned.prefix]));

    if (engine.kind === 'postgres') {
      await engine.executeRaw(`INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at)
        SELECT '{"version":1,"kind":"application"}'::jsonb, 'filler', 'filler', 'completed', '{}'::jsonb, 'filler:' || g, now()
          FROM generate_series(1, 20000) AS g`);
      await engine.executeRaw('ANALYZE minion_jobs');
      const plan = JSON.stringify(await engine.executeRaw(`EXPLAIN (FORMAT JSON) ${lookups[0].sql}`, lookups[0].params));
      expect(plan).toContain('uniq_minion_jobs_idempotency');
      expect(plan).not.toMatch(/"Node Type":\s*"Seq Scan"[^}]*"Relation Name":\s*"minion_jobs"/);
    }
  });
}, 240_000);
