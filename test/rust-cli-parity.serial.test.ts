/**
 * The agent-facing CLI on a Rust-engine brain against the same CLI on a PGLite brain.
 *
 * One synthetic fixture brain (test/fixtures/rust-cli-parity-brain, 20 pages with frontmatter, tags, aliases, links
 * and timeline lines) is written into two brains through the real CLI entry (`src/cli.ts`, one child process per
 * command): `import --no-embed`, then `extract all --source db`. One brain's config says `engine: 'pglite'`, the
 * other's says `engine: 'rust'` (the opt-in engine value). Then every read command below runs with `--json` on both
 * brains, and the parsed JSON is compared after what no two runs can share is normalised: time stamps, UUIDs, row ids
 * timings, clock-derived values and each brain's temp path (the rules of test/rust-engine-differential.test.ts),
 * and, in the named fields of the named commands only (`FRACTION_FIELDS`), two non-integer scores agree to one part in
 * a million (clock-decayed scores move between runs milliseconds apart); every other number, and any integer, compares
 * exactly. A date-time string is only masked at a named JSON path of a named command (`CLOCK_PATHS`), and only when it
 * lies in the interval that produced it (the setup, or the command, plus 2 s); elsewhere it is compared exactly.
 * Every one of those is a named entry of `MASKS` with its reason, and the summary says which fired and which hid a
 * real difference (a mask that hid nothing in any command is a candidate to drop).
 *
 * When a setup write is refused on the Rust brain (the typed refusal), the Rust brain does not hold the fixture, and
 * comparing its reads with the full PGLite brain would only report the missing pages. A third brain, the mirror,
 * is then the reference: a PGLite brain that ran only the setup writes the Rust brain completed. Both hold the same
 * data, so each read must still answer the same way (exit code and JSON); the table marks those rows `vs mirror`.
 * The full PGLite brain still runs every command, so the fixture and the command list stay checked.
 *
 * Each command ends in one of three states:
 *  - `equal`: the Rust brain printed the same JSON as the reference brain, value for value.
 *  - `refused`: the command failed with the typed `engine_capability_missing` refusal; the table names the member.
 *    NOT PROVEN: nothing was compared, so it is counted apart from `equal` and never as a pass.
 *  - `diverged`: anything else (other JSON, an untyped error, output that is not JSON). The test fails on it: a
 *    wrong answer is never acceptable.
 * A run where commands are refused or skipped would otherwise stay green, so the file also fails when a command listed in
 * `MUST_STAY_EQUAL` (the pinned commands, by name) is not `equal`: coverage cannot move from one command to another
 * unnoticed, and dropping a command from the list is an explicit edit. The summary prints refused, `no-engine` and
 * skipped commands as NOT PROVEN.
 *
 * Raw-byte checks (`RAW_CASES`): a fixed set of deterministic outputs (CLI JSON and text, an MCP tool result over a
 * real stdio session, markdown of a page) is compared as the exact bytes the PGLite brain and the Rust brain print, with
 * no mask and no tolerance (bytes, not decoded text: a byte-order mark or a bad UTF-8 sequence counts), and the PGLite
 * bytes are pinned in test/fixtures/rust-cli-parity-bytes/. Verification only reads those files; to rewrite them run
 * once with GBRAIN_TEST_UPDATE_GOLDENS=1 (the run then fails by design, and the next run, without the flag, verifies).
 *
 * A build whose CLI cannot select the Rust engine at all (it reports `Unknown engine type: "rust"`) has no Rust arm:
 * every command is listed as `no-engine` and only the PGLite half runs, so the fixture and the command list stay
 * checked. The table goes to stdout at the end of the file.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the agent-facing contract of the read commands, end to end (flag parsing, operation dispatch, engine
 *    members, JSON rendering), on a Rust brain.
 * 2. Fails when: a Rust member answers a command differently from PGLite (or from the mirror when a setup write was
 *    refused), or a refusal is untyped or a near answer. Doctor on a Rust brain is checked where its refused checks
 *    learn to warn (the capability-refusal slice), not here.
 * 3. Existing coverage: the engine parity suite (test/engine-parity/) compares single members in process; nothing
 *    compares whole CLI commands, where several members and the operation layer combine.
 * 4. Seams: none. It runs the real CLI and needs the addon `bun run rust:build` writes (or the file
 *    GBRAIN_TEST_RUST_ENGINE_ADDON names, as the engine parity suite reads it; the preload strips the operator's
 *    GBRAIN_RUST_ENGINE_ADDON); it skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an error).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const BYTES_DIR = join(ROOT, 'test', 'fixtures', 'rust-cli-parity-bytes');
const TARGET = detectAddonTarget();
const ADDON = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON || (TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '');
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${ADDON || 'no addon target'} does not exist; run bun run rust:build`);
}

type Backend = 'pglite' | 'rust';
interface Brain { backend: Backend; home: string; db: string; /** Working directory of its commands (default: the shared root). */ cwd?: string }
type BrainName = Backend | 'mirror';
/** `bytes` is stdout exactly as the child wrote it; `stdout` is the same bytes decoded (a byte-order mark is kept). */
interface Run { exitCode: number; stdout: string; stderr: string; bytes: Buffer }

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

async function cli(brain: Brain, args: string[]): Promise<Run> {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: brain.cwd ?? root, env: childEnv(brain), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, stderr, exitCode] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
  const bytes = Buffer.from(out);
  return { stdout: bytes.toString('utf8'), stderr, exitCode, bytes };
}

function makeBrain(backend: Backend, name: BrainName | string = backend, base = root): Brain {
  const home = join(base, name, 'home');
  const db = join(base, name, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: backend, database_path: db }));
  return { backend, home, db, ...(base === root ? {} : { cwd: base }) };
}

// ---- normalisation (what two runs cannot share) ----------------------------------------------------------------

/**
 * Every mask the JSON comparison applies, by name, with the reason it exists. A mask hides a difference, so each one
 * must name what no two runs can share; the summary lists which fired and which hid a real Rust-vs-reference difference.
 * The raw-byte checks below use none of them.
 */
const MASKS = {
  uuid: 'a UUID is minted at random in every run',
  'instant-string': 'a clock-generated date-time (CLOCK_PATHS: command and JSON path) inside the interval that produced it; any other date-time is compared exactly',
  // Kept unproven here: two PGLite brains agree on ids, but each engine numbers rows itself (test/engine-parity/search-reads.test.ts: "ids are serial and engine-dependent").
  'row-id': 'a serial id follows insert order, and each engine numbers its own rows',
  'clock-value': 'a timing, or a value read off the clock (days since a page changed), moves between two runs',
  'brain-path': 'the temp directory of each brain appears in paths and messages',
  'fraction-1e-6': 'a score that decays with the clock moves between runs milliseconds apart (only the fields FRACTION_FIELDS names, in the commands it names)',
} as const;
type MaskName = keyof typeof MASKS;
const MASK_NAMES = Object.keys(MASKS) as MaskName[];

/** What a comparison did with the masks: `off` disables some (to learn whether they mattered), `hits` counts firings. */
interface MaskUse {
  off: ReadonlySet<MaskName>; hits: Map<MaskName, number>;
  /** Whether the date-time `text` at JSON path `path` is this command's own clock (see CLOCK_PATHS). */
  clock: (path: string, text: string) => boolean;
}
const maskUse = (off: MaskName[] = [], clock: MaskUse['clock'] = () => false): MaskUse => ({ off: new Set(off), hits: new Map(), clock });
const fire = (use: MaskUse, name: MaskName): boolean => {
  if (use.off.has(name)) return false;
  use.hits.set(name, (use.hits.get(name) ?? 0) + 1);
  return true;
};

/**
 * The only numbers that may differ by one part in a million: clock-decayed scores, measured by running the command on
 * two PGLite brains imported at different times. Every other number of every command compares exactly, and integers
 * always do. Keyed by the command as `label()` prints it.
 */
const FRACTION_FIELDS: Record<string, readonly string[]> = {
  'salience --json': ['score'],
  'whoknows search --json': ['score', 'recency_decay', 'recency_factor'],
};

/**
 * The date-time strings that are a run's own clock, by command (as `label()` prints it) and JSON path (`$` the root,
 * `[]` any array element, `.name` a key), found by running the 19 pinned commands on the fixture brain: `setup` values
 * are written while the brains are built (an import time), `command` values are read off the clock by the command
 * itself. Nothing else is masked: a date-time anywhere else (a semantic date such as a timeline entry's `date`, or any
 * field of a command that is not listed) compares exactly. A command not pinned has no entry, so when the Rust engine
 * starts serving it, its own clock fields must be added here deliberately.
 */
const CLOCK_PATHS: Record<string, { setup?: readonly string[]; command?: readonly string[] }> = {
  'find people/* --json': { setup: ['$.pages[].updated_at'] },
  'find acme --json': { setup: ['$.pages[].updated_at'] },
  'timeline companies/acme-example --json': { setup: ['$[].created_at', '$[].last_written_at'] },
  'salience --json': { setup: ['$[].updated_at'] },
  'health --json': { command: ['$.computed_at'] },
};

/** How far outside its interval a clock value may lie (same machine, so only rounding): beyond it the value is compared. */
const INSTANT_SLACK_MS = 2_000;
/** From the start of the suite to the end of the setup writes: when every `setup` clock value was written. */
let setupFrom = Date.now();
let setupTo = Date.now();
const inInterval = (text: string, from: number, to: number): boolean => {
  const t = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(text) ? text.replace(' ', 'T') : `${text.replace(' ', 'T')}Z`);
  return Number.isFinite(t) && t >= from - INSTANT_SLACK_MS && t <= to + INSTANT_SLACK_MS;
};
/** The clock rule of one command: `commandFrom` is when its runs started; the interval ends when the comparison runs. */
const clockRule = (command: string, commandFrom: number): MaskUse['clock'] => (path, text) => {
  const rule = CLOCK_PATHS[command];
  if (rule?.setup?.includes(path)) return inInterval(text, setupFrom, setupTo);
  if (rule?.command?.includes(path)) return inInterval(text, commandFrom, Date.now());
  return false;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * A full wall-clock instant. The fixture holds calendar days only, so every such string is a run's clock. This also
 * covers every value under a created_at/updated_at/... key: a key-based mask was dropped because switching it off
 * changed no command (214 such values across 37 commands were all instants too), so a non-instant value under such a key
 * is now compared exactly.
 */
const INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;
/** Timings and values read off the clock (how long ago "now" a page changed). */
const CLOCK_KEY = /(^|_)(latency_ms|duration_ms|duration_s|elapsed_ms|took_ms|days_since_effective)$/;
/** Row ids: serial numbers that follow insert order, never the brain's content. */
const ID_KEY = /^(id|page_id|event_page_id|chunk_id)$/;

/** The JSON with run-specific values replaced; `paths` maps this brain's temp paths to a shared placeholder. */
function normalize(value: unknown, paths: Array<[string, string]>, use: MaskUse, key = '', path = '$'): unknown {
  if (value === null || value === undefined) return value === null ? null : '<undefined>';
  if (typeof value === 'string') {
    if (UUID.test(value) && fire(use, 'uuid')) return '<uuid>';
    if (INSTANT.test(value) && use.clock(path, value) && fire(use, 'instant-string')) return '<timestamp>';
    if (use.off.has('brain-path')) return value;
    return paths.reduce((text, [path, mark]) => {
      if (!text.includes(path)) return text;
      fire(use, 'brain-path');
      return text.split(path).join(mark);
    }, value);
  }
  if (typeof value === 'number') {
    if (ID_KEY.test(key) && fire(use, 'row-id')) return '<id>';
    if (CLOCK_KEY.test(key) && fire(use, 'clock-value')) return '<clock>';
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item, paths, use, key, `${path}[]`));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, normalize(obj[k], paths, use, k, `${path}.${k}`)]));
  }
  return value;
}

const pathsOf = (brain: Brain): Array<[string, string]> => [[brain.db, '<db>'], [brain.home, '<home>'], [root, '<root>']];

/**
 * Same normalised JSON. Only two non-integer numbers under one of the `fractions` keys (`FRACTION_FIELDS` of this
 * command) may differ, by one part in a million (the `fraction-1e-6` mask); every other number, string and the order
 * compare exactly.
 */
function same(a: unknown, b: unknown, use: MaskUse, fractions: readonly string[] = [], key = ''): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    if (a === b) return true;
    // An integer on either side is exact, even in a score field (1_000_000 is not 1_000_001; 3 is not 3.000001).
    if (!fractions.includes(key) || Number.isInteger(a) || Number.isInteger(b) || use.off.has('fraction-1e-6') || Math.abs(a - b) > 1e-6 * Math.max(Math.abs(a), Math.abs(b))) return false;
    return fire(use, 'fraction-1e-6');
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i], use, fractions, key));
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], use, fractions, k));
  }
  return a === b;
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
  ['anomalies', '--json'],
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

/**
 * `equal` and `diverged` are the only proofs. `refused` and `no-engine` are NOT PROVEN: nothing was compared, so they are
 * counted apart and never as a pass.
 */
type State = 'equal' | 'refused' | 'diverged' | 'no-engine';
const NOT_PROVEN: readonly State[] = ['refused', 'no-engine'];
interface Row { command: string; state: State; note: string }
const table: Row[] = [];
const setupRows: Row[] = [];
let rustArm: 'on' | 'no-engine' = 'on';

/**
 * The commands that must end `equal`, by name (`label()` of each COMMANDS entry). Measured 2026-12-01 on master
 * (d9766bf4fe) with the master addon: these 19 are equal, 18 other commands are refused, 0 diverged. A pinned command that
 * is refused, skipped or diverged fails the file, so coverage cannot move from one command to another unnoticed (a count
 * would let one command turn equal while another starts refusing). Add a command here when the Rust engine serves it; take
 * one out only with a reason in the PR. On that build the Rust brain holds NO fixture pages (the fixture import is refused
 * with `readLedgerSource`), so all 19 compare two empty brains: they prove the empty-brain answers and the command
 * plumbing, not page content. The raw-byte cases below run on a brain that holds data.
 */
const MUST_STAY_EQUAL: readonly string[] = [
  'find people/* --json',
  'find acme --json',
  'search keyword --match keyword --json',
  'search "graph memory" --match keyword --json',
  'query "keyword ranking" --no-expand --json',
  'tags people/alice-example --json',
  'link-sources --json',
  'timeline companies/acme-example --json',
  'salience --json',
  'anomalies --json',
  'day --date 2026-03-02 --json',
  'on-this-day --date 2026-03-02 --json',
  'since --date 2026-01-01 --json',
  'last-seen --entity people/alice-example --json',
  'stats --json',
  'stats --by source,type --json',
  'health --json',
  'whoami --json',
  'whoknows search --json',
];

/** Which masks changed a value (`fired`), and the commands in which switching one off made `equal` fail (`decisive`). */
const maskFired = new Map<MaskName, number>();
const maskDecisive = new Map<MaskName, string[]>();

const label = (args: string[]) => args.map((a) => (a === FIXTURE ? '<fixture>' : /\s/.test(a) ? JSON.stringify(a) : a)).join(' ');
const noteOf = (r: Row) => (r.note ? ` (${r.note})` : '');
const countOf = (rows: Row[], state: State) => rows.filter((r) => r.state === state).length;

function printTable(): void {
  const all = [...setupRows, ...table];
  const notProven = all.filter((r) => NOT_PROVEN.includes(r.state));
  const lines = ['[rust cli parity] setup:', ...setupRows.map((r) => `  ${r.command} | ${r.state}${noteOf(r)}`),
    '[rust cli parity] commands:', ...table.map((r) => `  ${r.command} | ${r.state}${noteOf(r)}`)];
  if (useMirror) lines.push('[rust cli parity] a Rust setup write was refused: reads were compared with the mirror (PGLite with the same completed writes)');
  const fixtureOnRust = !setupRows.some((r) => r.state !== 'equal');
  lines.push(`[rust cli parity] RESULT: ${countOf(table, 'equal')} equal (${MUST_STAY_EQUAL.length} pinned), ${countOf(table, 'diverged')} diverged, ${notProven.length} NOT PROVEN`
    + ` (${countOf(all, 'refused')} refused, ${countOf(all, 'no-engine')} without a Rust engine; setup writes included)`);
  if (!fixtureOnRust) lines.push('[rust cli parity] the Rust brain does NOT hold the fixture (a setup write was refused), so the equal commands compared two brains without the fixture pages');
  const unpinned = table.filter((r) => r.state === 'equal' && !MUST_STAY_EQUAL.includes(r.command));
  if (unpinned.length > 0) lines.push('[rust cli parity] equal but not pinned (add to MUST_STAY_EQUAL to keep them proven):', ...unpinned.map((r) => `  ${r.command}`));
  if (notProven.length > 0) {
    lines.push('[rust cli parity] NOT PROVEN (nothing was compared; these are not passes):', ...notProven.map((r) => `  ${r.command} | ${r.state}${noteOf(r)}`));
  }
  lines.push('[rust cli parity] masks (name: values changed | commands where switching it off makes the comparison fail):',
    ...MASK_NAMES.map((n) => `  ${n}: ${maskFired.get(n) ?? 0} | ${(maskDecisive.get(n) ?? []).length === 0 ? 'none' : (maskDecisive.get(n) ?? []).join('; ')}   -- ${MASKS[n]}`));
  console.log(lines.join('\n'));
}

describe.skipIf(!HAVE_ADDON)('the CLI on a Rust brain answers like the CLI on a PGLite brain', () => {
  beforeAll(async () => {
    setupFrom = Date.now();
    root = mkdtempSync(join(tmpdir(), 'gb-rust-cli-parity-'));
    brains.pglite = makeBrain('pglite');
    brains.rust = makeBrain('rust');
    brains.mirror = makeBrain('pglite', 'mirror');
    for (const args of SETUP) {
      const [pg, rust] = await Promise.all([cli(brains.pglite, args), cli(brains.rust, args)]);
      if (pg.exitCode !== 0) throw new Error(`PGLite setup ${label(args)} failed (${pg.exitCode}): ${pg.stdout}\n${pg.stderr}`);
      if (engineMissing(rust)) { rustArm = 'no-engine'; setupRows.push({ command: label(args), state: 'no-engine', note: 'the CLI has no rust engine value' }); continue; }
      if (rust.exitCode === 0) {
        const mirror = await cli(brains.mirror, args);
        if (mirror.exitCode !== 0) throw new Error(`mirror setup ${label(args)} failed (${mirror.exitCode}): ${mirror.stdout}\n${mirror.stderr}`);
      } else {
        useMirror = true;
      }
      const member = refusedMember(rust);
      setupRows.push({ command: label(args), state: rust.exitCode === 0 ? 'equal' : member ? 'refused' : 'diverged', note: rust.exitCode === 0 ? 'ran' : member ?? rust.stdout.slice(0, 300) + rust.stderr.slice(0, 300) });
    }
    setupTo = Date.now();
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
      const commandFrom = Date.now();
      const [pg, rust] = await Promise.all([cli(brains.pglite, args), rustArm === 'on' ? cli(brains.rust, args) : Promise.resolve(null)]);
      const pgJson = parseJson(pg.stdout);
      // The PGLite answer is the reference: it must succeed with JSON on stdout.
      expect({ exitCode: pg.exitCode, json: pgJson !== undefined, stderr: pg.exitCode === 0 ? '' : pg.stderr }).toEqual({ exitCode: 0, json: true, stderr: '' });
      if (!rust || engineMissing(rust)) {
        table.push({ command: label(args), state: 'no-engine', note: '' });
        return;
      }
      const member = refusedMember(rust);
      if (member) {
        table.push({ command: label(args), state: 'refused', note: member });
        return;
      }
      const ref = useMirror ? await cli(brains.mirror, args) : pg;
      const refBrain = useMirror ? brains.mirror : brains.pglite;
      const asJson = (run: Run, brain: Brain, use: MaskUse) => {
        const json = parseJson(run.stdout);
        return normalize(json === undefined ? `${run.stdout}\n${run.stderr}` : json, pathsOf(brain), use);
      };
      /** The comparison with the named masks switched off (none: the real one). */
      const compare = (off: MaskName[]) => {
        const use = maskUse(off, clockRule(label(args), commandFrom));
        const want = { exitCode: ref.exitCode, json: asJson(ref, refBrain, use) };
        const got = { exitCode: rust.exitCode, json: asJson(rust, brains.rust, use) };
        return { use, want, got, equal: got.exitCode === want.exitCode && same(got.json, want.json, use, FRACTION_FIELDS[label(args)] ?? []) };
      };
      const main = compare([]);
      const { want, got, equal } = main;
      if (equal) {
        for (const [name, n] of main.use.hits) {
          maskFired.set(name, (maskFired.get(name) ?? 0) + n);
          // Switch this mask off alone: when the commands stop being equal, it hid a real difference here.
          if (!compare([name]).equal) maskDecisive.set(name, [...(maskDecisive.get(name) ?? []), label(args)]);
        }
      }
      const notes = [useMirror ? 'vs mirror' : '', equal && ref.exitCode !== 0 ? `both exit ${ref.exitCode}` : '', equal ? '' : `exit ${rust.exitCode}`].filter(Boolean);
      table.push({ command: label(args), state: equal ? 'equal' : 'diverged', note: notes.join(', ') });
      // A wrong answer is never acceptable: the Rust brain refuses with a typed refusal or answers exactly.
      if (!equal) expect(got).toEqual(want);
    }, 240_000);
  }

  test('every pinned command ends equal (refused and skipped commands are NOT PROVEN, not passes)', () => {
    // Every command test above ran (a name filter that skipped some would leave a short table).
    expect({ commandsRun: table.length, commandsListed: COMMANDS.length }).toEqual({ commandsRun: COMMANDS.length, commandsListed: COMMANDS.length });
    // A pinned name that is no command (a typo, or a command renamed) pins nothing.
    expect(MUST_STAY_EQUAL.filter((name) => !COMMANDS.some((args) => label(args) === name))).toEqual([]);
    const notEqual = MUST_STAY_EQUAL.map((name) => ({ name, state: table.find((r) => r.command === name)?.state ?? 'missing' })).filter((r) => r.state !== 'equal');
    if (notEqual.length > 0) {
      throw new Error(`${notEqual.length} of ${MUST_STAY_EQUAL.length} pinned commands are not equal any more: ${notEqual.map((r) => `${r.name} (${r.state}${noteOf(table.find((t) => t.command === r.name) ?? { command: '', state: 'equal', note: '' })})`).join('; ')}`);
    }
  });
});

// ---- raw bytes: no mask, no tolerance -------------------------------------------------------------------------------

type RawKind = 'cli-json' | 'cli-text' | 'mcp-call' | 'mcp-stdio' | 'markdown';
/**
 * One deterministic output. `args` is a CLI command; `tool` is an MCP tool called over a real stdio `gbrain serve`
 * session. `id` names the pinned file test/fixtures/rust-cli-parity-bytes/<id>.stdout.
 */
interface RawCase { id: string; kind: RawKind; args?: string[]; tool?: { name: string; args: Record<string, unknown> } }

/**
 * The seeded brain both engines hold: written in process through the same typed engine calls (the CLI cannot write to a
 * Rust brain on this build), then read by the real CLI. No clock, id or random value reaches any command below.
 */
const SEED_PAGES = [
  { slug: 'people/alice-example', type: 'person', title: 'Alice Example', body: 'Alice Example builds graph memory and keyword ranking at Acme Example.', tags: ['search', 'founder'] },
  { slug: 'people/bob-example', type: 'person', title: 'Bob Example', body: 'Bob Example reviews keyword ranking work.', tags: ['search'] },
  { slug: 'companies/acme-example', type: 'company', title: 'Acme Example', body: 'Acme Example ships a graph memory product.', tags: ['company'] },
];

const RAW_CASES: RawCase[] = [
  // CLI JSON
  { id: 'cli-json-tags', kind: 'cli-json', args: ['tags', 'people/alice-example', '--json'] },
  { id: 'cli-json-stats', kind: 'cli-json', args: ['stats', '--json'] },
  { id: 'cli-json-stats-by-source-type', kind: 'cli-json', args: ['stats', '--by', 'source,type', '--json'] },
  { id: 'cli-json-link-sources', kind: 'cli-json', args: ['link-sources', '--json'] },
  // CLI text
  { id: 'cli-text-tags', kind: 'cli-text', args: ['tags', 'people/alice-example'] },
  { id: 'cli-text-stats-by-source-type', kind: 'cli-text', args: ['stats', '--by', 'source,type'] },
  { id: 'cli-text-stats', kind: 'cli-text', args: ['stats'] },
  { id: 'cli-text-whoknows-no-match', kind: 'cli-text', args: ['whoknows', 'search'] },
  // MCP tool result through `gbrain call` (the trusted local MCP dispatch: same handler, no transport)
  { id: 'mcp-call-get-stats', kind: 'mcp-call', args: ['call', 'get_stats', '{}'] },
  { id: 'mcp-call-get-tags', kind: 'mcp-call', args: ['call', 'get_tags', '{"slug":"people/alice-example"}'] },
  // MCP tool result over a real stdio session: a Rust brain refuses every remote caller (access_control), so NOT PROVEN there
  { id: 'mcp-stdio-get-stats', kind: 'mcp-stdio', tool: { name: 'get_stats', args: {} } },
  { id: 'mcp-stdio-get-tags', kind: 'mcp-stdio', tool: { name: 'get_tags', args: { slug: 'people/alice-example' } } },
  // Markdown of a page: a Rust brain refuses `get` (readPageSnapshot) and `export` (executeRaw), so NOT PROVEN there
  { id: 'markdown-get-person', kind: 'markdown', args: ['get', 'people/alice-example'] },
  { id: 'markdown-get-company', kind: 'markdown', args: ['get', 'companies/acme-example'] },
];

/**
 * The raw cases that must end `equal`, by id. Measured 2026-12-01 on master (d9766bf4fe) with the master addon. The
 * `mcp-stdio` and `markdown` cases are not listed because that build refuses them on a Rust brain; their pinned PGLite
 * bytes still hold, they print as NOT PROVEN, and a build that starts serving them must add them here.
 */
const RAW_MUST_STAY_EQUAL: readonly string[] = [
  'cli-json-tags', 'cli-json-stats', 'cli-json-stats-by-source-type', 'cli-json-link-sources',
  'cli-text-tags', 'cli-text-stats-by-source-type', 'cli-text-stats', 'cli-text-whoknows-no-match',
  'mcp-call-get-stats', 'mcp-call-get-tags',
];

interface RawRow { id: string; kind: RawKind; state: State; note: string }
const rawRows: RawRow[] = [];
const goldenPath = (c: RawCase) => join(BYTES_DIR, `${c.id}.stdout`);
/**
 * GBRAIN_TEST_UPDATE_GOLDENS=1 rewrites the pinned files from the PGLite brain and compares nothing else: the run ends
 * in a failure (`goldensRewritten`) so an inherited flag can never turn a verification green. Run again without it.
 */
const updateGoldens = process.env.GBRAIN_TEST_UPDATE_GOLDENS === '1';
let goldensRewritten = 0;

function printRaw(): void {
  const notProven = rawRows.filter((r) => NOT_PROVEN.includes(r.state));
  const kinds = [...new Set(RAW_CASES.map((c) => c.kind))];
  const per = (kind: RawKind) => `${kind} ${rawRows.filter((r) => r.kind === kind && r.state === 'equal').length}/${rawRows.filter((r) => r.kind === kind).length} equal`;
  console.log(['[rust cli parity bytes] raw bytes, no mask, no tolerance (seeded brain, PGLite vs Rust):',
    ...rawRows.map((r) => `  ${r.id} | ${r.state}${r.note ? ` (${r.note})` : ''}`),
    `[rust cli parity bytes] RESULT: ${rawRows.filter((r) => r.state === 'equal').length} equal, ${rawRows.filter((r) => r.state === 'diverged').length} diverged, ${notProven.length} NOT PROVEN`,
    `[rust cli parity bytes] per kind: ${kinds.map(per).join('; ')} (${RAW_MUST_STAY_EQUAL.length} cases pinned by id)`,
    ...(notProven.length > 0 ? ['[rust cli parity bytes] NOT PROVEN (the Rust bytes were not compared; the PGLite bytes are still pinned):', ...notProven.map((r) => `  ${r.id} | ${r.state}${r.note ? ` (${r.note})` : ''}`)] : []),
    '[rust cli parity bytes] masks fired: none (this comparison has no mask)'].join('\n'));
}

/** Writes the seed into a brain through the typed engine members both engines serve (no executeRaw). */
async function seedBrain(engine: { putPage: Function; sealChunks: Function; addTag: Function; addLink: Function; addTimelineEntry: Function }): Promise<void> {
  for (const page of SEED_PAGES) {
    await engine.putPage(page.slug, { type: page.type, title: page.title, compiled_truth: page.body, timeline: '' });
    await engine.sealChunks(page.slug, [{ chunk_index: 0, chunk_text: page.body, chunk_source: 'compiled_truth' }]);
    for (const tag of page.tags) await engine.addTag(page.slug, tag);
  }
  await engine.addLink('people/alice-example', 'companies/acme-example', 'works at', 'works_at', 'manual');
  await engine.addTimelineEntry('companies/acme-example', { date: '2026-03-02', source: 'fixture', summary: 'Acme launch', detail: '' });
}

/** One MCP tool call over a stdio `gbrain serve` session on the brain: the text of the result, byte for byte. */
async function mcpStdio(brain: Brain, tool: { name: string; args: Record<string, unknown> }): Promise<Run> {
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', 'run', CLI, 'serve'], cwd: brain.cwd ?? root, env: childEnv(brain), stderr: 'ignore' });
  const client = new Client({ name: 'gbrain-rust-cli-parity-bytes', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const result = (await client.callTool({ name: tool.name, arguments: tool.args })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    const text = (result.content ?? []).map((c) => c.text ?? '').join('');
    return { exitCode: result.isError ? 1 : 0, stdout: text, stderr: '', bytes: Buffer.from(text, 'utf8') };
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
}

/** A typed refusal: as JSON on stdout, or (text commands) as the `Error [engine_capability_missing]` line on stderr. */
function rawRefusal(run: Run): string | null {
  const json = refusedMember(run);
  if (json) return json;
  if (run.exitCode === 0 || !/\[engine_capability_missing\]/.test(run.stderr)) return null;
  return /does not support (\S+)/.exec(run.stderr)?.[1] ?? 'unknown member';
}

/** Bytes as a string that maps one byte to one character (never decoded, so a BOM or a bad sequence shows in a diff). */
const asBytes = (b: Buffer): string => b.toString('latin1');

const rawRun = (brain: Brain, c: RawCase): Promise<Run> => (c.tool ? mcpStdio(brain, c.tool) : cli(brain, c.args!));

describe.skipIf(!HAVE_ADDON)('raw bytes: the CLI, MCP and markdown output of a Rust brain equal PGLite byte for byte', () => {
  let rawRoot = '';
  let pg: Brain;
  let rust: Brain;
  beforeAll(async () => {
    rawRoot = mkdtempSync(join(tmpdir(), 'gb-rust-cli-parity-bytes-'));
    pg = makeBrain('pglite', 'pglite', rawRoot);
    rust = makeBrain('rust', 'rust', rawRoot);
    const pgEngine = new PGLiteEngine();
    await pgEngine.connect({ engine: 'pglite', database_path: pg.db });
    await pgEngine.initSchema();
    try { await seedBrain(pgEngine as never); } finally { await pgEngine.disconnect(); }
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: ADDON } });
    const rustEngine = openRustEngine({ addon, databasePath: rust.db });
    await rustEngine.connect({ engine: 'pglite', database_path: rust.db } as never);
    try { await seedBrain(rustEngine as never); } finally { await rustEngine.disconnect(); }
  }, 600_000);

  afterAll(() => {
    printRaw();
    if (rawRoot) rmSync(rawRoot, { recursive: true, force: true });
  });

  for (const c of RAW_CASES) {
    test(`${c.id} (${c.kind}): ${c.tool ? `${c.tool.name} ${JSON.stringify(c.tool.args)}` : label(c.args!)}`, async () => {
      const [pgRun, rustRun] = await Promise.all([rawRun(pg, c), rawRun(rust, c)]);
      // The PGLite (TypeScript reference) bytes must succeed; they are the only thing the update mode writes.
      expect(pgRun.exitCode).toBe(0);
      if (updateGoldens) {
        mkdirSync(BYTES_DIR, { recursive: true });
        writeFileSync(goldenPath(c), pgRun.bytes);
        goldensRewritten++;
        // This test fails itself, so a run filtered down to any one case can never end green with a pin rewritten.
        throw new Error(`pinned file ${c.id}.stdout was rewritten from the PGLite brain; nothing was verified. Review the diff, then run again WITHOUT GBRAIN_TEST_UPDATE_GOLDENS.`);
      }
      // Bytes, not text: the pinned file and the PGLite output must be the same bytes (a byte-order mark counts).
      expect({ pinned: existsSync(goldenPath(c)), stdout: existsSync(goldenPath(c)) ? asBytes(readFileSync(goldenPath(c))) : null })
        .toEqual({ pinned: true, stdout: asBytes(pgRun.bytes) });
      const member = rawRefusal(rustRun);
      if (member) {
        rawRows.push({ id: c.id, kind: c.kind, state: 'refused', note: member });
        return;
      }
      const equal = rustRun.exitCode === pgRun.exitCode && rustRun.bytes.equals(pgRun.bytes);
      rawRows.push({ id: c.id, kind: c.kind, state: equal ? 'equal' : 'diverged', note: equal ? '' : `exit ${rustRun.exitCode}` });
      // The exact bytes, no mask: any difference fails, down to one byte.
      expect({ exitCode: rustRun.exitCode, stdout: asBytes(rustRun.bytes) }).toEqual({ exitCode: pgRun.exitCode, stdout: asBytes(pgRun.bytes) });
    }, 240_000);
  }

  test('every pinned raw case ends equal (refused cases are NOT PROVEN, not passes)', () => {
    if (updateGoldens) throw new Error(`${goldensRewritten} pinned files in test/fixtures/rust-cli-parity-bytes were rewritten from the PGLite brain; nothing was verified. Review the diff, then run again WITHOUT GBRAIN_TEST_UPDATE_GOLDENS.`);
    expect({ casesRun: rawRows.length, casesListed: RAW_CASES.length }).toEqual({ casesRun: RAW_CASES.length, casesListed: RAW_CASES.length });
    expect(RAW_MUST_STAY_EQUAL.filter((id) => !RAW_CASES.some((c) => c.id === id))).toEqual([]);
    const notEqual = RAW_MUST_STAY_EQUAL.map((id) => ({ id, row: rawRows.find((r) => r.id === id) })).filter((r) => r.row?.state !== 'equal');
    if (notEqual.length > 0) {
      throw new Error(`${notEqual.length} of ${RAW_MUST_STAY_EQUAL.length} pinned raw cases are not equal any more: ${notEqual.map((r) => `${r.id} (${r.row?.state ?? 'missing'}${r.row?.note ? ` ${r.row.note}` : ''})`).join('; ')}`);
    }
  });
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
