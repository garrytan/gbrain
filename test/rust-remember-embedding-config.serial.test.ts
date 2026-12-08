/**
 * On a brain made by `gbrain init` with an embedding model, remember saves the fact and recall finds it, the same on
 * PGLite, PostgreSQL and the Rust engine, over the CLI and over an MCP stdio serve.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: remember's publication re-reads the embedding config under a row lock before the fact commits
 *    (persistence/memory-prepare.ts). That read is the typed `getConfigValues(keys, { forShare: true })`, so the Rust
 *    engine, which has no raw SQL, serves it. Every remember and recall output must equal PGLite's byte for byte after
 *    the shared normalizer.
 * 2. Fails when: the re-check needs raw SQL again (the Rust remember then ends `engine_capability_missing` and recall
 *    is empty), or any engine prints a different remember or recall result.
 * 3. Existing coverage: test/rust-cli-parity.serial.test.ts runs remember on a brain with no embedding model, where the
 *    re-check never runs; test/config-values-for-share.test.ts pins the locking statement but runs no remember.
 * 4. Seams: none. Real CLI, one child process per command, fresh homes. A local OpenAI-compatible server stands in for
 *    Ollama and returns fixed 1024-wide vectors, so no paid provider is called. The width is the Rust store's default,
 *    so this test does not depend on init recording another width. The Rust arm needs the addon `bun run rust:build`
 *    writes and skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an error); the PostgreSQL arm runs
 *    with DATABASE_URL, in a scratch database it drops.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { scrubCliText } from './helpers/cli-golden-normalize.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const ADDON = TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '';
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 and the Rust addon ${ADDON} does not exist; run bun run rust:build`);
const DATABASE_URL = process.env.DATABASE_URL;

const DIMS = 1024;
const MODEL = ['--embedding-model', 'ollama:all-minilm', '--embedding-dimensions', String(DIMS)];
type Arm = 'pglite' | 'postgres' | 'rust';

/** A fixed vector for a text: each word hashed into one of the slots, then scaled to length 1. */
function fixedVector(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 2166136261;
    for (const c of word) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
    v[h % DIMS] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map(x => x / norm);
}

const scratch = mkdtempSync(join(tmpdir(), 'gbrain-remember-embedding-'));
const corpus = join(scratch, 'corpus');
const drops: Array<() => Promise<void>> = [];
let embedder: ReturnType<typeof Bun.serve>;
let embedderUrl = '';
const PERSON = 'people/alice-example';

beforeAll(() => {
  embedder = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith('/embeddings')) return Response.json({ object: 'list', data: [{ id: 'all-minilm', object: 'model' }] });
      const body = await req.json() as { input: string | string[] };
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return Response.json({ object: 'list', model: 'all-minilm', usage: { prompt_tokens: inputs.length, total_tokens: inputs.length },
        data: inputs.map((text, index) => ({ object: 'embedding', index, embedding: fixedVector(text) })) });
    },
  });
  embedderUrl = `http://127.0.0.1:${embedder.port}/v1`;
  mkdirSync(join(corpus, 'people'), { recursive: true });
  writeFileSync(join(corpus, `${PERSON}.md`), '---\ntype: person\ntitle: Alice Example\n---\nAlice Example repairs bicycles in a small workshop.\n');
});

afterAll(async () => {
  embedder?.stop(true);
  try {
    const failed = (await Promise.allSettled(drops.map(drop => drop()))).filter(r => r.status === 'rejected');
    if (failed.length) throw (failed[0] as PromiseRejectedResult).reason;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// The child sees only these variables from this process: no provider key, database URL or gbrain setting can reach it.
const PASSED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ'];

function childEnv(home: string): Record<string, string> {
  // The serve's onboarding coaching comes from counts it refreshes in the background, so which coaching notice a call
  // carries depends on timing; it is advice, not a result, and is turned off.
  const env: Record<string, string> = { HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), OLLAMA_BASE_URL: embedderUrl, GBRAIN_NO_ONBOARD_NUDGE: '1' };
  for (const key of PASSED_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  if (HAVE_ADDON) env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
  return env;
}

interface Run { code: number; stdout: string; stderr: string }

/** The real CLI in `home` (spawned without blocking, so the embedder in this process can answer it). */
async function gbrain(home: string, args: string[], timeoutMs = 60_000): Promise<Run> {
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env: childEnv(home), stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs, killSignal: 'SIGKILL' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

async function scratchPostgres(): Promise<string> {
  assertSafeE2eDatabaseUrl(DATABASE_URL!);
  const database = `gbrain_test_remember_embedding_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 10 });
  try { await admin.unsafe(`CREATE DATABASE ${database}`); } finally { await admin.end(); }
  drops.push(async () => {
    const dropper = postgres(DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 10 });
    try { await dropper.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await dropper.end(); }
  });
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${database}`;
  return url.toString();
}

async function initArgs(arm: Arm): Promise<{ args: string[]; target?: string }> {
  if (arm === 'pglite') return { args: ['init', '--pglite', '--db-only', ...MODEL, '--json'] };
  if (arm === 'rust') return { args: ['init', '--rust', ...MODEL, '--json'] };
  const url = await scratchPostgres();
  return { args: ['init', '--url', url, '--db-only', '--non-interactive', ...MODEL, '--json'], target: url };
}

/** Output with what no two brains share replaced: the shared CLI scrubbers, the store, the engine name and timings. */
function normalised(text: string, home: string, target: string): string {
  return scrubCliText(text.split(target).join('<store>'), home, { durations: true })
    .replace(/\n\[gbrain notice first_run_decisions [^\]]*\][\s\S]*?(?=\n\[gbrain notice |$)/g, '')
    .replace(/"engine":\s*"(pglite|postgres|rust)"/g, '"engine":"<engine>"')
    .replace(/"(elapsed_ms|duration_ms|took_ms|latency_ms|duration_s)":\s*\d+(\.\d+)?/g, '"$1":"<time>"');
}

/** The compared steps, in order. Setup (init, import) must succeed but its output is not compared. */
const CLI_STEPS: Array<{ name: string; args: string[] }> = [
  { name: 'remember', args: ['remember', 'Alice Example prefers green tea', '--entity', PERSON, '--content-origin', 'user_said', '--provenance', 'remember e2e, CLI', '--json'] },
  { name: 'recall entity', args: ['recall', '--entity', PERSON, '--json'] },
  { name: 'recall topic', args: ['recall', 'green tea', '--json'] },
];
const MCP_STEPS: Array<{ name: string; tool: string; args: Record<string, unknown> }> = [
  { name: 'remember', tool: 'remember', args: { fact: 'Alice Example rides a blue bicycle', entity: PERSON, provenance: 'remember e2e, MCP' } },
  { name: 'recall entity', tool: 'recall', args: { entity: PERSON } },
  { name: 'recall topic', tool: 'recall', args: { query: 'blue bicycle' } },
];

interface StepResult { code: number; out: string; err: string }

async function runArm(arm: Arm): Promise<Map<string, StepResult>> {
  const home = mkdtempSync(join(scratch, `${arm}-`));
  mkdirSync(join(home, 'tmp'));
  const steps = new Map<string, StepResult>();
  const { args, target: url } = await initArgs(arm);
  const target = url ?? join(home, '.gbrain', arm === 'rust' ? 'brain.rust' : 'brain.pglite');
  for (const [name, argv, timeoutMs] of [['init', args, 120_000], ['import', ['import', corpus, '--json'], 120_000]] as const) {
    const r = await gbrain(home, [...argv], timeoutMs);
    if (r.code !== 0) throw new Error(`${arm} ${name} exited ${r.code}: ${r.stderr.slice(-800)}`);
  }
  for (const step of CLI_STEPS) {
    const r = await gbrain(home, step.args);
    steps.set(step.name, { code: r.code, out: normalised(r.stdout, home, target), err: r.code === 0 ? '' : r.stderr.slice(-800) });
  }
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', CLI, 'serve'], cwd: home, env: childEnv(home), stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const client = new Client({ name: 'gbrain-remember-embedding', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    for (const step of MCP_STEPS) {
      const res = await client.callTool({ name: step.tool, arguments: step.args }, undefined, { timeout: 60_000 }) as { isError?: boolean; content?: Array<{ text?: string }> };
      const text = (res.content ?? []).map(c => c.text ?? '').join('\n');
      steps.set(`mcp ${step.name}`, { code: res.isError ? 1 : 0, out: normalised(text, home, target), err: res.isError ? text.slice(0, 600) : '' });
      if (step.tool === 'remember' && !res.isError) await settled(client, JSON.parse(jsonPart(text)).request_id);
    }
  } catch (e) {
    throw new Error(`${arm} MCP: ${(e as Error).message} | serve stderr: ${stderr.slice(-600)}`);
  } finally {
    await client.close().catch(() => {});
  }
  return steps;
}

/** The public effect states that end an effect; `dispatched` hands the facts to their own job. */
const TERMINAL_EFFECT = new Set(['committed', 'failed', 'skipped', 'dispatched', 'cancelled', 'superseded']);

/**
 * Waits until the write committed and every effect of it has finished. The page's chunk embeddings are an effect the
 * serve runs after the remember returns; a recall before it ends would compare how far each engine's background work got.
 */
async function settled(client: Client, requestId: string): Promise<void> {
  const until = Date.now() + 60_000;
  for (;;) {
    const res = await client.callTool({ name: 'get_write_request', arguments: { request_id: requestId } }, undefined, { timeout: 30_000 }) as { isError?: boolean; content?: Array<{ text?: string }> };
    const text = (res.content ?? []).map(c => c.text ?? '').join('\n');
    if (res.isError) throw new Error(`get_write_request ${requestId}: ${text.slice(0, 400)}`);
    const receipt = JSON.parse(jsonPart(text)) as { state?: string; effects?: Array<{ kind: string; state: string; reason?: string }> };
    if (receipt.state && receipt.state !== 'committed' && receipt.state !== 'pending' && receipt.state !== 'queued') {
      throw new Error(`write request ${requestId} ended ${receipt.state}: ${text.slice(0, 400)}`);
    }
    if (!Array.isArray(receipt.effects)) throw new Error(`write request ${requestId} receipt has no effects: ${text.slice(0, 400)}`);
    if (receipt.state === 'committed' && receipt.effects.every(e => TERMINAL_EFFECT.has(e.state))) return;
    if (Date.now() > until) throw new Error(`write request ${requestId} did not settle in 60s: ${receipt.state} ${JSON.stringify(receipt.effects)}`);
    await Bun.sleep(200);
  }
}

/** The JSON body of a tool result, without the `[gbrain notice]` blocks that may follow it. */
function jsonPart(text: string): string {
  const at = text.indexOf('\n[gbrain');
  return at >= 0 ? text.slice(0, at) : text;
}

/** Each step where `other` differs from PGLite, in step order: exit code, then the first differing line. */
function differences(reference: Map<string, StepResult>, other: Map<string, StepResult>): string[] {
  const out: string[] = [];
  for (const [name, ref] of reference) {
    const got = other.get(name)!;
    if (got.code !== ref.code) { out.push(`${name}: exit ${got.code}, PGLite exit ${ref.code}: ${got.err.replace(/\s+/g, ' ').slice(0, 500)}`); continue; }
    if (got.out !== ref.out) {
      const a = ref.out.split('\n');
      const b = got.out.split('\n');
      const at = Math.max(0, a.findIndex((line, n) => line !== b[n]));
      out.push(`${name}: output differs at line ${at + 1}: PGLite ${JSON.stringify((a[at] ?? '<end>').slice(0, 300))} vs ${JSON.stringify((b[at] ?? '<end>').slice(0, 300))}`);
    }
  }
  return out;
}

describe('remember and recall on a brain that init made with an embedding model', () => {
  const results: Partial<Record<Arm, Map<string, StepResult>>> = {};
  const ARMS: Array<{ arm: Arm; skip: boolean }> = [
    { arm: 'pglite', skip: false },
    { arm: 'postgres', skip: !DATABASE_URL },
    { arm: 'rust', skip: !HAVE_ADDON },
  ];
  for (const { arm, skip } of ARMS) {
    test.skipIf(skip)(`${arm}: remember then recall over the CLI and MCP`, async () => {
      results[arm] = await runArm(arm);
      const steps = results[arm]!;
      expect([...steps].filter(([, r]) => r.code !== 0).map(([name, r]) => `${name}: ${r.err.slice(0, 400)}`)).toEqual([]);
      // Each remember ran the embedding re-check: a fact whose embedding failed is saved with degraded_dedup instead.
      for (const name of ['remember', 'mcp remember']) {
        const saved = JSON.parse(jsonPart(steps.get(name)!.out)) as { status?: string; degraded_dedup?: boolean };
        expect({ name, status: saved.status, degraded: saved.degraded_dedup ?? false }).toEqual({ name, status: 'inserted', degraded: false });
      }
      expect(JSON.parse(steps.get('recall entity')!.out).facts.map((f: { fact: string }) => f.fact)).toEqual(['Alice Example prefers green tea']);
      expect(steps.get('mcp recall topic')!.out).toContain('Alice Example rides a blue bicycle');
      if (arm === 'pglite') return;
      expect(results.pglite).toBeDefined();
      expect(differences(results.pglite!, steps)).toEqual([]);
    }, 600_000);
  }
});
