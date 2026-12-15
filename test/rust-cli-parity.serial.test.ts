/**
 * The agent-facing CLI on a Rust-engine brain against the same CLI on a PGLite brain.
 *
 * One synthetic fixture brain (test/fixtures/rust-cli-parity-brain, 20 pages with frontmatter, tags, aliases, links
 * and timeline lines) is written into two brains through the real CLI entry (`src/cli.ts`, one child process per
 * command): `import --no-embed`, then `extract all --source db`. One brain's config says `engine: 'pglite'`, the
 * other's says `engine: 'rust'` (the opt-in engine value). After setup every page of every brain takes one shared
 * `updated_at` (`stampOnce`), so page ages never depend on which import wrote first. Then every read command below runs with `--json` on both
 * brains, and the stdout BYTES are compared (with the exit code) after only what no two runs can share is replaced in
 * the text: each brain's temp path, UUIDs, time stamps (the digits only: the spelling stays), serial row ids, timings
 * and clock-derived values. Key order, whitespace, escapes, number spelling and the final newline are never
 * normalised. See `normalizeStdout` for each replacement and its reason. The few clock-decayed scores (`score`,
 * `recency_decay`, `recency_factor`) keep their spelling; their values are checked by `decayedAgree`: salience scores
 * against each brain's own clock, every other one against the reference to two parts in a hundred million.
 *
 * When a setup write is refused on the Rust brain (the typed refusal), the Rust brain does not hold the fixture, and
 * comparing its reads with the full PGLite brain would only report the missing pages. A third brain, the mirror,
 * is then the reference: a PGLite brain that ran only the setup writes the Rust brain completed. Both hold the same
 * data, so each read must still answer the same way (exit code and JSON); the table marks those rows `vs mirror`.
 * The full PGLite brain still runs every command, so the fixture and the command list stay checked.
 *
 * Each command ends in one of three states:
 *  - `equal`: the Rust brain printed the same bytes as the reference brain (after the replacements above).
 *  - `refused`: the command failed with the typed `engine_capability_missing` refusal; the table names the member.
 *  - `diverged`: anything else (other bytes, an untyped error, output that is not JSON). The test fails on it: a
 *    wrong answer is never acceptable.
 *
 * A build whose CLI cannot select the Rust engine at all (it reports `Unknown engine type: "rust"` during setup) has
 * no Rust arm: the setup tests fail, and every command is listed as `no-engine` with only the PGLite half run. A
 * command that reports an unknown Rust engine after setup selected it fails its own test. The table goes to stdout
 * at the end of the file.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the agent-facing contract of the read commands, end to end (flag parsing, operation dispatch, engine
 *    members, JSON rendering), on a Rust brain.
 * 2. Fails when: a Rust member answers a command with other bytes than PGLite (or from the mirror when a setup write was
 *    refused), or a refusal is untyped or a near answer. Doctor on a Rust brain is checked where its refused checks
 *    learn to warn (the capability-refusal slice), not here.
 * 3. Existing coverage: the engine parity suite (test/engine-parity/) compares single members in process; nothing
 *    compares whole CLI commands, where several members and the operation layer combine.
 * 4. Seams: none. It runs the real CLI and needs the addon `bun run rust:build` writes; it skips without it
 *    (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an error).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OWNER_MEMBER_KEY } from '../src/core/search/private-visibility.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const FIXTURE = join(ROOT, 'test', 'fixtures', 'rust-cli-parity-brain');
const TARGET = detectAddonTarget();
const ADDON = TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '';
const HAVE_ADDON = !!TARGET && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${ADDON || 'no addon target'} does not exist; run bun run rust:build`);
}

type Backend = 'pglite' | 'rust';
interface Brain { backend: Backend; home: string; db: string }
type BrainName = Backend | 'mirror';
/** `window`: the wall-clock span [spawn, exit] in ms of this machine's clock, which holds the child's query time. */
interface Run { exitCode: number; stdout: string; stderr: string; window: [number, number] }

let root = '';
const brains = {} as Record<BrainName, Brain>;
/** Set when a Rust setup write was refused: reads are then compared with the mirror, not the full PGLite brain. */
let useMirror = false;

function childEnv(brain: Brain): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of Object.keys(out)) {
    if (/^(DATABASE_URL|GBRAIN_DATABASE_URL|GBRAIN_BRAIN_ID|GBRAIN_SOURCE|GBRAIN_RUST_ENGINE_ADDON)$/.test(key)) delete out[key];
    if (/(_API_KEY|_API_TOKEN)(__|$)/.test(key)) delete out[key]; // keyless: no provider is ever called
  }
  return {
    ...out,
    HOME: brain.home,
    GBRAIN_HOME: brain.home,
    GBRAIN_SELF_UPGRADE_MODE: 'off',
    GBRAIN_SKIP_STARTUP_HOOKS: '1',
    GBRAIN_SWEEP: '0',
    TZ: 'UTC',
    ...(brain.backend === 'rust' ? { GBRAIN_RUST_ENGINE_ADDON: ADDON } : {}),
  };
}

/** Test-only additions for one child: a `bun --preload` file and extra env (the refused-setup cases below). */
interface CliExtra { preload?: string; env?: Record<string, string> }

async function cli(brain: Brain, args: string[], extra: CliExtra = {}): Promise<Run> {
  const run = extra.preload ? ['bun', 'run', '--preload', extra.preload, CLI] : ['bun', 'run', CLI];
  const started = Date.now();
  const proc = Bun.spawn([...run, ...args], { cwd: root, env: { ...childEnv(brain), ...extra.env }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode, window: [started, Date.now()] };
}

function makeBrain(backend: Backend, name: BrainName = backend): Brain {
  const home = join(root, name, 'home');
  const db = join(root, name, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: backend, database_path: db }));
  return { backend, home, db };
}

// ---- normalisation (what two runs cannot share) ----------------------------------------------------------------

/** A quoted UUID: generated ids differ per run. */
const QUOTED_UUID = /"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/gi;
/** A quoted full wall-clock instant. The fixture holds calendar days only, so every such string is a run's clock. */
const QUOTED_INSTANT = /"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?"/g;
/** Row ids: serial numbers that follow insert order, never the brain's content. */
const ID_FIELD = /("(?:id|page_id|event_page_id|chunk_id)"\s*:\s*)-?\d+(?![\d.eE])/g;
/** Timings and values read off the clock (how long ago "now" a page changed). */
const CLOCK_FIELD = /("(?:[^"\\]*_)?(?:latency_ms|duration_ms|duration_s|elapsed_ms|took_ms|days_since_effective)"\s*:\s*)-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
/** Fractions that decay with the clock (salience, whoknows recency): they move between two runs milliseconds apart. */
const DECAYED_FIELD = /("(?:score|recency_decay|recency_factor)"\s*:\s*)(-?\d+\.\d+(?:[eE][+-]?\d+)?)/g;

interface Normalized { text: string; decayed: number[] }

/**
 * stdout with only the run-specific text replaced; every other byte (key order, whitespace, escapes, number
 * spelling, the final newline) is kept. Each replacement and why it is allowed:
 *  - this brain's temp paths (`paths`) become a shared placeholder: the two brains live in different temp dirs;
 *  - a quoted UUID becomes `"<uuid>"`: generated ids differ per run;
 *  - a quoted wall-clock instant keeps its shape and loses its digits (`"dddd-dd-ddTdd:dd:dd.dddZ"`): the clock
 *    differs per run, but a different instant format is still a byte difference;
 *  - an integer under `id`, `page_id`, `event_page_id` or `chunk_id` becomes `<id>`: serial row ids follow insert order;
 *  - a number under a timing or clock-derived key becomes `<clock>`: it is read off the wall clock;
 *  - a fraction under `score`, `recency_decay` or `recency_factor` keeps only its spelling (digit runs become `d`)
 *    and is returned in `decayed`: the clock may decay it, so the caller compares those values in `decayedAgree`.
 */
function normalizeStdout(stdout: string, paths: Array<[string, string]>): Normalized {
  const decayed: number[] = [];
  let text = paths.reduce((out, [path, mark]) => out.split(path).join(mark), stdout);
  text = text.replace(QUOTED_UUID, '"<uuid>"');
  text = text.replace(QUOTED_INSTANT, (m) => m.replace(/\d/g, 'd'));
  text = text.replace(ID_FIELD, '$1<id>');
  text = text.replace(CLOCK_FIELD, '$1<clock>');
  text = text.replace(DECAYED_FIELD, (_m, head: string, num: string) => { decayed.push(Number(num)); return `${head}<fraction ${num.replace(/\d+/g, 'd')}>`; });
  return { text, decayed };
}

const pathsOf = (brain: Brain): Array<[string, string]> => [[brain.db, '<db>'], [brain.home, '<home>'], [root, '<root>']];

/**
 * The relative bound for decayed values. A brain prints `updated_at` to the millisecond; the Rust store keeps the
 * sub-millisecond part, so one implied query time fits its rows to within 1 ms, which is 1/86_400_000 (1.16e-8) of the
 * day a salience age is counted in. Measured: 8.0e-9 for the Rust brain, 1.1e-16 for PGLite, 0 for every other command.
 */
const DECAYED_BOUND = 2e-8;
const DAY_MS = 86_400_000;
/** The printed `updated_at` is rounded to the millisecond (the Rust store keeps sub-millisecond time). */
const CLOCK_SLACK_MS = 2;

/**
 * Whether one brain's `salience --json` scores are the score SQL of engine-sql/salience.ts at one query time:
 * `emotional_weight * 5 + ln(1 + take_count) + 1 / (1 + days since updated_at)` (the flat recency term, halflife 1,
 * coefficient 1). The query time is implied by each row (its `updated_at` plus the age its recency term encodes); the
 * median one must give every row's score to DECAYED_BOUND, and it must fall inside `window`, the span the CLI child
 * ran in (one machine clock; CLOCK_SLACK_MS covers the millisecond rounding of the printed `updated_at`). The window is
 * what pins the clock: the fixture's pages are all imported within the same second, so without it one uniform error
 * in every score would be absorbed into another implied query time. With it, a uniform error larger than about
 * (window length / one day) fails (a 2 s run: about 2.3e-5); a smaller uniform error is not detectable from pages
 * of the same age. Each brain runs on its own clock (its pages were imported
 * and read at other instants than the reference's), so its scores are checked against its own rows, never against
 * the reference's numbers; the byte comparison already proved the rows, their order and the score spelling equal.
 */
function salienceFitsOneClock(stdout: string, window: readonly [number, number]): boolean {
  const rows = parseJson(stdout);
  if (!Array.isArray(rows) || rows.length === 0) return false;
  const parts = rows.map((row) => {
    const r = row as { score?: unknown; updated_at?: unknown; emotional_weight?: unknown; take_count?: unknown };
    const updated = typeof r.updated_at === 'string' ? Date.parse(r.updated_at) : NaN;
    const base = Number(r.emotional_weight) * 5 + Math.log(1 + Number(r.take_count));
    return { score: Number(r.score), updated, base };
  });
  if (parts.some((p) => !Number.isFinite(p.score) || !Number.isFinite(p.updated) || !Number.isFinite(p.base) || p.score - p.base <= 0)) return false;
  const implied = parts.map((p) => p.updated + (1 / (p.score - p.base) - 1) * DAY_MS).sort((x, y) => x - y);
  const now = implied[Math.floor(implied.length / 2)]!;
  if (now < window[0] - CLOCK_SLACK_MS || now > window[1] + CLOCK_SLACK_MS) return false;
  return parts.every((p) => Math.abs(p.score - (p.base + 1 / (1 + (now - p.updated) / DAY_MS))) <= DECAYED_BOUND * Math.abs(p.score));
}

/**
 * The decayed values of one command agree: the same count, and for `salience` each brain's scores fit its own clock
 * (salienceFitsOneClock, the reference's too, so the formula itself is checked); for every other command each value
 * equals the reference's to DECAYED_BOUND.
 */
function decayedAgree(args: string[], ref: Run, rust: Run, a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  if (args[0] === 'salience') return salienceFitsOneClock(ref.stdout, ref.window) && salienceFitsOneClock(rust.stdout, rust.window);
  return a.every((x, i) => Math.abs(x - b[i]!) <= DECAYED_BOUND * Math.max(Math.abs(x), Math.abs(b[i]!)));
}

/** A report of the first differing byte offset with both snippets, or '' when the two texts are identical. */
function firstByteDifference(want: string, got: string): string {
  if (want === got) return '';
  let i = 0;
  while (i < want.length && i < got.length && want[i] === got[i]) i++;
  const from = Math.max(0, i - 40);
  return `first difference at offset ${i} (reference ${want.length} chars, Rust ${got.length} chars)\n  reference: ${JSON.stringify(want.slice(from, i + 80))}\n  rust:      ${JSON.stringify(got.slice(from, i + 80))}`;
}

/** stdout parsed as JSON, or undefined when it is not JSON. */
function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** The member a typed `engine_capability_missing` refusal names, or null when the output is not that refusal. */
function refusedMember(run: Run): string | null {
  if (run.exitCode === 0) return null;
  const body = parseJson(run.stdout) as { code?: string; error?: string; detail?: string; message?: string } | undefined;
  const code = body?.code ?? body?.error;
  if (code !== 'engine_capability_missing') return null;
  const fromDetail = /member=(\S+)/.exec(body?.detail ?? '')?.[1];
  const fromMessage = /does not support (\S+) yet/.exec(body?.message ?? '')?.[1];
  return fromDetail ?? fromMessage ?? 'unknown member';
}

/** The CLI of this build cannot select the Rust engine (no `rust` engine value yet). */
function engineMissing(run: Run): boolean {
  return run.exitCode !== 0 && /Unknown engine type: \\?"rust\\?"/.test(run.stdout + run.stderr);
}

// ---- the commands ----------------------------------------------------------------------------------------------

/** Writes that build each brain, in order. Their outcome is reported, never compared. */
const SETUP: string[][] = [
  ['import', FIXTURE, '--no-embed', '--json'],
  ['extract', 'all', '--source', 'db', '--json'],
];

/** Every read command with `--json` that runs keyless on the fixture. */
/**
 * The one `updated_at` every page of every brain takes after setup (see `stampOnce`): six days before this file
 * loads, in microseconds. `anomalies` reads the pages touched on a target day, so it names this day.
 */
const STAMP_MS = Date.now() - 6 * 86_400_000;
const STAMP_DAY = new Date(STAMP_MS).toISOString().slice(0, 10);

const COMMANDS: string[][] = [
  ['get', 'people/alice-example', '--json'],
  ['get', 'companies/acme-example', '--json'],
  ['list', '--json'],
  ['list', '--type', 'person', '--json'],
  ['list', '--tag', 'search', '--json'],
  ['find', 'people/*', '--json'],
  ['find', 'acme', '--json'],
  ['search', 'keyword', '--match', 'keyword', '--json'],
  ['search', 'graph memory', '--match', 'keyword', '--json'],
  ['search-exact', 'graph memory', '--json'],
  ['query', 'keyword ranking', '--no-expand', '--json'],
  ['tags', 'people/alice-example', '--json'],
  ['links', 'people/alice-example', '--json'],
  ['backlinks', 'companies/acme-example', '--json'],
  ['link-sources', '--json'],
  ['graph', 'people/alice-example', '--depth', '2', '--json'],
  ['wanted', '--json'],
  ['timeline', 'companies/acme-example', '--json'],
  ['history', 'people/alice-example', '--json'],
  ['whois', 'alice', '--json'],
  ['orphans', '--json'],
  ['rank-entities', '--json'],
  ['entity', 'Alice Example', '--json'],
  ['recall', 'people/alice-example', '--json'],
  ['salience', '--json'],
  ['anomalies', '--since', STAMP_DAY, '--json'],
  ['day', '--date', '2026-03-02', '--json'],
  ['on-this-day', '--date', '2026-03-02', '--json'],
  ['since', '--date', '2026-01-01', '--json'],
  ['last-seen', '--entity', 'people/alice-example', '--json'],
  ['stats', '--json'],
  ['stats', '--by', 'source,type', '--json'],
  ['health', '--json'],
  ['sources', 'list', '--json'],
  ['whoami', '--json'],
  ['extraction-pending', '--json'],
  ['whoknows', 'search', '--json'],
];

type State = 'equal' | 'refused' | 'diverged' | 'no-engine';
interface Row { command: string; state: State; note: string }
const table: Row[] = [];
const setupRows: Row[] = [];
let rustArm: 'on' | 'no-engine' = 'on';

const label = (args: string[]) => args.map((a) => (a === FIXTURE ? '<fixture>' : a === STAMP_DAY ? '<stamp day>' : /\s/.test(a) ? JSON.stringify(a) : a)).join(' ');

interface SetupResult { rows: Row[]; useMirror: boolean; arm: 'on' | 'no-engine' }

/**
 * Runs each setup write on the PGLite and Rust brains (`rustExtra` applies to the Rust child only), and on the mirror
 * after each write the Rust brain completed. A PGLite or mirror failure throws: the fixture itself is broken.
 */
async function runSetup(set: Record<BrainName, Brain>, setup: string[][], rustExtra: CliExtra = {}): Promise<SetupResult> {
  const rows: Row[] = [];
  let mirrorOnly = false;
  let arm: SetupResult['arm'] = 'on';
  for (const args of setup) {
    const [pg, rust] = await Promise.all([cli(set.pglite, args), cli(set.rust, args, rustExtra)]);
    if (pg.exitCode !== 0) throw new Error(`PGLite setup ${label(args)} failed (${pg.exitCode}): ${pg.stdout}\n${pg.stderr}`);
    if (engineMissing(rust)) { arm = 'no-engine'; rows.push({ command: label(args), state: 'no-engine', note: 'the CLI has no rust engine value' }); continue; }
    if (rust.exitCode === 0) {
      const mirror = await cli(set.mirror, args);
      if (mirror.exitCode !== 0) throw new Error(`mirror setup ${label(args)} failed (${mirror.exitCode}): ${mirror.stdout}\n${mirror.stderr}`);
    } else {
      mirrorOnly = true;
    }
    const member = refusedMember(rust);
    rows.push({ command: label(args), state: rust.exitCode === 0 ? 'equal' : member ? 'refused' : 'diverged', note: rust.exitCode === 0 ? 'ran' : member ?? rust.stdout.slice(0, 300) + rust.stderr.slice(0, 300) });
  }
  if (mirrorOnly && arm === 'on') rows.push(await compareHeldPages(set.rust, set.mirror));
  return { rows, useMirror: mirrorOnly, arm };
}

/** The setup row that compares the pages the Rust brain and the mirror hold after a refused setup write. */
const HELD_PAGES = 'pages held by the Rust brain and the mirror';

/** Every page a brain holds (soft-deleted and needs_rederive-marked ones too) as sorted `source_id:slug`, read in process after the CLI exited. */
async function heldPages(brain: Brain): Promise<string[]> {
  if (!existsSync(brain.db)) return [];
  if (brain.backend === 'rust') {
    const store = await openRustStore(await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } }), brain.db);
    try {
      // By id, not listPages: a listing hides pages a purge marked needs_rederive, and this inventory must not. Page ids
      // are serial, so every page these small brains hold has an id far below the bound; one near it fails loudly.
      const BOUND = 10_000;
      const refs = await store.brain.listPageRefsByIds({ ids: Array.from({ length: BOUND }, (_, i) => i + 1) }) as Array<{ id: number; source_id: string; slug: string }>;
      if (refs.some((r) => Number(r.id) > BOUND / 2)) throw new Error(`held-page inventory: a page id above ${BOUND / 2}; raise the bound`);
      return refs.map((p) => `${p.source_id}:${p.slug}`).sort();
    } finally {
      await store.close();
    }
  }
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: brain.db });
  try {
    return (await engine.executeRaw<{ source_id: string; slug: string }>('SELECT source_id, slug FROM pages')).map((p) => `${p.source_id}:${p.slug}`).sort();
  } finally {
    await engine.disconnect();
  }
}

/**
 * After a refused setup write the mirror is the reference only when it holds exactly the pages the Rust brain holds
 * (count and slugs). Otherwise the row is diverged: the setup test fails, and so does every read.
 */
async function compareHeldPages(rust: Brain, mirror: Brain): Promise<Row> {
  const [held, mirrored] = await Promise.all([heldPages(rust), heldPages(mirror)]);
  const pages = (n: number) => `${n} page${n === 1 ? '' : 's'}`;
  if (held.length === mirrored.length && held.every((slug, i) => slug === mirrored[i])) {
    return { command: HELD_PAGES, state: 'equal', note: `the Rust brain and the mirror hold the same ${pages(held.length)}` };
  }
  return { command: HELD_PAGES, state: 'diverged',
    note: `the Rust brain holds ${pages(held.length)} (${held.join(', ')}), the mirror holds ${pages(mirrored.length)} (${mirrored.join(', ')})` };
}

function printTable(): void {
  const lines = ['[rust cli parity] setup:', ...setupRows.map((r) => `  ${r.command} | ${r.state}${r.note ? ` (${r.note})` : ''}`),
    '[rust cli parity] commands:', ...table.map((r) => `  ${r.command} | ${r.state}${r.note ? ` (${r.note})` : ''}`)];
  const count = (s: State) => table.filter((r) => r.state === s).length;
  if (useMirror) lines.push('[rust cli parity] a Rust setup write was refused: reads were compared with the mirror (PGLite with the same completed writes)');
  lines.push(`[rust cli parity] ${count('equal')} equal, ${count('refused')} refused, ${count('diverged')} diverged, ${count('no-engine')} without a Rust engine`);
  console.log(lines.join('\n'));
}

test('the salience clock check holds only scores of the formula at a query time inside the CLI run', () => {
  // Pages imported within one second, read 2 s later by a CLI run that lasted 2 s (the shape of the fixture).
  const window: [number, number] = [Date.UTC(2026, 0, 2), Date.UTC(2026, 0, 2) + 2000];
  const queried = window[0] + 1000;
  const pages = [[0.2, 0], [0, 2], [0.6, 1]].map(([weight, takes], i) => ({ weight: weight!, takes: takes!, updated: window[0] - 2000 - 300 * i }));
  const stdout = (score: (p: (typeof pages)[number], at: number) => number, at = queried) => JSON.stringify(pages.map((p) => ({
    updated_at: new Date(p.updated).toISOString(), emotional_weight: p.weight, take_count: p.takes, score: score(p, at),
  })));
  const exact = (p: (typeof pages)[number], at: number) => p.weight * 5 + Math.log(1 + p.takes) + 1 / (1 + (at - p.updated) / DAY_MS);
  expect(salienceFitsOneClock(stdout(exact), window)).toBe(true);
  // A uniform error in every score moves the implied query time out of the run (2.3e-5 is about 2 s of a day).
  expect(salienceFitsOneClock(stdout((p, at) => exact(p, at) + 0.003), window)).toBe(false);
  expect(salienceFitsOneClock(stdout((p, at) => exact(p, at) - 1e-4), window)).toBe(false);
  // Scores of the formula at a time outside the run (another clock) fail; so does another halflife or one row's error.
  expect(salienceFitsOneClock(stdout(exact, window[1] + 60_000), window)).toBe(false);
  expect(salienceFitsOneClock(stdout((p, at) => p.weight * 5 + Math.log(1 + p.takes) + 2 / (2 + (at - p.updated) / DAY_MS)), window)).toBe(false);
  expect(salienceFitsOneClock(stdout((p, at) => exact(p, at) * (p === pages[1] ? 1 + 5e-8 : 1)), window)).toBe(false);
  expect(salienceFitsOneClock('[]', window)).toBe(false);
});

describe.skipIf(!HAVE_ADDON)('the CLI on a Rust brain answers like the CLI on a PGLite brain', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gb-rust-cli-parity-'));
    brains.pglite = makeBrain('pglite');
    brains.rust = makeBrain('rust');
    brains.mirror = makeBrain('pglite', 'mirror');
    const setup = await runSetup(brains, SETUP);
    setupRows.push(...setup.rows);
    useMirror = setup.useMirror;
    rustArm = setup.arm;
    if (rustArm === 'on') await stampOnce();
  }, 600_000);

  afterAll(() => {
    printTable();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test('setup never ends in an untyped Rust failure', () => {
    expect(setupRows.filter((r) => r.state === 'diverged')).toEqual([]);
  });

  test('the CLI selects the Rust engine (a build without it must fail here, not pass as no-engine)', () => {
    // The addon is present (this block skips without it), so every setup row ran on the Rust brain.
    expect(rustArm).toBe('on');
    expect(setupRows.filter((r) => r.state === 'no-engine')).toEqual([]);
  });

  for (const args of COMMANDS) {
    test(label(args), async () => {
      const [pg, rust] = await Promise.all([cli(brains.pglite, args), rustArm === 'on' ? cli(brains.rust, args) : Promise.resolve(null)]);
      const pgJson = parseJson(pg.stdout);
      // The PGLite answer is the reference: it must succeed with JSON on stdout.
      expect({ exitCode: pg.exitCode, json: pgJson !== undefined, stderr: pg.exitCode === 0 ? '' : pg.stderr }).toEqual({ exitCode: 0, json: true, stderr: '' });
      if (!rust) {
        // No Rust arm at all: the setup tests fail on this; only the PGLite half runs here.
        table.push({ command: label(args), state: 'no-engine', note: '' });
        return;
      }
      if (engineMissing(rust)) {
        // Setup selected the Rust engine, so this command losing it is a dispatch failure of the command itself.
        table.push({ command: label(args), state: 'no-engine', note: 'this command lost Rust engine selection' });
        throw new Error(`${label(args)}: the CLI reported an unknown Rust engine for this command although setup selected it (exit ${rust.exitCode})\n${(rust.stdout + rust.stderr).slice(0, 300)}`);
      }
      const held = setupRows.find((r) => r.command === HELD_PAGES && r.state === 'diverged');
      if (held) {
        // The mirror lacks pages the Rust brain holds: no read can be compared with it.
        table.push({ command: label(args), state: 'diverged', note: 'the mirror does not hold the pages the Rust brain holds' });
        throw new Error(`${label(args)}: not compared, a refused setup write left different pages: ${held.note}`);
      }
      const member = refusedMember(rust);
      if (member) {
        table.push({ command: label(args), state: 'refused', note: member });
        return;
      }
      const ref = useMirror ? await cli(brains.mirror, args) : pg;
      const refBrain = useMirror ? brains.mirror : brains.pglite;
      const want = normalizeStdout(ref.stdout, pathsOf(refBrain));
      const got = normalizeStdout(rust.stdout, pathsOf(brains.rust));
      const difference = firstByteDifference(want.text, got.text);
      const equal = rust.exitCode === ref.exitCode && difference === '' && decayedAgree(args, ref, rust, want.decayed, got.decayed);
      const notes = [useMirror ? 'vs mirror' : '', equal && ref.exitCode !== 0 ? `both exit ${ref.exitCode}` : '', equal ? '' : `exit ${rust.exitCode}`].filter(Boolean);
      table.push({ command: label(args), state: equal ? 'equal' : 'diverged', note: notes.join(', ') });
      // A wrong answer is never acceptable: the Rust brain refuses with a typed refusal or prints exactly the same bytes.
      if (!equal) {
        throw new Error(`${label(args)}: Rust stdout differs from the ${useMirror ? 'mirror' : 'PGLite'} stdout (exit ${rust.exitCode} vs ${ref.exitCode})\n${difference || `clock-decayed values differ: reference ${JSON.stringify(want.decayed)}, Rust ${JSON.stringify(got.decayed)}`}`);
      }
    }, 240_000);
  }
});

/**
 * One stamp for every page of every brain: each page's `updated_at` becomes `STAMP_MS`, six days before the
 * commands run, written through the typed `restorePageUpdatedAt` member each engine has. Without it the brains keep
 * the wall-clock stamps their own imports wrote, seconds apart because the imports run side by side, and salience's
 * decayed scores differ by that skew and not by anything an engine does. Six days of age also keep the scores steady
 * against the half second or less between the two command processes reading "now" (PGLite starts more slowly): at
 * that age a 0.5 s gap moves a decayed score by under one part in a million. Every page is read back to prove it took
 * the stamp.
 */
async function stampOnce(): Promise<void> {
  const stampUs = (BigInt(STAMP_MS) * 1000n).toString();
  const stampIso = new Date(STAMP_MS).toISOString();
  const rust = openRustEngine({ addon: await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } }), databasePath: brains.rust.db });
  await rust.connect({ engine: 'rust', database_path: brains.rust.db } as never);
  const engines: Array<[string, Pick<PGLiteEngine, 'listPages' | 'restorePageUpdatedAt' | 'disconnect'>]> = [['rust', rust]];
  for (const name of ['pglite', 'mirror'] as const) {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: brains[name].db });
    engines.push([name, engine]);
  }
  try {
    for (const [name, engine] of engines) {
      for (const page of await engine.listPages({ limit: 10_000 })) await engine.restorePageUpdatedAt(page.id, stampUs);
      const left = (await engine.listPages({ limit: 10_000 })).filter((page) => (page.updated_at as Date).toISOString() !== stampIso);
      if (left.length > 0) throw new Error(`stampOnce: ${left.length} ${name} pages did not take the stamp`);
    }
  } finally {
    for (const [, engine] of engines) await engine.disconnect();
  }
}

// ---- a refused setup write: the mirror must hold what the Rust brain holds ------------------------------------------

/**
 * The mirror is a fair reference only while it holds the pages the Rust brain holds. A setup write the Rust brain
 * refused after it already wrote some pages (master keeps the pages a failed import wrote) leaves pages the mirror never
 * got, so every read compared with the mirror would compare different data. These cases refuse a real Rust import on
 * its Nth page write (test/helpers/rust-cli-parity-refuse-preload.ts) and check what the setup reports.
 */
const REFUSE_PRELOAD = join(ROOT, 'test', 'helpers', 'rust-cli-parity-refuse-preload.ts');
const SMALL_FIXTURE_PAGES: Array<[string, string]> = [
  ['people/aaa-example.md', '---\ntitle: Aaa Example\ntype: person\n---\nAaa Example is a person.\n'],
  ['people/bbb-example.md', '---\ntitle: Bbb Example\ntype: person\n---\nBbb Example is a person.\n'],
  ['companies/ccc-example.md', '---\ntitle: Ccc Example\ntype: company\n---\nCcc Example is a company.\n'],
];

describe.skipIf(!HAVE_ADDON)('a refused Rust setup write is compared with a mirror that holds the same pages', () => {
  let saved = '';
  let fixture = '';
  beforeAll(() => {
    saved = root;
    root = mkdtempSync(join(tmpdir(), 'gb-rust-cli-parity-refused-'));
    fixture = join(root, 'fixture');
    for (const [path, text] of SMALL_FIXTURE_PAGES) {
      mkdirSync(join(fixture, path, '..'), { recursive: true });
      writeFileSync(join(fixture, path), text);
    }
  });
  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = saved;
  });

  async function refusedImport(name: string, refuseAt: number): Promise<SetupResult & { set: Record<BrainName, Brain> }> {
    const set = { pglite: makeBrain('pglite', `${name}-pglite` as BrainName), rust: makeBrain('rust', `${name}-rust` as BrainName),
      mirror: makeBrain('pglite', `${name}-mirror` as BrainName) } as Record<BrainName, Brain>;
    const setup = await runSetup(set, [['import', fixture, '--no-embed', '--json']],
      { preload: REFUSE_PRELOAD, env: { GBRAIN_TEST_PARITY_REFUSE_PUT_AT: String(refuseAt) } });
    return { ...setup, set };
  }

  test('an import refused after it wrote a page the mirror lacks is a diverged setup row (the setup test and every read fail on it)', async () => {
    const setup = await refusedImport('partial', 2);
    expect(setup.useMirror).toBe(true);
    expect(setup.rows.map((r) => r.state)).toEqual(['refused', 'diverged']);
    expect(setup.rows[0]!.note).toBe('putPage');
    expect(setup.rows[1]!.note).toMatch(/^the Rust brain holds 1 page \(default:\S+\), the mirror holds 0 pages \(\)$/);
  }, 240_000);

  test('a page the refused import wrote still counts when the store hides it from listings (needs_rederive)', async () => {
    const { set } = await refusedImport('marked', 2);
    const store = await openRustStore(await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } }), set.rust.db);
    try {
      const [written] = await store.brain.listPages({ includeDeleted: true, limit: 10 }) as Array<{ id: number }>;
      expect(written).toBeDefined();
      await store.brain.markNeedsRederive({ table: 'pages', ids: [String(written!.id)], reason: 'parity-harness-test', hiddenNow: [] });
      // The listing now hides the page; the held-page inventory must not.
      expect(await store.brain.listPages({ includeDeleted: true, limit: 10 })).toEqual([]);
    } finally {
      await store.close();
    }
    const row = await compareHeldPages(set.rust, set.mirror);
    expect([row.state, row.note.replace(/\(default:\S+\)/, '(default:<slug>)')])
      .toEqual(['diverged', 'the Rust brain holds 1 page (default:<slug>), the mirror holds 0 pages ()']);
  }, 240_000);

  test('an import refused before it wrote any page leaves the Rust brain equal to the (empty) mirror', async () => {
    const setup = await refusedImport('none', 1);
    expect(setup.useMirror).toBe(true);
    expect(setup.rows.map((r) => [r.state, r.note])).toEqual([['refused', 'putPage'], ['equal', 'the Rust brain and the mirror hold the same 0 pages']]);
  }, 240_000);
});

// ---- whoami `shared` on brains with members, tokens and sign-in apps ----------------------------------------------

/**
 * What a brain holds for whoami's `shared` (access/serves.ts brainShared): the owner member, members (a disabled or
 * removed one does not count), tokens bound to a member (a revoked one does not count) and OAuth clients bound to a
 * member (a deleted one does not count). Token expiry plays no part.
 */
interface SharedSeed {
  owner?: string;
  members?: Array<{ id: string; disabled?: boolean; tombstoned?: boolean }>;
  tokens?: Array<{ name: string; member: string | null; revoked?: boolean }>;
  clients?: Array<{ id: string; member: string | null; deleted?: boolean }>;
}

const OWNER = 'owner-a';
/** Each case, the seed, and the `shared` PGLite answers for it. */
const SHARED_CASES: Array<{ name: string; seed: SharedSeed; shared: boolean }> = [
  { name: 'an empty brain', seed: {}, shared: false },
  {
    name: 'only the owner and its own credentials', shared: false,
    seed: { owner: OWNER, members: [{ id: OWNER }], tokens: [{ name: 'own-token', member: OWNER }], clients: [{ id: 'own-app', member: OWNER }] },
  },
  {
    name: 'other holders that are all disabled, removed, revoked, deleted or unbound', shared: false,
    seed: {
      owner: OWNER,
      members: [{ id: OWNER }, { id: 'bob-example', disabled: true }, { id: 'carol-example', tombstoned: true }],
      tokens: [{ name: 'bob-token', member: 'bob-example', revoked: true }, { name: 'free-token', member: null }],
      clients: [{ id: 'bob-app', member: 'bob-example', deleted: true }, { id: 'free-app', member: null }],
    },
  },
  { name: 'an enabled member besides the owner', shared: true, seed: { owner: OWNER, members: [{ id: OWNER }, { id: 'bob-example' }] } },
  { name: 'an enabled member and no owner named', shared: true, seed: { members: [{ id: OWNER }] } },
  {
    name: 'a live token bound to another member', shared: true,
    seed: { owner: OWNER, members: [{ id: OWNER }, { id: 'bob-example', disabled: true }], tokens: [{ name: 'bob-token', member: 'bob-example' }] },
  },
  {
    name: 'a live sign-in app bound to another member', shared: true,
    seed: { owner: OWNER, members: [{ id: OWNER }, { id: 'carol-example', tombstoned: true }], clients: [{ id: 'carol-app', member: 'carol-example' }] },
  },
];

/** Writes the seed into a PGLite brain the CLI already created, through SQL on an in-process engine. */
async function seedPglite(db: string, seed: SharedSeed): Promise<void> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: db });
  try {
    if (seed.owner) await engine.setConfig(OWNER_MEMBER_KEY, seed.owner);
    for (const m of seed.members ?? []) {
      await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [m.id]);
      if (m.disabled) await engine.executeRaw('UPDATE access_members SET disabled_at = now() WHERE id = $1', [m.id]);
      if (m.tombstoned) await engine.executeRaw('UPDATE access_members SET tombstoned_at = now() WHERE id = $1', [m.id]);
    }
    for (const t of seed.tokens ?? []) {
      await engine.executeRaw('INSERT INTO access_tokens (name, token_hash, member_id, revoked_at) VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END)',
        [t.name, `hash-${t.name}`, t.member, t.revoked === true]);
    }
    for (const c of seed.clients ?? []) {
      await engine.executeRaw('INSERT INTO oauth_clients (client_id, client_name, member_id, deleted_at) VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END)',
        [c.id, c.id, c.member, c.deleted === true]);
    }
  } finally {
    await engine.disconnect();
  }
}

/** Writes the same seed into a Rust brain through the store's typed writes, before any CLI opens it. */
async function seedRust(db: string, seed: SharedSeed): Promise<void> {
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } });
  const store = await openRustStore(addon, db);
  const b = store.brain;
  const now = new Date().toISOString();
  try {
    if (seed.owner) await b.setConfig(OWNER_MEMBER_KEY, seed.owner);
    for (const m of seed.members ?? []) {
      await b.insertAccessMember({ id: m.id });
      if (m.disabled) await b.setAccessMemberDisabled(m.id, true);
      if (m.tombstoned) await b.tombstoneAccessMember(m.id);
    }
    for (const t of seed.tokens ?? []) {
      await b.insertAccessToken({ name: t.name, token_hash: `hash-${t.name}`, member_id: t.member, revoked_at: t.revoked ? now : null });
    }
    for (const c of seed.clients ?? []) {
      await b.insertOauthClient({ client_id: c.id, client_name: c.id, member_id: c.member, deleted_at: c.deleted ? now : null });
    }
  } finally {
    await store.close();
  }
}

/**
 * `whoami --json` on a Rust brain prints the same bytes as on a PGLite brain holding the same members, tokens and
 * sign-in apps, for `shared` false and true. Each brain's own temp path is the only text replaced.
 */
describe.skipIf(!HAVE_ADDON)('whoami on a Rust brain reports shared exactly as PGLite does', () => {
  let sharedRoot = '';
  beforeAll(() => { sharedRoot = mkdtempSync(join(tmpdir(), 'gb-rust-whoami-shared-')); });
  afterAll(() => { if (sharedRoot) rmSync(sharedRoot, { recursive: true, force: true }); });

  SHARED_CASES.forEach((c, i) => {
    test(`whoami --json, ${c.name} (shared ${c.shared})`, async () => {
      const prev = root;
      root = join(sharedRoot, `case-${i}`);
      try {
        const pg = makeBrain('pglite');
        const rust = makeBrain('rust');
        // The CLI creates the PGLite schema; the Rust store creates its own when it opens.
        const init = await cli(pg, ['whoami', '--json']);
        expect({ exitCode: init.exitCode, stderr: init.exitCode === 0 ? '' : init.stderr }).toEqual({ exitCode: 0, stderr: '' });
        await seedPglite(pg.db, c.seed);
        await seedRust(rust.db, c.seed);
        const [pgRun, rustRun] = await Promise.all([cli(pg, ['whoami', '--json']), cli(rust, ['whoami', '--json'])]);
        expect(pgRun.exitCode).toBe(0);
        expect((parseJson(pgRun.stdout) as { shared?: unknown }).shared).toBe(c.shared);
        const bytes = (run: Run, brain: Brain) => pathsOf(brain).reduce((text, [path, mark]) => text.split(path).join(mark), run.stdout);
        expect({ exitCode: rustRun.exitCode, stdout: bytes(rustRun, rust) }).toEqual({ exitCode: pgRun.exitCode, stdout: bytes(pgRun, pg) });
      } finally {
        root = prev;
      }
    }, 240_000);
  });
});
