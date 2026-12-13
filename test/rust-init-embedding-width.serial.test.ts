/**
 * `gbrain init --embedding-model <model>` on a fresh brain records that model's vector width on PGLite, Postgres and
 * the Rust engine, and the brain then searches the same on all three.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: a new brain gets the width of the model the user named at init. Case 1: a fresh init with a 384-wide
 *    model exits 0, and the brain records the model and 384 (config and vector column) on every engine. Case 2: a
 *    small corpus imported and embedded with fixed 384-wide vectors returns the same pages, in the same order and with
 *    the same cosines, for a query that matches only by meaning (the vector arm) and for one that also matches words
 *    (hybrid). Case 3: init against an existing 1024-wide brain with the 384-wide model still refuses with
 *    embedding_dim_mismatch and leaves the brain at 1024. Case 4: the Rust init receipt (--json stdout) equals PGLite's,
 *    byte for byte, once the engine, the store path and the ids no two brains share are replaced. stderr is not
 *    compared: its first line names the engine, and only the SQL engines print their schema bring-up.
 * 2. Fails when: the Rust store is created before init configures the gateway, so it records the 1024-wide default
 *    and init then refuses its own fresh brain ("The brain's vectors are 1024d; the requested model produces 384d"),
 *    or any engine answers a search, a refusal or the receipt differently.
 * 3. Existing coverage: test/rust-init-db-only.serial.test.ts runs a keyless init only, whose default width is 1024
 *    on every engine, so the wrong width never shows.
 * 4. Seams: none. Real CLI, one child process per command, fresh homes. A local OpenAI-compatible server stands in for
 *    Ollama and returns fixed 384-wide vectors (a hashed bag of words), so no paid provider is called. The Rust arm
 *    needs the addon `bun run rust:build` writes and skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an
 *    error); the Postgres arm runs with DATABASE_URL, in scratch databases it drops.
 * 5. Not carried yet: the Rust arm of cases 2 and 3, and case 4 (see the comments at each); case 1 runs on every
 *    engine.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const ADDON = (TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '');
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 and the Rust addon ${ADDON} does not exist; run bun run rust:build`);
const DATABASE_URL = process.env.DATABASE_URL;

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

const scratch = mkdtempSync(join(tmpdir(), 'gbrain-rust-init-width-'));
const corpus = join(scratch, 'corpus');
const drops: Array<() => Promise<void>> = [];
let embedder: ReturnType<typeof Bun.serve>;
let embedderUrl = '';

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
  mkdirSync(join(corpus, 'notes'), { recursive: true });
  const pages: Array<[string, string, string]> = [
    ['orchard', 'Orchard pruning', 'Prune apple trees in late winter. Cut crossing branches and open the canopy to light.'],
    ['sourdough', 'Sourdough starter', 'Feed the sourdough starter with flour and water every day. Keep the jar warm so the yeast stays active.'],
    ['bicycle', 'Bicycle chain care', 'Clean the bicycle chain with a rag, then oil each link. A dry chain wears the gears fast.'],
    ['tides', 'Reading tide tables', 'High tide and low tide come twice a day. Check the tide table before you walk the beach.'],
  ];
  for (const [slug, title, body] of pages) writeFileSync(join(corpus, 'notes', `${slug}.md`), `---\ntype: note\ntitle: ${title}\n---\n${body}\n`);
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

interface Run { code: number; stdout: string; stderr: string }

// The child sees only these variables from this process: no provider key, database URL or gbrain setting can reach it.
const PASSED_ENV = ['PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ'];

/** The real CLI in `home` (spawned without blocking, so the embedder in this process can answer it). */
async function gbrain(home: string, args: string[]): Promise<Run> {
  // GBRAIN_INIT_SKIP_FIRST_RUN as the test preload sets it: init leaves its setup migrations and memory check to setup,
  // so the receipts compare the brain init made, not those later steps.
  const env: Record<string, string> = { HOME: home, GBRAIN_HOME: '', OLLAMA_BASE_URL: embedderUrl, GBRAIN_INIT_SKIP_FIRST_RUN: '1' };
  for (const key of PASSED_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  if (HAVE_ADDON) env.GBRAIN_RUST_ENGINE_ADDON = ADDON;
  // A hung child is killed before the test's own timeout, so no child outlives the file.
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env, stdout: 'pipe', stderr: 'pipe', timeout: 150_000, killSignal: 'SIGKILL' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

async function scratchPostgres(): Promise<string> {
  assertSafeE2eDatabaseUrl(DATABASE_URL!);
  const database = `gbrain_test_rust_init_width_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(DATABASE_URL!, { max: 1, prepare: false });
  try {
    await admin.unsafe(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  drops.push(async () => {
    const dropper = postgres(DATABASE_URL!, { max: 1, prepare: false });
    try { await dropper.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await dropper.end(); }
  });
  const url = new URL(DATABASE_URL!);
  url.pathname = `/${database}`;
  return url.toString();
}

/** The init argv for an arm: a database-only brain (the only kind --rust makes), at `target` when given. */
async function initArgs(arm: Arm, extra: string[], target?: string): Promise<string[]> {
  if (arm === 'pglite') return ['init', '--pglite', '--db-only', ...(target ? ['--path', target] : []), ...extra, '--json'];
  if (arm === 'rust') return ['init', '--rust', ...(target ? ['--path', target] : []), ...extra, '--json'];
  return ['init', '--url', target ?? await scratchPostgres(), '--db-only', '--non-interactive', ...extra, '--json'];
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** Output with what no two brains share replaced: the home, the store path or URL, the engine name and the ids. */
function normalisedText(text: string, home: string, target: string): string {
  return text.split(target).join('<store>').split(home).join('<home>').replace(UUID, '<uuid>')
    .replace(/"engine":"(pglite|postgres|rust)"/g, '"engine":"<engine>"');
}

/** The recorded embedding identity, as `gbrain migrate embeddings --status --json` reads it. */
async function identity(home: string): Promise<{ db: unknown; column: unknown }> {
  const out = await gbrain(home, ['migrate', 'embeddings', '--status', '--json']);
  expect({ code: out.code, stderr: out.code === 0 ? '' : out.stderr }).toEqual({ code: 0, stderr: '' });
  const status = JSON.parse(out.stdout) as { db_plane: unknown; column_dims: unknown };
  return { db: status.db_plane, column: status.column_dims };
}

/** Ranked pages for a query: slug and cosine (to six places), the evidence label, and whether a word matched. */
async function ranked(home: string, query: string): Promise<unknown> {
  const out = await gbrain(home, ['query', query, '--no-expand', '--json']);
  expect({ code: out.code, stderr: out.code === 0 ? '' : out.stderr.slice(-2000) }).toMatchObject({ code: 0 });
  const rows = JSON.parse(out.stdout) as Array<{ slug: string; cosine?: number; evidence?: string }>;
  return { meaningOnly: out.stderr.includes('matched only by meaning'),
    rows: rows.map(r => ({ slug: r.slug, cosine: Number((r.cosine ?? NaN).toFixed(6)), evidence: r.evidence })) };
}

const ARMS: Array<{ arm: Arm; skip: boolean }> = [
  { arm: 'pglite', skip: false },
  { arm: 'postgres', skip: !DATABASE_URL },
  { arm: 'rust', skip: !HAVE_ADDON },
];

// The vector arm alone: no page holds all these words, so every row matched by meaning. Hybrid: the words match one page.
const VECTOR_QUERY = 'oil my bike chain';
const HYBRID_QUERY = 'sourdough starter flour';

describe(`gbrain init --embedding-model ${MODEL} records ${DIMS} on every engine`, () => {
  const fresh: Partial<Record<Arm, { home: string; target: string; init: Run }>> = {};
  const searches: Partial<Record<Arm, unknown>> = {};
  const refusals: Partial<Record<Arm, string>> = {};

  for (const { arm, skip } of ARMS) {
    test.skipIf(skip)(`${arm}: case 1, a fresh init exits 0 and records the model at ${DIMS}`, async () => {
      const home = mkdtempSync(join(scratch, `${arm}-`));
      const args = await initArgs(arm, ['--embedding-model', MODEL]);
      const init = await gbrain(home, args);
      expect({ code: init.code, stdout: init.code === 0 ? '' : init.stdout.slice(0, 600) }).toEqual({ code: 0, stdout: '' });
      // The live probe reached the 384-wide embedder: the receipt says so, not only the exit code.
      expect(JSON.parse(init.stdout)).toMatchObject({ status: 'success', engine: arm, embedding_check: { ok: true, live_ok: true } });
      const target = arm === 'postgres' ? args[2]! : join(home, '.gbrain', arm === 'rust' ? 'brain.rust' : 'brain.pglite');
      fresh[arm] = { home, target, init };
      expect(await identity(home)).toEqual({ db: { model: MODEL, dims: String(DIMS) }, column: DIMS });
    }, 180_000);
  }

  // The Rust arm of case 2 waits: its import refuses replaceDerivedAliases (the import slice) and then upsertChunks'
  // embeddingColumn option (cut 5.1i).
  for (const { arm, skip } of ARMS.filter((a) => a.arm !== 'rust')) {
    test.skipIf(skip)(`${arm}: case 2, vector and hybrid search over a ${DIMS}-wide corpus`, async () => {
      const brain = fresh[arm];
      expect(brain).toBeDefined();
      const imported = await gbrain(brain!.home, ['import', corpus, '--json']);
      expect({ code: imported.code, stderr: imported.code === 0 ? '' : imported.stderr.slice(-2000) }).toMatchObject({ code: 0 });
      expect(JSON.parse(imported.stdout.trim().split('\n').at(-1)!)).toMatchObject({ status: 'success', imported: 4, errors: 0 });
      const stale = await gbrain(brain!.home, ['embed', '--stale']);
      expect(stale.code).toBe(0);
      const vector = await ranked(brain!.home, VECTOR_QUERY) as { meaningOnly: boolean; rows: Array<{ slug: string; cosine: number }> };
      const hybrid = await ranked(brain!.home, HYBRID_QUERY) as { meaningOnly: boolean; rows: Array<{ slug: string }> };
      expect(vector.meaningOnly).toBe(true);
      // Every vector row carries a cosine, so the comparison with PGLite below compares numbers, not NaN with NaN.
      expect(vector.rows.length).toBeGreaterThan(0);
      for (const row of vector.rows) expect(Number.isFinite(row.cosine)).toBe(true);
      expect(vector.rows[0]?.slug).toBe('notes/bicycle');
      expect(hybrid.meaningOnly).toBe(false);
      expect(hybrid.rows[0]?.slug).toBe('notes/sourdough');
      searches[arm] = { vector, hybrid };
      if (arm !== 'pglite') expect(searches[arm]).toEqual(searches.pglite);
      expect(await identity(brain!.home)).toEqual({ db: { model: MODEL, dims: String(DIMS) }, column: DIMS });
    }, 180_000);
  }

  // The Rust arm of case 3 waits on the Rust init recording the keyless default width (cut 5.1i: init.ts and the
  // initSchema store member); until then a keyless Rust init records no width.
  for (const { arm, skip } of ARMS.filter((a) => a.arm !== 'rust')) {
    test.skipIf(skip)(`${arm}: case 3, init on an existing 1024-wide brain with the ${DIMS}-wide model still refuses`, async () => {
      const owner = mkdtempSync(join(scratch, `${arm}-wide-`));
      const args = await initArgs(arm, ['--no-embedding']);
      const keyless = await gbrain(owner, args);
      expect({ code: keyless.code, stderr: keyless.code === 0 ? '' : keyless.stderr.slice(-2000) }).toMatchObject({ code: 0 });
      const target = arm === 'postgres' ? args[2]! : join(owner, '.gbrain', arm === 'rust' ? 'brain.rust' : 'brain.pglite');
      expect((await identity(owner)).column).toBe(1024);
      // A second home with no config of its own points init at the same brain, so init opens it rather than
      // reporting a configured brain.
      const other = mkdtempSync(join(scratch, `${arm}-reinit-`));
      const refused = await gbrain(other, await initArgs(arm, ['--embedding-model', MODEL], target));
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.stdout)).toMatchObject({ status: 'error', reason: 'embedding_dim_mismatch', current_dims: 1024,
        requested_dims: DIMS, code: 'embedding_width_mismatch' });
      refusals[arm] = normalisedText(refused.stdout, other, target);
      if (arm !== 'pglite') expect(refusals[arm]).toBe(refusals.pglite!);
      expect((await identity(owner)).column).toBe(1024);
    }, 180_000);
  }

  // Case 4 (the Rust init receipt equals PGLite's) waits on cut 5.1i's init.ts, which runs a Rust init through the
  // PGLite init path and so prints the same first-run notices; this branch's init-rust.ts prints none.
});
