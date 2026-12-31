/**
 * The sign-bit vector index on real Postgres: searches use it only while it is complete, find what an exact scan finds
 * and never a page the caller may not see; it builds itself, and a build that ended early is dropped and built again.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import { runConfig } from '../../src/commands/config.ts';
import { vectorPlanCheck } from '../../src/commands/doctor/checks/vector-plan.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { advanceBitsIndexBuild, dropBitsIndex, readBitsIndexStatus, startBitsIndexBuild } from '../../src/core/postgres-engine/vector-bits-build.ts';
import { VECTOR_BITS_INDEX_KEY, VECTOR_BITS_STATE_KEY, invalidateBitsPlan, resolveBitsDims } from '../../src/core/search/vector-bits-index.ts';
import type { VectorPoolAttempt } from '../../src/core/search/vector-pool.ts';
import { buildVectorSearchStatement } from '../../src/core/search/vector-statement.ts';
import type { SearchOpts, SearchResult } from '../../src/core/types.ts';
import { BITS_CHUNK_INDEX_NAME, dropZombieIndexes } from '../../src/core/vector-index.ts';
import { MODEL, planNodes, seedVectorWalkFixture, type PlanNode } from '../helpers/vector-index-walk-fixture.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import { hasDatabase } from './helpers.ts';

const DIMS = 64, LIMIT = 5;
const column = { name: 'embedding', type: 'vector' as const, dimensions: DIMS, embeddingModel: MODEL };
const AUTO = { autoThresholdBytes: 0, minChunks: 0, availableDiskBytes: 1 << 30 };

/** A repeatable vector: a topic (one of 40) and its own noise, so the nearest chunks are clear. */
function vector(seed: number, topic = seed % 40): Float32Array {
  const wave = (n: number, d: number) => { const x = Math.sin(n * 127.1 + d * 311.7) * 43758.5453; return x - Math.floor(x) - 0.5; };
  return Float32Array.from({ length: DIMS }, (_, d) => wave(topic + 1, d) + 0.6 * wave(seed + 1000, d));
}
const text = (v: Float32Array) => `[${Array.from(v).join(',')}]`;
/** The share a filter keeps, as on a brain large enough for a filtered walk; this one is small. */
const keepsSixPercent = (on: PostgresEngine) => { (on as unknown as { filterShare: () => Promise<number> }).filterShare = async () => 0.06; };
const QUESTION = vector(77_777, 11);
/** A date bound every page meets: a filtered search over the whole brain. */
const DATED: SearchOpts = { afterDate: '2000-01-01' };

(hasDatabase() ? describe : describe.skip)('the sign-bit vector index on Postgres', () => {
  const reader = `bits_reader_${randomUUID().replaceAll('-', '')}`, password = randomUUID();
  let engine: PostgresEngine, readerEngine: PostgresEngine, close: () => Promise<void>, databaseUrl: string, side: ReturnType<typeof postgres>;

  beforeAll(async () => {
    ({ engine, close, databaseUrl } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    await seedVectorWalkFixture(engine);
    await engine.executeRaw('DROP INDEX idx_chunks_embedding');
    await engine.executeRaw(`ALTER TABLE content_chunks ALTER COLUMN embedding TYPE vector(${DIMS}) USING NULL`);
    const ids = (await engine.executeRaw<{ id: number }>('SELECT id FROM content_chunks ORDER BY id')).map(row => Number(row.id));
    await engine.executeRaw('UPDATE content_chunks cc SET embedding = u.v::vector FROM unnest($1::bigint[], $2::text[]) AS u(id, v) WHERE cc.id = u.id', [ids, ids.map((_, i) => text(vector(i)))]);
    await engine.executeRaw(`UPDATE pages SET effective_date = '2019-06-01'::timestamptz + (id % 6) * interval '1 year'`);
    await engine.executeRaw('CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops) WITH (m = 32, ef_construction = 256)');
    await engine.executeRaw('VACUUM ANALYZE content_chunks');
    await engine.executeRaw('ANALYZE pages');
    keepsSixPercent(engine);
    side = postgres(databaseUrl, { max: 2, prepare: false });
  }, 120_000);
  afterAll(async () => {
    await readerEngine?.disconnect();
    await side?.end();
    await close?.();
    const admin = new PostgresEngine();
    await admin.connect({ database_url: process.env.DATABASE_URL!, poolSize: 1 });
    try { await admin.executeRaw(`DROP ROLE IF EXISTS ${reader}`); } finally { await admin.disconnect(); }
  }, 60_000);

  type Attempts = { runVectorAttempt: (forms: unknown, attempt: VectorPoolAttempt, iterative: boolean, opts: SearchOpts, run: (tx: { unsafe: (sql: string, bound: unknown) => Promise<Record<string, unknown>[]> }, sql: string, bound: unknown) => Promise<Record<string, unknown>[]>) => Promise<Record<string, unknown>[]> };
  /** The search's rows, and the vector indexes its statements were planned with. */
  const search = async (opts: SearchOpts = DATED, on = engine): Promise<{ rows: SearchResult[]; indexes: string[] }> => {
    const indexes = new Set<string>(), inner = on as unknown as Attempts, original = inner.runVectorAttempt;
    inner.runVectorAttempt = function (forms, attempt, iterative, o, run) {
      return original.call(this, forms, attempt, iterative, o, async (tx, sql, bound) => {
        const [row] = await tx.unsafe(`EXPLAIN (FORMAT JSON) ${sql}`, bound);
        for (const node of planNodes((row!['QUERY PLAN'] as Array<{ Plan: PlanNode }>)[0]!.Plan)) if (node['Index Name']?.startsWith('idx_chunks_embedding')) indexes.add(node['Index Name']);
        return run(tx, sql, bound);
      });
    };
    try { return { rows: await on.searchVector(QUESTION, { limit: LIMIT, embeddingColumn: column, ...opts }), indexes: [...indexes] }; } finally { inner.runVectorAttempt = original; }
  };
  const exact = async (opts: SearchOpts = DATED) => {
    const limit = opts.limit ?? LIMIT;
    const stmt = buildVectorSearchStatement({ dialect: 'postgres', embedding: QUESTION, limit, offset: 0, opts: { limit, embeddingColumn: column, ...opts } });
    const bound = [...stmt.params]; bound[stmt.innerLimitIdx] = null;
    return engine.executeRaw<{ slug: string; score: number }>(stmt.exactSql, bound);
  };
  const validity = async () => (await engine.executeRaw<{ valid: boolean }>(`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('${BITS_CHUNK_INDEX_NAME}')`))[0]?.valid ?? null;
  const until = async (what: () => Promise<boolean>, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (await what()) return;
    throw new Error('timed out waiting');
  };
  /** Keeps a write to the chunks open while `during` runs, so a concurrent build waits in the middle. */
  const whileBuildWaits = async (during: () => Promise<void>) => {
    const held = await side.reserve();
    await held.unsafe('BEGIN');
    await held.unsafe('UPDATE content_chunks SET chunk_index = chunk_index WHERE id = (SELECT min(id) FROM content_chunks)');
    try { await during(); } finally { await held.unsafe('ROLLBACK'); held.release(); }
  };
  const building = async () => (await readBitsIndexStatus(engine)).index === 'building';
  const stopBuild = (fn: 'pg_cancel_backend' | 'pg_terminate_backend') => side.unsafe(`SELECT ${fn}(pid) FROM pg_stat_progress_create_index WHERE datname = current_database()`);
  const removed = async () => { await engine.executeRaw(`DROP INDEX IF EXISTS ${BITS_CHUNK_INDEX_NAME}`); await engine.unsetConfig(VECTOR_BITS_STATE_KEY); invalidateBitsPlan(engine); };

  test('a small brain builds nothing by itself and searches the index it has', async () => {
    expect(await advanceBitsIndexBuild(engine)).toMatchObject({ status: 'skipped', reason: 'below_size_threshold' });
    expect(await advanceBitsIndexBuild(engine, { ...AUTO, dryRun: true })).toMatchObject({ status: 'would_build' });
    const chunks = Number((await engine.executeRaw<{ n: number }>(`SELECT reltuples AS n FROM pg_class WHERE oid = 'content_chunks'::regclass`))[0]!.n);
    for (const [many, status] of [[374_000, 'skipped'], [376_000, 'would_build']] as const) { // below it no date or type search walks an index first
      await engine.executeRaw(`UPDATE pg_class SET reltuples = ${many} WHERE oid = 'content_chunks'::regclass`);
      expect([many, (await advanceBitsIndexBuild(engine, { autoThresholdBytes: 0, availableDiskBytes: 1 << 30, dryRun: true })).status]).toEqual([many, status]);
    }
    await engine.executeRaw(`UPDATE pg_class SET reltuples = ${chunks} WHERE oid = 'content_chunks'::regclass`);
    expect(await validity()).toBeNull();
    expect((await search()).indexes).toEqual(['idx_chunks_embedding']);
  });

  test('a large brain builds it, with saves going on, and saves during the build are in it', async () => {
    const lines: string[] = [];
    let run: ReturnType<typeof startBitsIndexBuild> | undefined;
    const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/n-6'`);
    await whileBuildWaits(async () => {
      run = startBitsIndexBuild(engine, line => lines.push(line), AUTO);
      await until(building);
      expect((await search()).indexes).toEqual(['idx_chunks_embedding']);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash, embedding) VALUES ($1, 9, 'saved meanwhile', 'compiled_truth', $2, md5('saved meanwhile'), $3::text::vector)`, [page!.id, MODEL, text(QUESTION)]);
      expect(await run).toMatchObject({ status: 'skipped', reason: 'build_started' });
    });
    await until(async () => await validity() === true && lines.length === 2);
    expect(lines[0]).toContain('gbrain config set search.vector_bits_index false');
    expect(lines[1]).toContain('is ready');
    expect(await engine.getConfig(VECTOR_BITS_STATE_KEY)).toBe('ready');
    expect(await advanceBitsIndexBuild(engine, AUTO)).toMatchObject({ status: 'ready', built: false });
    const { rows, indexes } = await search();
    expect(indexes).toEqual([BITS_CHUNK_INDEX_NAME]);
    expect(rows[0]!.slug).toBe('notes/n-6');
    expect(rows[0]!.score).toBeCloseTo(1, 5);
  }, 60_000);

  test('it finds what the exact scan finds, with the same scores, for every kind of question', async () => {
    const kinds: SearchOpts[] = [DATED, { ...DATED, excludePrivate: true }, { ...DATED, limit: 40 }, { ...DATED, sourceIds: ['default', 'side'], excludePrivate: true }, { types: ['note'] },
      { afterDate: '2020-01-01' }, { afterDate: '2020-01-01', beforeDate: '2024-01-01', excludePrivate: true }, { type: 'note', afterDate: '2020-01-01', sourceId: 'default' }];
    for (const kind of kinds) {
      const { rows, indexes } = await search(kind), truth = await exact(kind);
      expect([kind, indexes]).toEqual([kind, [BITS_CHUNK_INDEX_NAME]]);
      expect([kind, rows.map(row => row.slug)]).toEqual([kind, truth.map(row => row.slug)]);
      rows.forEach((row, i) => expect(row.score).toBeCloseTo(Number(truth[i]!.score), 5));
    }
  }, 60_000);

  test('a search over most of the brain walks it too, and finds what the exact scan finds', async () => {
    for (const kind of [{}, { excludePrivate: true }, { sourceId: 'default' }, { sourceIds: ['default', 'side'], excludePrivate: true }, { limit: 40, excludePrivate: true }] as SearchOpts[]) {
      const { rows, indexes } = await search(kind), truth = await exact(kind);
      expect([kind, indexes]).toEqual([kind, [BITS_CHUNK_INDEX_NAME]]);
      expect([kind, rows.map(row => row.slug)]).toEqual([kind, truth.map(row => row.slug)]);
      rows.forEach((row, i) => expect(row.score).toBeCloseTo(Number(truth[i]!.score), 5));
    }
  }, 60_000);

  test('a remote reader never gets a page outside its sight, source or filter', async () => {
    const pages = new Map((await engine.executeRaw<{ slug: string; type: string; source_id: string; year: number; hidden: boolean }>(`
      SELECT slug, type, source_id, extract(year FROM effective_date)::int AS year,
        deleted_at IS NOT NULL OR source_id = 'gone' OR frontmatter ? 'quarantine' OR COALESCE(frontmatter->>'visibility' = 'private', false) AS hidden FROM pages`)).map(page => [page.slug, page]));
    for (const limit of [5, 100]) for (const opts of [{}, DATED, { sourceId: 'side' }, { sourceIds: ['side', 'tiny'] }, { types: ['note'] }, { type: 'note', afterDate: '2021-01-01', beforeDate: '2024-01-01' }] as SearchOpts[]) {
      const { rows } = await search({ ...opts, limit, excludePrivate: true });
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const page = pages.get(row.slug)!;
        expect([row.slug, page.hidden]).toEqual([row.slug, false]);
        if (opts.sourceId || opts.sourceIds) expect([opts.sourceId, ...(opts.sourceIds ?? [])]).toContain(page.source_id);
        if (opts.type || opts.types) expect(page.type).toBe('note');
        if (opts.afterDate) expect(opts === DATED || page.year >= 2021 && page.year < 2024).toBe(true);
      }
    }
  }, 60_000);

  test('a role behind row security walks it too, and only sees its own pages', async () => {
    const secured = await engine.executeRaw<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' AND relrowsecurity AND relname NOT IN ('pages', 'content_chunks')`);
    await engine.executeRaw(`CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`);
    await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${reader}; GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${reader}`);
    for (const { relname } of secured) await engine.executeRaw(`CREATE POLICY reader_all ON ${relname} FOR SELECT TO ${reader} USING (true)`);
    await engine.executeRaw(`CREATE POLICY reader_sources ON pages FOR SELECT TO ${reader} USING (source_id IN ('side', 'tiny'))`);
    await engine.executeRaw(`CREATE POLICY reader_pages ON content_chunks FOR SELECT TO ${reader} USING (page_id = ANY (ARRAY(SELECT p.id FROM pages p)))`);
    const url = new URL(databaseUrl);
    url.username = reader; url.password = password;
    readerEngine = new PostgresEngine();
    await readerEngine.connect({ database_url: url.toString(), poolSize: 1 });
    keepsSixPercent(readerEngine);
    const { rows, indexes } = await search(DATED, readerEngine);
    expect(indexes).toEqual([BITS_CHUNK_INDEX_NAME]);
    expect(rows.map(row => row.slug)).toEqual((await exact({ sourceIds: ['side', 'tiny'] })).map(row => row.slug));
  }, 60_000);

  test('the setting stops its use, and an incomplete index is never used', async () => {
    await engine.setConfig(VECTOR_BITS_INDEX_KEY, 'false');
    expect((await search()).indexes).toEqual(['idx_chunks_embedding']);
    expect(await advanceBitsIndexBuild(engine, AUTO)).toMatchObject({ status: 'skipped', reason: 'opted_out' });
    await engine.unsetConfig(VECTOR_BITS_INDEX_KEY);
    expect((await search()).indexes).toEqual([BITS_CHUNK_INDEX_NAME]);
    await engine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${BITS_CHUNK_INDEX_NAME}'::regclass`);
    invalidateBitsPlan(engine);
    const { rows, indexes } = await search();
    expect(indexes).toEqual(['idx_chunks_embedding']);
    expect(rows).toHaveLength(LIMIT);
  }, 60_000);

  test('only a full index over the bits of this column counts, whatever its name', async () => {
    const counted = async () => { invalidateBitsPlan(engine); return resolveBitsDims(engine, DIMS, { embeddingColumn: column }, false); };
    await engine.executeRaw(`DROP INDEX ${BITS_CHUNK_INDEX_NAME}`);
    const over = `(binary_quantize(embedding)::bit(${DIMS}))`;
    for (const [sql, dims] of [
      [`(${over} bit_hamming_ops)`, DIMS], [`(${over} bit_hamming_ops) WHERE chunk_index > 0`, undefined], [`(${over} bit_jaccard_ops)`, undefined],
      [`((binary_quantize(embedding)::bit(${DIMS / 2})) bit_hamming_ops)`, undefined], [`((binary_quantize(embedding_image)::bit(${DIMS})) bit_hamming_ops)`, undefined],
    ] as const) {
      await engine.executeRaw(`CREATE INDEX made_by_hand ON content_chunks USING hnsw ${sql}`);
      expect([sql, await counted()]).toEqual([sql, dims]);
      await engine.executeRaw('DROP INDEX made_by_hand');
    }
  }, 60_000);

  test('the check never waits for a lock on the table', async () => {
    await advanceBitsIndexBuild(engine, AUTO);
    invalidateBitsPlan(engine);
    const held = await side.reserve();
    await held.unsafe('BEGIN');
    await held.unsafe('LOCK TABLE content_chunks IN ACCESS EXCLUSIVE MODE');
    try {
      expect(await Promise.race([resolveBitsDims(engine, DIMS, { embeddingColumn: column }, false), Bun.sleep(5_000).then(() => 'waits')])).toBe(DIMS);
    } finally { await held.unsafe('ROLLBACK'); held.release(); }
  }, 60_000);

  test('a search that planned with the index still answers after it was dropped', async () => {
    await advanceBitsIndexBuild(engine, AUTO);
    expect((await search()).indexes).toEqual([BITS_CHUNK_INDEX_NAME]);
    await engine.executeRaw(`DROP INDEX ${BITS_CHUNK_INDEX_NAME}`);
    expect((await search()).rows.map(row => row.slug)).toEqual((await exact()).map(row => row.slug));
    await removed();
  }, 60_000);

  test('a build whose process ended is finished by Postgres', async () => {
    let child: ReturnType<typeof Bun.spawn> | undefined;
    await whileBuildWaits(async () => {
      child = Bun.spawn(['bun', 'test/helpers/bits-build-child.ts'], { env: { ...process.env, BITS_TEST_URL: databaseUrl }, stdout: 'pipe', stderr: 'pipe' });
      expect(await child.exited).toBe(0);
      expect(await building()).toBe(true);
    });
    expect(await new Response(child!.stdout as ReadableStream).text()).toContain('build_started');
    await until(async () => await validity() === true);
    expect((await search()).rows).toHaveLength(LIMIT);
    expect(await advanceBitsIndexBuild(engine, AUTO)).toMatchObject({ status: 'ready', built: false });
    expect(await engine.getConfig(VECTOR_BITS_STATE_KEY)).toBe('ready');
    await removed();
  }, 60_000);

  test('a build that Postgres stopped is dropped and built again, three times at most', async () => {
    const stopped = async (how: 'pg_cancel_backend' | 'pg_terminate_backend') => {
      let failed: Promise<unknown> | undefined;
      await whileBuildWaits(async () => {
        failed = advanceBitsIndexBuild(engine, AUTO).then(() => null, error => error);
        await until(building);
        await stopBuild(how);
      });
      expect(await failed).toBeInstanceOf(Error);
    };
    await stopped('pg_terminate_backend');
    expect(await validity()).toBe(false);
    expect(await engine.getConfig(VECTOR_BITS_STATE_KEY)).toBe('retry:1');
    expect((await search()).indexes).toEqual(['idx_chunks_embedding']);
    expect(await advanceBitsIndexBuild(engine, AUTO)).toMatchObject({ status: 'ready', built: true });
    expect((await search()).indexes).toEqual([BITS_CHUNK_INDEX_NAME]);
    await removed();
    for (const left of ['retry:1', 'retry:2', 'failed_exhausted']) {
      await stopped('pg_cancel_backend');
      expect(await validity()).toBeNull();
      expect(await engine.getConfig(VECTOR_BITS_STATE_KEY)).toBe(left);
    }
    expect(await advanceBitsIndexBuild(engine, AUTO)).toMatchObject({ status: 'skipped', reason: 'retry_exhausted' });
    expect(await advanceBitsIndexBuild(engine, { manual: true })).toMatchObject({ status: 'ready', built: true });
    await removed();
  }, 90_000);

  test('turning the setting off during a build stops it and leaves nothing behind', async () => {
    let run: ReturnType<typeof advanceBitsIndexBuild> | undefined;
    await whileBuildWaits(async () => {
      run = advanceBitsIndexBuild(engine, AUTO);
      await until(building);
      await engine.setConfig(VECTOR_BITS_INDEX_KEY, 'false');
      await until(async () => !(await building()), 40_000);
    });
    expect(await run).toMatchObject({ status: 'skipped', reason: 'opted_out' });
    expect(await validity()).toBeNull();
    await engine.unsetConfig(VECTOR_BITS_INDEX_KEY);
  }, 90_000);

  test('stopping it with the setting is no failed attempt, however often', async () => {
    for (let i = 0; i < 3; i++) {
      let ended: Promise<unknown> | undefined;
      await whileBuildWaits(async () => {
        ended = advanceBitsIndexBuild(engine, AUTO).catch(error => error);
        await until(building);
        await runConfig(engine, ['set', VECTOR_BITS_INDEX_KEY, 'false']);
      });
      await ended;
      expect(await engine.getConfig(VECTOR_BITS_STATE_KEY)).toBeNull();
      await runConfig(engine, ['set', VECTOR_BITS_INDEX_KEY, 'true']);
    }
    expect(await advanceBitsIndexBuild(engine, AUTO)).toMatchObject({ status: 'ready', built: true });
    await removed();
  }, 60_000);

  test('turning the setting off stops a build whose process ended, and the next start drops what is left', async () => {
    await whileBuildWaits(async () => {
      expect(await Bun.spawn(['bun', 'test/helpers/bits-build-child.ts'], { env: { ...process.env, BITS_TEST_URL: databaseUrl }, stdout: 'ignore', stderr: 'ignore' }).exited).toBe(0);
      expect(await building()).toBe(true);
      await runConfig(engine, ['set', VECTOR_BITS_INDEX_KEY, 'off']);
      await until(async () => !(await building()));
    });
    expect(await engine.getConfig(VECTOR_BITS_STATE_KEY)).toBeNull();
    expect(await validity()).not.toBe(true);
    await dropZombieIndexes(engine);
    expect(await validity()).toBeNull();
    await removed();
    await engine.unsetConfig(VECTOR_BITS_INDEX_KEY);
  }, 60_000);

  test('two processes never build at once', async () => {
    let run: ReturnType<typeof advanceBitsIndexBuild> | undefined;
    await whileBuildWaits(async () => {
      run = advanceBitsIndexBuild(engine, AUTO);
      await until(building);
      const second = await advanceBitsIndexBuild(engine, AUTO);
      expect(second.status).toBe('skipped');
      expect(['build_lock_held', 'content_chunks_index_build_in_progress']).toContain(second.reason!);
    });
    expect(await run).toMatchObject({ status: 'ready', built: true });
  }, 60_000);

  test('where free space can\'t be read, a build that is small beside the database goes ahead', async () => {
    const seen = (databaseBytes: number) => new Proxy(engine, { get(target, key) {
      if (key === 'executeRaw') return async (sql: string, ...rest: unknown[]) => /^SELECT pg_database_size/.test(sql) ? [{ bytes: databaseBytes }] : (target.executeRaw as (...args: unknown[]) => unknown)(sql, ...rest);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    await removed();
    const unread = { autoThresholdBytes: 0, minChunks: 0, dryRun: true };
    if ((await advanceBitsIndexBuild(seen(1 << 20), unread)).status === 'would_build') return; // Postgres runs on this machine, so its disk was read
    expect(await advanceBitsIndexBuild(seen(1 << 20), unread)).toMatchObject({ status: 'skipped', reason: 'disk_unknown' });
    expect(await advanceBitsIndexBuild(seen(1 << 30), unread)).toMatchObject({ status: 'would_build' });
    expect(await advanceBitsIndexBuild(engine, { ...AUTO, availableDiskBytes: 1 << 20 })).toMatchObject({ status: 'skipped', reason: 'insufficient_disk' });
  });

  test('a build by hand turns the index back on after a drop, also when it is already there', async () => {
    await advanceBitsIndexBuild(engine, AUTO);
    await dropBitsIndex(engine, { waitMs: 0 });
    expect(await advanceBitsIndexBuild(engine, { manual: true, dryRun: true })).toMatchObject({ status: 'would_build' });
    expect(await engine.getConfig(VECTOR_BITS_INDEX_KEY)).toBe('false');
    for (const built of [true, false]) {
      expect(await advanceBitsIndexBuild(engine, { manual: true })).toMatchObject({ status: 'ready', built });
      expect((await search()).indexes).toEqual([BITS_CHUNK_INDEX_NAME]);
      await engine.setConfig(VECTOR_BITS_INDEX_KEY, 'false');
      invalidateBitsPlan(engine);
    }
    await engine.unsetConfig(VECTOR_BITS_INDEX_KEY);
    await removed();
  }, 60_000);

  /** The engine as on a server whose memory is too small for the full index. */
  const asLarge = (on: PostgresEngine) => new Proxy(on, { get(target, key) {
    if (key === 'executeRaw') return async (sql: string, ...rest: unknown[]) => (await (target.executeRaw as (...args: unknown[]) => Promise<Record<string, unknown>[]>)(sql, ...rest)).map(row => 'shared_buffers_bytes' in row ? { ...row, shared_buffers_bytes: 2 } : row);
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' && key !== 'sql' ? value.bind(target) : value;
  } });

  test('behind a transaction pooler without a direct address nothing is promised, and doctor names the setting', async () => {
    const pooled = new PostgresEngine(), url = new URL(databaseUrl);
    url.searchParams.set('prepare', 'false');
    await engine.executeRaw(`UPDATE pg_class SET reltuples = 500000 WHERE oid = 'content_chunks'::regclass`);
    await withEnv({ GBRAIN_DIRECT_DATABASE_URL: undefined }, async () => {
      await pooled.connect({ database_url: url.toString(), poolSize: 2 });
      try {
        for (const dryRun of [true, false]) expect(await advanceBitsIndexBuild(pooled, { ...AUTO, dryRun })).toMatchObject({ status: 'skipped', reason: 'transaction_pooler_unsupported' });
        const check = await vectorPlanCheck(asLarge(pooled), { column });
        expect(check).toMatchObject({ status: 'warn', details: { outcome: 'bits_not_built' } });
        expect(check.message).toContain('GBRAIN_DIRECT_DATABASE_URL');
      } finally { await pooled.disconnect(); }
    });
  }, 60_000);

  test('doctor still warns about a half-precision index that was put off', async () => {
    await advanceBitsIndexBuild(engine, AUTO);
    await engine.executeRaw(`UPDATE pg_class SET reltuples = 500000 WHERE oid = 'content_chunks'::regclass`);
    await engine.setConfig('search.vector_halfvec_state', 'deferred_disk');
    const check = await vectorPlanCheck(engine, { column, env: {} });
    expect(check).toMatchObject({ status: 'warn', details: { outcome: 'halfvec_deferred_disk' } });
    expect(check.message).toContain(`${BITS_CHUNK_INDEX_NAME} is ready`);
    await engine.unsetConfig('search.vector_halfvec_state');
    await removed();
  }, 60_000);

  test('status and doctor say what it does, and drop turns it off for good', async () => {
    await advanceBitsIndexBuild(engine, AUTO);
    await engine.executeRaw(`UPDATE pg_class SET reltuples = 500000 WHERE oid = 'content_chunks'::regclass`);
    const status = await readBitsIndexStatus(engine);
    expect(status).toMatchObject({ enabled: true, index: 'ready', dims: DIMS, state: 'ready' });
    expect(status.bytes).toBeGreaterThan(0);
    const good = await vectorPlanCheck(engine, { column });
    expect(good).toMatchObject({ status: 'ok', details: { outcome: 'ok', bits_index: { index: 'ready' } } });
    expect(good.message).toContain(`${BITS_CHUNK_INDEX_NAME} is ready: every vector search uses it`);
    expect(await dropBitsIndex(engine, { waitMs: 0 })).toEqual({ dropped: true });
    expect(await validity()).toBeNull();
    expect(await engine.getConfig(VECTOR_BITS_INDEX_KEY)).toBe('false');
    expect(await advanceBitsIndexBuild(engine, AUTO)).toMatchObject({ status: 'skipped', reason: 'opted_out' });
    expect((await vectorPlanCheck(engine, { column })).details).not.toHaveProperty('bits_index');
    await engine.unsetConfig(VECTOR_BITS_INDEX_KEY);
    await engine.setConfig(VECTOR_BITS_STATE_KEY, 'failed_exhausted');
    expect((await search()).rows).toHaveLength(LIMIT);
  }, 60_000);
});
