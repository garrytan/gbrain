/**
 * A page body over 1 MiB on a Rust-engine brain: the named limit, one file at a time.
 *
 * The Rust engine cannot store a segmented body (a body over 1 MiB) yet. Every segmented write used to reach its first
 * raw statement (the source incarnation read in page-body/ingest.ts, or the live page row read in
 * persistence/segmented-apply.ts) and refuse with the generic `executeRaw` refusal; the import loop then stopped the
 * whole run with `written=nothing`, after it had already committed earlier files, and named no file. The guard
 * (`refuseRustSegmentedBody`) now refuses that one page by name (`segmentedBodyRefusal`, named refusal
 * `segmented_body_limit`) before anything is read or written, and the import loop records it as that file's failure.
 * Every other capability refusal still stops the import with the typed refusal.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: an import on a Rust brain of a folder with a page over 1 MiB stores every other page, names the large
 *    file in `failures` with the limit, exits nonzero, retries only that file on a rerun, and writes nothing for it; a
 *    page that grows over 1 MiB keeps its old body; an import a second process sends to the brain's owner fails only
 *    that file too (the owner socket keeps the named refusal); the boundary sits at 1048576 bytes (inline at, refused
 *    above); a refused page prints no content-sanity size line while a stored page over the warn threshold does; a
 *    page with a Takes fence is judged after fence repair (stored when repair brings it to 1 MiB, refused by name with
 *    no size line when it stays over); PGLite and Postgres still import the same folder whole and still print the
 *    size line for the large page.
 * 2. Fails when: the large-page refusal stops the import engine-wide again, the guard moves after a write or after a
 *    raw read, the size warning prints for a page the guard refuses, the early refusal judges a body before fence repair, the owner socket drops the named refusal, another capability refusal is turned into a per-file
 *    failure, or a SQL engine stops storing large pages.
 * 3. Existing coverage: test/import-capability-refusal.test.ts pins the engine-wide stop for other refusals on a
 *    stand-in; nothing ran the real Rust engine over a large page.
 * 4. Seams: the CLI cases run `src/cli.ts` in a child process on a Rust brain and need the addon `bun run rust:build`
 *    writes (they skip without it; GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an error). Page text is
 *    synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runImport } from '../src/commands/import.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { capabilityMissing, isSegmentedBodyRefusal, nameRefusal, namedRefusalOf, segmentedBodyRefusal } from '../src/core/rust-engine/errors.ts';
import { isEngineCapabilityRefusal } from '../src/core/engine-capability-refusal.ts';
import { openSegmentedStaging } from '../src/core/page-body/ingest.ts';
import { readPageBodyPolicy } from '../src/core/page-body/limits.ts';
import { stageSegmentedImport } from '../src/core/persistence/segmented-apply.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { rustStandIn } from './helpers/rust-stand-in.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const ADDON = rustArmAddonPath();
const HAVE_ADDON = detectAddonTarget() !== null && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${ADDON} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const MiB = 1024 * 1024;
const LARGE = 1_800_000;
const SMALL_NAMES = ['a-01', 'a-02', 'a-03', 'a-04', 'a-05', 'z-01', 'z-02', 'z-03', 'z-04', 'z-05'];

let root = '';
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-rust-large-page-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

/** Synthetic ASCII text of exactly `bytes` bytes, no blank at either end, so the parsed body is exactly this long. */
function textOfBytes(bytes: number, title: string): string {
  const lines: string[] = [];
  let len = 0;
  for (let n = 0; len < bytes; n++) {
    const line = `Line ${n} of ${title}: plain words about a long note for the size check.\n`;
    lines.push(line);
    len += line.length;
  }
  return `${lines.join('').slice(0, bytes - 1)}x`;
}
const page = (title: string, bodyBytes: number) => `---\ntype: note\ntitle: ${title}\n---\n${textOfBytes(bodyBytes, title)}\n`;
const small = (name: string) => `---\ntype: note\ntitle: Small ${name}\n---\nSmall page ${name} body text.\n`;
const refusalText = (slug: string, bytes: number) =>
  `This brain's engine does not support openBodyStaging (a page body over 1 MiB: ${slug} is ${bytes} bytes, the limit is 1048576) yet (it needs the page_body capability), so nothing ran.`;

/** A folder `<dir>/notes/<name>.md` per entry. */
function folder(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'notes'), { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, 'notes', `${file}.md`), content);
  return dir;
}
function elevenFiles(): Record<string, string> {
  const files: Record<string, string> = Object.fromEntries(SMALL_NAMES.map(name => [name, small(name)]));
  files['m-large'] = page('Large', LARGE);
  return files;
}

// ---- the CLI on a Rust brain ------------------------------------------------------------------------------------

interface Brain { home: string; db: string }
interface Run { exitCode: number; stdout: string; stderr: string }

function makeRustBrain(name: string): Brain {
  const home = join(root, name, 'home');
  const db = join(root, name, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: db }));
  return { home, db };
}

function childEnv(brain: Brain): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of Object.keys(out)) {
    if (/^(DATABASE_URL|GBRAIN_DATABASE_URL|GBRAIN_BRAIN_ID|GBRAIN_SOURCE|GBRAIN_RUST_ENGINE_ADDON)$/.test(key)) delete out[key];
    if (/(_API_KEY|_API_TOKEN)(__|$)/.test(key)) delete out[key]; // keyless: no provider is ever called
  }
  return { ...out, HOME: brain.home, GBRAIN_HOME: brain.home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0',
    TZ: 'UTC', GBRAIN_RUST_ENGINE_ADDON: ADDON };
}

async function cli(brain: Brain, args: string[]): Promise<Run> {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: root, env: childEnv(brain), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

const importJson = async (brain: Brain, dir: string) => {
  const run = await cli(brain, ['import', dir, '--no-embed', '--json']);
  let json: Record<string, unknown> | null = null;
  try { json = JSON.parse(run.stdout); } catch { /* the assertions below report the text */ }
  return { ...run, json };
};

/** Every page the brain holds, as sorted slugs, read by id so nothing a listing hides is missed (as rust-cli-parity). */
async function heldSlugs(brain: Brain): Promise<string[]> {
  const store = await openRustStore(await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } }), brain.db);
  try {
    const refs = await store.brain.listPageRefsByIds({ ids: Array.from({ length: 200 }, (_, i) => i + 1) }) as Array<{ slug: string }>;
    return refs.map(r => r.slug).sort();
  } finally { await store.close(); }
}

/**
 * The store's write census (unfinished requests, claims, live effects, jobs, local writer rows, sources, settings).
 * `generation` is left out: every import run takes and releases the cycle lock and logs one ingest row, refused or not.
 */
async function census(brain: Brain): Promise<unknown> {
  const store = await openRustStore(await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } }), brain.db);
  try {
    const { store: identity, ...rest } = await store.brain.restoreCensus([]);
    const { generation: _generation, ...kept } = identity;
    return { store: kept, ...rest };
  } finally { await store.close(); }
}

/** `stats --json` with its clock-derived fields removed: page, chunk, link and version counts. */
async function stats(brain: Brain): Promise<unknown> {
  const run = await cli(brain, ['stats', '--json']);
  expect(run.exitCode, run.stderr).toBe(0);
  return JSON.parse(run.stdout.replace(/"[^"]*(_at|_ms|_s|age|ago)"\s*:\s*("[^"]*"|-?[\d.]+|null)\s*,?/g, ''));
}

describe('Rust brain: a page over 1 MiB fails only its own file', () => {
  withAddon('an import of 10 small pages and one 1.8 MB page stores the 10, names the large file and retries only it', async () => {
    const brain = makeRustBrain('eleven');
    const dir = folder('eleven-src', elevenFiles());
    const failure = { path: 'notes/m-large.md', error: refusalText('notes/m-large', LARGE) };

    const first = await importJson(brain, dir);
    expect(first.exitCode, first.stdout + first.stderr).toBe(1);
    expect(first.json, first.stdout).toMatchObject({ status: 'partial', imported: 10, skipped: 1, errors: 1, total_files: 11, failures: [failure] });
    expect(first.stderr).toContain(`  Warning: skipped notes/m-large.md: ${failure.error}\n`);
    expect(await heldSlugs(brain)).toEqual(SMALL_NAMES.map(name => `notes/${name}`));
    const censusBefore = await census(brain);
    const statsBefore = await stats(brain);

    const rerun = await importJson(brain, dir);
    expect(rerun.exitCode, rerun.stdout + rerun.stderr).toBe(1);
    expect(rerun.stderr).toContain('(10 previously completed)');
    expect(rerun.json, rerun.stdout).toMatchObject({ status: 'partial', imported: 0, errors: 1, failures: [failure] });
    expect(await heldSlugs(brain)).toEqual(SMALL_NAMES.map(name => `notes/${name}`));
    expect(await census(brain)).toEqual(censusBefore);
    expect(await stats(brain)).toEqual(statsBefore);
  }, 300_000);

  withAddon('the limit sits at 1048576 body bytes: a body of exactly 1 MiB stays inline, one byte more refuses by name', async () => {
    const brain = makeRustBrain('boundary');
    const dir = folder('boundary-src', { under: page('Under', MiB - 100), exact: page('Exact', MiB), over: page('Over', MiB + 1) });
    const run = await importJson(brain, dir);
    expect(run.exitCode, run.stdout + run.stderr).toBe(1);
    expect(run.json, run.stdout).toMatchObject({ status: 'partial', imported: 2, errors: 1, failures: [{ path: 'notes/over.md', error: refusalText('notes/over', MiB + 1) }] });
    expect(await heldSlugs(brain)).toEqual(['notes/exact', 'notes/under']);
    const exact = await cli(brain, ['get', 'notes/exact']);
    expect(exact.exitCode, exact.stderr).toBe(0);
    expect(exact.stdout).toContain(textOfBytes(MiB, 'Exact'));
    expect(run.stderr).toContain(`[gbrain] content-sanity warn: notes/exact (${MiB} bytes)`);
    expect(run.stderr).not.toMatch(/content-sanity[^\n]*notes\/over/);
  }, 300_000);

  withAddon('with a timeline, the limit counts truth plus timeline bytes: 1 MiB in all stays inline and prints its size line, one byte more refuses with none', async () => {
    // The stored body puts one separator byte between truth and timeline; the limit does not count it, and the early
    // check and the writer measure the same way, so a page at exactly 1 MiB is stored, never refused after "stored".
    const timeline = textOfBytes(200, 'Timeline');
    const withTimeline = (title: string, truthBytes: number) => `---\ntype: note\ntitle: ${title}\n---\n${textOfBytes(truthBytes, title)}\n\n<!-- timeline -->\n\n${timeline}\n`;
    const files = { 'tl-exact': withTimeline('Exact', MiB - 200), 'tl-over': withTimeline('Over', MiB - 199) };
    for (const [name, content] of Object.entries(files)) {
      const parsed = parseMarkdown(content, `notes/${name}.md`);
      expect(parsed.timeline).toBe(timeline);
      expect(Buffer.byteLength(parsed.compiled_truth) + Buffer.byteLength(parsed.timeline)).toBe(name === 'tl-exact' ? MiB : MiB + 1);
    }
    const brain = makeRustBrain('timeline-boundary');
    const run = await importJson(brain, folder('timeline-boundary-src', files));
    expect(run.exitCode, run.stdout + run.stderr).toBe(1);
    expect(run.json, run.stdout).toMatchObject({ status: 'partial', imported: 1, errors: 1, failures: [{ path: 'notes/tl-over.md', error: refusalText('notes/tl-over', MiB + 1) }] });
    expect(await heldSlugs(brain)).toEqual(['notes/tl-exact']);
    expect(run.stderr).toMatch(/\[gbrain\] content-sanity warn: notes\/tl-exact \(\d+ bytes\) — exceeds warn threshold; stored and searchable/);
    expect(run.stderr).not.toMatch(/content-sanity[^\n]*notes\/tl-over/);
    const got = await cli(brain, ['get', 'notes/tl-exact']);
    expect(got.exitCode, got.stderr).toBe(0);
    expect(got.stdout).toContain(timeline);
  }, 300_000);

  withAddon('a refused page prints no content-sanity line; a stored page over the warn threshold still does', async () => {
    // The size warning says "stored and searchable": it must print only for a page the engine stores (GAP-C).
    const brain = makeRustBrain('warn');
    const dir = folder('warn-src', { mid: page('Mid', 60_000), large: page('Large', LARGE) });
    const run = await importJson(brain, dir);
    expect(run.exitCode, run.stdout + run.stderr).toBe(1);
    expect(run.json, run.stdout).toMatchObject({ status: 'partial', imported: 1, errors: 1, failures: [{ path: 'notes/large.md', error: refusalText('notes/large', LARGE) }] });
    expect(run.stderr).toContain('[gbrain] content-sanity warn: notes/mid (60000 bytes) — exceeds warn threshold; stored and searchable, no action needed\n');
    expect(run.stderr).not.toMatch(/content-sanity[^\n]*notes\/large/);
    expect(await heldSlugs(brain)).toEqual(['notes/mid']);
  }, 300_000);

  withAddon('a page with a Takes fence that fence repair brings to 1 MiB or less is stored, and only then prints its size line', async () => {
    // Tier 1 rewrites the kind `recommendation` to `take` (10 bytes fewer) after the size gate: the early refusal must not
    // judge the body before that repair, and the "stored" line must still print once the page is stored.
    const fence = (kind: string) => ['## Takes', '', '<!--- gbrain:takes:begin -->', '| # | claim | kind | who | weight | since | source |',
      '|---|-------|------|-----|--------|-------|--------|', `| 1 | Widget Co will grow | ${kind} | world | 0.7 | 2026-01 | test |`, '<!--- gbrain:takes:end -->'].join('\n');
    const pre = MiB + 4;
    const filler = textOfBytes(pre - Buffer.byteLength(`\n${fence('recommendation')}`), 'Takes');
    const content = `---\ntype: note\ntitle: Takes\n---\n${filler}\n${fence('recommendation')}\n`;
    const parsed = parseMarkdown(content, 'notes/takes.md');
    expect(Buffer.byteLength(parsed.compiled_truth) + Buffer.byteLength(parsed.timeline ?? '')).toBe(pre);
    const brain = makeRustBrain('takes-shrink');
    const run = await importJson(brain, folder('takes-shrink-src', { a: small('a'), takes: content }));
    expect(run.exitCode, run.stdout + run.stderr).toBe(0);
    expect(run.json, run.stdout).toMatchObject({ imported: 2, errors: 0 });
    expect(run.stderr.split(`[gbrain] content-sanity warn: notes/takes (${pre} bytes) — exceeds warn threshold; stored and searchable, no action needed\n`).length).toBe(2);
    expect(await heldSlugs(brain)).toEqual(['notes/a', 'notes/takes']);
    const got = await cli(brain, ['get', 'notes/takes']);
    expect(got.exitCode, got.stderr).toBe(0);
    expect(got.stdout).toContain(`${filler}\n${fence('take')}`);
  }, 300_000);

  withAddon('a page with a Takes fence still over 1 MiB after fence repair fails only its own file, with no size line', async () => {
    const fence = ['## Takes', '', '<!--- gbrain:takes:begin -->', '| # | claim | kind | who | weight | since | source |',
      '|---|-------|------|-----|--------|-------|--------|', '| 1 | Widget Co will grow | take | world | 0.7 | 2026-01 | test |', '<!--- gbrain:takes:end -->'].join('\n');
    const content = `---\ntype: note\ntitle: Takes\n---\n${textOfBytes(LARGE, 'Takes')}\n${fence}\n`;
    const parsed = parseMarkdown(content, 'notes/takes.md');
    const bytes = Buffer.byteLength(parsed.compiled_truth) + Buffer.byteLength(parsed.timeline ?? '');
    const brain = makeRustBrain('takes-over');
    const run = await importJson(brain, folder('takes-over-src', { a: small('a'), takes: content }));
    expect(run.exitCode, run.stdout + run.stderr).toBe(1);
    expect(run.json, run.stdout).toMatchObject({ status: 'partial', imported: 1, errors: 1, failures: [{ path: 'notes/takes.md', error: refusalText('notes/takes', bytes) }] });
    expect(run.stderr).not.toMatch(/content-sanity[^\n]*notes\/takes/);
    expect(await heldSlugs(brain)).toEqual(['notes/a']);
  }, 300_000);

  withAddon('a page that grows over 1 MiB refuses by name on reimport and keeps its old body', async () => {
    const brain = makeRustBrain('grow');
    const dir = folder('grow-src', { one: small('one') });
    const seeded = await importJson(brain, dir);
    expect(seeded.exitCode, seeded.stdout + seeded.stderr).toBe(0);
    const oldBody = await cli(brain, ['get', 'notes/one']);
    expect(oldBody.exitCode, oldBody.stderr).toBe(0);
    const censusBefore = await census(brain);
    const statsBefore = await stats(brain);

    writeFileSync(join(dir, 'notes', 'one.md'), page('One', LARGE));
    const grown = await importJson(brain, dir);
    expect(grown.exitCode, grown.stdout + grown.stderr).toBe(1);
    expect(grown.json, grown.stdout).toMatchObject({ status: 'partial', imported: 0, errors: 1, failures: [{ path: 'notes/one.md', error: refusalText('notes/one', LARGE) }] });
    expect(await cli(brain, ['get', 'notes/one'])).toEqual(oldBody);
    expect(await census(brain)).toEqual(censusBefore);
    expect(await stats(brain)).toEqual(statsBefore);
  }, 300_000);
  withAddon('an import sent to another process that owns the brain still fails only the large file', async () => {
    // A second process on a Rust brain is a client of the owner (owner-ipc/): its import runs inside the owner, and the
    // refusal comes back over the socket, which must keep the named refusal so the import loop still records it per file.
    const brain = makeRustBrain('owned');
    const dir = folder('owned-src', { a: small('a'), b: small('b'), large: page('Large', LARGE) });
    const created = await cli(brain, ['stats', '--json']);
    expect(created.exitCode, created.stderr).toBe(0);
    const owner = openRustEngine({ addon: await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } }) as never, databasePath: brain.db });
    try {
      await owner.connect({});
      expect(owner.ownerRole).toBe('owner');
      const run = await importJson(brain, dir);
      expect(run.exitCode, run.stdout + run.stderr).toBe(1);
      expect(run.json, run.stdout).toMatchObject({ status: 'partial', imported: 2, errors: 1, failures: [{ path: 'notes/large.md', error: refusalText('notes/large', LARGE) }] });
    } finally { await owner.disconnect(); }
    expect(await heldSlugs(brain)).toEqual(['notes/a', 'notes/b']);
  }, 300_000);
});

// ---- the guard in process, on the Rust engine --------------------------------------------------------------------

describe('Rust engine: the segmented staging guard writes nothing', () => {
  let brain: RustBrainDir | null = null;
  afterAll(async () => {
    if (!brain) return;
    await brain.engine.disconnect().catch(() => undefined);
    removeBrainDir(brain.dir);
  });

  /** The store generation: any write moves it. */
  const generation = async (b: RustBrainDir) => (await b.engine.openStore('census').brain.restoreCensus([])).store.generation;
  const owner = { kind: 'put' as const, principalKind: 'local_cli', principalId: '00000000-0000-4000-8000-000000000001', baseRevision: null };

  withAddon('staging a body over 1 MiB, for a new page or over a stored one, refuses by name before any read or write', async () => {
    brain = await openRustBrain();
    const engine = brain.engine as unknown as BrainEngine;
    const seeded = await importFromContent(engine, 'notes/grows', small('grows'), { noEmbed: true });
    expect(seeded.status).toBe('imported');
    const stored = await engine.getPage('notes/grows');
    const before = await generation(brain);

    // Every segmented write opens its staging here first (prepareSegmentedBody, rechunk, splice).
    const direct = await openSegmentedStaging(engine, { sourceId: 'default', slug: 'notes/new', live: null, declaredBytes: LARGE, owner })
      .then(() => null, (e: unknown) => e);
    expect(isSegmentedBodyRefusal(direct), String(direct)).toBe(true);
    expect((direct as Error).message).toBe(refusalText('notes/new', LARGE));

    // The string write path (put_page, append over an inline page, import) reads the live page row before it stages.
    const body = textOfBytes(LARGE, 'Grows');
    const replace = await stageSegmentedImport(engine, { slug: 'notes/grows', sourceId: 'default', existing: stored,
      page: { title: 'Grows', type: 'note', compiled_truth: body, timeline: '', frontmatter: {}, tags: [] },
      policy: await readPageBodyPolicy(engine), owner, chunking: { quarantined: false, corpusGeneration: null, tier: 'none' }, baseRevision: null })
      .then(() => null, (e: unknown) => e);
    expect(isSegmentedBodyRefusal(replace), String(replace)).toBe(true);
    expect((replace as Error).message).toBe(refusalText('notes/grows', LARGE));

    expect(await generation(brain)).toBe(before);
    expect(await engine.getPage('notes/grows')).toEqual(stored);
  }, 120_000);
});

// ---- the narrow match: only this refusal is per-file -------------------------------------------------------------

describe('only the large-page refusal is a per-file failure', () => {
  test('isSegmentedBodyRefusal matches the named large-page refusal and nothing else', () => {
    const named = segmentedBodyRefusal('notes/x', LARGE);
    expect(namedRefusalOf(named)).toBe('segmented_body_limit');
    expect(named.toJSON()).toEqual(capabilityMissing('page_body', `openBodyStaging (a page body over 1 MiB: notes/x is ${LARGE} bytes, the limit is 1048576)`).toJSON());
    expect(isSegmentedBodyRefusal(named)).toBe(true);
    expect(isSegmentedBodyRefusal(capabilityMissing('page_body', 'openBodyStaging'))).toBe(false);
    expect(isSegmentedBodyRefusal(capabilityMissing('page_body', 'sweepSegments'))).toBe(false);
    expect(isSegmentedBodyRefusal(capabilityMissing('raw_sql', 'executeRaw'))).toBe(false);
    expect(isSegmentedBodyRefusal(nameRefusal(capabilityMissing('page_body', 'openBodyStaging'), 'empty_source_scope'))).toBe(false);
    expect(isSegmentedBodyRefusal(nameRefusal(capabilityMissing('raw_sql', 'executeRaw'), 'segmented_body_limit'))).toBe(false);
    expect(isSegmentedBodyRefusal(new Error(named.message))).toBe(false);
  });

  describe('runImport behind the Rust stand-in', () => {
    let engine: PGLiteEngine;
    beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
    afterAll(async () => { await engine.disconnect(); });

    /** The view refuses every file's write with `refusal`. */
    const refusing = (refusal: () => Error): BrainEngine => new Proxy(rustStandIn(engine), { get(target, key) {
      if (key === 'transaction') return async () => { throw refusal(); };
      const value = (target as unknown as Record<PropertyKey, unknown>)[key];
      return typeof value === 'function' ? value.bind(target) : value;
    } }) as unknown as BrainEngine;

    async function capture(view: BrainEngine, name: string) {
      const lines: string[] = [];
      const log = console.log;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
      try {
        const home = mkdtempSync(join(tmpdir(), 'gbrain-home-'));
        const out = await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
          runImport(view, [folder(name, { 'page-0': small('p0'), 'page-1': small('p1') }), '--no-embed', '--json']).then(() => null, (e: unknown) => e));
        return { error: out, stdout: lines.join('\n') };
      } finally { console.log = log; }
    }

    test('an unnamed page_body refusal and another named refusal still stop the import with the typed refusal', async () => {
      for (const refusal of [() => capabilityMissing('page_body', 'openBodyStaging'), () => nameRefusal(capabilityMissing('page_body', 'openBodyStaging'), 'empty_source_scope')]) {
        const { error, stdout } = await capture(refusing(refusal), `stop-${Math.random().toString(36).slice(2)}`);
        expect(isEngineCapabilityRefusal(error), `rejected with ${String(error)}`).toBe(true);
        expect(stdout).not.toContain('"status":"partial"');
      }
    });

    test('the large-page refusal fails each file it hits and the run ends partial with them listed', async () => {
      const { error, stdout } = await capture(refusing(() => segmentedBodyRefusal('notes/page', LARGE)), 'per-file');
      expect(error).toBeNull();
      const json = JSON.parse(stdout);
      expect(json).toMatchObject({ status: 'partial', imported: 0, errors: 2 });
      // Import workers finish in any order; the failure list keeps that order, so compare it sorted by path.
      const failures = [...json.failures].sort((a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path));
      expect(failures).toEqual([
        { path: 'notes/page-0.md', error: refusalText('notes/page', LARGE) },
        { path: 'notes/page-1.md', error: refusalText('notes/page', LARGE) },
      ]);
    });
  });
});

// ---- PGLite and Postgres still store the large page --------------------------------------------------------------

for (const kind of testBackends()) {
  describe(`a SQL engine imports the same folder whole (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema();
        engine = pglite; close = () => pglite.disconnect();
      }
    }, 120_000);
    afterAll(async () => { await close(); });

    test('10 small pages and one 1.8 MB page all import; the large one is segmented', async () => {
      const lines: string[] = [];
      const errLines: string[] = [];
      const log = console.log;
      const write = process.stderr.write;
      console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
      process.stderr.write = ((chunk: string | Uint8Array) => { errLines.push(String(chunk)); return true; }) as typeof process.stderr.write;
      try {
        const home = mkdtempSync(join(tmpdir(), 'gbrain-home-'));
        await withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () => runImport(engine, [folder(`sql-${kind}`, elevenFiles()), '--no-embed', '--json']));
      } finally { console.log = log; process.stderr.write = write; }
      expect(JSON.parse(lines.join('\n'))).toMatchObject({ status: 'success', imported: 11, errors: 0, failures: [] });
      // A SQL engine stores the large page, so its size warning still prints.
      expect(errLines.join('')).toContain(`[gbrain] content-sanity warn: notes/m-large (${LARGE} bytes) — exceeds warn threshold; stored and searchable, no action needed\n`);
      const rows = await engine.executeRaw<{ slug: string; body_storage: string; body_bytes: number | string }>(
        "SELECT slug, body_storage, body_bytes FROM pages WHERE slug LIKE 'notes/%' ORDER BY slug");
      expect(rows.map(r => r.slug)).toEqual([...SMALL_NAMES.slice(0, 5), 'm-large', ...SMALL_NAMES.slice(5)].map(n => `notes/${n}`));
      const large = rows.find(r => r.slug === 'notes/m-large')!;
      expect({ storage: large.body_storage, bytes: Number(large.body_bytes) }).toEqual({ storage: 'segmented', bytes: LARGE });
    }, 300_000);
  });
}
