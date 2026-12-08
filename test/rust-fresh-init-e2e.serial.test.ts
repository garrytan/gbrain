/**
 * A brain made by a plain `gbrain init` on PGLite, PostgreSQL and the Rust engine answers the same everyday commands
 * the same way, first through the CLI and then through an MCP stdio serve.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the fresh-install path a new user takes. Each arm runs `gbrain init` with a 384-wide model and its
 *    first-run step on (no config file is edited by hand), imports a small corpus (pages, markdown and wiki links, a
 *    relationship with start and end dates), embeds it, and then runs keyword search, vector and hybrid query, get,
 *    links (current, all and as of two dates), backlinks, remember and recall. The same reads and writes then run as
 *    MCP tool calls through `gbrain serve`. Every output must equal PGLite's byte for byte after the shared
 *    normalizer (test/helpers/cli-golden-normalize.ts plus the store path, the engine name and per-run ids); the
 *    PostgreSQL arm's search and query results are compared without the `stale` field (see POSTGRES_UNCOMPARED_FIELD).
 *    A second case, over the CLI only, adds a second source to such a brain: `gbrain sources add` on a git folder,
 *    unscoped get, search and query while that source is still empty, `gbrain sync --source` on it, the same reads
 *    once both sources hold a slug (a twin copy, which unscoped reads take from the fresher synced source, and an
 *    unrelated page, which stays on the default source), and a second named sync after a new commit.
 * 2. Fails when: any step on PostgreSQL or Rust exits differently from PGLite, or prints different bytes. The test
 *    collects every difference in step order before it fails, so one run lists every step that differs.
 * 3. Existing coverage: test/rust-cli-parity.serial.test.ts runs a hand-made brain with `import --no-embed`;
 *    test/rust-init-db-only.serial.test.ts and test/rust-init-embedding-width.serial.test.ts stop at init and search.
 *    No test runs the whole first-day path on a brain that init made, over both the CLI and MCP.
 *    test/rust-cli-source-target.test.ts runs sources add and a first named sync on Rust alone, and
 *    test/engine-parity/page-twin.test.ts compares the twin reads through engine calls, not the CLI.
 * 4. Seams: none. Real CLI, one child process per command, fresh homes. A local OpenAI-compatible server stands in for
 *    Ollama and returns fixed 384-wide vectors (a hashed bag of words), so no paid provider is called. The Rust arm
 *    needs the addon `bun run rust:build` writes and skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an
 *    error); the PostgreSQL arm runs with DATABASE_URL, in a scratch database it drops. With
 *    GBRAIN_TEST_RUST_ADDON_REQUIRED=1 (set in CI) a missing DATABASE_URL is an error too, so neither arm can skip.
 * 5. Timing: `remember` commits the fact and queues the page's re-embedding, which the serve's persistence consumer
 *    commits in the background. On Rust and Postgres, a recall sent right after remember may miss the new embedding
 *    until the background write commits; PGLite waits. The test does not rely on any engine's timing: after each MCP
 *    remember it polls get_write_request until the write and its embedding effect commit, so every arm reads the same
 *    state. The serve's onboarding coaching notices come from a timed background
 *    read, so the children run with GBRAIN_NO_ONBOARD_NUDGE=1.
 *
 * Debugging: set GBRAIN_TEST_E2E_DUMP=<dir> to write <arm>.json there with every step's normalized output.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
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
if (!DATABASE_URL && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error('GBRAIN_TEST_RUST_ADDON_REQUIRED=1 and DATABASE_URL is not set; the PostgreSQL arm needs it');

/**
 * The output field the PostgreSQL arm is compared without: `stale` (a timeline entry newer than the page's last write):
 * PGLite computes it, and the Rust engine copies PGLite's rule, but PostgreSQL always returns false
 * (src/core/search/vector-statement.ts, the `dialect === 'pglite'` branch of page_results; keyword-statement.ts's
 * `false AS stale`; postgres-engine.ts's two keyword statements). Only the PostgreSQL arm drops it; Rust is still
 * compared on `stale` against PGLite.
 */
const POSTGRES_UNCOMPARED_FIELD = 'stale';

const MODEL = 'ollama:all-minilm';
const DIMS = 384;
type Arm = 'pglite' | 'postgres' | 'rust';

/** A fixed vector for a text: each word hashed into one of the 384 slots, then scaled to length 1. */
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

const scratch = mkdtempSync(join(tmpdir(), 'gbrain-fresh-init-e2e-'));
const corpus = join(scratch, 'corpus');
const drops: Array<() => Promise<void>> = [];
let embedder: ReturnType<typeof Bun.serve>;
let embedderUrl = '';

const PAGES: Record<string, string> = {
  'companies/acme-example.md': '---\ntype: company\ntitle: Acme Example\n---\nAcme Example builds rockets in a desert workshop.\n',
  'companies/widget-co.md': '---\ntype: company\ntitle: Widget Co\n---\nWidget Co makes small gears for clocks.\n',
  'people/alice-example.md': [
    '---', 'type: person', 'title: Alice Example', 'company:',
    '  - name: Acme Example', '    since: 2021-04', '    until: 2024-02-15',
    '  - name: Widget Co', '    since: 2024-03', '---',
    'Alice Example works at [Widget Co](../companies/widget-co.md). She used to build rockets at [Acme Example](../companies/acme-example.md).',
    '', '## Timeline', '', '- **2024-02-15** | me — Ended works_at [[companies/acme-example]]',
    '- **2024-03-01** | me — Started works_at [[companies/widget-co]]', '',
  ].join('\n'),
  'notes/orchard.md': '---\ntype: note\ntitle: Orchard pruning\n---\nPrune apple trees in late winter. Cut crossing branches and open the canopy to light.\n',
  'notes/sourdough.md': '---\ntype: note\ntitle: Sourdough starter\n---\nFeed the sourdough starter with flour and water every day. Keep the jar warm so the yeast stays active.\n',
  'notes/bicycle.md': '---\ntype: note\ntitle: Bicycle chain care\n---\nClean the bicycle chain with a rag, then oil each link. A dry chain wears the gears fast. Tip from [[people/alice-example]].\n',
  'notes/tides.md': '---\ntype: note\ntitle: Reading tide tables\n---\nHigh tide and low tide come twice a day. Check the tide table before you walk the beach.\n',
};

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
  for (const [path, body] of Object.entries(PAGES)) {
    mkdirSync(join(corpus, path, '..'), { recursive: true });
    writeFileSync(join(corpus, path), body);
  }
});

afterAll(async () => {
  embedder?.stop(true);
  try {
    // Every drop runs, even after one fails; the temp tree goes either way.
    const failed = (await Promise.allSettled(drops.map(drop => drop()))).filter(r => r.status === 'rejected');
    if (failed.length) throw (failed[0] as PromiseRejectedResult).reason;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// The child sees only these variables from this process: no provider key, database URL or gbrain setting can reach it.
const PASSED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ'];

function childEnv(home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), OLLAMA_BASE_URL: embedderUrl, GBRAIN_NO_ONBOARD_NUDGE: '1' };
  for (const key of PASSED_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  if (HAVE_ADDON) env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
  return env;
}

interface Run { code: number; stdout: string; stderr: string }

/** The real CLI in `home` (spawned without blocking, so the embedder in this process can answer it). */
async function gbrain(home: string, args: string[], timeoutMs = 60_000): Promise<Run> {
  // A hung child is killed before the test's own timeout, so no child outlives the file.
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env: childEnv(home), stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs, killSignal: 'SIGKILL' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

async function scratchPostgres(): Promise<string> {
  assertSafeE2eDatabaseUrl(DATABASE_URL!);
  const database = `gbrain_test_fresh_init_e2e_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 10 });
  try {
    await admin.unsafe(`CREATE DATABASE ${database}`);
    // Registered as soon as the database exists, so a failed close below still leaves teardown a drop to run.
    drops.push(async () => {
      const dropper = postgres(DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 10 });
      try { await dropper.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await dropper.end(); }
    });
  } finally {
    await admin.end();
  }
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${database}`;
  return url.toString();
}

/** The init argv for an arm: a database-only brain (the only kind --rust makes), with the 384-wide model. */
async function initArgs(arm: Arm): Promise<{ args: string[]; target?: string }> {
  const model = ['--embedding-model', MODEL];
  if (arm === 'pglite') return { args: ['init', '--pglite', '--db-only', ...model, '--json'] };
  if (arm === 'rust') return { args: ['init', '--rust', ...model, '--json'] };
  const url = await scratchPostgres();
  return { args: ['init', '--url', url, '--db-only', '--non-interactive', ...model, '--json'], target: url };
}

/**
 * Output with what no two brains share replaced: the shared CLI scrubbers, the store, the engine name, timings and
 * per-run ids. Scores keep six decimal places: the engines compute the same cosine in float32 or float64, so digits
 * past the sixth differ between PGLite and PostgreSQL as well. The store path leaves the init receipt, which names it
 * on the file engines only.
 */
function normalised(text: string, home: string, target: string): string {
  return withoutTimedNotices(scrubCliText(text.split(target).join('<store>'), home, { durations: true }))
    .replace(/"engine":\s*"(pglite|postgres|rust)"/g, '"engine":"<engine>"')
    .replace(/"path":"<store>",/g, '')
    .replace(/"(elapsed_ms|duration_ms|took_ms|latency_ms|duration_s)":\s*\d+(\.\d+)?/g, '"$1":"<time>"')
    .replace(/-?\d+\.\d{7,}/g, n => Number(n).toFixed(6));
}

/**
 * An MCP reply without the first-run notice block. The serve attaches it to the first call after its background
 * onboarding read finishes, so which call carries it depends on timing, not on the engine. Every other notice stays.
 */
function withoutTimedNotices(text: string): string {
  return text.replace(/\n\[gbrain notice first_run_decisions [^\]]*\][\s\S]*?(?=\n\[gbrain notice |$)/g, '');
}

// Queries: no page holds all the vector query's words, so every row matched by meaning; the hybrid words match one page.
const KEYWORD_QUERY = 'tide table';
const VECTOR_QUERY = 'oil my bike chain';
const HYBRID_QUERY = 'sourdough starter flour';
const PERSON = 'people/alice-example';
const COMPANY = 'companies/acme-example';

/** The CLI steps, in order. Each is one child process; outputs are compared after normalising. */
const CLI_STEPS: Array<{ name: string; args: string[]; timeoutMs?: number }> = [
  { name: 'import', args: ['import', '<corpus>', '--json'], timeoutMs: 120_000 },
  { name: 'embed --stale', args: ['embed', '--stale'], timeoutMs: 120_000 },
  { name: 'search keyword', args: ['search', KEYWORD_QUERY, '--match', 'keyword', '--json'] },
  { name: 'search hybrid', args: ['search', HYBRID_QUERY, '--match', 'hybrid', '--json'] },
  { name: 'query vector', args: ['query', VECTOR_QUERY, '--no-expand', '--json'] },
  { name: 'query hybrid', args: ['query', HYBRID_QUERY, '--no-expand', '--json'] },
  { name: 'get', args: ['get', 'notes/bicycle'] },
  { name: 'links live', args: ['links', PERSON, '--json'] },
  { name: 'links all', args: ['links', PERSON, '--status', 'all', '--json'] },
  { name: 'links as of 2022-06-01', args: ['links', PERSON, '--as-of', '2022-06-01', '--json'] },
  { name: 'links as of 2025-01-01', args: ['links', PERSON, '--as-of', '2025-01-01', '--json'] },
  { name: 'backlinks', args: ['backlinks', COMPANY, '--status', 'all', '--json'] },
  { name: 'remember', args: ['remember', 'Alice Example prefers green tea', '--entity', PERSON, '--content-origin', 'user_said', '--provenance', 'fresh-init e2e, CLI', '--json'] },
  { name: 'recall entity', args: ['recall', '--entity', PERSON, '--json'] },
  { name: 'recall topic', args: ['recall', 'green tea', '--json'] },
];

/** The MCP steps, in order, over one stdio serve. */
const MCP_STEPS: Array<{ name: string; tool: string; args: Record<string, unknown> }> = [
  { name: 'search keyword', tool: 'search', args: { query: KEYWORD_QUERY, match: 'keyword' } },
  { name: 'search hybrid', tool: 'search', args: { query: HYBRID_QUERY, match: 'hybrid' } },
  { name: 'query vector', tool: 'query', args: { query: VECTOR_QUERY, expand: false } },
  { name: 'query hybrid', tool: 'query', args: { query: HYBRID_QUERY, expand: false } },
  { name: 'get_page', tool: 'get_page', args: { slug: 'notes/bicycle' } },
  { name: 'get_links all', tool: 'get_links', args: { slug: PERSON, status: 'all' } },
  { name: 'get_links as of 2022-06-01', tool: 'get_links', args: { slug: PERSON, as_of: '2022-06-01' } },
  { name: 'get_backlinks', tool: 'get_backlinks', args: { slug: COMPANY, status: 'all' } },
  { name: 'remember', tool: 'remember', args: { fact: 'Alice Example rides a blue bicycle', entity: PERSON, provenance: 'fresh-init e2e, MCP' } },
  { name: 'recall entity', tool: 'recall', args: { entity: PERSON } },
  { name: 'recall topic', tool: 'recall', args: { query: 'blue bicycle' } },
];

interface StepResult { code: number; out: string; err: string }
type ArmResult = { steps: Map<string, StepResult> };

/**
 * Waits until the write and its page re-embedding have committed: the receipt is `committed`, it lists an `embedding`
 * effect, and every effect is `committed`. Bounded by one 10 s wall-clock deadline (each call gets what is left); on
 * timeout it fails with the last receipt it read.
 */
async function settled(client: Client, requestId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  let last = '<no receipt read>';
  const fail = (why: string) => new Error(`write ${requestId} and its embedding did not commit within 10 s (${why}); last receipt: ${last.slice(0, 600)}`);
  for (let left = deadline - Date.now(); left > 0; left = deadline - Date.now()) {
    let res: { isError?: boolean; content?: Array<{ text?: string }> };
    try {
      res = await client.callTool({ name: 'get_write_request', arguments: { request_id: requestId } }, undefined, { timeout: left }) as typeof res;
    } catch (e) {
      throw fail(`get_write_request threw: ${(e as Error).message}`);
    }
    last = (res.content ?? []).map(c => c.text ?? '').join('\n');
    if (res.isError) throw fail('get_write_request refused');
    if (Date.now() > deadline) break;
    const receipt = JSON.parse(last.split('\n')[0]) as { state?: string; effects?: Array<{ kind: string; state: string }> };
    const effects = receipt.effects ?? [];
    if (receipt.state === 'committed' && effects.some(e => e.kind === 'embedding') && effects.every(e => e.state === 'committed')) return;
    await Bun.sleep(Math.min(100, Math.max(0, deadline - Date.now())));
  }
  throw fail('deadline passed');
}

async function mcpSteps(home: string, target: string, record: (name: string, r: StepResult) => void): Promise<void> {
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', CLI, 'serve'], cwd: home, env: childEnv(home), stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const client = new Client({ name: 'gbrain-fresh-init-e2e', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    for (const step of MCP_STEPS) {
      try {
        const res = await client.callTool({ name: step.tool, arguments: step.args }, undefined, { timeout: 60_000 }) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
        const text = (res.content ?? []).map(c => c.text ?? '').join('\n');
        record(`mcp ${step.name}`, { code: res.isError ? 1 : 0, out: normalised(text, home, target), err: res.isError ? text.slice(0, 600) : '' });
        if (step.tool === 'remember' && !res.isError) await settled(client, (JSON.parse(text.split('\n')[0]) as { request_id: string }).request_id);
      } catch (e) {
        record(`mcp ${step.name}`, { code: -1, out: '', err: `${(e as Error).message} | serve stderr: ${stderr.slice(-600)}` });
      }
    }
  } catch (e) {
    record('mcp connect', { code: -1, out: '', err: `${(e as Error).message} | serve stderr: ${stderr.slice(-600)}` });
  } finally {
    await client.close().catch(() => {});
  }
}

async function runArm(arm: Arm): Promise<ArmResult> {
  const home = mkdtempSync(join(scratch, `${arm}-`));
  mkdirSync(join(home, 'tmp'));
  const steps = new Map<string, StepResult>();
  const { args, target: url } = await initArgs(arm);
  const target = url ?? join(home, '.gbrain', arm === 'rust' ? 'brain.rust' : 'brain.pglite');
  const record = (name: string, r: StepResult) => steps.set(name, r);
  const init = await gbrain(home, args, 120_000);
  record('init', { code: init.code, out: normalised(init.stdout, home, target), err: init.stderr.slice(-800) });
  if (init.code !== 0) return { steps };
  for (const step of CLI_STEPS) {
    const r = await gbrain(home, step.args.map(a => (a === '<corpus>' ? corpus : a)), step.timeoutMs);
    record(step.name, { code: r.code, out: normalised(r.stdout, home, target), err: r.code === 0 ? '' : r.stderr.slice(-800) });
  }
  await mcpSteps(home, target, record);
  if (process.env.GBRAIN_TEST_E2E_DUMP) mkdirSync(process.env.GBRAIN_TEST_E2E_DUMP, { recursive: true });
  if (process.env.GBRAIN_TEST_E2E_DUMP) writeFileSync(join(process.env.GBRAIN_TEST_E2E_DUMP, `${arm}.json`), JSON.stringify(Object.fromEntries(steps), null, 1));
  return { steps };
}

/** Search and query steps (CLI and MCP): the only outputs whose result rows carry `stale`. */
const isSearchStep = (name: string) => /^(mcp )?(search|query) /.test(name);

/** `text` with each boolean value of the JSON key `field` replaced and every other byte kept, so it is not compared. */
function withoutField(text: string, field: string): string {
  return text.replace(new RegExp(`("${field}":\\s*)(true|false)\\b`, 'g'), '$1"<not compared>"');
}

/** The search and query score fields, the only JSON numbers closeJson compares within a tolerance. */
const SCORE_FIELDS: ReadonlySet<string> = new Set(['score', 'base_score', 'fused_score', 'cosine', 'backlink_boost', 'recency_boost']);

/**
 * Whether two outputs are the same JSON document with every number under a SCORE_FIELDS key within `tolerance` of
 * the reference. Every other number (counts, ids, ranks), keys, key order, array order and length, strings, booleans
 * and nulls must match exactly; text that is not JSON never matches here.
 */
function closeJson(a: string, b: string, tolerance: number): boolean {
  let x: unknown, y: unknown;
  try { x = JSON.parse(a); y = JSON.parse(b); } catch { return false; }
  const close = (p: unknown, q: unknown, key: string | null): boolean => {
    if (typeof p === 'number' && typeof q === 'number') return key !== null && SCORE_FIELDS.has(key) ? Math.abs(p - q) <= tolerance : p === q;
    if (Array.isArray(p) && Array.isArray(q)) return p.length === q.length && p.every((v, i) => close(v, q[i], null));
    if (p && q && typeof p === 'object' && typeof q === 'object' && !Array.isArray(p) && !Array.isArray(q)) {
      const kp = Object.keys(p), kq = Object.keys(q);
      return kp.length === kq.length && kp.every((k, i) => k === kq[i] && close((p as Record<string, unknown>)[k], (q as Record<string, unknown>)[k], k));
    }
    return p === q;
  };
  return close(x, y, null);
}

/**
 * Each step where `arm` differs from the reference, in step order: exit code, then the first differing line. The
 * PostgreSQL arm's search and query steps are compared without POSTGRES_UNCOMPARED_FIELD. With `numberTolerance`, a
 * JSON output that differs only in score fields within that tolerance (closeJson) counts as equal.
 */
function differences(reference: ArmResult, other: ArmResult, arm: Arm, numberTolerance?: number): string[] {
  const out: string[] = [];
  for (const [name, ref] of reference.steps) {
    const view = (text: string) => (arm === 'postgres' && isSearchStep(name) ? withoutField(text, POSTGRES_UNCOMPARED_FIELD) : text);
    const got = other.steps.get(name);
    if (!got) { out.push(`${name}: did not run (an earlier step stopped the arm)`); continue; }
    if (got.code !== ref.code) { out.push(`${name}: exit ${got.code}, PGLite exit ${ref.code}: ${got.err.replace(/\s+/g, ' ').slice(0, 500)}`); continue; }
    if (view(got.out) !== view(ref.out) && !(numberTolerance !== undefined && closeJson(view(ref.out), view(got.out), numberTolerance))) {
      const a = view(ref.out).split('\n');
      const b = view(got.out).split('\n');
      const i = a.findIndex((line, n) => line !== b[n]);
      const at = i < 0 ? a.length : i;
      out.push(`${name}: output differs at line ${at + 1}: PGLite ${JSON.stringify((a[at] ?? '<end>').slice(0, 300))} vs ${JSON.stringify((b[at] ?? '<end>').slice(0, 300))}`);
    }
  }
  return out;
}

const ARMS: Array<{ arm: Arm; skip: boolean }> = [
  { arm: 'pglite', skip: false },
  { arm: 'postgres', skip: !DATABASE_URL },
  { arm: 'rust', skip: !HAVE_ADDON },
];

describe('a brain from a plain gbrain init answers the first-day commands the same on every engine', () => {
  const results: Partial<Record<Arm, ArmResult>> = {};

  for (const { arm, skip } of ARMS) {
    test.skipIf(skip)(`${arm}: init, import, search, query, get, links, remember and recall over the CLI and MCP`, async () => {
      results[arm] = await runArm(arm);
      if (arm === 'pglite') {
        // The reference itself must succeed at every step, and its searches must find what the corpus says.
        const failed = [...results.pglite!.steps].filter(([, r]) => r.code !== 0).map(([name, r]) => `${name}: exit ${r.code}: ${r.err.slice(0, 400)}`);
        expect(failed).toEqual([]);
        expect(results.pglite!.steps.size).toBe(1 + CLI_STEPS.length + MCP_STEPS.length);
        const vector = JSON.parse(results.pglite!.steps.get('query vector')!.out) as Array<{ slug: string }>;
        expect(vector[0]?.slug).toBe('notes/bicycle');
        return;
      }
      expect(results.pglite).toBeDefined();
      expect(differences(results.pglite!, results[arm]!, arm)).toEqual([]);
    }, 600_000);
  }
});

/**
 * The second source, a git folder: an edited copy of the corpus's notes/bicycle (a twin: most words shared, so an
 * unscoped read picks the fresher synced copy), an unrelated page that only shares the slug notes/tides (it stays on
 * the default source), and a page of its own.
 */
const SECOND_SOURCE = 'field-notes';
const SECOND_PAGES: Record<string, string> = {
  'notes/bicycle.md': '---\ntype: note\ntitle: Bicycle chain care\n---\nClean the bicycle chain with a rag, then oil each link. A dry chain wears the gears fast. Wipe off extra oil so dust does not stick. Tip from [[people/alice-example]].\n',
  'notes/tides.md': '---\ntype: note\ntitle: Spring tides\n---\nSpring tides follow the full moon and the new moon. The tide range is widest then.\n',
  'notes/kayak.md': '---\ntype: note\ntitle: Kayak launch\n---\nLaunch the kayak at slack water, when the current is calm. Paddle close to the shore.\n',
};
const KAYAK_EDIT = '---\ntype: note\ntitle: Kayak launch\n---\nLaunch the kayak at slack water, when the current is calm. Paddle close to the shore. Wear a spray skirt in wind.\n';

/**
 * Git in the fixture folder with only PATH from this process and no system or global config, so no GIT_DIR,
 * template, hook or default-branch setting of the host can reach it. A fixed author and date give every arm the same
 * commit ids.
 */
function git(dir: string, args: string[], date = '2026-01-02T03:04:05Z'): void {
  const env = { PATH: process.env.PATH ?? '', HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  const r = spawnSync('git', ['-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${dir}: ${r.stderr}`);
}

function commitAll(dir: string, date: string): void {
  git(dir, ['add', '-A'], date);
  git(dir, ['commit', '-q', '-m', `notes at ${date}`], date);
}

function secondSourceFolder(home: string): string {
  const dir = join(home, SECOND_SOURCE);
  for (const [path, body] of Object.entries(SECOND_PAGES)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  git(dir, ['init', '-q', '--template=', '-b', 'main']);
  commitAll(dir, '2026-01-02T03:04:05Z');
  return dir;
}

// A query both bicycle copies match by keyword and by meaning, so both are in the pool and the twin collapse decides.
const TWIN_QUERY = 'bicycle chain oil';

/** The second case's CLI steps after init, import and embed. `<second>` is the second source's folder. */
const MULTI_SOURCE_STEPS: Array<{ name: string; args: string[]; timeoutMs?: number; before?: (dir: string) => void }> = [
  { name: 'sources add', args: ['sources', 'add', SECOND_SOURCE, '--path', '<second>', '--json'] },
  { name: 'sources list (second source empty)', args: ['sources', 'list', '--json'] },
  { name: 'get (second source empty)', args: ['get', 'notes/bicycle'] },
  { name: 'search keyword (second source empty)', args: ['search', 'chain', '--match', 'keyword', '--json'] },
  { name: 'query hybrid (second source empty)', args: ['query', KEYWORD_QUERY, '--no-expand', '--json'] },
  { name: 'sync second source', args: ['sync', '--source', SECOND_SOURCE, '--no-pull', '--no-embed', '--workers', '1'], timeoutMs: 120_000 },
  { name: 'embed --stale (two sources)', args: ['embed', '--stale'], timeoutMs: 120_000 },
  { name: 'sources list (two sources)', args: ['sources', 'list', '--json'] },
  { name: 'get twin (fresher synced copy)', args: ['get', 'notes/bicycle'] },
  { name: 'get twin pinned to default', args: ['get', 'notes/bicycle', '--source', 'default'] },
  { name: 'get unrelated same slug', args: ['get', 'notes/tides'] },
  { name: 'get second-source page', args: ['get', 'notes/kayak'] },
  { name: 'search keyword (two sources)', args: ['search', 'chain', '--match', 'keyword', '--json'] },
  { name: 'search keyword unrelated same slug', args: ['search', 'tide', '--match', 'keyword', '--json'] },
  { name: 'search hybrid twin', args: ['search', TWIN_QUERY, '--match', 'hybrid', '--json'] },
  { name: 'query twin by meaning', args: ['query', 'wipe the oil off a bicycle chain', '--no-expand', '--json'] },
  { name: 'query hybrid twin', args: ['query', TWIN_QUERY, '--no-expand', '--json'] },
  { name: 'query hybrid second-source page', args: ['query', 'when to launch a kayak', '--no-expand', '--json'] },
  { name: 'sync second source after a new commit', args: ['sync', '--source', SECOND_SOURCE, '--no-pull', '--no-embed', '--workers', '1'], timeoutMs: 120_000,
    before: dir => { writeFileSync(join(dir, 'notes/kayak.md'), KAYAK_EDIT); commitAll(dir, '2026-01-03T03:04:05Z'); } },
  { name: 'get second-source page after the new commit', args: ['get', 'notes/kayak'] },
];

/**
 * The multi-source case compares score fields (SCORE_FIELDS) within 1e-5 rather than as six-decimal text. Its fused
 * hybrid scores (for example 0.8224745) land on a sixth-decimal rounding edge, so float32 and float64 print different
 * last digits.
 */
const MULTI_SOURCE_TOLERANCE = 1e-5;

/**
 * The named syncs run with `--workers 1`. A full sync otherwise imports serially on PGLite (one connection) and with 4
 * workers on PostgreSQL and Rust (src/commands/sync/full.ts, autoConcurrency): the progress lines then differ, and the
 * parallel import gives the new pages their serial ids in no fixed order, which reorders rows whose scores tie.
 */
async function runMultiSourceArm(arm: Arm): Promise<ArmResult> {
  const home = mkdtempSync(join(scratch, `${arm}-sources-`));
  mkdirSync(join(home, 'tmp'));
  const steps = new Map<string, StepResult>();
  const { args, target: url } = await initArgs(arm);
  const target = url ?? join(home, '.gbrain', arm === 'rust' ? 'brain.rust' : 'brain.pglite');
  const record = (name: string, r: StepResult) => steps.set(name, r);
  const setup: Array<{ name: string; args: string[] }> = [
    { name: 'init', args }, { name: 'import', args: ['import', corpus, '--json'] }, { name: 'embed --stale', args: ['embed', '--stale'] },
  ];
  for (const step of setup) {
    const r = await gbrain(home, step.args, 120_000);
    record(step.name, { code: r.code, out: normalised(r.stdout, home, target), err: r.code === 0 ? '' : r.stderr.slice(-800) });
    if (r.code !== 0) return { steps };
  }
  const dir = secondSourceFolder(home);
  for (const step of MULTI_SOURCE_STEPS) {
    step.before?.(dir);
    const r = await gbrain(home, step.args.map(a => (a === '<second>' ? dir : a)), step.timeoutMs);
    record(step.name, { code: r.code, out: normalised(r.stdout, home, target), err: r.code === 0 ? '' : r.stderr.slice(-800) });
  }
  if (process.env.GBRAIN_TEST_E2E_DUMP) mkdirSync(process.env.GBRAIN_TEST_E2E_DUMP, { recursive: true });
  if (process.env.GBRAIN_TEST_E2E_DUMP) writeFileSync(join(process.env.GBRAIN_TEST_E2E_DUMP, `${arm}-sources.json`), JSON.stringify(Object.fromEntries(steps), null, 1));
  return { steps };
}

describe('a fresh gbrain init brain with a second source answers unscoped reads and named syncs the same on every engine', () => {
  const results: Partial<Record<Arm, ArmResult>> = {};

  for (const { arm, skip } of ARMS) {
    test.skipIf(skip)(`${arm}: sources add, unscoped get, search and query, sync --source, then the same reads over two sources`, async () => {
      results[arm] = await runMultiSourceArm(arm);
      if (arm === 'pglite') {
        // The reference must succeed at every step, and its reads must show the second source's pages.
        const steps = results.pglite!.steps;
        const failed = [...steps].filter(([, r]) => r.code !== 0).map(([name, r]) => `${name}: exit ${r.code}: ${r.err.slice(0, 400)}`);
        expect(failed).toEqual([]);
        expect(steps.size).toBe(3 + MULTI_SOURCE_STEPS.length);
        type Row = { slug: string; source_id: string };
        const rows = (name: string) => JSON.parse(steps.get(name)!.out) as Row[];
        const pageCounts = (name: string) => Object.fromEntries((JSON.parse(steps.get(name)!.out) as { sources: Array<{ id: string; page_count: number }> }).sources.map(r => [r.id, r.page_count]));
        expect(pageCounts('sources list (second source empty)')).toEqual({ default: 7, [SECOND_SOURCE]: 0 });
        expect(pageCounts('sources list (two sources)')).toEqual({ default: 7, [SECOND_SOURCE]: 3 });
        expect(rows('search keyword (second source empty)').map(r => [r.slug, r.source_id])).toEqual([['notes/bicycle', 'default']]);
        expect(rows('query hybrid (second source empty)').every(r => r.source_id === 'default')).toBe(true);
        expect(rows('query hybrid (second source empty)')[0]?.slug).toBe('notes/tides');
        expect(rows('search keyword unrelated same slug').filter(r => r.slug === 'notes/tides').map(r => r.source_id).sort()).toEqual(['default', SECOND_SOURCE]);
        expect(steps.get('sync second source')!.out).toContain('First sync complete.');
        // The second named sync takes the incremental path: one modified file, nothing re-imported in full.
        expect(steps.get('sync second source after a new commit')!.out).toContain('+0 added, ~1 modified, -0 soft-deleted');
        expect(steps.get('sync second source after a new commit')!.out).not.toContain('Running full import');
        expect(steps.get('get second-source page')!.out).toContain('Launch the kayak at slack water');
        expect(steps.get('get (second source empty)')!.out).not.toContain('Wipe off extra oil');
        expect(steps.get('get twin (fresher synced copy)')!.out).toContain('Wipe off extra oil');
        expect(steps.get('get twin pinned to default')!.out).not.toContain('Wipe off extra oil');
        expect(steps.get('get unrelated same slug')!.out).toContain('Check the tide table');
        expect(steps.get('get second-source page after the new commit')!.out).toContain('Wear a spray skirt in wind');
        expect(closeJson('[{"score":0.456435,"slug":"x"}]', '[{"score":0.456436,"slug":"x"}]', MULTI_SOURCE_TOLERANCE)).toBe(true);
        expect(closeJson('[{"score":0.4564,"slug":"x"}]', '[{"score":0.4565,"slug":"x"}]', MULTI_SOURCE_TOLERANCE)).toBe(false);
        expect(closeJson('{"score":1,"cosine":2}', '{"cosine":2,"score":1}', MULTI_SOURCE_TOLERANCE)).toBe(false);
        expect(closeJson('{"page_count":7}', '{"page_count":8}', MULTI_SOURCE_TOLERANCE)).toBe(false);
        expect(closeJson('{"page_count":7}', '{"page_count":7.000001}', MULTI_SOURCE_TOLERANCE)).toBe(false);
        expect(closeJson('{"a":[0.5]}', '{"a":[0.500001]}', MULTI_SOURCE_TOLERANCE)).toBe(false);
        const twin = JSON.parse(steps.get('query hybrid twin')!.out) as Array<{ slug: string; source_id: string; collapsed?: Array<{ source_id: string; reason: string }> }>;
        expect(twin.filter(r => r.slug === 'notes/bicycle').map(r => [r.source_id, r.collapsed])).toEqual([[SECOND_SOURCE, [expect.objectContaining({ source_id: 'default', reason: 'twin' })]]]);
        return;
      }
      expect(results.pglite).toBeDefined();
      expect(differences(results.pglite!, results[arm]!, arm, MULTI_SOURCE_TOLERANCE)).toEqual([]);
    }, 600_000);
  }
});
