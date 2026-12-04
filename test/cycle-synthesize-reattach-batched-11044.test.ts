
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import * as postprocess from '../src/core/cycle/synthesize-postprocess.ts';
import { emptyQuoteVerifyStats } from '../src/core/cycle/synthesize-verify.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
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
      const hash = createHash('sha256').update(content, 'utf8').digest('hex');
      return { name, path: join(corpus, name), hash6: hash.slice(0, 6), prefix: v2Key(identity, name, hash.slice(0, 16)) };
    };
    const job = async (key: string) => (await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'dream-inline-done', 'completed',
               jsonb_build_object('source_id', $1::text), $2, now()) RETURNING id`, [sourceId, key]))[0].id;
    const single = write('2026-09-01-single.txt');
    const chunked = write('2026-09-02-chunked.txt');
    const pruned = write('2026-09-03-pruned.txt');
    const singleId = Number(await job(single.prefix));
    const chunkIds = new Map<number, number>();
    for (const i of [2, 1, 0]) chunkIds.set(i, Number(await job(`${chunked.prefix}:c${i}of3`)));
    const wrote = (jobId: number, slug: string) => engine.executeRaw(`INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, status, input)
      VALUES ($1, 0, $2, 'brain_put_page', 'complete', $3::jsonb)`, [jobId, `tool-${jobId}`, JSON.stringify({ slug })]);
    await wrote(singleId, `wiki/personal/reflections/single-${single.hash6}`);
    for (const [i, id] of chunkIds) await wrote(id, `wiki/personal/reflections/part-${i}-${chunked.hash6}`);
    await job(v2Key(identity, single.name, 'ffffffffffffffff'));
    await engine.executeRaw('INSERT INTO dream_synthesis_completions (source_id, idempotency_key) VALUES ($1, $2)', [sourceId, pruned.prefix]);
    freezeCorpusSessions(corpus, sourceId);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    const jobsBefore = await engine.executeRaw('SELECT id FROM minion_jobs ORDER BY id');

    const runKeys = `dream:synth-v2:${encodeURIComponent(identity)}:filename:`;
    const lookups: Array<{ sql: string; params: unknown[] }> = [];
    const executeRaw = engine.executeRaw as (this: unknown, ...args: unknown[]) => unknown;
    const spy = spyOn(engine, 'executeRaw').mockImplementation((function (this: unknown, sql: string, params?: unknown[], ...rest: unknown[]) {
      if (/\bminion_jobs\b/.test(sql) && flat(params).some(p => typeof p === 'string' && p.startsWith(runKeys))) {
        lookups.push({ sql, params: params ?? [] });
      }
      return executeRaw.call(this, sql, params, ...rest);
    }) as typeof engine.executeRaw);
    let reached: { refs: Array<{ slug: string; raw_source?: string }>; childIds: number[]; jobRawSource: Map<number, string> } | undefined;
    const postprocessed = spyOn(postprocess, 'postprocessManagedSynthesis').mockImplementation((async (_e: unknown, _a: unknown, refs: never, childIds: number[], jobRawSource: Map<number, string>) => {
      reached = { refs, childIds: [...childIds], jobRawSource: new Map(jobRawSource) };
      return { writtenRefs: [], finalizedRefs: [], stats: emptyQuoteVerifyStats(), pending: 0, conflicts: [], deferral: null };
    }) as never);
    let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
    try { result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false }); }
    finally { spy.mockRestore(); postprocessed.mockRestore(); }

    expect(result.status).not.toBe('fail');
    expect(result.details.synthesis_state).toEqual({ candidates: 0, already_synthesized: 3 });
    const ascendingChunks = [...chunkIds.values()].sort((a, b) => a - b);
    expect((result.details.child_outcomes as Array<{ jobId: number | string }>).map(o => Number(o.jobId))).toEqual([singleId, ...ascendingChunks]);
    expect(reached!.childIds.map(Number)).toEqual([singleId, ...ascendingChunks]);
    expect(Object.fromEntries(reached!.jobRawSource)).toEqual(Object.fromEntries([[singleId, single.path], ...ascendingChunks.map(id => [id, chunked.path])]));
    expect(reached!.refs.map(r => [r.slug, r.raw_source]).sort()).toEqual([
      [`wiki/personal/reflections/single-${single.hash6}`, single.path],
      ...[0, 1, 2].map(i => [`wiki/personal/reflections/part-${i}-${chunked.hash6}-c${i}`, chunked.path]),
    ].sort());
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

test('#11044 a transcript discovered through two overlapping roots re-attaches its completed child once per discovery', async () => {
  await managedSynthesisFixture(engines, async ({ engine, sourceId, root, calls }) => {
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
    const corpus = join(root, '..', 'corpus');
    mkdirSync(corpus);
    const name = '2026-09-21-overlap.txt';
    const content = `User: overlap fixture.\n${'Assistant: Discuss the long term roadmap.\n'.repeat(15)}`;
    writeFileSync(join(corpus, name), content);
    const key = v2Key(`${sourceId}/${incarnation}`, name, createHash('sha256').update(content).digest('hex').slice(0, 16));
    const [{ id }] = await engine.executeRaw<{ id: number }>(`INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at)
      VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'done', 'completed', jsonb_build_object('source_id', $1::text), $2, now()) RETURNING id`, [sourceId, key]);
    freezeCorpusSessions(corpus, sourceId);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    await engine.setConfig('dream.synthesize.meeting_transcripts_dir', corpus);

    const result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false });

    expect(result.status).toBe('ok');
    expect((result.details.child_outcomes as Array<{ jobId: number | string }>).map(o => Number(o.jobId))).toEqual([Number(id), Number(id)]);
    expect(result.details.children_submitted).toBe(2);
    expect(calls()).toBe(0);
  });
}, 240_000);

for (const missing of ['re-attached', 'submitted'] as const) {
  test(`#11044 a ${missing} child deleted during the fan-out ${missing === 're-attached' ? 'is dropped' : 'still fails the phase'}`, async () => {
    await managedSynthesisFixture(engines, async ({ engine, sourceId, root }) => {
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
      const corpus = join(root, '..', 'corpus');
      mkdirSync(corpus);
      const [fresh, done] = ['2026-09-01-new.txt', '2026-09-02-completed.txt'];
      const body = (name: string) => `User: interview ${name}.\n${'Assistant: Discuss the long term roadmap.\n'.repeat(15)}`;
      for (const name of [fresh, done]) writeFileSync(join(corpus, name), body(name));
      const key = v2Key(`${sourceId}/${incarnation}`, done, createHash('sha256').update(body(done)).digest('hex').slice(0, 16));
      const [{ id: oldId }] = await engine.executeRaw<{ id: number }>(`INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at, updated_at)
        VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'done', 'completed', jsonb_build_object('source_id', $1::text), $2, '2020-01-01', '2020-01-01') RETURNING id`, [sourceId, key]);
      freezeCorpusSessions(corpus, sourceId);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);

      let newId: number | undefined;
      const add = MinionQueue.prototype.add;
      const spy = spyOn(MinionQueue.prototype, 'add').mockImplementation((async function (this: MinionQueue, ...args: Parameters<MinionQueue['add']>) {
        const [name, , opts] = args;
        const submitsFresh = name === 'subagent' && opts?.idempotency_key?.includes(fresh) && newId === undefined;
        if (submitsFresh && missing === 're-attached') await new MinionQueue(engine).prune({ status: ['completed'], olderThan: new Date('2021-01-01') });
        const job = await add.apply(this, args);
        if (submitsFresh) {
          newId = Number(job.id);
          if (missing === 'submitted') await engine.executeRaw('DELETE FROM minion_jobs WHERE id=$1', [newId]);
        }
        return job;
      }) as typeof MinionQueue.prototype.add);
      let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
      try { result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false }); }
      finally { spy.mockRestore(); }

      expect(newId).toBeDefined();
      if (missing === 'submitted') {
        expect(result.status).toBe('fail');
        expect(result.error?.message).toContain(`job ${newId} not found`);
        return;
      }
      expect(await engine.executeRaw('SELECT 1 FROM dream_synthesis_completions WHERE idempotency_key=$1', [key])).toHaveLength(1);
      expect(result.error?.message).toBeUndefined();
      expect(result.status).toBe('ok');
      expect(result.details.synthesis_state).toEqual({ candidates: 1, already_synthesized: 1 });
      const outcomes = (result.details.child_outcomes as Array<{ jobId: number | string; status: string }>).map(o => [Number(o.jobId), o.status]);
      expect(outcomes).toEqual([[newId!, 'completed']]);
      expect(outcomes.map(([id]) => id)).not.toContain(Number(oldId));
      expect(result.details.children_submitted).toBe(1);
    });
  }, 240_000);
}
