#!/usr/bin/env bun
/**
 * Generic parameterized multi-process PostgreSQL 16 + PgBouncer transaction-pooler
 * topology regression harness and isolated background indexing worker.
 *
 * Opt-in regression tool (zero network calls, 100% synthetic data, zero private
 * deployment profiles). Exercises a parameterized multi-lane Postgres topology:
 *   - Transaction-mode PgBouncer search/read lane (?prepare=false, max_pipeline=0)
 *   - Capped direct control/DDL lane (GBRAIN_DIRECT_DATABASE_URL, directPoolMax)
 *   - Process-isolated background indexing worker(s) (--job-worker)
 *   - Concurrent search (5 query families + 5-bucket outcome telemetry),
 *     background indexing, schema/migration replay bursts, streaming broad
 *     vector index walk, and keyword-projection hook.
 *
 * Usage:
 *   bun scripts/bench/pooled-pg-topology-regression.ts --manage-docker [options]
 *   bun scripts/bench/pooled-pg-topology-regression.ts --manage-docker --run-e2e
 *   GBRAIN_PGBOUNCER_URL=... GBRAIN_PGBOUNCER_DIRECT_URL=... bun scripts/bench/pooled-pg-topology-regression.ts
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { refreshProjectionStatistics } from '../../src/core/search/projection-statistics.ts';
import { buildVectorSearchStatement, INDEX_WALK_SETTINGS } from '../../src/core/search/vector-statement.ts';
import { getTelemetryWriter, readSearchStats, _resetTelemetryWriterForTest } from '../../src/core/search/telemetry.ts';
import { withSearchOutcomeObserver, type SearchOutcomeRecord } from '../../src/core/search/outcome-telemetry.ts';
import { installPageProjection, readProjectionSnapshot, retryProjectionConflict } from '../../src/core/page-state/projections.ts';
import { SCHEMA_REPLAY_FINGERPRINT_KEY } from '../../src/core/postgres-engine/schema-replay.ts';
import {
  COMMON_CORPUS_TERMS,
  SYNTHETIC_PAGE_TYPES,
  SYNTHETIC_SUBTOPICS,
  SYNTHETIC_TOPICS,
  SeededRng,
  buildQueryWorkload,
  buildSourceShares,
  buildSyntheticChunkText,
  computeDualDenominatorRates,
  embedSyntheticQueryText,
  hashSeed,
  parsePgTimeoutLog,
  summarizeLatencies,
  summarizeObservedOutcomes,
  syntheticEmbedding,
} from './search-outcome-baseline-lib.ts';
import {
  DEFAULT_BENCH_TOPOLOGY_PROFILE,
  assertDistinctPgBouncerEndpoints,
  buildIsolatedBenchE2eEnv,
  buildIsolatedBenchWorkerEnv,
  parsePgDeadlockLog,
  probeKeywordProjectionLeg,
  resolveTopologyProfile,
  type PooledPgTopologyProfile,
} from './pooled-pg-topology-lib.ts';
import { assertSafeE2eDatabaseUrl } from '../../test/helpers/db-guard.ts';

const DEFAULT_PG_IMAGE = 'pgvector/pgvector:pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f';
const DEFAULT_PGBOUNCER_IMAGE = 'edoburu/pgbouncer@sha256:9c78945868a6a142c7fc40ccd843bbe5a606df163c7ffce4de70e0d628d696a2';
const MODEL = 'openai:text-embedding-3-large';
const REPO_ROOT = resolve(import.meta.dir, '..', '..');

function strFlag(name: string, fallback: string): string {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback;
}
function numFlag(name: string, fallback: number): number {
  const raw = strFlag(name, '');
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function boolFlag(name: string): boolean {
  return process.argv.includes('--' + name);
}
function is40P01(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; sqlState?: unknown; message?: unknown };
  return e.code === '40P01' || e.sqlState === '40P01' || /40P01|deadlock detected/i.test(String(e.message ?? ''));
}

// ---------------------------------------------------------------------------
// Process-isolated background indexing worker mode (--job-worker)
// ---------------------------------------------------------------------------
async function runJobWorkerMode(): Promise<void> {
  const dbUrl = process.env.GBRAIN_BENCH_WORKER_DB_URL ?? '';
  const workerId = numFlag('worker-id', 0);
  const dims = numFlag('dims', 1536);
  const seed = numFlag('seed', 424242);
  const stopFile = strFlag('stop-file', '');
  const readyFile = strFlag('ready-file', '');
  const sourceId = strFlag('worker-source', 'synth-src-0');
  const pauseMs = numFlag('worker-pause-ms', 25);
  if (!dbUrl || !stopFile) {
    throw new Error('--job-worker requires GBRAIN_BENCH_WORKER_DB_URL env and --stop-file');
  }
  assertSafeE2eDatabaseUrl(dbUrl);

  configureGateway({
    embedding_model: MODEL,
    embedding_dimensions: dims,
    env: { OPENAI_API_KEY: 'synthetic-topology-no-network' },
  });
  const workerUrl = new URL(dbUrl);
  workerUrl.searchParams.set('application_name', 'gbrain_bench_worker');
  const engine = new PostgresEngine();
  await engine.connect({ database_url: workerUrl.toString(), poolSize: 1 });
  if (readyFile) {
    writeFileSync(readyFile, 'ready');
  }
  const rng = new SeededRng(hashSeed(404, seed, workerId));
  const latencies: number[] = [];
  let completed = 0;
  let errors = 0;
  let consecutiveErrors = 0;
  let deadlocks40P01 = 0;
  let lastError = '';

  try {
    let seq = 0;
    while (!existsSync(stopFile)) {
      const idx = seq++;
      const topicIdx = rng.int(SYNTHETIC_TOPICS.length);
      const subtopicIdx = rng.int(SYNTHETIC_SUBTOPICS.length);
      const slug = 'pooled-writes/w' + workerId + '-doc-' + (idx % 32);
      const text = buildSyntheticChunkText(200_000 + workerId * 1000 + idx, 0, topicIdx, subtopicIdx, rng);
      const vec = syntheticEmbedding(dims, topicIdx, subtopicIdx, hashSeed(505, workerId, idx));
      const t0 = performance.now();
      try {
        await engine.putPage(slug, {
          type: 'note',
          title: 'Synthetic Pooled Write ' + workerId + '-' + idx,
          compiled_truth: text,
          timeline: '',
          content_hash: 'pw-' + workerId + '-' + idx,
        }, { sourceId });
        await retryProjectionConflict(async () => {
          const snap = await readProjectionSnapshot(engine, slug, sourceId, { allowUnsealed: true });
          if (!snap) return;
          await installPageProjection(engine, snap, [
            {
              chunk_index: 0,
              chunk_text: text,
              chunk_source: 'compiled_truth',
              embedding: vec,
              model: MODEL,
            },
          ], { seal: true });
        });
        latencies.push(performance.now() - t0);
        completed += 1;
        consecutiveErrors = 0;
      } catch (err) {
        errors += 1;
        consecutiveErrors += 1;
        lastError = err instanceof Error ? err.message : String(err);
        if (is40P01(err)) deadlocks40P01 += 1;
        if (consecutiveErrors >= 10) {
          process.stderr.write('worker ' + workerId + ' aborted after 10 consecutive errors: ' + lastError + '\n');
          break;
        }
      }
      if (pauseMs > 0) await Bun.sleep(pauseMs);
    }
  } finally {
    await engine.disconnect();
    resetGateway();
  }

  console.log(JSON.stringify({
    worker_id: workerId,
    completed,
    errors,
    deadlocks_40p01: deadlocks40P01,
    last_error: lastError || null,
    latencies,
  }));
}

if (boolFlag('job-worker')) {
  await runJobWorkerMode();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Docker PG16 + PgBouncer isolated lifecycle helpers
// ---------------------------------------------------------------------------
const log = (msg: string) => console.error('[pooled-pg ' + new Date().toISOString().slice(11, 19) + '] ' + msg);

async function runCmd(args: string[], opts?: { env?: Record<string, string | undefined>; cwd?: string }): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(args, {
    cwd: opts?.cwd ?? REPO_ROOT,
    env: opts?.env ? { ...process.env, ...opts.env } : process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

interface DockerTopologyFixture {
  networkName: string;
  pgContainer: string;
  pgbContainer: string;
  directAdminUrl: string;
  pooledBaseUrl: string;
  cleanup: () => Promise<void>;
}

async function startDockerPgAndPgBouncer(opts: {
  pgImage: string;
  pgbouncerImage: string;
  pgCpus: string;
  pgMemory: string;
  pgSharedBuffers: string;
  pgWorkMem: string;
  defaultPoolSize: number;
  onCleanupReady?: (cleanup: () => Promise<void>) => void;
}): Promise<DockerTopologyFixture> {
  const tag = randomBytes(4).toString('hex');
  const networkName = 'gbrain-pooled-net-' + tag;
  const pgContainer = 'gbrain-pooled-pg-' + tag;
  const pgbContainer = 'gbrain-pooled-pgb-' + tag;
  const pgPass = 'postgres';

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await runCmd(['docker', 'rm', '-f', pgbContainer]).catch(() => {});
    await runCmd(['docker', 'rm', '-f', pgContainer]).catch(() => {});
    await runCmd(['docker', 'network', 'rm', networkName]).catch(() => {});
  };
  opts.onCleanupReady?.(cleanup);

  try {
    const netRes = await runCmd(['docker', 'network', 'create', networkName]);
    if (netRes.code !== 0) throw new Error('docker network create failed: ' + netRes.stderr.trim());

    log('starting isolated PG16 container ' + pgContainer);
    const pgStart = await runCmd([
      'docker', 'run', '-d', '--rm',
      '--name', pgContainer,
      '--network', networkName,
      '--cpus', opts.pgCpus,
      '--memory', opts.pgMemory,
      '--shm-size', '512m',
      '-e', 'POSTGRES_USER=postgres',
      '-e', 'POSTGRES_PASSWORD=' + pgPass,
      '-e', 'POSTGRES_DB=gbrain_test',
      '-p', '127.0.0.1::5432',
      opts.pgImage,
      'postgres',
      '-c', 'shared_buffers=' + opts.pgSharedBuffers,
      '-c', 'work_mem=' + opts.pgWorkMem,
      '-c', 'maintenance_work_mem=256MB',
      '-c', 'max_connections=100',
      '-c', 'log_min_error_statement=error',
      '-c', 'log_statement=none',
      '-c', 'log_line_prefix=%m [%p] [%a] ',
    ]);
    if (pgStart.code !== 0) throw new Error('Failed to start Docker PG16: ' + pgStart.stderr.trim());

    const pgPortRes = await runCmd(['docker', 'port', pgContainer, '5432/tcp']);
    const pgPortMatch = pgPortRes.stdout.trim().match(/:([0-9]+)$/);
    if (!pgPortMatch) throw new Error('Could not resolve PG16 port: ' + pgPortRes.stdout);
    const directAdminUrl = 'postgresql://postgres:' + pgPass + '@127.0.0.1:' + pgPortMatch[1] + '/gbrain_test';

    let pgReady = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = postgres(directAdminUrl, { max: 1, connect_timeout: 2, prepare: false, onnotice: () => {} });
      try {
        await probe.unsafe('SELECT 1');
        await probe.end();
        await Bun.sleep(250);
        const probe2 = postgres(directAdminUrl, { max: 1, connect_timeout: 2, prepare: false, onnotice: () => {} });
        try {
          await probe2.unsafe('SELECT 1');
          await probe2.end();
          pgReady = true;
          break;
        } catch {
          await probe2.end().catch(() => {});
        }
      } catch {
        await probe.end().catch(() => {});
      }
      await Bun.sleep(500);
    }
    if (!pgReady) throw new Error('PG16 container did not become ready in time');

    log('starting isolated PgBouncer container ' + pgbContainer + ' (mode=transaction, pool_size=' + opts.defaultPoolSize + ')');
    const pgbStart = await runCmd([
      'docker', 'run', '-d', '--rm',
      '--name', pgbContainer,
      '--network', networkName,
      '-e', 'DB_HOST=' + pgContainer,
      '-e', 'DB_PORT=5432',
      '-e', 'DB_USER=postgres',
      '-e', 'DB_PASSWORD=' + pgPass,
      '-e', 'POOL_MODE=transaction',
      '-e', 'AUTH_TYPE=plain',
      '-e', 'MAX_CLIENT_CONN=200',
      '-e', 'DEFAULT_POOL_SIZE=' + String(opts.defaultPoolSize),
      '-e', 'IGNORE_STARTUP_PARAMETERS=extra_float_digits,statement_timeout,idle_in_transaction_session_timeout,search_path',
      '-p', '127.0.0.1::5432',
      opts.pgbouncerImage,
    ]);
    if (pgbStart.code !== 0) throw new Error('Failed to start Docker PgBouncer: ' + pgbStart.stderr.trim());

    const pgbPortRes = await runCmd(['docker', 'port', pgbContainer, '5432/tcp']);
    const pgbPortMatch = pgbPortRes.stdout.trim().match(/:([0-9]+)$/);
    if (!pgbPortMatch) throw new Error('Could not resolve PgBouncer port: ' + pgbPortRes.stdout);
    const pooledBaseUrl = 'postgresql://postgres:' + pgPass + '@127.0.0.1:' + pgbPortMatch[1] + '/gbrain_test?prepare=false';

    let pgbReady = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = postgres(pooledBaseUrl, { max: 1, connect_timeout: 2, prepare: false, onnotice: () => {} });
      try {
        await probe.unsafe('SELECT 1');
        await probe.end();
        pgbReady = true;
        break;
      } catch {
        await probe.end().catch(() => {});
      }
      await Bun.sleep(500);
    }
    if (!pgbReady) throw new Error('PgBouncer container did not become ready in time');

    log('PG16 + PgBouncer ready (direct=' + pgPortMatch[1] + ', pgbouncer=' + pgbPortMatch[1] + ')');
    return { networkName, pgContainer, pgbContainer, directAdminUrl, pooledBaseUrl, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function captureDockerLogs(containerName: string): Promise<string | null> {
  const res = await runCmd(['docker', 'logs', containerName]);
  if (res.code !== 0) {
    log('docker logs failed for ' + containerName + ': ' + res.stderr.trim());
    return null;
  }
  return res.stderr;
}

// ---------------------------------------------------------------------------
// Main runner
// ---------------------------------------------------------------------------
const MANAGE_DOCKER = boolFlag('manage-docker');
const RUN_E2E = boolFlag('run-e2e');
const OUT_PATH = strFlag('out', '');
const PG_IMAGE = strFlag('pg-image', DEFAULT_PG_IMAGE);
const PGBOUNCER_IMAGE = strFlag('pgbouncer-image', DEFAULT_PGBOUNCER_IMAGE);
const PG_CPUS = strFlag('pg-cpus', '2');
const PG_MEMORY = strFlag('pg-memory', '2g');
const PG_SHARED_BUFFERS = strFlag('pg-shared-buffers', '256MB');
const PG_WORK_MEM = strFlag('pg-work-mem', '8MB');

const profile: PooledPgTopologyProfile = resolveTopologyProfile({
  seed: numFlag('seed', DEFAULT_BENCH_TOPOLOGY_PROFILE.seed),
  pages: numFlag('pages', DEFAULT_BENCH_TOPOLOGY_PROFILE.pages),
  chunksPerPage: numFlag('chunks-per-page', DEFAULT_BENCH_TOPOLOGY_PROFILE.chunksPerPage),
  dims: numFlag('dims', DEFAULT_BENCH_TOPOLOGY_PROFILE.dims),
  sources: numFlag('sources', DEFAULT_BENCH_TOPOLOGY_PROFILE.sources),
  privateRatio: numFlag('private-ratio', DEFAULT_BENCH_TOPOLOGY_PROFILE.privateRatio),
  queries: numFlag('queries', DEFAULT_BENCH_TOPOLOGY_PROFILE.queries),
  searchConcurrency: numFlag('search-concurrency', DEFAULT_BENCH_TOPOLOGY_PROFILE.searchConcurrency),
  txPoolMax: numFlag('tx-pool-max', DEFAULT_BENCH_TOPOLOGY_PROFILE.txPoolMax),
  directPoolMax: numFlag('direct-pool-max', DEFAULT_BENCH_TOPOLOGY_PROFILE.directPoolMax),
  jobWorkers: numFlag('job-workers', DEFAULT_BENCH_TOPOLOGY_PROFILE.jobWorkers),
  workerPauseMs: numFlag('worker-pause-ms', DEFAULT_BENCH_TOPOLOGY_PROFILE.workerPauseMs),
  schemaColdStarts: numFlag('schema-cold-starts', DEFAULT_BENCH_TOPOLOGY_PROFILE.schemaColdStarts),
  keywordTimeoutMs: numFlag('keyword-timeout-ms', DEFAULT_BENCH_TOPOLOGY_PROFILE.keywordTimeoutMs),
}, DEFAULT_BENCH_TOPOLOGY_PROFILE);

interface SpawnedWorker {
  proc: ReturnType<typeof Bun.spawn>;
  readyFile: string;
  stdoutPromise: Promise<string>;
  stderrPromise: Promise<string>;
}

async function waitForWorkerReady(worker: SpawnedWorker, timeoutMs = 20_000): Promise<void> {
  let exitedCode: number | null = null;
  void worker.proc.exited.then(code => { exitedCode = code; });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(worker.readyFile)) return;
    if (exitedCode !== null) {
      const stderr = await worker.stderrPromise;
      throw new Error('job worker exited ' + exitedCode + ' before signaling readiness: ' + stderr.trim().slice(0, 500));
    }
    await Bun.sleep(25);
  }
  throw new Error('job worker did not signal readiness within ' + timeoutMs + 'ms');
}

let dockerFixture: DockerTopologyFixture | null = null;
let dockerCleanup: (() => Promise<void>) | null = null;
let directAdminUrl = process.env.GBRAIN_PGBOUNCER_DIRECT_URL ?? '';
let pooledBaseUrl = process.env.GBRAIN_PGBOUNCER_URL ?? '';
let activeE2eProc: ReturnType<typeof Bun.spawn> | null = null;
let activeAdminSql: ReturnType<typeof postgres> | null = null;
let activeDbName = '';
let activeTempDir = '';
let activeStopFile = '';
const activeWorkers: SpawnedWorker[] = [];
let activeControlEngine: PostgresEngine | null = null;
let activeSearchEngine: PostgresEngine | null = null;
const activeStarterEngines: PostgresEngine[] = [];
let cleanupPromise: Promise<void> | null = null;
let savedEnvToRestore: Record<string, string | undefined> | null = null;

async function cleanupAll(): Promise<void> {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    if (activeStopFile && !existsSync(activeStopFile)) {
      try { writeFileSync(activeStopFile, 'stop'); } catch { /* ignore */ }
    }
    if (activeE2eProc) {
      try { activeE2eProc.kill(); } catch { /* ignore */ }
      activeE2eProc = null;
    }
    for (const worker of activeWorkers) {
      try { worker.proc.kill(); } catch { /* ignore */ }
    }
    for (const se of activeStarterEngines) {
      await se.disconnect().catch(() => {});
    }
    activeStarterEngines.length = 0;
    if (activeSearchEngine) {
      await activeSearchEngine.disconnect().catch(() => {});
      activeSearchEngine = null;
    }
    if (activeControlEngine) {
      await activeControlEngine.disconnect().catch(() => {});
      activeControlEngine = null;
    }
    _resetTelemetryWriterForTest();
    __setEmbedTransportForTests(null);
    resetGateway();
    if (activeAdminSql) {
      if (activeDbName) {
        try { await activeAdminSql.unsafe('DROP DATABASE IF EXISTS ' + activeDbName + ' WITH (FORCE)'); } catch { /* ignore */ }
        activeDbName = '';
      }
      await activeAdminSql.end({ timeout: 5 }).catch(() => {});
      activeAdminSql = null;
    }
    if (savedEnvToRestore) {
      for (const [key, value] of Object.entries(savedEnvToRestore)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      savedEnvToRestore = null;
    }
    if (activeTempDir) {
      rmSync(activeTempDir, { recursive: true, force: true });
      activeTempDir = '';
    }
    if (dockerCleanup) {
      log('cleaning up isolated Docker PG16 + PgBouncer containers and network...');
      await dockerCleanup().catch(() => {});
      dockerCleanup = null;
    }
  })();
  return cleanupPromise;
}

const onSignal = () => {
  void cleanupAll().finally(() => process.exit(130));
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

try {
  if (MANAGE_DOCKER) {
    dockerFixture = await startDockerPgAndPgBouncer({
      pgImage: PG_IMAGE,
      pgbouncerImage: PGBOUNCER_IMAGE,
      pgCpus: PG_CPUS,
      pgMemory: PG_MEMORY,
      pgSharedBuffers: PG_SHARED_BUFFERS,
      pgWorkMem: PG_WORK_MEM,
      defaultPoolSize: Math.max(10, profile.txPoolMax + profile.jobWorkers + 2),
      onCleanupReady: fn => { dockerCleanup = fn; },
    });
    directAdminUrl = dockerFixture.directAdminUrl;
    pooledBaseUrl = dockerFixture.pooledBaseUrl;
  } else {
    if (!directAdminUrl || !pooledBaseUrl) {
      throw new Error('Pass --manage-docker or set GBRAIN_PGBOUNCER_URL and GBRAIN_PGBOUNCER_DIRECT_URL');
    }
    assertSafeE2eDatabaseUrl(directAdminUrl);
    assertSafeE2eDatabaseUrl(pooledBaseUrl);
    assertDistinctPgBouncerEndpoints(pooledBaseUrl, directAdminUrl);
  }

  if (RUN_E2E) {
    log('running test/e2e/pooled-pg-topology-regression.test.ts against PG16 + PgBouncer...');
    const e2eEnv = buildIsolatedBenchE2eEnv(process.env, directAdminUrl, pooledBaseUrl);
    const e2eProc = Bun.spawn(
      ['bun', '--no-env-file', 'test', '--timeout=180000', 'test/e2e/pooled-pg-topology-regression.test.ts'],
      {
        cwd: REPO_ROOT,
        env: e2eEnv,
        stdout: 'inherit',
        stderr: 'inherit',
      },
    );
    activeE2eProc = e2eProc;
    const exitCode = await e2eProc.exited;
    activeE2eProc = null;
    if (exitCode !== 0) process.exitCode = exitCode;
  } else {
    const dbName = 'gbrain_test_pooled_profile_' + randomUUID().replaceAll('-', '').slice(0, 12);
    const adminSql = postgres(directAdminUrl, { max: 2, prepare: false, onnotice: () => {} });
    const tempDir = mkdtempSync(join(tmpdir(), 'gbrain-pooled-profile-'));
    const stopFile = join(tempDir, 'stop');
    activeDbName = dbName;
    activeAdminSql = adminSql;
    activeTempDir = tempDir;
    activeStopFile = stopFile;
    let controlEngine: PostgresEngine | null = null;
    let searchEngine: PostgresEngine | null = null;
    const starterEngines = activeStarterEngines;

    try {
      await adminSql.unsafe('CREATE DATABASE ' + dbName);
      const directDbUrl = new URL(directAdminUrl);
      directDbUrl.pathname = '/' + dbName;
      const pooledDbUrl = new URL(pooledBaseUrl);
      pooledDbUrl.pathname = '/' + dbName;
      pooledDbUrl.searchParams.set('prepare', 'false');

      savedEnvToRestore = {
        GBRAIN_HOME: process.env.GBRAIN_HOME,
        DATABASE_URL: process.env.DATABASE_URL,
        GBRAIN_DATABASE_URL: process.env.GBRAIN_DATABASE_URL,
        GBRAIN_DIRECT_DATABASE_URL: process.env.GBRAIN_DIRECT_DATABASE_URL,
        GBRAIN_DIRECT_POOL_SIZE: process.env.GBRAIN_DIRECT_POOL_SIZE,
        GBRAIN_DISABLE_DIRECT_POOL: process.env.GBRAIN_DISABLE_DIRECT_POOL,
        GBRAIN_PREPARE: process.env.GBRAIN_PREPARE,
        PGMAX_PIPELINE: process.env.PGMAX_PIPELINE,
        GBRAIN_AUDIT_DIR: process.env.GBRAIN_AUDIT_DIR,
        GBRAIN_SYNC_FAILURES_DIR: process.env.GBRAIN_SYNC_FAILURES_DIR,
      };
      delete process.env.DATABASE_URL;
      delete process.env.GBRAIN_DATABASE_URL;
      delete process.env.GBRAIN_DISABLE_DIRECT_POOL;
      delete process.env.GBRAIN_PREPARE;
      delete process.env.PGMAX_PIPELINE;
      delete process.env.GBRAIN_AUDIT_DIR;
      delete process.env.GBRAIN_SYNC_FAILURES_DIR;
      process.env.GBRAIN_HOME = tempDir;
      process.env.GBRAIN_DIRECT_DATABASE_URL = directDbUrl.toString();
      process.env.GBRAIN_DIRECT_POOL_SIZE = String(profile.directPoolMax);

      configureGateway({
        embedding_model: MODEL,
        embedding_dimensions: profile.dims,
        env: { OPENAI_API_KEY: 'synthetic-topology-no-network' },
      });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
        embeddings: values.map(v => Array.from(embedSyntheticQueryText(v, profile.dims, profile.seed))),
        values,
        warnings: [],
        usage: { tokens: values.length },
      })) as never);

      controlEngine = new PostgresEngine();
      activeControlEngine = controlEngine;
      await controlEngine.connect({ database_url: directDbUrl.toString(), poolSize: profile.directPoolMax });
      await controlEngine.initSchema();
      await controlEngine.setConfig('search.reranker.enabled', 'false');
      await controlEngine.setConfig('search.keyword_statement_timeout_ms', String(profile.keywordTimeoutMs));

      const sourceIds = Array.from({ length: profile.sources }, (_, i) => 'synth-src-' + i);
      for (const sid of sourceIds) {
        await controlEngine.executeRaw(
          "INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
          [sid],
        );
      }
      const shares = buildSourceShares(profile.sources);
      let cum = 0;
      const sourceCase = shares.map((s, idx) => {
        cum += s;
        return idx === shares.length - 1
          ? "ELSE '" + sourceIds[idx] + "'"
          : 'WHEN ((i * 2654435761::bigint) % 10000) < ' + Math.round(cum * 10000) + " THEN '" + sourceIds[idx] + "'";
      }).join(' ');
      const typeArr = 'ARRAY[' + SYNTHETIC_PAGE_TYPES.map(t => "'" + t + "'").join(',') + ']';
      const topicArr = 'ARRAY[' + SYNTHETIC_TOPICS.map(t => "'" + t + "'").join(',') + ']';
      const subtopicArr = 'ARRAY[' + SYNTHETIC_SUBTOPICS.map(t => "'" + t + "'").join(',') + ']';
      const commonArr = 'ARRAY[' + COMMON_CORPUS_TERMS.map(t => "'" + t + "'").join(',') + ']';
      const privMod = Math.max(1, Math.round(profile.privateRatio * 1000));

      await controlEngine.executeRaw(
        "INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version) " +
        "SELECT 'synth/' || (" + typeArr + ')[1 + (i % ' + SYNTHETIC_PAGE_TYPES.length + ")] || '/doc-' || i, " +
        'CASE ' + sourceCase + ' END, ' +
        '(' + typeArr + ')[1 + (i % ' + SYNTHETIC_PAGE_TYPES.length + ')], ' +
        "'Synthetic ' || (" + topicArr + ')[1 + (i % ' + SYNTHETIC_TOPICS.length + ")] || ' ' || (" + subtopicArr + ')[1 + ((i / 3) % ' + SYNTHETIC_SUBTOPICS.length + ")] || ' Doc ' || i, " +
        "'Synthetic ' || (" + topicArr + ')[1 + (i % ' + SYNTHETIC_TOPICS.length + ")] || ' summary for doc-' || i, " +
        'CASE WHEN ((i * 1103515245::bigint) % 1000) < ' + privMod + ' THEN \'{"visibility":"private"}\'::jsonb ELSE \'{}\'::jsonb END, ' +
        "'00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4 " +
        'FROM generate_series(1, ' + profile.pages + ') i',
      );

      const bankSize = 32;
      await controlEngine.transaction(async tx => {
        await tx.executeRaw('CREATE TEMP TABLE _topo_vec_bank (k int PRIMARY KEY, v vector(' + profile.dims + ')) ON COMMIT DROP');
        for (let k = 0; k < bankSize; k++) {
          const vec = syntheticEmbedding(profile.dims, k % SYNTHETIC_TOPICS.length, k % SYNTHETIC_SUBTOPICS.length, hashSeed(808, profile.seed, k), 0.14);
          await tx.executeRaw('INSERT INTO _topo_vec_bank (k, v) VALUES ($1, $2::vector)', [k, '[' + Array.from(vec, x => x.toFixed(5)).join(',') + ']']);
        }
        await tx.executeRaw(
          "INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_at, embedded_text_hash, embedding) " +
          "SELECT p.id, c, txt, 'compiled_truth', $1, now(), md5(txt), b.v " +
          'FROM pages p ' +
          'CROSS JOIN LATERAL generate_series(0, ' + Math.max(0, profile.chunksPerPage - 1) + ') c ' +
          'CROSS JOIN LATERAL (SELECT ' +
          "'Synthetic ' || (" + topicArr + ')[1 + (p.id % ' + SYNTHETIC_TOPICS.length + ")] || ' ' || " +
          '(' + subtopicArr + ')[1 + (((p.id / 3) + c) % ' + SYNTHETIC_SUBTOPICS.length + ")] || ' ' || " +
          '(' + commonArr + ')[1 + ((p.id + c) % ' + COMMON_CORPUS_TERMS.length + ")] || ' ' || " +
          '(' + commonArr + ')[1 + ((p.id * 3 + c * 5) % ' + COMMON_CORPUS_TERMS.length + ")] || ' record for doc-' || p.id || ' segment-' || c AS txt) t " +
          'JOIN _topo_vec_bank b ON b.k = (p.id % ' + bankSize + ')',
          [MODEL],
        );
      });

      await controlEngine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, confidence) " +
        "SELECT p.source_id, p.slug, 'Synthetic fact for ' || p.title || ' status update review', 'fact', " +
        "CASE WHEN p.frontmatter->>'visibility' = 'private' THEN 'private' ELSE 'world' END, 'synthetic-pooled-profile', 0.9 " +
        "FROM pages p WHERE p.slug LIKE 'synth/%' LIMIT 150",
      );

      await controlEngine.executeRaw('CREATE INDEX IF NOT EXISTS idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)');
      await controlEngine.executeRaw('VACUUM ANALYZE pages');
      await controlEngine.executeRaw('VACUUM ANALYZE content_chunks');
      await controlEngine.executeRaw('ANALYZE chunk_fts').catch(() => {});
      await controlEngine.executeRaw('ANALYZE sources');
      await controlEngine.executeRaw('ANALYZE facts');
      await refreshProjectionStatistics(controlEngine);

      searchEngine = new PostgresEngine();
      activeSearchEngine = searchEngine;
      await searchEngine.connect({
        database_url: pooledDbUrl.toString(),
        poolSize: profile.txPoolMax,
        keyword_statement_timeout_ms: profile.keywordTimeoutMs,
      });

      const walkStmt = buildVectorSearchStatement({
        dialect: 'postgres',
        embedding: embedSyntheticQueryText('aurora scheduler update', profile.dims, profile.seed),
        limit: 10,
        offset: 0,
        opts: { excludePrivate: true },
      });
      const walkPlan = await searchEngine.transaction(async tx => {
        for (const [key, val] of Object.entries(INDEX_WALK_SETTINGS)) {
          await tx.executeRaw('SET LOCAL ' + key + ' = ' + val);
        }
        const [row] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
          'EXPLAIN (ANALYZE, FORMAT JSON) ' + walkStmt.indexWalkSql!,
          [...walkStmt.params],
        );
        return row!['QUERY PLAN'][0]!.Plan;
      });
      const collectNodes = (node: Record<string, unknown>): Array<Record<string, unknown>> => {
        const children = Array.isArray(node.Plans) ? (node.Plans as Array<Record<string, unknown>>) : [];
        return [node, ...children.flatMap(collectNodes)];
      };
      const walkNodes = collectNodes(walkPlan);
      const materializedPagesOrChunks = walkNodes.some(n =>
        n['Node Type'] === 'Materialize' &&
        collectNodes(n).some(inner => inner['Relation Name'] === 'pages' || inner['Relation Name'] === 'content_chunks'),
      );
      const vectorWalkStreamingOk = Boolean(walkStmt.indexWalkSql?.includes('WITH ann AS NOT MATERIALIZED')) &&
        walkNodes.some(n => n['Index Name'] === 'idx_chunks_embedding') &&
        walkNodes.some(n => n['Index Name'] === 'content_chunks_pkey') &&
        !walkNodes.some(n => n['CTE Name'] === 'ann') &&
        !materializedPagesOrChunks;

      const [dlBefore] = await adminSql.unsafe<{ deadlocks: string | number }[]>('SELECT deadlocks FROM pg_stat_database WHERE datname = $1', [dbName]);
      const preLogs = dockerFixture ? await captureDockerLogs(dockerFixture.pgContainer) : null;

      const workerEnv = buildIsolatedBenchWorkerEnv(
        process.env,
        tempDir,
        pooledDbUrl.toString(),
        directDbUrl.toString(),
        profile.directPoolMax,
      );
      for (let w = 0; w < profile.jobWorkers; w++) {
        const readyFile = join(tempDir, 'ready-' + w);
        // diff-guard-ok: bounded worker fan-out (profile.jobWorkers <= 8)
        const proc = Bun.spawn([
          'bun', '--no-env-file', 'scripts/bench/pooled-pg-topology-regression.ts',
          '--job-worker',
          '--worker-id', String(w),
          '--dims', String(profile.dims),
          '--seed', String(profile.seed),
          '--stop-file', stopFile,
          '--ready-file', readyFile,
          '--worker-source', sourceIds[w % sourceIds.length]!,
          '--worker-pause-ms', String(profile.workerPauseMs),
        ], {
          cwd: REPO_ROOT,
          env: workerEnv,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        activeWorkers.push({
          proc,
          readyFile,
          stdoutPromise: proc.stdout && typeof proc.stdout !== 'number' ? new Response(proc.stdout).text() : Promise.resolve(''),
          stderrPromise: proc.stderr && typeof proc.stderr !== 'number' ? new Response(proc.stderr).text() : Promise.resolve(''),
        });
      }
      await Promise.all(activeWorkers.map(w => waitForWorkerReady(w)));

      const starterCount = Math.min(6, profile.schemaColdStarts);
      for (let s = 0; s < starterCount; s++) {
        const se = new PostgresEngine();
        await se.connect({ database_url: pooledDbUrl.toString(), poolSize: 2 });
        starterEngines.push(se);
      }

      const workload = buildQueryWorkload(profile.queries, sourceIds, profile.queryMix, profile.seed);
      const observedRecords: SearchOutcomeRecord[] = [];
      let dispatchErrors = 0;
      let schemaColdStartErrors = 0;
      let schemaColdStart40P01 = 0;
      const tStart = performance.now();

      await Promise.all([
        withSearchOutcomeObserver(rec => observedRecords.push(rec), async () => {
          let cursor = 0;
          await Promise.all(Array.from({ length: profile.searchConcurrency }, async () => {
            while (true) {
              const i = cursor++;
              if (i >= workload.length) break;
              const spec = workload[i]!;
              const params: Record<string, unknown> = { query: spec.query, limit: 10 };
              if (spec.sourceId) params.source_id = spec.sourceId;
              if (spec.types) params.types = spec.types;
              if (spec.match) params.match = spec.match;
              const dispatchOpts = spec.sourceId
                ? { config: { engine: 'postgres' as const }, remote: true, sourceId: spec.sourceId }
                : {
                    config: { engine: 'postgres' as const },
                    remote: true,
                    sourceId: sourceIds[0],
                    auth: { token: 'synthetic-pooled-token', clientId: 'synthetic-pooled', scopes: ['read'], sourceId: sourceIds[0], allowedSources: sourceIds },
                  };
              const res = await dispatchToolCall(searchEngine!, spec.op, params, dispatchOpts);
              if (res.isError) dispatchErrors += 1;
            }
          }));
        }),
        Promise.all(Array.from({ length: profile.schemaColdStarts }, async (_, idx) => {
          const se = starterEngines[idx % starterEngines.length]!;
          try {
            await se.initSchema({ ifNeeded: true });
          } catch (err) {
            schemaColdStartErrors += 1;
            if (is40P01(err)) schemaColdStart40P01 += 1;
          }
        })),
      ]);

      const durationMs = Math.round(performance.now() - tStart);
      writeFileSync(stopFile, 'stop');

      let writesCompleted = 0;
      let writeErrors = 0;
      let write40P01 = 0;
      const writeLatencies: number[] = [];
      for (const worker of activeWorkers) {
        const [out, stderr, code] = await Promise.all([
          worker.stdoutPromise,
          worker.stderrPromise,
          worker.proc.exited,
        ]);
        if (code === 0) {
          try {
            const parsed = JSON.parse(out.trim()) as { completed: number; errors: number; deadlocks_40p01: number; latencies: number[] };
            writesCompleted += parsed.completed;
            writeErrors += parsed.errors;
            write40P01 += parsed.deadlocks_40p01;
            writeLatencies.push(...parsed.latencies);
          } catch {
            writeErrors += 1;
          }
        } else {
          if (stderr.trim()) log('worker exited ' + code + ': ' + stderr.trim().slice(0, 500));
          writeErrors += 1;
        }
      }

      await getTelemetryWriter(searchEngine).drain();
      const dbStats = await readSearchStats(controlEngine, { days: 1 });
      const fingerprint = await controlEngine.getConfig(SCHEMA_REPLAY_FINGERPRINT_KEY);
      const [dlAfter] = await adminSql.unsafe<{ deadlocks: string | number }[]>('SELECT deadlocks FROM pg_stat_database WHERE datname = $1', [dbName]);
      const postLogs = dockerFixture ? await captureDockerLogs(dockerFixture.pgContainer) : null;
      const deltaLogs = preLogs !== null && postLogs !== null ? postLogs.slice(preLogs.length) : null;
      const pgCancellations = deltaLogs !== null ? parsePgTimeoutLog(deltaLogs) : null;
      const pgDeadlocks = deltaLogs !== null ? parsePgDeadlockLog(deltaLogs) : null;
      const observedSummary = summarizeObservedOutcomes(observedRecords);
      const dualRates = pgCancellations ? computeDualDenominatorRates(pgCancellations, observedSummary.total) : null;
      const keywordProjectionLeg = await probeKeywordProjectionLeg(controlEngine, {
        searchEngine,
        ensureBuilt: false,
        verifyKillSwitch: true,
      });

      const pooledMaxPipeline =
        (searchEngine.sql as unknown as { options?: { max_pipeline?: number } }).options?.max_pipeline ?? null;
      const outcomeKeys = ['normal', 'recovered', 'partial_degraded', 'empty_legitimate', 'failed'] as const;
      const byOutcomeMatches = outcomeKeys.every(
        k => observedSummary.by_outcome[k] === dbStats.outcomes.by_outcome[k],
      );
      const telemetryDbParity =
        observedSummary.total === dbStats.outcomes.total_requests &&
        byOutcomeMatches &&
        observedSummary.speculative_index_walk_timeouts === dbStats.outcomes.speculative_index_walk_timeouts &&
        observedSummary.speculative_scope_scan_timeouts === dbStats.outcomes.speculative_scope_scan_timeouts;
      const deadlocksDelta = Number(dlAfter?.deadlocks ?? 0) - Number(dlBefore?.deadlocks ?? 0);
      const schemaFingerprintPresent = Boolean(fingerprint && /^[a-f0-9]{64}$/.test(fingerprint));
      const allChecksPassed =
        pooledMaxPipeline === 0 &&
        schemaFingerprintPresent &&
        vectorWalkStreamingOk &&
        telemetryDbParity &&
        dispatchErrors === 0 &&
        observedSummary.total === profile.queries &&
        observedSummary.by_outcome.failed === 0 &&
        schemaColdStartErrors === 0 &&
        schemaColdStart40P01 === 0 &&
        writeErrors === 0 &&
        (profile.jobWorkers === 0 || writesCompleted > 0) &&
        write40P01 === 0 &&
        deadlocksDelta === 0 &&
        (!dockerFixture || deltaLogs !== null) &&
        (pgDeadlocks?.total_40p01 ?? 0) === 0 &&
        keywordProjectionLeg.status === 'verified';

      const report = {
        schema_version: 1,
        generated_at: new Date().toISOString(),
        passed: allChecksPassed,
        profile,
        duration_ms: durationMs,
        topology: {
          pooled_max_pipeline: pooledMaxPipeline,
          direct_pool_max: profile.directPoolMax,
          schema_replay_fingerprint_present: schemaFingerprintPresent,
          vector_walk_streaming_ok: vectorWalkStreamingOk,
        },
        search_outcomes: {
          observed: observedSummary,
          db_telemetry: dbStats.outcomes,
          dispatch_errors: dispatchErrors,
          telemetry_db_parity: telemetryDbParity,
        },
        schema_replay: {
          cold_starts: profile.schemaColdStarts,
          errors: schemaColdStartErrors,
          deadlocks_40p01: schemaColdStart40P01,
          pg_stat_database_deadlocks_delta: deadlocksDelta,
        },
        concurrent_indexing: {
          workers: profile.jobWorkers,
          writes_completed: writesCompleted,
          write_errors: writeErrors,
          write_deadlocks_40p01: write40P01,
          write_latency: summarizeLatencies(writeLatencies),
        },
        server_logs: {
          collected: deltaLogs !== null,
          pg_cancellations: pgCancellations,
          pg_deadlocks: pgDeadlocks,
          dual_denominator_rates_per_1k: dualRates,
        },
        keyword_projection_leg: keywordProjectionLeg,
      };

      if (OUT_PATH) {
        mkdirSync(dirname(OUT_PATH), { recursive: true });
        writeFileSync(OUT_PATH, JSON.stringify(report, null, 2) + '\n');
        log('wrote report to ' + OUT_PATH);
      }
      console.log(JSON.stringify(report, null, 2));
      if (!allChecksPassed) {
        process.exitCode = 1;
      }
    } finally {
      await cleanupAll();
    }
  }
} finally {
  await cleanupAll();
}
