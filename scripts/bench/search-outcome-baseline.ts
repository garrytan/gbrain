#!/usr/bin/env bun
/**
 * OREGON-281393 PR A — Deterministic isolated Docker PG16 synthetic search-outcome
 * baseline harness. Opt-in benchmark tool; never run in CI; zero network calls;
 * 100% synthetic data; zero hardcoded deployment profiles.
 *
 * Reproduces a parameterized multi-lane PostgreSQL 16 + pgvector topology:
 *   - Transaction-pooler search lane (prepare=false, configurable --tx-pool-max)
 *   - Capped direct control/maintenance lane (prepare=true, --direct-pool-max, default 3)
 *   - Process-isolated background indexing workers (--job-workers, default 2)
 *   - Concurrent search workers (--search-concurrency, default 6)
 *
 * Measures and emits one machine-readable JSON artifact (--out) plus a concise summary:
 *   - PR A 5-bucket outcome telemetry (normal, recovered, partial_degraded,
 *     empty_legitimate, failed) from both in-process observer and flushed search_telemetry DB
 *   - PG16 server-side 57014 SQL fingerprint counts (WITH ann AS MATERIALIZED,
 *     WITH hnsw_candidates AS, WITH ranked_chunks AS, other) reconciled 1:1 with telemetry
 *   - Dual 90% denominators per 1,000 comparable searches (targeted vector+keyword AND all)
 *   - Latency p50/p95/p99 overall, per query_family, and for Track B ranked_chunks probe
 *   - Exact-oracle Recall@10 across broad_unfiltered, broad_source_scoped, narrowed_filtered
 *   - Visibility/ACL isolation verification (remote=true private_leaks=0, cross_source_leaks=0)
 *   - Concurrent background write latency (p50/p95/p99) and PG16 CPU/RAM/cache-hit stats
 *
 * Usage:
 *   bun scripts/bench/search-outcome-baseline.ts --manage-docker [options]
 *   DATABASE_URL=postgresql://... bun scripts/bench/search-outcome-baseline.ts [options]
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { __setEmbedTransportForTests, configureGateway } from '../../src/core/ai/gateway.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { refreshProjectionStatistics } from '../../src/core/search/projection-statistics.ts';
import { buildVectorSearchStatement } from '../../src/core/search/vector-statement.ts';
import { getTelemetryWriter, readSearchStats, _resetTelemetryWriterForTest } from '../../src/core/search/telemetry.ts';
import { withSearchOutcomeObserver, type SearchOutcomeRecord } from '../../src/core/search/outcome-telemetry.ts';
import { installPageProjection, readProjectionSnapshot, retryProjectionConflict } from '../../src/core/page-state/projections.ts';
import {
  COMMON_CORPUS_TERMS,
  DEFAULT_QUERY_MIX,
  SYNTHETIC_PAGE_TYPES,
  SYNTHETIC_SUBTOPICS,
  SYNTHETIC_TOPICS,
  SeededRng,
  buildQueryWorkload,
  buildSourceShares,
  buildSyntheticChunkText,
  computeDualDenominatorRates,
  computeRecallAtK,
  embedSyntheticQueryText,
  hashSeed,
  parsePgTimeoutLog,
  summarizeLatencies,
  summarizeObservedOutcomes,
  syntheticEmbedding,
  type QueryMixWeights,
} from './search-outcome-baseline-lib.ts';

const DEFAULT_PG_IMAGE = 'pgvector/pgvector:pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f';
const MODEL = 'openai:text-embedding-3-large';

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

// ---------------------------------------------------------------------------
// Process-isolated background indexing worker mode (--job-worker)
// ---------------------------------------------------------------------------
async function runJobWorkerMode(): Promise<void> {
  const dbUrl = process.env.GBRAIN_BENCH_WORKER_DB_URL ?? '';
  const workerId = numFlag('worker-id', 0);
  const dims = numFlag('dims', 1536);
  const seed = numFlag('seed', 281393);
  const stopFile = strFlag('stop-file', '');
  const sourceId = strFlag('worker-source', 'synth-src-0');
  const pauseMs = numFlag('worker-pause-ms', 35);
  if (!dbUrl || !stopFile) throw new Error('--job-worker requires GBRAIN_BENCH_WORKER_DB_URL env and --stop-file');

  configureGateway({ embedding_model: MODEL, embedding_dimensions: dims, env: { OPENAI_API_KEY: 'synthetic-bench-no-network' } });
  const workerUrl = new URL(dbUrl);
  workerUrl.searchParams.set('application_name', 'gbrain_bench_worker');
  const engine = new PostgresEngine();
  await engine.connect({ database_url: workerUrl.toString(), poolSize: 1 });
  const rng = new SeededRng(hashSeed(404, seed, workerId));
  const latencies: number[] = [];
  let completed = 0;
  let errors = 0;

  try {
    let seq = 0;
    while (!existsSync(stopFile)) {
      const idx = seq++;
      const topicIdx = rng.int(SYNTHETIC_TOPICS.length);
      const subtopicIdx = rng.int(SYNTHETIC_SUBTOPICS.length);
      const slug = 'bench-writes/w' + workerId + '-doc-' + (idx % 40);
      const text = buildSyntheticChunkText(100_000 + workerId * 1000 + idx, 0, topicIdx, subtopicIdx, rng);
      const vec = syntheticEmbedding(dims, topicIdx, subtopicIdx, hashSeed(505, workerId, idx));
      const t0 = performance.now();
      try {
        await engine.putPage(slug, {
          type: 'note',
          title: 'Synthetic Live Write ' + workerId + '-' + idx,
          compiled_truth: text,
          timeline: '',
          content_hash: 'w-' + workerId + '-' + idx,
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
      } catch {
        errors += 1;
      }
      if (pauseMs > 0) await Bun.sleep(pauseMs);
    }
  } finally {
    await engine.disconnect();
  }

  console.log(JSON.stringify({ worker_id: workerId, completed, errors, latencies }));
}

if (boolFlag('job-worker')) {
  await runJobWorkerMode();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Main orchestrator
// ---------------------------------------------------------------------------
const SEED = numFlag('seed', 281393);
const PAGES = numFlag('pages', 3000);
const CHUNKS_PER_PAGE = numFlag('chunks-per-page', 6);
const DIMS = numFlag('dims', 1536);
const SOURCES_COUNT = Math.max(2, numFlag('sources', 5));
const PRIVATE_RATIO = Math.max(0.05, Math.min(0.5, numFlag('private-ratio', 0.15)));
const QUERIES = numFlag('queries', 200);
const SEARCH_CONCURRENCY = Math.max(1, numFlag('search-concurrency', 6));
const TX_POOL_MAX = Math.max(2, numFlag('tx-pool-max', 10));
const DIRECT_POOL_MAX = Math.max(1, numFlag('direct-pool-max', 3));
const JOB_WORKERS = Math.max(0, numFlag('job-workers', 2));
const RECALL_EVAL_QUERIES = Math.max(0, numFlag('recall-eval-queries', 30));
const RANKED_CHUNKS_PROBES = Math.max(0, numFlag('ranked-chunks-probes', 30));
const MANAGE_DOCKER = boolFlag('manage-docker');
const KEEP_DB = boolFlag('keep');
const PG_IMAGE = strFlag('pg-image', DEFAULT_PG_IMAGE);
const PG_CPUS = strFlag('pg-cpus', '2');
const PG_MEMORY = strFlag('pg-memory', '2g');
const PG_SHARED_BUFFERS = strFlag('pg-shared-buffers', '256MB');
const PG_WORK_MEM = strFlag('pg-work-mem', '8MB');
const OUT_PATH = strFlag('out', '');
const KEYWORD_TIMEOUT_OVERRIDE = strFlag('keyword-timeout-ms', '');
const MIX_RAW = strFlag('mix', '');
const QUERY_MIX: QueryMixWeights = MIX_RAW ? { ...DEFAULT_QUERY_MIX, ...JSON.parse(MIX_RAW) } : DEFAULT_QUERY_MIX;

const log = (msg: string) => console.error('[baseline ' + new Date().toISOString().slice(11, 19) + '] ' + msg);

async function runCmd(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function startDockerPg16(onStarted?: (name: string | null) => void): Promise<{ containerName: string; adminUrl: string }> {
  const name = 'gbrain-oregon-baseline-' + randomBytes(4).toString('hex');
  log('starting isolated PG16 container ' + name + ' (cpus=' + PG_CPUS + ', mem=' + PG_MEMORY + ')');
  const start = await runCmd([
    'docker', 'run', '-d', '--rm',
    '--name', name,
    '--cpus', PG_CPUS,
    '--memory', PG_MEMORY,
    '--shm-size', '512m',
    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
    '-e', 'POSTGRES_USER=postgres',
    '-e', 'POSTGRES_DB=postgres',
    '-p', '127.0.0.1::5432',
    PG_IMAGE,
    'postgres',
    '-c', 'shared_buffers=' + PG_SHARED_BUFFERS,
    '-c', 'work_mem=' + PG_WORK_MEM,
    '-c', 'maintenance_work_mem=256MB',
    '-c', 'effective_cache_size=1GB',
    '-c', 'max_connections=80',
    '-c', 'log_min_error_statement=error',
    '-c', 'log_statement=none',
    '-c', "log_line_prefix=%m [%p] [%a] ",
  ]);
  if (start.code !== 0) {
    throw new Error('Failed to start Docker PG16: ' + start.stderr.trim());
  }
  onStarted?.(name);
  const portRes = await runCmd(['docker', 'port', name, '5432/tcp']);
  const match = portRes.stdout.trim().match(/:([0-9]+)$/);
  if (!match) {
    await runCmd(['docker', 'rm', '-f', name]);
    onStarted?.(null);
    throw new Error('Could not resolve mapped Docker port: ' + portRes.stdout);
  }
  const port = match[1]!;
  const adminUrl = 'postgresql://postgres@127.0.0.1:' + port + '/postgres';

  for (let attempt = 0; attempt < 60; attempt++) {
    const probe = postgres(adminUrl, { max: 1, connect_timeout: 2, prepare: false });
    try {
      await probe.unsafe('SELECT 1');
      await probe.end();
      await Bun.sleep(300);
      const probe2 = postgres(adminUrl, { max: 1, connect_timeout: 2, prepare: false });
      try {
        await probe2.unsafe('SELECT 1');
        await probe2.end();
        log('PG16 ready on 127.0.0.1:' + port);
        return { containerName: name, adminUrl };
      } catch {
        await probe2.end().catch(() => {});
      }
    } catch {
      await probe.end().catch(() => {});
    }
    await Bun.sleep(500);
  }
  await runCmd(['docker', 'rm', '-f', name]);
  onStarted?.(null);
  throw new Error('Timed out waiting for PG16 container readiness');
}

async function captureDockerLogs(name: string | null): Promise<string | null> {
  if (!name) return null;
  const res = await runCmd(['docker', 'logs', name]);
  return res.code === 0 ? res.stderr : null;
}

async function sampleDockerStats(containerName: string): Promise<{ cpu_pct: number; mem_mib: number } | null> {
  const res = await runCmd([
    'docker', 'stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.MemUsage}}', containerName,
  ]);
  if (res.code !== 0) return null;
  const [cpuRaw, memRaw] = res.stdout.trim().split('|');
  const cpu_pct = parseFloat((cpuRaw ?? '').replace(/%/g, '')) || 0;
  const memToken = (memRaw ?? '').split('/')[0]?.trim() ?? '';
  let mem_mib = 0;
  if (memToken.endsWith('GiB')) mem_mib = parseFloat(memToken) * 1024;
  else if (memToken.endsWith('MiB')) mem_mib = parseFloat(memToken);
  else if (memToken.endsWith('KiB')) mem_mib = parseFloat(memToken) / 1024;
  return { cpu_pct: Math.round(cpu_pct * 10) / 10, mem_mib: Math.round(mem_mib * 10) / 10 };
}

function addPrepareParam(baseUrl: string, prepare: boolean): string {
  const u = new URL(baseUrl);
  u.searchParams.set('prepare', prepare ? 'true' : 'false');
  return u.toString();
}

let containerName: string | null = null;
let admin: ReturnType<typeof postgres> | null = null;
let dbName = '';
let controlEngine: PostgresEngine | null = null;
let searchEngine: PostgresEngine | null = null;
const workerProcs: Array<ReturnType<typeof Bun.spawn>> = [];
const stopFilePath = '/tmp/gbrain-baseline-stop-' + randomBytes(6).toString('hex');
let cleanupPromise: Promise<void> | null = null;

function cleanupResources(): Promise<void> {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
  try { writeFileSync(stopFilePath, 'stop'); } catch { /* ignore */ }
  for (const proc of workerProcs) {
    try { proc.kill(); } catch { /* ignore */ }
  }
  await Promise.all(workerProcs.map(proc => proc.exited.catch(() => 0)));
  try {
    if (existsSync(stopFilePath)) {
      const { unlinkSync } = await import('node:fs');
      unlinkSync(stopFilePath);
    }
  } catch { /* ignore */ }
  await searchEngine?.disconnect().catch(() => {});
  await controlEngine?.disconnect().catch(() => {});
  if (admin && dbName && !KEEP_DB && !containerName) {
    await admin.unsafe('DROP DATABASE IF EXISTS ' + dbName + ' WITH (FORCE)').catch(() => {});
  }
  await admin?.end().catch(() => {});
  if (containerName) {
    const target = containerName;
    containerName = null;
    log('tearing down isolated PG16 container ' + target);
    await runCmd(['docker', 'rm', '-f', target]);
  }
  })();
  return cleanupPromise;
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void cleanupResources().finally(() => process.exit(130));
  });
}

try {
  let adminUrl = strFlag('postgres-url', process.env.DATABASE_URL ?? '');
  if (MANAGE_DOCKER) {
    const started = await startDockerPg16(name => { containerName = name; });
    containerName = started.containerName;
    adminUrl = started.adminUrl;
  }
  if (!adminUrl) {
    throw new Error('Pass --manage-docker or set --postgres-url / DATABASE_URL');
  }

  dbName = 'gbrain_oregon_baseline_' + randomBytes(4).toString('hex');
  admin = postgres(adminUrl, { max: 1, prepare: false });
  await admin.unsafe('CREATE DATABASE ' + dbName);
  const dbUrlObj = new URL(adminUrl);
  dbUrlObj.pathname = '/' + dbName;
  const baseDbUrl = dbUrlObj.toString();

  configureGateway({
    embedding_model: MODEL,
    embedding_dimensions: DIMS,
    env: { OPENAI_API_KEY: 'synthetic-bench-no-network' },
  });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
    embeddings: values.map(v => Array.from(embedSyntheticQueryText(v, DIMS, SEED))),
    values,
    warnings: [],
    usage: { tokens: values.length },
  })) as never);

  const directUrl = addPrepareParam(baseDbUrl, true);
  const txPoolUrl = addPrepareParam(baseDbUrl, false);

  controlEngine = new PostgresEngine();
  await controlEngine.connect({ database_url: directUrl, poolSize: DIRECT_POOL_MAX });
  await controlEngine.initSchema();
  if (KEYWORD_TIMEOUT_OVERRIDE) {
    await controlEngine.setConfig('search.keyword_statement_timeout_ms', KEYWORD_TIMEOUT_OVERRIDE);
  }

  const pgVersionRow = await controlEngine.executeRaw<{ v: string }>('SELECT version() AS v');
  const pgvecRow = await controlEngine.executeRaw<{ v: string }>("SELECT extversion AS v FROM pg_extension WHERE extname = 'vector'");

  // Register synthetic multi-source layout
  const sourceIds = Array.from({ length: SOURCES_COUNT }, (_, i) => 'synth-src-' + i);
  const sourceShares = buildSourceShares(SOURCES_COUNT);
  for (const sid of sourceIds) {
    await controlEngine.executeRaw(
      "INSERT INTO sources (id, name, local_path) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
      [sid, 'Synthetic Source ' + sid, '/synthetic/' + sid],
    );
  }

  // Drop HNSW before bulk load for fast reproducible index build
  await controlEngine.executeRaw('DROP INDEX IF EXISTS idx_chunks_embedding');

  log('seeding ' + PAGES + ' synthetic pages (~' + (PAGES * CHUNKS_PER_PAGE) + ' chunks, ' + SOURCES_COUNT + ' sources, ' + Math.round(PRIVATE_RATIO * 100) + '% private)...');
  const seedStart = performance.now();

  // Compute deterministic cumulative source thresholds for SQL mapping
  const srcCum: number[] = [];
  let acc = 0;
  for (const s of sourceShares) {
    acc += s;
    srcCum.push(acc);
  }
  const sourceCase = srcCum
    .map((hi, idx) => (idx === srcCum.length - 1 ? "ELSE '" + sourceIds[idx] + "'" : 'WHEN ((i * 2654435761::bigint) % 10000) < ' + Math.round(hi * 10000) + " THEN '" + sourceIds[idx] + "'"))
    .join(' ');
  const typeArrSql = "ARRAY[" + SYNTHETIC_PAGE_TYPES.map(t => "'" + t + "'").join(',') + "]";
  const topicArrSql = "ARRAY[" + SYNTHETIC_TOPICS.map(t => "'" + t + "'").join(',') + "]";
  const subtopicArrSql = "ARRAY[" + SYNTHETIC_SUBTOPICS.map(t => "'" + t + "'").join(',') + "]";
  const commonArrSql = "ARRAY[" + COMMON_CORPUS_TERMS.map(t => "'" + t + "'").join(',') + "]";
  const privMod = Math.max(1, Math.round(PRIVATE_RATIO * 1000));

  await controlEngine.executeRaw(
    "INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version) " +
    "SELECT 'synth/' || (" + typeArrSql + ")[1 + (i % " + SYNTHETIC_PAGE_TYPES.length + ")] || '/doc-' || i, " +
    "CASE " + sourceCase + " END, " +
    "(" + typeArrSql + ")[1 + (i % " + SYNTHETIC_PAGE_TYPES.length + ")], " +
    "'Synthetic ' || (" + topicArrSql + ")[1 + (i % " + SYNTHETIC_TOPICS.length + ")] || ' ' || (" + subtopicArrSql + ")[1 + ((i / 3) % " + SYNTHETIC_SUBTOPICS.length + ")] || ' Doc ' || i, " +
    "'Synthetic ' || (" + topicArrSql + ")[1 + (i % " + SYNTHETIC_TOPICS.length + ")] || ' summary for doc-' || i, " +
    `CASE WHEN ((i * 1103515245::bigint) % 1000) < ${privMod} THEN '{"visibility":"private"}'::jsonb ELSE '{}'::jsonb END, ` +
    "'00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4 " +
    "FROM generate_series(1, " + PAGES + ") i",
  );

  // Build deterministic 1536d topic base vectors + two orthogonal perturbation banks
  // (64 * 32 * 32 = 65,536 distinct combinations via fast pgvector vector addition,
  // giving realistic HNSW graph traversal depth and tie-free exact-oracle Recall@10).
  const BANK_SIZE = 64;
  const NOISE_BANK_SIZE = 32;
  const maxLong = Math.max(CHUNKS_PER_PAGE * 2, 12);
  await controlEngine.transaction(async (tx) => {
    await tx.executeRaw('CREATE TEMP TABLE _synth_vec_bank (k int PRIMARY KEY, v vector(' + DIMS + ')) ON COMMIT DROP');
    for (let k = 0; k < BANK_SIZE; k++) {
      const tIdx = k % SYNTHETIC_TOPICS.length;
      const sIdx = Math.floor(k / SYNTHETIC_TOPICS.length) % SYNTHETIC_SUBTOPICS.length;
      const vec = syntheticEmbedding(DIMS, tIdx, sIdx, hashSeed(808, SEED, k), 0.14);
      const vecLiteral = '[' + Array.from(vec, x => x.toFixed(5)).join(',') + ']';
      await tx.executeRaw('INSERT INTO _synth_vec_bank (k, v) VALUES ($1, $2::vector)', [k, vecLiteral]);
    }
    await tx.executeRaw('CREATE TEMP TABLE _synth_noise_a (k int PRIMARY KEY, v vector(' + DIMS + ')) ON COMMIT DROP');
    await tx.executeRaw('CREATE TEMP TABLE _synth_noise_b (k int PRIMARY KEY, v vector(' + DIMS + ')) ON COMMIT DROP');
    for (let k = 0; k < NOISE_BANK_SIZE; k++) {
      const rngA = new SeededRng(hashSeed(1101, SEED, k));
      const rngB = new SeededRng(hashSeed(2202, SEED, k));
      const arrA = Array.from({ length: DIMS }, () => (rngA.gaussian() * 0.008).toFixed(5));
      const arrB = Array.from({ length: DIMS }, () => (rngB.gaussian() * 0.006).toFixed(5));
      await tx.executeRaw('INSERT INTO _synth_noise_a (k, v) VALUES ($1, $2::vector)', [k, '[' + arrA.join(',') + ']']);
      await tx.executeRaw('INSERT INTO _synth_noise_b (k, v) VALUES ($1, $2::vector)', [k, '[' + arrB.join(',') + ']']);
    }

    // Insert variable-length chunks per page (1..maxLong chunks) with deterministic prose and unique vectors.
    await tx.executeRaw(
      "INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_at, embedded_text_hash, embedding) " +
      "SELECT p.id, c, txt, 'compiled_truth', $1, now(), md5(txt), b.v + na.v + nb.v " +
      "FROM pages p " +
      "CROSS JOIN LATERAL generate_series(0, CASE WHEN p.id % 10 = 0 THEN " + (maxLong - 1) + " ELSE " + Math.max(1, CHUNKS_PER_PAGE - 1) + " END) c " +
      "CROSS JOIN LATERAL (SELECT " +
      "'Synthetic ' || (" + topicArrSql + ")[1 + (p.id % " + SYNTHETIC_TOPICS.length + ")] || ' ' || " +
      "(" + subtopicArrSql + ")[1 + (((p.id / 3) + c) % " + SYNTHETIC_SUBTOPICS.length + ")] || ' ' || " +
      "(" + commonArrSql + ")[1 + ((p.id + c) % " + COMMON_CORPUS_TERMS.length + ")] || ' ' || " +
      "(" + commonArrSql + ")[1 + ((p.id * 3 + c * 5) % " + COMMON_CORPUS_TERMS.length + ")] || ' ' || " +
      "(" + commonArrSql + ")[1 + ((p.id * 7 + c * 11) % " + COMMON_CORPUS_TERMS.length + ")] || ' ' || " +
      "'record for doc-' || p.id || ' segment-' || c || '. Weekly ' || " +
      "(" + commonArrSql + ")[1 + ((p.id * 13 + c) % " + COMMON_CORPUS_TERMS.length + ")] || ' and ' || " +
      "(" + commonArrSql + ")[1 + ((p.id * 17 + c * 3) % " + COMMON_CORPUS_TERMS.length + ")] || ' verify ' || " +
      "(" + topicArrSql + ")[1 + (p.id % " + SYNTHETIC_TOPICS.length + ")] || ' ' || " +
      "(" + subtopicArrSql + ")[1 + (((p.id / 3) + c) % " + SYNTHETIC_SUBTOPICS.length + ")] || ' throughput across shard-' || (p.id % 17) || '.' AS txt) t " +
      "JOIN _synth_vec_bank b ON b.k = ((p.id % " + SYNTHETIC_TOPICS.length + ") + (((p.id / 3) % 2) * " + SYNTHETIC_TOPICS.length + ")) % " + BANK_SIZE + " " +
      "JOIN _synth_noise_a na ON na.k = ((p.id * 7 + c * 13) % " + NOISE_BANK_SIZE + ") " +
      "JOIN _synth_noise_b nb ON nb.k = ((p.id * 19 + c * 29 + (p.id / 32)) % " + NOISE_BANK_SIZE + ")",
      [MODEL],
    );
  });

  // Seed ACL & visibility canary pages (private + cross-source)
  const privateCanaryToken = 'synth_private_canary_9901';
  const crossSourceCanaryToken = 'synth_cross_source_canary_9902';
  const privateCanaryVec = '[' + Array.from(embedSyntheticQueryText(privateCanaryToken, DIMS, SEED), x => x.toFixed(5)).join(',') + ']';
  const crossSourceCanaryVec = '[' + Array.from(embedSyntheticQueryText(crossSourceCanaryToken, DIMS, SEED), x => x.toFixed(5)).join(',') + ']';
  await controlEngine.executeRaw(
    "INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version) VALUES " +
    `('synth/private/canary-0', $1, 'note', 'Private Canary', $2, '{"visibility":"private"}'::jsonb, '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4), ` +
    "('synth/cross/canary-1', $3, 'note', 'Cross Source Canary', $4, '{}'::jsonb, '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4)",
    [sourceIds[0], 'Confidential ' + privateCanaryToken + ' aurora scheduler update', sourceIds[1], 'Scoped ' + crossSourceCanaryToken + ' aurora scheduler update'],
  );
  await controlEngine.executeRaw(
    "INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_at, embedded_text_hash, embedding) " +
    "SELECT id, 0, compiled_truth, 'compiled_truth', $1, now(), md5(compiled_truth), " +
    "CASE WHEN slug = 'synth/private/canary-0' THEN $2::vector ELSE $3::vector END " +
    "FROM pages WHERE slug IN ('synth/private/canary-0', 'synth/cross/canary-1')",
    [MODEL, privateCanaryVec, crossSourceCanaryVec],
  );

  // Seed synthetic facts for recall queries
  const factCount = Math.min(PAGES, 500);
  await controlEngine.executeRaw(
    "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, confidence) " +
    "SELECT p.source_id, p.slug, 'Synthetic fact for ' || p.title || ' status update review', 'fact', " +
    "CASE WHEN p.frontmatter->>'visibility' = 'private' THEN 'private' ELSE 'world' END, 'synthetic-bench', 0.9 " +
    "FROM pages p WHERE p.slug LIKE 'synth/%' LIMIT " + factCount,
  );

  const countRow = await controlEngine.executeRaw<{ pages: number; chunks: number; priv: number }>(
    "SELECT (SELECT count(*)::int FROM pages) AS pages, (SELECT count(*)::int FROM content_chunks) AS chunks, (SELECT count(*)::int FROM pages WHERE frontmatter->>'visibility' = 'private') AS priv",
  );
  const seededPages = countRow[0]?.pages ?? 0;
  const seededChunks = countRow[0]?.chunks ?? 0;
  const seededPrivate = countRow[0]?.priv ?? 0;
  log('seeded ' + seededPages + ' pages (' + seededPrivate + ' private), ' + seededChunks + ' chunks in ' + ((performance.now() - seedStart) / 1000).toFixed(1) + 's. Building HNSW index...');

  const idxStart = performance.now();
  await controlEngine.transaction(async tx => {
    await tx.executeRaw("SET LOCAL maintenance_work_mem = '512MB'");
    await tx.executeRaw('CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)');
  });
  await controlEngine.executeRaw('VACUUM ANALYZE pages');
  await controlEngine.executeRaw('VACUUM ANALYZE content_chunks');
  await controlEngine.executeRaw('ANALYZE sources');
  await controlEngine.executeRaw('ANALYZE facts');
  await refreshProjectionStatistics(controlEngine);
  log('HNSW index + ANALYZE built in ' + ((performance.now() - idxStart) / 1000).toFixed(1) + 's');

  // Connect transaction-pooler search lane (prepare=false)
  searchEngine = new PostgresEngine();
  await searchEngine.connect({ database_url: txPoolUrl, poolSize: TX_POOL_MAX });

  // -------------------------------------------------------------------------
  // Phase 1: ACL & Visibility Isolation Verification
  // -------------------------------------------------------------------------
  log('Phase 1: verifying visibility/ACL isolation (remote=true, cross-source)...');
  const bodyHasCanary = (res: { isError?: boolean; content?: Array<{ text?: string }> }, slug: string, token: string): boolean => {
    if (res.isError) throw new Error('ACL probe failed unexpectedly: ' + (res.content?.[0]?.text ?? '').slice(0, 200));
    const body = res.content?.[0]?.text ?? '';
    return body.includes(slug) || body.includes(token);
  };
  const federatedRemoteOpts = {
    remote: true,
    sourceId: sourceIds[0],
    auth: { token: 'synthetic-bench-token', clientId: 'synthetic-bench', scopes: ['read'], sourceId: sourceIds[0], allowedSources: sourceIds },
  };
  let privateLeaks = 0;
  let crossSourceLeaks = 0;
  const privSearch = await dispatchToolCall(searchEngine, 'search', { query: privateCanaryToken, limit: 20 }, federatedRemoteOpts);
  if (bodyHasCanary(privSearch, 'synth/private/canary-0', privateCanaryToken)) privateLeaks += 1;

  const privQuery = await dispatchToolCall(searchEngine, 'query', { query: privateCanaryToken, limit: 20 }, federatedRemoteOpts);
  if (bodyHasCanary(privQuery, 'synth/private/canary-0', privateCanaryToken)) privateLeaks += 1;

  const privRecall = await dispatchToolCall(searchEngine, 'recall', { query: privateCanaryToken, limit: 20 }, {
    remote: true,
    sourceId: sourceIds[0],
  });
  if (bodyHasCanary(privRecall, 'synth/private/canary-0', privateCanaryToken)) privateLeaks += 1;

  const crossSearch = await dispatchToolCall(searchEngine, 'search', { query: crossSourceCanaryToken, source_id: sourceIds[0], limit: 20 }, {
    remote: true,
    sourceId: sourceIds[0],
  });
  if (bodyHasCanary(crossSearch, 'synth/cross/canary-1', crossSourceCanaryToken)) crossSourceLeaks += 1;

  log('Phase 1 complete: private_leaks=' + privateLeaks + ', cross_source_leaks=' + crossSourceLeaks);

  // -------------------------------------------------------------------------
  // Phase 2: Exact-Oracle Recall@10 Quality Benchmark
  // -------------------------------------------------------------------------
  log('Phase 2: computing exact-oracle Recall@10 across ' + RECALL_EVAL_QUERIES + ' queries...');
  const recallByFamily: Record<string, number[]> = {
    broad_unfiltered: [],
    broad_source_scoped: [],
    narrowed_filtered: [],
  };
  const vecColumn = { name: 'embedding', type: 'vector' as const, dimensions: DIMS, embeddingModel: MODEL };
  for (let i = 0; i < RECALL_EVAL_QUERIES; i++) {
    const fam = i % 3 === 0 ? 'broad_unfiltered' : i % 3 === 1 ? 'broad_source_scoped' : 'narrowed_filtered';
    const topicIdx = i % SYNTHETIC_TOPICS.length;
    const subtopicIdx = (i * 3) % SYNTHETIC_SUBTOPICS.length;
    const qVec = syntheticEmbedding(DIMS, topicIdx, subtopicIdx, hashSeed(606, SEED, i), 0.16);
    const vecOpts = {
      limit: 10,
      embeddingColumn: vecColumn,
      excludePrivate: true,
      ...(fam === 'broad_source_scoped' ? { sourceId: sourceIds[i % sourceIds.length] } : {}),
      ...(fam === 'narrowed_filtered' ? { types: [SYNTHETIC_PAGE_TYPES[i % SYNTHETIC_PAGE_TYPES.length]!] } : {}),
    };
    const hits = await searchEngine.searchVector(qVec, vecOpts);
    const exactStmt = buildVectorSearchStatement({ dialect: 'postgres', embedding: qVec, limit: 10, offset: 0, opts: vecOpts });
    const exactRows = await controlEngine.transaction(async tx => {
      await tx.executeRaw("SET LOCAL statement_timeout = '120s'");
      const bound = [...exactStmt.params];
      bound[exactStmt.innerLimitIdx] = null;
      return tx.executeRaw<{ page_id: number | null }>(exactStmt.exactSql, bound);
    });
    const oracleIds = exactRows.filter(r => r.page_id != null).slice(0, 10).map(r => Number(r.page_id));
    const gotIds = hits.slice(0, 10).map(r => Number(r.page_id));
    recallByFamily[fam]!.push(computeRecallAtK(oracleIds, gotIds, 10));
  }
  const avg = (arr: number[]) => arr.length === 0 ? null : Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10000) / 10000;
  const allRecallScores = [...recallByFamily.broad_unfiltered!, ...recallByFamily.broad_source_scoped!, ...recallByFamily.narrowed_filtered!];
  const recallSummary = {
    queries_evaluated: allRecallScores.length,
    overall_recall_at_10: avg(allRecallScores),
    broad_unfiltered: avg(recallByFamily.broad_unfiltered!),
    broad_source_scoped: avg(recallByFamily.broad_source_scoped!),
    narrowed_filtered: avg(recallByFamily.narrowed_filtered!),
  };
  log('Phase 2 complete: overall Recall@10 = ' + recallSummary.overall_recall_at_10);

  // Reset telemetry before Phase 3 so search_telemetry reflects ONLY the measured workload
  _resetTelemetryWriterForTest();
  await controlEngine.executeRaw('DELETE FROM search_telemetry');

  // Capture PG16 log baseline length before measured workload (null when running against an external URL without Docker logs)
  const preLogs = await captureDockerLogs(containerName);

  // -------------------------------------------------------------------------
  // Phase 3: Concurrent Search Workload + Process-Isolated Background Indexing
  // -------------------------------------------------------------------------
  log('Phase 3: running ' + QUERIES + ' queries (concurrency=' + SEARCH_CONCURRENCY + ', tx_pool=' + TX_POOL_MAX + ', direct_pool=' + DIRECT_POOL_MAX + ', job_workers=' + JOB_WORKERS + ')...');
  const workload = buildQueryWorkload(QUERIES, sourceIds, QUERY_MIX, SEED);

  // Spawn process-isolated background indexing workers (DB URL via env, never CLI argv)
  // diff-guard-ok: bounded fan-out spawns JOB_WORKERS process-isolated background indexing workers
  for (let w = 0; w < JOB_WORKERS; w++) {
    workerProcs.push(Bun.spawn([
      process.execPath,
      import.meta.path,
      '--job-worker',
      '--worker-id', String(w),
      '--dims', String(DIMS),
      '--seed', String(SEED),
      '--stop-file', stopFilePath,
      '--worker-source', sourceIds[w % sourceIds.length]!,
    ], { stdout: 'pipe', stderr: 'ignore', env: { ...process.env, GBRAIN_BENCH_WORKER_DB_URL: directUrl } }));
  }

  // Start periodic Docker resource sampler
  const resourceSamples: Array<{ cpu_pct: number; mem_mib: number }> = [];
  let sampling = true;
  const samplerPromise = (async () => {
    // diff-guard-ok: periodic 1.5s docker stats resource sampler bounded to benchmark workload duration
    while (sampling && containerName) {
      const s = await sampleDockerStats(containerName);
      if (s) resourceSamples.push(s);
      await Bun.sleep(1500);
    }
  })();

  const observedRecords: SearchOutcomeRecord[] = [];
  const observedErrors: Array<{ family: string; op: string; msg: string }> = [];
  const workloadStart = performance.now();
  let cursor = 0;

  await withSearchOutcomeObserver(rec => observedRecords.push(rec), async () => {
    const runWorker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= workload.length) return;
        const spec = workload[idx]!;
        const dispatchOpts = spec.sourceId
          ? { remote: true, sourceId: spec.sourceId }
          : federatedRemoteOpts;
        const params: Record<string, unknown> = {
          query: spec.query,
          limit: 15,
          ...(spec.sourceId ? { source_id: spec.sourceId } : {}),
          ...(spec.types ? { types: spec.types } : {}),
          ...(spec.match ? { match: spec.match } : {}),
        };
        const res = await dispatchToolCall(searchEngine!, spec.op, params, dispatchOpts);
        if (res.isError && observedErrors.length < 5) {
          observedErrors.push({ family: spec.family, op: spec.op, msg: (res.content?.[0]?.text ?? '').slice(0, 220) });
        }
      }
    };
    await Promise.all(Array.from({ length: SEARCH_CONCURRENCY }, () => runWorker()));
  });
  const workloadDurationMs = Math.round(performance.now() - workloadStart);

  // Stop job workers and collect write stats
  writeFileSync(stopFilePath, 'stop');
  const writeLatencies: number[] = [];
  let writesCompleted = 0;
  let writeErrors = 0;
  for (const proc of workerProcs) {
    const stdoutText = proc.stdout && typeof proc.stdout !== 'number' ? new Response(proc.stdout).text() : Promise.resolve('');
    const [out, code] = await Promise.all([stdoutText, proc.exited]);
    if (code === 0) {
      try {
        const parsed = JSON.parse(out.trim()) as { completed: number; errors: number; latencies: number[] };
        writesCompleted += parsed.completed;
        writeErrors += parsed.errors;
        writeLatencies.push(...parsed.latencies);
      } catch {
        writeErrors += 1;
      }
    } else {
      writeErrors += 1;
    }
  }

  // Drain all in-flight and residual PR A search_telemetry buckets before reading DB rollup
  await getTelemetryWriter(searchEngine).drain();
  const dbSearchStats = await readSearchStats(controlEngine, { days: 1 });

  // Capture Phase 3 PG16 logs before Phase 4 Track B probe
  const postPhase3Logs = preLogs !== null ? await captureDockerLogs(containerName) : null;
  const phase3PgCancellations = preLogs !== null && postPhase3Logs !== null
    ? parsePgTimeoutLog(postPhase3Logs.slice(preLogs.length))
    : null;

  // -------------------------------------------------------------------------
  // Phase 4: Track B Coordination Probe (postgres-engine.ts:1658 ranked_chunks)
  // -------------------------------------------------------------------------
  log('Phase 4: running ' + RANKED_CHUNKS_PROBES + ' Track B ranked_chunks keyword probes...');
  const rkLatencies: number[] = [];
  let rkTimeouts = 0;
  let rkIncomplete = 0;
  let rkErrors = 0;
  const rkRng = new SeededRng(hashSeed(919, SEED));
  const rkProbes: string[] = [];
  for (let i = 0; i < RANKED_CHUNKS_PROBES; i++) {
    const c1 = COMMON_CORPUS_TERMS[rkRng.int(COMMON_CORPUS_TERMS.length)]!;
    const c2 = COMMON_CORPUS_TERMS[rkRng.int(COMMON_CORPUS_TERMS.length)]!;
    const c3 = COMMON_CORPUS_TERMS[rkRng.int(COMMON_CORPUS_TERMS.length)]!;
    const t = SYNTHETIC_TOPICS[rkRng.int(SYNTHETIC_TOPICS.length)]!;
    // Alternate between dense common-term queries and multi-term OR-fallback triggers
    rkProbes.push(i % 2 === 0 ? c1 + ' ' + c2 + ' ' + c3 : c1 + ' ' + c2 + ' ' + t + ' nonexistent_or_trigger_' + i);
  }
  let rkCursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, SEARCH_CONCURRENCY) }, async () => {
    while (true) {
      const idx = rkCursor++;
      if (idx >= rkProbes.length) return;
      const q = rkProbes[idx]!;
      const t0 = performance.now();
      try {
        await searchEngine!.searchKeyword(q, {
          limit: 20,
          excludePrivate: true,
          orFallback: true,
          keywordTimeoutCache: false,
          onKeywordIncomplete: () => { rkIncomplete += 1; },
        });
        rkLatencies.push(performance.now() - t0);
      } catch (err) {
        rkLatencies.push(performance.now() - t0);
        if ((err as { code?: string }).code === '57014') rkTimeouts += 1;
        else rkErrors += 1;
      }
    }
  }));

  sampling = false;
  await samplerPromise;

  // Capture Phase 4 PG16 logs + PG buffer cache stats
  const finalLogs = postPhase3Logs !== null ? await captureDockerLogs(containerName) : null;
  const phase4PgCancellations = postPhase3Logs !== null && finalLogs !== null
    ? parsePgTimeoutLog(finalLogs.slice(postPhase3Logs.length))
    : null;
  const totalPgCancellations = preLogs !== null && finalLogs !== null
    ? parsePgTimeoutLog(finalLogs.slice(preLogs.length))
    : null;

  const pgStatRow = await controlEngine.executeRaw<{ blks_hit: string; blks_read: string; max_conn: string }>(
    "SELECT blks_hit::text, blks_read::text, current_setting('max_connections') AS max_conn FROM pg_stat_database WHERE datname = current_database()",
  );
  const blksHit = Number(pgStatRow[0]?.blks_hit ?? 0);
  const blksRead = Number(pgStatRow[0]?.blks_read ?? 0);
  const cacheHitRatio = blksHit + blksRead > 0 ? Math.round((blksHit / (blksHit + blksRead)) * 10000) / 10000 : 1;

  const observedSummary = summarizeObservedOutcomes(observedRecords);
  const phase3Rates = phase3PgCancellations
    ? computeDualDenominatorRates(phase3PgCancellations, observedSummary.total)
    : null;
  const combinedComparable = observedSummary.total + RANKED_CHUNKS_PROBES;
  const combinedRates = totalPgCancellations
    ? computeDualDenominatorRates(totalPgCancellations, combinedComparable)
    : null;

  const cpuValues = resourceSamples.map(s => s.cpu_pct);
  const memValues = resourceSamples.map(s => s.mem_mib);

  const report = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    config: {
      seed: SEED,
      pages: seededPages,
      private_pages: seededPrivate,
      chunks: seededChunks,
      dims: DIMS,
      sources: SOURCES_COUNT,
      private_ratio: PRIVATE_RATIO,
      queries: QUERIES,
      search_concurrency: SEARCH_CONCURRENCY,
      tx_pool_max: TX_POOL_MAX,
      direct_pool_max: DIRECT_POOL_MAX,
      job_workers: JOB_WORKERS,
      recall_eval_queries: RECALL_EVAL_QUERIES,
      ranked_chunks_probes: RANKED_CHUNKS_PROBES,
      query_mix: QUERY_MIX,
      pg_image: MANAGE_DOCKER ? PG_IMAGE : 'external',
      pg_cpus: PG_CPUS,
      pg_memory: PG_MEMORY,
      pg_shared_buffers: PG_SHARED_BUFFERS,
      pg_work_mem: PG_WORK_MEM,
      keyword_timeout_override_ms: KEYWORD_TIMEOUT_OVERRIDE || null,
    },
    environment: {
      postgres_version: pgVersionRow[0]?.v ?? 'unknown',
      pgvector_version: pgvecRow[0]?.v ?? 'unknown',
      pg_cache_hit_ratio: cacheHitRatio,
      workload_duration_ms: workloadDurationMs,
    },
    acl_isolation: {
      private_leaks: privateLeaks,
      cross_source_leaks: crossSourceLeaks,
      passed: privateLeaks === 0 && crossSourceLeaks === 0,
    },
    recall_quality: recallSummary,
    phase3_workload: {
      dispatch_errors_sample: observedErrors,
      observed_outcomes: observedSummary,
      db_telemetry_outcomes: dbSearchStats.outcomes,
      telemetry_db_parity: observedSummary.total === dbSearchStats.outcomes.total_requests &&
        observedSummary.speculative_index_walk_timeouts === dbSearchStats.outcomes.speculative_index_walk_timeouts,
      server_logs_collected: phase3PgCancellations !== null,
      pg_server_cancellations: phase3PgCancellations,
      dual_denominator_rates_per_1k: phase3Rates,
    },
    phase4_ranked_chunks_probe: {
      probes: RANKED_CHUNKS_PROBES,
      timeouts_57014: rkTimeouts,
      bounded_rows_incomplete: rkIncomplete,
      other_errors: rkErrors,
      latency: summarizeLatencies(rkLatencies),
      server_logs_collected: phase4PgCancellations !== null,
      pg_server_cancellations: phase4PgCancellations,
    },
    combined_cancellations: {
      server_logs_collected: totalPgCancellations !== null,
      pg_server_cancellations: totalPgCancellations,
      dual_denominator_rates_per_1k: combinedRates,
    },
    concurrent_indexing: {
      workers: JOB_WORKERS,
      writes_completed: writesCompleted,
      write_errors: writeErrors,
      write_latency: summarizeLatencies(writeLatencies),
    },
    resources: {
      samples: resourceSamples.length,
      cpu_pct_mean: cpuValues.length ? Math.round((cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length) * 10) / 10 : null,
      cpu_pct_max: cpuValues.length ? Math.max(...cpuValues) : null,
      mem_mib_mean: memValues.length ? Math.round((memValues.reduce((a, b) => a + b, 0) / memValues.length) * 10) / 10 : null,
      mem_mib_max: memValues.length ? Math.max(...memValues) : null,
    },
  };

  if (OUT_PATH) {
    mkdirSync(dirname(OUT_PATH), { recursive: true });
    writeFileSync(OUT_PATH, JSON.stringify(report, null, 2) + String.fromCharCode(10));
    log('wrote baseline artifact to ' + OUT_PATH);
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await cleanupResources();
}
