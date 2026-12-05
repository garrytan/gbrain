/**
 * #11044: managed Dream synthesize re-attaches completed child jobs using one
 * batched exact-key lookup (`idempotency_key = ANY($1::text[])`) instead of a
 * per-transcript `OR left(idempotency_key, ...)` sequential scan.
 *
 * Covers:
 * - strict `:c<i>of<n>` chunk-suffix matching (rejecting stray `:c...` prefix
 *   collisions, embedded/trailing segments, and out-of-range chunk indices);
 * - chunked + unchunked + already-pruned completions in one batched query;
 * - Postgres `EXPLAIN (FORMAT JSON)` verification that the lookup uses
 *   `uniq_minion_jobs_idempotency` with no sequential scan on `minion_jobs`;
 * - overlapping transcript roots (one re-attach per discovery);
 * - prune-race safety when a re-attached child is pruned mid-fan-out (both with
 *   a co-submitted fresh child and when all re-attached children are pruned),
 *   while a missing newly submitted child still fails the phase.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { findSynthV2Completion, loadCompletedSynthChildren } from '../src/core/cycle/synthesize-completion.ts';
import * as postprocess from '../src/core/cycle/synthesize-postprocess.ts';
import { emptyQuoteVerifyStats } from '../src/core/cycle/synthesize-verify.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { managedSynthesisFixture } from './helpers/managed-synthesis-fixture.ts';
import { freezeCorpusSessions } from './helpers/frozen-corpus.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
let dataDir: string;
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gbrain-synth-reattach-11044-'));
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
  for (const engine of engines) {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
  }
  await closePostgres?.();
  rmSync(dataDir, { recursive: true, force: true });
});

const v2Key = (identity: string, name: string, hash16: string): string =>
  `dream:synth-v2:${encodeURIComponent(identity)}:filename:${encodeURIComponent(name)}:${hash16}`;

const flatParams = (params: unknown[] | undefined): unknown[] =>
  (params ?? []).flatMap(p => (Array.isArray(p) ? p : [p]));

describe('findSynthV2Completion strict chunk-suffix matching', () => {
  const identity = 'source-a/inc-1';
  const filePath = '/tmp/corpus/2026-09-01-notes.txt';
  const hash16 = '0123456789abcdef';
  const base = v2Key(identity, '2026-09-01-notes.txt', hash16);

  test('accepts exact unchunked and complete valid :c<i>of<n> sets (including colons in names)', () => {
    expect(findSynthV2Completion([base], filePath, hash16, identity)).toBe('single');
    expect(findSynthV2Completion([`${base}:c0of2`, `${base}:c1of2`], filePath, hash16, identity)).toBe('chunked');
    expect(findSynthV2Completion([`${base}:c0of2`], filePath, hash16, identity)).toBeNull();

    const colonIdentity = 'source:a/inc:1';
    const colonPath = '/tmp/corpus/2026:09:01-notes.txt';
    const colonBase = v2Key(colonIdentity, '2026:09:01-notes.txt', hash16);
    expect(findSynthV2Completion([`${colonBase}:c0of2`, `${colonBase}:c1of2`], colonPath, hash16, colonIdentity)).toBe('chunked');
  });

  test('rejects stray :c prefixes, embedded :cstray:c<i>of<n>, trailing segments, and out-of-bounds indices', () => {
    expect(findSynthV2Completion([`${base}:cstray`], filePath, hash16, identity)).toBeNull();
    expect(findSynthV2Completion([`${base}:cstray:c0of2`, `${base}:cstray:c1of2`], filePath, hash16, identity)).toBeNull();
    expect(findSynthV2Completion([`${base}:c0of2:extra`, `${base}:c1of2:extra`], filePath, hash16, identity)).toBeNull();
    expect(findSynthV2Completion([`${base}:c0of0`], filePath, hash16, identity)).toBeNull();
    expect(findSynthV2Completion([`${base}:c1of1`], filePath, hash16, identity)).toBeNull();
    expect(findSynthV2Completion([`${base}:c0of2extra`, `${base}:c1of2extra`], filePath, hash16, identity)).toBeNull();
  });

  test('loadCompletedSynthChildren batches exact keys, skips SQL when none complete, handles duplicate paths and shared basenames', async () => {
    const mkTranscript = (filePath: string, contentHash: string) => ({ filePath, contentHash });
    const hashA = '0123456789abcdef0000000000000000';
    const hashB = 'fedcba98765432100000000000000000';
    const baseA = v2Key(identity, 'shared.txt', hashA.slice(0, 16));
    const baseB = v2Key(identity, 'chunked.txt', hashB.slice(0, 16));

    // Zero completed transcripts -> zero SQL queries.
    let sqlCalls = 0;
    const noopEngine = {
      executeRaw: async () => { sqlCalls++; return []; },
    };
    const empty = await loadCompletedSynthChildren(
      noopEngine,
      [`${baseB}:c0of2`, `${baseA}:cstray`, `${baseA}:cstray:c0of2`],
      [mkTranscript('/root-a/shared.txt', hashA), mkTranscript('/root-a/chunked.txt', hashB)],
      identity,
    );
    expect(empty.size).toBe(0);
    expect(sqlCalls).toBe(0);

    // Duplicate successfulKeys, two roots with same basename+hash, duplicate same filePath, plus stray keys.
    const queriedKeys: string[][] = [];
    const stubEngine = {
      executeRaw: async <T,>(_sql: string, params?: unknown[]): Promise<T[]> => {
        queriedKeys.push([...(params?.[0] as string[])]);
        return [
          { id: 10, idempotency_key: baseA },
          { id: 20, idempotency_key: `${baseB}:c0of2` },
          { id: 21, idempotency_key: `${baseB}:c1of2` },
        ] as T[];
      },
    };
    const byPath = await loadCompletedSynthChildren(
      stubEngine,
      [
        baseA,
        baseA,
        `${baseA}:cstray`,
        `${baseA}:cstray:c0of2`,
        `${baseA}:c0of2:extra`,
        `${baseA}:c2of2`,
        `${baseB}:c0of2`,
        `${baseB}:c1of2`,
        `${baseB}:cstray`,
      ],
      [
        mkTranscript('/root-a/shared.txt', hashA),
        mkTranscript('/root-a/shared.txt', hashA),
        mkTranscript('/root-b/shared.txt', hashA),
        mkTranscript('/root-a/chunked.txt', hashB),
      ],
      identity,
    );

    expect(queriedKeys).toHaveLength(1);
    expect(new Set(queriedKeys[0])).toEqual(new Set([baseA, `${baseB}:c0of2`, `${baseB}:c1of2`]));
    expect(byPath.get('/root-a/shared.txt')).toEqual([{ id: 10, idempotency_key: baseA }]);
    expect(byPath.get('/root-b/shared.txt')).toEqual([{ id: 10, idempotency_key: baseA }]);
    expect(byPath.get('/root-a/chunked.txt')).toEqual([
      { id: 20, idempotency_key: `${baseB}:c0of2` },
      { id: 21, idempotency_key: `${baseB}:c1of2` },
    ]);
  });

  test('on a Rust brain loadCompletedSynthChildren reads through the typed per-key member, never raw SQL, and keeps only exact keys', async () => {
    const hashA = '0123456789abcdef0000000000000000';
    const hashB = 'fedcba98765432100000000000000000';
    const baseA = v2Key(identity, 'shared.txt', hashA.slice(0, 16));
    const baseB = v2Key(identity, 'chunked.txt', hashB.slice(0, 16));
    const asked: string[] = [];
    const rustEngine = {
      kind: 'rust' as const,
      executeRaw: async (): Promise<never> => { throw new Error('raw SQL is refused on a Rust brain'); },
      listCompletedSynthJobs: async (key: string) => {
        asked.push(key);
        // The typed member matches the key and every `:c` suffix, so it can return a stray chunk key.
        return key === baseA ? [{ id: 10, idempotency_key: baseA }]
          : [{ id: 21, idempotency_key: `${baseB}:c1of2` }, { id: 20, idempotency_key: `${baseB}:c0of2` }, { id: 22, idempotency_key: `${baseB}:cstray` }];
      },
    };
    const byPath = await loadCompletedSynthChildren(
      rustEngine,
      [baseA, `${baseB}:c0of2`, `${baseB}:c1of2`],
      [{ filePath: '/root-a/shared.txt', contentHash: hashA }, { filePath: '/root-a/chunked.txt', contentHash: hashB }],
      identity,
    );
    expect(new Set(asked)).toEqual(new Set([baseA, baseB]));
    expect(byPath.get('/root-a/shared.txt')).toEqual([{ id: 10, idempotency_key: baseA }]);
    expect(byPath.get('/root-a/chunked.txt')).toEqual([
      { id: 20, idempotency_key: `${baseB}:c0of2` },
      { id: 21, idempotency_key: `${baseB}:c1of2` },
    ]);
  });
});

test('#11044 managed re-attach batches exact keys, rejects prefix collisions, preserves order, and uses the unique index on Postgres', async () => {
  await managedSynthesisFixture(engines, async ({ engine, sourceId, root, calls }) => {
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(
      'SELECT incarnation::text AS incarnation FROM sources WHERE id = $1',
      [sourceId],
    );
    const identity = `${sourceId}/${incarnation}`;
    const corpus = join(root, '..', 'corpus');
    mkdirSync(corpus);

    const writeTranscript = (name: string) => {
      const content = `User: notes about ${name}.\n${'Assistant: Discuss the long term roadmap.\n'.repeat(15)}`;
      writeFileSync(join(corpus, name), content);
      const hash = createHash('sha256').update(content, 'utf8').digest('hex');
      return {
        name,
        path: join(corpus, name),
        hash6: hash.slice(0, 6),
        prefix: v2Key(identity, name, hash.slice(0, 16)),
      };
    };

    const insertCompletedJob = async (key: string): Promise<number> => {
      const [{ id }] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'dream-inline-done', 'completed',
                 jsonb_build_object('source_id', $1::text), $2, now())
         RETURNING id`,
        [sourceId, key],
      );
      return Number(id);
    };

    const single = writeTranscript('2026-09-01-single.txt');
    const chunked = writeTranscript('2026-09-02-chunked.txt');
    const pruned = writeTranscript('2026-09-03-pruned.txt');

    const singleId = await insertCompletedJob(single.prefix);
    const chunkIds = new Map<number, number>();
    for (const i of [2, 1, 0]) {
      chunkIds.set(i, await insertCompletedJob(`${chunked.prefix}:c${i}of3`));
    }

    // Prefix-collision negative cases that a naive left(idempotency_key, ...) or loose regex would falsely attach.
    const strayIds = [
      await insertCompletedJob(`${single.prefix}:cstray`),
      await insertCompletedJob(`${single.prefix}:cstray:c0of2`),
      await insertCompletedJob(`${single.prefix}:c0of2:extra`),
      await insertCompletedJob(`${single.prefix}:c2of2`),
      await insertCompletedJob(`${single.prefix}:c0of0`),
      await insertCompletedJob(`${chunked.prefix}:cstray`),
      await insertCompletedJob(v2Key(identity, single.name, 'ffffffffffffffff')),
    ];

    const recordPutPage = (jobId: number, slug: string) =>
      engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, status, input)
         VALUES ($1, 0, $2, 'brain_put_page', 'complete', $3::jsonb)`,
        [jobId, `tool-${jobId}`, JSON.stringify({ slug })],
      );
    await recordPutPage(singleId, `wiki/personal/reflections/single-${single.hash6}`);
    for (const [i, id] of chunkIds) {
      await recordPutPage(id, `wiki/personal/reflections/part-${i}-${chunked.hash6}`);
    }

    await engine.executeRaw(
      'INSERT INTO dream_synthesis_completions (source_id, idempotency_key) VALUES ($1, $2)',
      [sourceId, pruned.prefix],
    );
    freezeCorpusSessions(corpus, sourceId);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    const jobsBefore = await engine.executeRaw('SELECT id FROM minion_jobs ORDER BY id');

    const runKeysPrefix = `dream:synth-v2:${encodeURIComponent(identity)}:filename:`;
    const lookups: Array<{ sql: string; params: unknown[] }> = [];
    const origExecuteRaw = engine.executeRaw as (this: unknown, ...args: unknown[]) => unknown;
    const rawSpy = spyOn(engine, 'executeRaw').mockImplementation((function (
      this: unknown,
      sql: string,
      params?: unknown[],
      ...rest: unknown[]
    ) {
      if (/\bminion_jobs\b/.test(sql) && flatParams(params).some(p => typeof p === 'string' && p.startsWith(runKeysPrefix))) {
        lookups.push({ sql, params: params ?? [] });
      }
      return origExecuteRaw.call(this, sql, params, ...rest);
    }) as typeof engine.executeRaw);

    let reached: { refs: Array<{ slug: string; raw_source?: string }>; childIds: number[]; jobRawSource: Map<number, string> } | undefined;
    const postSpy = spyOn(postprocess, 'postprocessManagedSynthesis').mockImplementation((async (
      _e: unknown,
      _a: unknown,
      refs: Array<{ slug: string; raw_source?: string }>,
      childIds: number[],
      jobRawSource: Map<number, string>,
    ) => {
      reached = { refs, childIds: [...childIds], jobRawSource: new Map(jobRawSource) };
      return { writtenRefs: [], finalizedRefs: [], stats: emptyQuoteVerifyStats(), pending: 0, conflicts: [], deferral: null };
    }) as never);

    let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
    try {
      result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false });
    } finally {
      rawSpy.mockRestore();
      postSpy.mockRestore();
    }

    expect(result.status).not.toBe('fail');
    expect(result.details.synthesis_state).toEqual({ candidates: 0, already_synthesized: 3 });

    const ascendingChunks = [...chunkIds.values()].sort((a, b) => a - b);
    const expectedIds = [singleId, ...ascendingChunks];
    const outcomeIds = (result.details.child_outcomes as Array<{ jobId: number | string }>).map(o => Number(o.jobId));
    expect(outcomeIds).toEqual(expectedIds);
    for (const strayId of strayIds) {
      expect(outcomeIds).not.toContain(strayId);
    }

    expect(reached!.childIds.map(Number)).toEqual(expectedIds);
    expect(Object.fromEntries(reached!.jobRawSource)).toEqual(
      Object.fromEntries([[singleId, single.path], ...ascendingChunks.map(id => [id, chunked.path])]),
    );
    expect(reached!.refs.map(r => [r.slug, r.raw_source]).sort()).toEqual(
      [
        [`wiki/personal/reflections/single-${single.hash6}`, single.path],
        ...[0, 1, 2].map(i => [`wiki/personal/reflections/part-${i}-${chunked.hash6}-c${i}`, chunked.path]),
      ].sort(),
    );
    expect(result.details.children_submitted).toBe(4);
    expect(calls()).toBe(0);
    expect(await engine.executeRaw('SELECT id FROM minion_jobs ORDER BY id')).toEqual(jobsBefore);

    expect(lookups.filter(l => l.sql.includes('left(idempotency_key'))).toEqual([]);
    expect(lookups).toHaveLength(1);
    expect(new Set(flatParams(lookups[0].params))).toEqual(
      new Set([single.prefix, ...[0, 1, 2].map(i => `${chunked.prefix}:c${i}of3`), pruned.prefix]),
    );

    if (engine.kind === 'postgres') {
      await engine.executeRaw(
        `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at)
         SELECT '{"version":1,"kind":"application"}'::jsonb, 'filler', 'filler', 'completed', '{}'::jsonb, 'filler:' || g, now()
           FROM generate_series(1, 20000) AS g`,
      );
      await engine.executeRaw('ANALYZE minion_jobs');
      const plan = JSON.stringify(await engine.executeRaw(`EXPLAIN (FORMAT JSON) ${lookups[0].sql}`, lookups[0].params));
      expect(plan).toContain('uniq_minion_jobs_idempotency');
      expect(plan).not.toMatch(/"Node Type":\s*"Seq Scan"[^}]*"Relation Name":\s*"minion_jobs"/);
    }
  });
}, 240_000);

test('#11044 overlapping transcript roots re-attach a completed child once per discovery with one lookup', async () => {
  await managedSynthesisFixture(engines, async ({ engine, sourceId, root, calls }) => {
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(
      'SELECT incarnation::text AS incarnation FROM sources WHERE id = $1',
      [sourceId],
    );
    const identity = `${sourceId}/${incarnation}`;
    const corpus = join(root, '..', 'corpus');
    mkdirSync(corpus);
    const name = '2026-09-21-overlap.txt';
    const content = `User: overlap fixture.\n${'Assistant: Discuss the long term roadmap.\n'.repeat(15)}`;
    writeFileSync(join(corpus, name), content);
    const key = v2Key(identity, name, createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16));
    const [{ id }] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'done', 'completed',
               jsonb_build_object('source_id', $1::text), $2, now())
       RETURNING id`,
      [sourceId, key],
    );
    freezeCorpusSessions(corpus, sourceId);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    await engine.setConfig('dream.synthesize.meeting_transcripts_dir', corpus);

    const runKeysPrefix = `dream:synth-v2:${encodeURIComponent(identity)}:filename:`;
    let lookupCount = 0;
    const origExecuteRaw = engine.executeRaw as (this: unknown, ...args: unknown[]) => unknown;
    const rawSpy = spyOn(engine, 'executeRaw').mockImplementation((function (
      this: unknown,
      sql: string,
      params?: unknown[],
      ...rest: unknown[]
    ) {
      if (/\bminion_jobs\b/.test(sql) && flatParams(params).some(p => typeof p === 'string' && p.startsWith(runKeysPrefix))) {
        lookupCount++;
      }
      return origExecuteRaw.call(this, sql, params, ...rest);
    }) as typeof engine.executeRaw);

    let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
    try {
      result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false });
    } finally {
      rawSpy.mockRestore();
    }

    expect(result.status).toBe('ok');
    expect((result.details.child_outcomes as Array<{ jobId: number | string }>).map(o => Number(o.jobId))).toEqual([
      Number(id),
      Number(id),
    ]);
    expect(result.details.children_submitted).toBe(2);
    expect(lookupCount).toBe(1);
    expect(calls()).toBe(0);
  });
}, 240_000);

for (const missing of ['re-attached', 'submitted'] as const) {
  test(`#11044 a ${missing} child removed during the fan-out ${missing === 're-attached' ? 'is dropped' : 'still fails the phase'}`, async () => {
    await managedSynthesisFixture(engines, async ({ engine, sourceId, root }) => {
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(
        'SELECT incarnation::text AS incarnation FROM sources WHERE id = $1',
        [sourceId],
      );
      const corpus = join(root, '..', 'corpus');
      mkdirSync(corpus);
      const [fresh, done] = ['2026-09-01-new.txt', '2026-09-02-completed.txt'];
      const body = (name: string) =>
        `User: interview ${name}.\n${'Assistant: Discuss the long term roadmap.\n'.repeat(15)}`;
      for (const name of [fresh, done]) writeFileSync(join(corpus, name), body(name));
      const key = v2Key(
        `${sourceId}/${incarnation}`,
        done,
        createHash('sha256').update(body(done), 'utf8').digest('hex').slice(0, 16),
      );
      const [{ id: oldId }] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at, updated_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'done', 'completed',
                 jsonb_build_object('source_id', $1::text), $2, '2020-01-01', '2020-01-01')
         RETURNING id`,
        [sourceId, key],
      );
      freezeCorpusSessions(corpus, sourceId);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);

      let newId: number | undefined;
      const origAdd = MinionQueue.prototype.add;
      const addSpy = spyOn(MinionQueue.prototype, 'add').mockImplementation((async function (
        this: MinionQueue,
        ...args: Parameters<MinionQueue['add']>
      ) {
        const [name, , opts] = args;
        const submitsFresh = name === 'subagent' && opts?.idempotency_key?.includes(fresh) && newId === undefined;
        if (submitsFresh && missing === 're-attached') {
          await new MinionQueue(engine).prune({ status: ['completed'], olderThan: new Date('2021-01-01') });
        }
        const job = await origAdd.apply(this, args);
        if (submitsFresh) {
          newId = Number(job.id);
          if (missing === 'submitted') {
            await engine.executeRaw('DELETE FROM minion_jobs WHERE id = $1', [newId]);
          }
        }
        return job;
      }) as typeof MinionQueue.prototype.add);

      let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
      try {
        result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false });
      } finally {
        addSpy.mockRestore();
      }

      expect(newId).toBeDefined();
      if (missing === 'submitted') {
        expect(result.status).toBe('fail');
        expect(result.error?.message).toContain(`job ${newId} not found`);
        return;
      }
      expect(
        await engine.executeRaw('SELECT 1 FROM dream_synthesis_completions WHERE idempotency_key = $1', [key]),
      ).toHaveLength(1);
      expect(result.error?.message).toBeUndefined();
      expect(result.status).toBe('ok');
      expect(result.details.synthesis_state).toEqual({ candidates: 1, already_synthesized: 1 });
      const outcomes = (result.details.child_outcomes as Array<{ jobId: number | string; status: string }>).map(o => [
        Number(o.jobId),
        o.status,
      ]);
      expect(outcomes).toEqual([[newId!, 'completed']]);
      expect(outcomes.map(([id]) => id)).not.toContain(Number(oldId));
      expect(result.details.children_submitted).toBe(1);
      expect(result.details.transcripts_processed).toBe(1);
      expect(result.details.skips).toContainEqual({ filePath: join(corpus, done), reason: 'reattach_pruned' });
    });
  }, 240_000);
}

test('#11044 when every re-attached child is pruned before the wait loop, routes through no-work path without cooldown or empty summary', async () => {
  await managedSynthesisFixture(engines, async ({ engine, sourceId, root, calls }) => {
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(
      'SELECT incarnation::text AS incarnation FROM sources WHERE id = $1',
      [sourceId],
    );
    const identity = `${sourceId}/${incarnation}`;
    const corpus = join(root, '..', 'corpus');
    mkdirSync(corpus);
    const name = '2026-09-22-only-reattached.txt';
    const filePath = join(corpus, name);
    const content = `User: only re-attached fixture.\n${'Assistant: Discuss the long term roadmap.\n'.repeat(15)}`;
    writeFileSync(filePath, content);
    const key = v2Key(identity, name, createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16));
    await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at, updated_at)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'done', 'completed',
               jsonb_build_object('source_id', $1::text), $2, '2020-01-01', '2020-01-01')
       RETURNING id`,
      [sourceId, key],
    );
    freezeCorpusSessions(corpus, sourceId);
    await engine.executeRaw("DELETE FROM config WHERE key = 'dream.synthesize.last_completion_ts'");
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    await engine.setConfig('dream.synthesize.cooldown_hours', '12');

    const runKeysPrefix = `dream:synth-v2:${encodeURIComponent(identity)}:filename:`;
    let prunedOnce = false;
    const origExecuteRaw = engine.executeRaw as (this: unknown, ...args: unknown[]) => unknown;
    const rawSpy = spyOn(engine, 'executeRaw').mockImplementation((async function (
      this: unknown,
      sql: string,
      params?: unknown[],
      ...rest: unknown[]
    ) {
      const rows = await origExecuteRaw.call(this, sql, params, ...rest);
      if (
        !prunedOnce
        && /\bminion_jobs\b/.test(sql)
        && flatParams(params).some(p => typeof p === 'string' && p.startsWith(runKeysPrefix))
      ) {
        prunedOnce = true;
        await new MinionQueue(engine).prune({ status: ['completed'], olderThan: new Date('2021-01-01') });
      }
      return rows;
    }) as typeof engine.executeRaw);

    let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
    try {
      result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false });
    } finally {
      rawSpy.mockRestore();
    }

    expect(prunedOnce).toBe(true);
    expect(result.error?.message).toBeUndefined();
    expect(result.status).toBe('ok');
    expect(result.summary).toContain('no synthesis submitted');
    expect(result.details.transcripts_processed).toBe(0);
    expect(result.details.children_submitted).toBe(0);
    expect(result.details.skips).toContainEqual({ filePath, reason: 'reattach_pruned' });
    expect(await engine.getConfig('dream.synthesize.last_completion_ts')).toBeNull();
    expect(
      await engine.executeRaw(
        "SELECT slug FROM pages WHERE source_id = $1 AND slug LIKE 'dream-cycle-summaries/%'",
        [sourceId],
      ),
    ).toEqual([]);
    expect(calls()).toBe(0);
    expect(
      await engine.executeRaw('SELECT 1 FROM dream_synthesis_completions WHERE idempotency_key = $1', [key]),
    ).toHaveLength(1);
  });
}, 240_000);

test('#11044 partial-prune of a chunked re-attached transcript marks its synthesis generation partial instead of complete', async () => {
  await managedSynthesisFixture(engines, async ({ engine, sourceId, root }) => {
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(
      'SELECT incarnation::text AS incarnation FROM sources WHERE id = $1',
      [sourceId],
    );
    const identity = `${sourceId}/${incarnation}`;
    const corpus = join(root, '..', 'corpus');
    mkdirSync(corpus);
    const name = '2026-09-23-partial-prune.txt';
    const filePath = join(corpus, name);
    const content = `User: partial prune chunked transcript.\n${'Assistant: Discuss the long term roadmap.\n'.repeat(15)}`;
    writeFileSync(filePath, content);
    const hash = createHash('sha256').update(content, 'utf8').digest('hex');
    const prefix = v2Key(identity, name, hash.slice(0, 16));

    // Chunk 0 is old (pruned mid-run); chunk 1 is fresh (survives).
    await engine.executeRaw(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at, updated_at)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'done', 'completed',
               jsonb_build_object('source_id', $1::text), $2, '2020-01-01', '2020-01-01')`,
      [sourceId, `${prefix}:c0of2`],
    );
    const [{ id: chunk1Id }] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at, updated_at)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'done', 'completed',
               jsonb_build_object('source_id', $1::text), $2, now(), now())
       RETURNING id`,
      [sourceId, `${prefix}:c1of2`],
    );
    const survivingSlug = `wiki/personal/reflections/part-1-${hash.slice(0, 6)}-c1`;
    await engine.executeRaw(
      `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, status, input)
       VALUES ($1, 0, 'tool-c1', 'brain_put_page', 'complete', $2::jsonb)`,
      [chunk1Id, JSON.stringify({ slug: survivingSlug })],
    );
    await submitPageMutation(
      {
        engine,
        sourceId,
        remote: false as const,
        config: { engine: engine.kind, embedding_disabled: true },
        dryRun: false,
        logger: { info() {}, warn() {}, error() {} },
      },
      {
        operation: 'put_page',
        params: {
          slug: survivingSlug,
          content: '---\ntitle: Surviving chunk\ntype: note\n---\nSurviving chunk notes.',
          request_id: randomUUID(),
        },
      },
    );
    freezeCorpusSessions(corpus, sourceId);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);

    const runKeysPrefix = `dream:synth-v2:${encodeURIComponent(identity)}:filename:`;
    let prunedOnce = false;
    const origExecuteRaw = engine.executeRaw as (this: unknown, ...args: unknown[]) => unknown;
    const rawSpy = spyOn(engine, 'executeRaw').mockImplementation((async function (
      this: unknown,
      sql: string,
      params?: unknown[],
      ...rest: unknown[]
    ) {
      const rows = await origExecuteRaw.call(this, sql, params, ...rest);
      if (
        !prunedOnce
        && /\bminion_jobs\b/.test(sql)
        && flatParams(params).some(p => typeof p === 'string' && p.startsWith(runKeysPrefix))
      ) {
        prunedOnce = true;
        await new MinionQueue(engine).prune({ status: ['completed'], olderThan: new Date('2021-01-01') });
      }
      return rows;
    }) as typeof engine.executeRaw);

    const postSpy = spyOn(postprocess, 'postprocessManagedSynthesis').mockImplementation((async (
      _e: unknown,
      _a: unknown,
      refs: Array<{ slug: string; source_id: string; raw_source?: string }>,
    ) => ({
      writtenRefs: refs,
      finalizedRefs: refs,
      stats: emptyQuoteVerifyStats(),
      pending: 0,
      conflicts: [],
      deferral: null,
    })) as never);

    let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
    try {
      result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false });
    } finally {
      rawSpy.mockRestore();
      postSpy.mockRestore();
    }

    expect(prunedOnce).toBe(true);
    expect(result.status).toBe('ok');
    const gens = result.details.synthesis_generations as { activated: number; partial: number; retired: string[] };
    expect(gens.activated).toBe(1);
    expect(gens.partial).toBe(1);
    expect(gens.retired).toEqual([]);
  });
}, 240_000);

test('#11044 a coalesced already-completed partial chunk pruned during sibling submission is dropped cleanly', async () => {
  await managedSynthesisFixture(engines, async ({ engine, sourceId, root }) => {
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(
      'SELECT incarnation::text AS incarnation FROM sources WHERE id = $1',
      [sourceId],
    );
    const identity = `${sourceId}/${incarnation}`;
    const corpus = join(root, '..', 'corpus');
    mkdirSync(corpus);
    const name = '2026-09-24-coalesced-chunk.txt';
    // >350k chars so max_prompt_tokens=100000 splits deterministically into 2 chunks.
    const content = `User: long multi-chunk session.\n${'Assistant: Discuss the long term roadmap and architecture notes.\n'.repeat(6500)}`;
    writeFileSync(join(corpus, name), content);
    const hash16 = createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
    const prefix = v2Key(identity, name, hash16);

    // Seed only chunk 0 as already completed (old) so the transcript is NOT complete yet,
    // causing submit loop to coalesce onto chunk 0 and submit fresh chunk 1.
    const [{ id: oldChunk0Id }] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at, updated_at)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'done', 'completed',
               jsonb_build_object('source_id', $1::text), $2, '2020-01-01', '2020-01-01')
       RETURNING id`,
      [sourceId, `${prefix}:c0of2`],
    );
    freezeCorpusSessions(corpus, sourceId);
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    await engine.setConfig('dream.synthesize.max_prompt_tokens', '100000');

    let chunk1Id: number | undefined;
    const origAdd = MinionQueue.prototype.add;
    const addSpy = spyOn(MinionQueue.prototype, 'add').mockImplementation((async function (
      this: MinionQueue,
      ...args: Parameters<MinionQueue['add']>
    ) {
      const [jobName, , opts] = args;
      const isChunk1 = jobName === 'subagent' && opts?.idempotency_key === `${prefix}:c1of2`;
      if (isChunk1) {
        await new MinionQueue(engine).prune({ status: ['completed'], olderThan: new Date('2021-01-01') });
      }
      const job = await origAdd.apply(this, args);
      if (isChunk1) chunk1Id = Number(job.id);
      return job;
    }) as typeof MinionQueue.prototype.add);

    let result: Awaited<ReturnType<typeof runPhaseSynthesize>>;
    try {
      result = await runPhaseSynthesize(engine, { brainDir: root, sourceId, dryRun: false });
    } finally {
      addSpy.mockRestore();
    }

    expect(chunk1Id).toBeDefined();
    expect(result.error?.message).toBeUndefined();
    expect(result.status).toBe('ok');
    const outcomes = (result.details.child_outcomes as Array<{ jobId: number | string; status: string }>).map(o => [
      Number(o.jobId),
      o.status,
    ]);
    expect(outcomes).toEqual([[chunk1Id!, 'completed']]);
    expect(outcomes.map(([id]) => id)).not.toContain(Number(oldChunk0Id));
    expect(result.details.children_submitted).toBe(1);
  });
}, 240_000);
