/**
 * Measurement 3: Exact wall-clock speed (min/median/p95/max) & 10x consecutive flake rate
 * comparing new headless DTU E2E suites (PGLite + loopback Bun.serve HTTP twins, 0 Docker)
 * against equivalent existing Postgres E2E suites (pgvector/pgvector:pg16 via Docker).
 *
 * Writes live progress and incremental JSON after every run; enforces a 180s per-run
 * hard kill timeout so any hang is recorded honestly as a flake/timeout.
 *
 * Run: bun run scripts/dtu-spike/run-speed-flake-10x.ts
 */

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const RUNS = Number(process.env.DTU_BENCH_RUNS || '10');
const PER_RUN_TIMEOUT_MS = 180_000;
const PG_URL = 'postgres://postgres:postgres@127.0.0.1:5434/gbrain_test';
const OUT_DIR = join(homedir(), '.capy', 'work', 'dtu-artifacts');
const LOG_PATH = join(OUT_DIR, 'measurement3-live.log');
const JSON_PATH = join(OUT_DIR, 'measurement3-speed-flake-10x.json');

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(LOG_PATH, '', 'utf-8');
function log(msg: string) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  appendFileSync(LOG_PATH, line + '\n', 'utf-8');
}

interface ArmSpec {
  id: string;
  label: string;
  dbEngine: string;
  files: string[];
  needsPostgres: boolean;
}

const ARMS: ArmSpec[] = [
  {
    id: 'dtu_google_e2e',
    label: 'New Headless Twin E2E — Google Sync (Surface 1)',
    dbEngine: 'PGLite (in-process + CLI) + loopback Bun.serve Google HTTP twin (0 Docker)',
    files: ['test/dtu/google-twin-e2e.test.ts'],
    needsPostgres: false,
  },
  {
    id: 'dtu_serve_embed_e2e',
    label: 'New Headless Twin E2E — Serve HTTP + Embed Twin (Surface 2)',
    dbEngine: 'PGLite + real gbrain serve --http + loopback Bun.serve OpenAI twin (0 Docker)',
    files: ['test/dtu/serve-http-twin-e2e.test.ts'],
    needsPostgres: false,
  },
  {
    id: 'pg_google_e2e',
    label: 'Existing Postgres E2E — Google Sync (3 files, in-memory fetch mock)',
    dbEngine: 'Postgres 16 + pgvector (Docker postgres-1, DATABASE_URL)',
    files: [
      'test/e2e/google-gmail-backfill-floor-9681.test.ts',
      'test/e2e/google-gmail-backfill-crowded-second-10630.test.ts',
      'test/e2e/google-gmail-noop-trust-marker-10629.test.ts',
    ],
    needsPostgres: true,
  },
  {
    id: 'pg_serve_http_e2e',
    label: 'Existing Postgres E2E — Serve HTTP API Keys + Ingest Webhook (2 files)',
    dbEngine: 'Postgres 16 + pgvector (Docker postgres-1, DATABASE_URL)',
    files: [
      'test/e2e/serve-http-api-keys.test.ts',
      'test/e2e/serve-http-ingest-webhook.test.ts',
    ],
    needsPostgres: true,
  },
];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}

function median(sorted: number[]): number {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

async function measureColdPostgresBootMs(): Promise<number> {
  Bun.spawnSync({ cmd: ['docker', 'compose', '-f', 'docker-compose.ci.yml', 'down', '-v'], stdout: 'pipe', stderr: 'pipe' });
  const t0 = Date.now();
  const up = Bun.spawnSync({ cmd: ['docker', 'compose', '-f', 'docker-compose.ci.yml', 'up', '-d', 'postgres-1'], stdout: 'pipe', stderr: 'pipe' });
  if (up.exitCode !== 0) throw new Error('docker compose up failed: ' + up.stderr.toString());
  for (let i = 0; i < 60; i++) {
    const ready = Bun.spawnSync({
      cmd: ['pg_isready', '-h', '127.0.0.1', '-p', '5434', '-U', 'postgres', '-d', 'gbrain_test'],
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (ready.exitCode === 0) return Date.now() - t0;
    await Bun.sleep(250);
  }
  throw new Error('postgres-1 did not become ready in time');
}

async function runOnce(arm: ArmSpec): Promise<{ passed: boolean; timedOut: boolean; exitCode: number; durationMs: number; testsPassed: number; testsFailed: number; errSnippet?: string }> {
  const isoHome = mkdtempSync(join(tmpdir(), `gbrain-bench-${arm.id}-`));
  try {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    delete env.DATABASE_URL;
    delete env.GBRAIN_DATABASE_URL;
    delete env.GBRAIN_TEST_ALLOW_DATABASE_URL;
    if (arm.needsPostgres) {
      env.DATABASE_URL = PG_URL;
      env.GBRAIN_TEST_ALLOW_DATABASE_URL = '1';
      env.GBRAIN_TEST_KEEP_PROVIDER_KEYS = '1';
      env.HOME = isoHome;
      env.GBRAIN_HOME = isoHome;
    }
    const t0 = Date.now();
    const proc = Bun.spawn({
      cmd: ['bun', 'test', '--timeout=90000', ...arm.files],
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 3000);
    }, PER_RUN_TIMEOUT_MS);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    const durationMs = Date.now() - t0;
    const combined = stdout + '\n' + stderr;
    const p = combined.match(/^\s*(\d+) pass$/m);
    const f = combined.match(/^\s*(\d+) fail$/m);
    const testsPassed = p ? Number(p[1]) : 0;
    const testsFailed = f ? Number(f[1]) : 0;
    const failLine = exitCode !== 0
      ? (timedOut ? `HARD TIMEOUT (${PER_RUN_TIMEOUT_MS}ms)` : combined.split('\n').find((l) => /\(fail\)|error:/i.test(l))?.trim().slice(0, 160))
      : undefined;
    return { passed: exitCode === 0 && !timedOut, timedOut, exitCode, durationMs, testsPassed, testsFailed, ...(failLine ? { errSnippet: failLine } : {}) };
  } finally {
    rmSync(isoHome, { recursive: true, force: true });
  }
}

async function main() {
  const coldPostgresBootMs = await measureColdPostgresBootMs();
  log(`Cold Docker postgres-1 boot ready in ${coldPostgresBootMs}ms`);
  const results: Array<Record<string, unknown>> = [];
  const saveSnapshot = () => writeFileSync(JSON_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), coldPostgresBootMs, runsPerArm: RUNS, results }, null, 2) + '\n', 'utf-8');
  try {
    for (const arm of ARMS) {
      log(`=== Running ${arm.id} (${RUNS} consecutive runs) ===`);
      const runs: Array<Awaited<ReturnType<typeof runOnce>>> = [];
      const entry: Record<string, unknown> = {
        id: arm.id,
        label: arm.label,
        dbEngine: arm.dbEngine,
        files: arm.files,
        runsCount: RUNS,
        runs,
      };
      results.push(entry);
      for (let i = 1; i <= RUNS; i++) {
        const r = await runOnce(arm);
        runs.push(r);
        const times = runs.map((x) => x.durationMs).sort((a, b) => a - b);
        const passCount = runs.filter((x) => x.passed).length;
        entry.completedRuns = runs.length;
        entry.passCount = passCount;
        entry.flakeCount = runs.length - passCount;
        entry.passRatePct = Number(((passCount / runs.length) * 100).toFixed(1));
        entry.minMs = times[0] ?? 0;
        entry.medianMs = median(times);
        entry.p95Ms = percentile(times, 95);
        entry.maxMs = times[times.length - 1] ?? 0;
        entry.meanMs = Math.round(times.reduce((a, b) => a + b, 0) / Math.max(1, times.length));
        saveSnapshot();
        log(`  ${arm.id} run ${i}/${RUNS}: ${r.passed ? 'PASS' : 'FAIL'} ${r.durationMs}ms (${r.testsPassed} pass, ${r.testsFailed} fail)${r.errSnippet ? ' :: ' + r.errSnippet : ''}`);
      }
      log(`SUMMARY ${arm.id}: ${entry.passCount}/${RUNS} pass | min=${entry.minMs}ms median=${entry.medianMs}ms p95=${entry.p95Ms}ms max=${entry.maxMs}ms`);
    }
  } finally {
    Bun.spawnSync({ cmd: ['docker', 'compose', '-f', 'docker-compose.ci.yml', 'down', '-v'], stdout: 'pipe', stderr: 'pipe' });
    log('Tore down docker-compose.ci.yml postgres-1 container + volumes.');
  }
  saveSnapshot();
  log(`Done. Saved to ${JSON_PATH}`);
}

await main();
