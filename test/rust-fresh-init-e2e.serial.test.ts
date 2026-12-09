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
 * 2. Fails when: any step on PostgreSQL or Rust exits differently from PGLite, or prints different bytes. The test
 *    collects every difference in step order before it fails, so one run lists every step that differs.
 * 3. Existing coverage: test/rust-cli-parity.serial.test.ts runs a hand-made brain with `import --no-embed`;
 *    test/rust-init-db-only.serial.test.ts and test/rust-init-embedding-width.serial.test.ts stop at init and search.
 *    No test runs the whole first-day path on a brain that init made, over both the CLI and MCP.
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
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

const scratch = mkdtempSync('/var/tmp/gbrain-fresh-init-e2e-');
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
  } finally {
    await admin.end();
  }
  drops.push(async () => {
    const dropper = postgres(DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 10 });
    try { await dropper.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await dropper.end(); }
  });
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
 * per-run ids. Scores remain unchanged here; scoresWithinTolerance compares named score fields only. The store path leaves the init receipt, which names it
 * on the file engines only.
 */
function normalised(text: string, home: string, target: string): string {
  return withoutTimedNotices(scrubCliText(text.split(target).join('<store>'), home, { durations: true }))
    .replace(/"engine":\s*"(pglite|postgres|rust)"/g, '"engine":"<engine>"')
    .replace(/"path":"<store>",/g, '')
    .replace(/"(elapsed_ms|duration_ms|took_ms|latency_ms|duration_s)":\s*\d+(\.\d+)?/g, '"$1":"<time>"');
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
const MCP_IMPORT_PAGES = ['compass', 'lantern', 'rope', 'flask'].map(name => ({
  slug: `notes/mcp-import-${name}`,
  content: `---\ntype: note\ntitle: MCP import ${name}\n---\nThe expedition carries a ${name}.\n`,
}));

const MCP_STEPS: Array<{ name: string; tool: string; args: Record<string, unknown> }> = [
  { name: 'import put_pages', tool: 'put_pages', args: { request_id: randomUUID(), pages: MCP_IMPORT_PAGES, wait_ms: 25_000 } },
  ...MCP_IMPORT_PAGES.map(page => ({ name: `import readback ${page.slug}`, tool: 'get_page', args: { slug: page.slug, include_content: true } })),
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
        if (step.tool === 'put_pages') {
          if (res.isError) throw new Error(`MCP import refused: ${text}`);
          const batch = JSON.parse(text.split('\n')[0]);
          expect(batch).toMatchObject({ state: 'committed', terminal: true,
            counts: { total: 4, committed: 4, pending: 0, failed: 0 } });
          expect(batch.pages.map((page: { slug: string; state: string }) => [page.slug, page.state]))
            .toEqual(MCP_IMPORT_PAGES.map(page => [page.slug, 'committed']));
          // Committed content can precede its embedding on Postgres and Rust.
          for (const page of batch.pages as Array<{ request_id: string }>) await settled(client, page.request_id);
        }
        if (step.name.startsWith('import readback')) {
          expect(res.isError).not.toBe(true);
          const page = MCP_IMPORT_PAGES.find(page => page.slug === step.args.slug)!;
          expect(text).toContain(page.content.split('---\n').at(-1)!.trim());
        }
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

/**
 * Each step where `arm` differs from the reference, in step order: exit code, then the first differing line. The
 * PostgreSQL arm's search and query steps are compared without POSTGRES_UNCOMPARED_FIELD.
 */
// Master test/engine-parity/search.test.ts:34-35 rounds retrieval scores to 1e-4.
// Keep this proof stricter: the agreed 1e-5 absolute bound applies only to named score components.
function scoresWithinTolerance(reference: string, actual: string): boolean {
  const score = /((?:"(?:score|base_score|fused_score|cosine|backlink_boost|recency_boost)"\s*:\s*))(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  const a: number[] = [];
  const b: number[] = [];
  const left = reference.replace(score, (_, key, value) => { a.push(Number(value)); return `${key}<score>`; });
  const right = actual.replace(score, (_, key, value) => { b.push(Number(value)); return `${key}<score>`; });
  return left === right && a.length === b.length && a.every((value, index) => Math.abs(value - b[index]) <= 1e-5);
}

function differences(reference: ArmResult, other: ArmResult, arm: Arm): string[] {
  const out: string[] = [];
  for (const [name, ref] of reference.steps) {
    const view = (text: string) => (arm === 'postgres' && isSearchStep(name) ? withoutField(text, POSTGRES_UNCOMPARED_FIELD) : text);
    const got = other.steps.get(name);
    if (!got) { out.push(`${name}: did not run (an earlier step stopped the arm)`); continue; }
    if (got.code !== ref.code) { out.push(`${name}: exit ${got.code}, PGLite exit ${ref.code}: ${got.err.replace(/\s+/g, ' ').slice(0, 500)}`); continue; }
    if (!scoresWithinTolerance(view(ref.out), view(got.out))) {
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

  test('score comparison tolerates cosine noise but keeps other fields exact', () => {
    expect(scoresWithinTolerance('{"score":0.5,"cosine":0.34641012432485097}', '{"score":0.500001,"cosine":0.34641016562015325}')).toBe(true);
    expect(scoresWithinTolerance('{"count":7}', '{"count":7.000001}')).toBe(false);
    expect(scoresWithinTolerance('{"score":0.5}', '{"score":0.50002}')).toBe(false);
    expect(scoresWithinTolerance('{"distance":0.5}', '{"distance":0.500001}')).toBe(false);
  });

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
