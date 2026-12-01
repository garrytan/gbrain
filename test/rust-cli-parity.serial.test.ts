/**
 * The agent-facing output of a Rust-engine brain against the same output of a PGLite brain, byte for byte.
 *
 * One synthetic fixture brain (test/fixtures/rust-cli-parity-brain, 20 pages with frontmatter, tags, aliases, links
 * and timeline lines) is written into each brain through the real CLI entry (`src/cli.ts`, one child process per
 * command): `import --no-embed`, then `extract all --source db`. One brain's config says `engine: 'pglite'`, the
 * other's says `engine: 'rust'` (the opt-in engine value). Then three surfaces are read on both brains:
 *  - cli-json: every read command below with `--json` (stdout bytes and exit code);
 *  - markdown: `get <slug>` without `--json`, and the files `export --dir` writes (path and bytes of each file);
 *  - mcp: one stdio `serve` session per brain: `initialize`, `tools/list` and a read tool call per CLI command (the
 *    bytes of each JSON-RPC response line).
 *
 * The bytes are compared raw. The only rewriting is the MASKS list below: each entry names one value that two runs of
 * the SAME engine can never share, with its reason. There is no key sorting, no float tolerance and no JSON
 * re-encoding. A control brain proves the masks: a second PGLite brain built exactly like the reference runs every
 * case too, and the reference and the control must print the same masked bytes. A control difference is a missing
 * mask (the case fails as `unproven`), never a Rust finding; a mask that matches nothing in the whole run fails as
 * stale.
 *
 * When a setup write is refused on the Rust brain (the typed refusal), the Rust brain does not hold the fixture, and
 * comparing its reads with the full PGLite brain would only report the missing pages. A third brain, the mirror,
 * is then the reference: a PGLite brain that ran only the setup writes the Rust brain completed (its control is a
 * second mirror). The full PGLite brain still runs every CLI command, so the fixture and the command list stay
 * checked. The table marks those rows `vs mirror`.
 *
 * Each case ends in one state:
 *  - `equal`: the Rust brain printed the same bytes (after the masks) and exit code as the reference.
 *  - `refused`: the Rust brain answered with the typed `engine_capability_missing` refusal. A refusal proves nothing:
 *    the row names the member and the case fails.
 *  - `diverged`: anything else. The row names the first differing byte and the case fails.
 *  - `unproven`: the reference and its control differ after the masks (a missing mask). The case fails.
 * The run also fails when fewer cases are `equal` than EQUAL_FLOOR, so a run that proves less than before cannot
 * pass. A build whose CLI cannot select the Rust engine at all (`Unknown engine type: "rust"`) fails too. The table
 * goes to stdout at the end of the file. The pure parts of the proof live in test/helpers/rust-parity-proof.ts and
 * are checked in test/rust-parity-proof.test.ts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the agent-facing bytes of the read commands, the markdown a page renders to and the MCP tool results,
 *    end to end (flag parsing, operation dispatch, engine members, rendering), on a Rust brain.
 * 2. Fails when: a Rust member answers differently from PGLite by one byte (or from the mirror when a setup write
 *    was refused), refuses, or when the proof itself weakens (a missing or stale mask, fewer equal cases than the
 *    floor).
 * 3. Existing coverage: the engine parity suite (test/engine-parity/) compares single members in process; nothing
 *    compares whole CLI commands, rendered markdown or MCP responses, where several members and the operation layer
 *    combine.
 * 4. Seams: none. It runs the real CLI and needs the addon `bun run rust:build` writes (or the file
 *    GBRAIN_TEST_RUST_ENGINE_ADDON names); it skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon
 *    an error). GBRAIN_TEST_PARITY_DUMP_DIR=<dir> writes every raw output there for inspection.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OWNER_MEMBER_KEY } from '../src/core/search/private-visibility.ts';
import {
  applyMasks, checkEqualFloor, describeDiff, firstByteDiff, latin1, refusedMemberIn, verdictFor,
  type ByteMask, type CaseVerdict, type PathMark, type Surface,
} from './helpers/rust-parity-proof.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const FIXTURE = join(ROOT, 'test', 'fixtures', 'rust-cli-parity-brain');
const TARGET = detectAddonTarget();
const ADDON = TARGET ? (process.env.GBRAIN_TEST_RUST_ENGINE_ADDON || join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`)) : '';
const HAVE_ADDON = !!TARGET && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${ADDON || 'no addon target'} does not exist; run bun run rust:build`);
}
const DUMP_DIR = process.env.GBRAIN_TEST_PARITY_DUMP_DIR || '';

// ---- the proof's only rewriting ------------------------------------------------------------------------------------

/**
 * Every value the compare masks, with why two runs of the same engine cannot share it. Nothing else is rewritten.
 * The control brain proves each entry: drop one and its cases go `unproven`.
 */
const MASKS: readonly ByteMask[] = [
  { id: 'brain-paths', reason: 'each brain lives in its own temp dir, and the output can name that path', brainPaths: true },
  {
    id: 'timings', reason: 'how long a run took in milliseconds (search-exact, orphans, entity) is read off the wall clock',
    pattern: /(\\?"(?:latency_ms|elapsed_ms)\\?": ?)\d+/g, replacement: '$1<ms>',
  },
  {
    id: 'query-stage-timings',
    reason: 'the MCP query result carries a per-stage timing object of wall-clock milliseconds; only its numbers are masked, its keys stay',
    surfaces: ['mcp'], pattern: /\\?"timings\\?":\{\\?"total_ms.*?\}\}\}/g, replacement: (m) => m.replace(/(\\?":)\d+/g, '$1<ms>'),
  },
  {
    id: 'health-computed-at', reason: 'health stamps the instant it computed the report',
    pattern: /(\\?"computed_at\\?": ?\\?")\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, replacement: '$1<instant>',
  },
  {
    id: 'serve-pid', reason: 'a lock notice names the process id of the stdio serve that holds the brain (kill <pid>); only that serve\'s own id is masked',
    surfaces: ['mcp'], servePid: true,
  },
];

/**
 * The fewest cases that must end `equal`. Pinned to the real count of the last full run with a fresh addon: raise it
 * when Rust proves more, never lower it to pass. 21 = 19 cli-json and the MCP `initialize` and `tools/list`; all 58
 * others end `refused`. A Rust setup write is refused today, so these 21 compare a Rust brain with a PGLite mirror that
 * has no pages: they prove the empty-brain bytes, not the fixture reads.
 */
const EQUAL_FLOOR = 21;

// ---- brains --------------------------------------------------------------------------------------------------------

type Backend = 'pglite' | 'rust';
interface Brain { backend: Backend; name: BrainName; home: string; db: string }
type BrainName = 'pglite' | 'control' | 'rust' | 'mirror' | 'mirror-control';
interface Run { exitCode: number; stdout: Buffer; stderr: string }

let root = '';
const brains = {} as Record<BrainName, Brain>;
/** Set when a Rust setup write was refused: reads are then compared with the mirror, not the full PGLite brain. */
let useMirror = false;
/** The process id of each brain's stdio `serve`, for the `serve-pid` mask. */
const servePids = new Map<BrainName, number>();

function childEnv(brain: { backend: Backend; home: string }): Record<string, string> {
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
    // The MCP onboarding nudge attaches its first-run notice to whichever response follows an async refresh, so the
    // call that carries it moves from run to run; pinned off like the time zone.
    GBRAIN_NO_ONBOARD_NUDGE: '1',
    TZ: 'UTC',
    ...(brain.backend === 'rust' ? { GBRAIN_RUST_ENGINE_ADDON: ADDON } : {}),
  };
}

async function cli(brain: { backend: Backend; home: string }, args: string[]): Promise<Run> {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: root, env: childEnv(brain), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout: Buffer.from(stdout), stderr, exitCode };
}

function makeBrain(backend: Backend, name: BrainName = backend): Brain {
  const home = join(root, name, 'home');
  const db = join(root, name, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: backend, database_path: db }));
  return { backend, name, home, db };
}

/** The literal paths a brain's output can carry, longest first, and the mark the `brain-paths` mask puts there. */
const pathMarks = (brain: { db: string; home: string }): PathMark[] => [{ path: brain.db, mark: '<db>' }, { path: brain.home, mark: '<home>' }, { path: root, mark: '<root>' }];
const pathsOf = (brain: { db: string; home: string }): Array<[string, string]> => pathMarks(brain).map(({ path, mark }) => [path, mark]);

/** stdout parsed as JSON, or undefined when it is not JSON. */
function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** The member a typed `engine_capability_missing` refusal names, or null when the run is not that refusal. */
function refusedMember(run: Run): string | null {
  if (run.exitCode === 0) return null;
  return refusedMemberIn(run.stdout.toString('utf8')) ?? refusedMemberIn(run.stderr);
}

/** The CLI of this build cannot select the Rust engine (no `rust` engine value yet). */
function engineMissing(run: Run): boolean {
  return run.exitCode !== 0 && /Unknown engine type: \\?"rust\\?"/.test(run.stdout.toString('utf8') + run.stderr);
}

// ---- the cases -----------------------------------------------------------------------------------------------------

/** Writes that build each brain, in order. Their outcome is reported; a refused one fails the run. */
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

/** Markdown a page renders to: plain `get`, and the files `export` writes. */
const MARKDOWN: string[][] = [
  ['get', 'people/alice-example'],
  ['get', 'companies/acme-example'],
  ['export', '--dir', '<export>'],
];

/** The MCP tool behind each CLI read, with the same arguments. */
const MCP_CALLS: Array<[string, Record<string, unknown>]> = [
  ['get_page', { slug: 'people/alice-example' }],
  ['get_page', { slug: 'companies/acme-example' }],
  ['list_pages', {}],
  ['list_pages', { type: 'person' }],
  ['list_pages', { tag: 'search' }],
  ['find_pages', { pattern: 'people/*' }],
  ['find_pages', { pattern: 'acme' }],
  ['search', { query: 'keyword', match: 'keyword' }],
  ['search', { query: 'graph memory', match: 'keyword' }],
  ['search_exact', { phrase: 'graph memory' }],
  ['query', { query: 'keyword ranking' }],
  ['get_tags', { slug: 'people/alice-example' }],
  ['get_links', { slug: 'people/alice-example' }],
  ['get_backlinks', { slug: 'companies/acme-example' }],
  ['list_link_sources', {}],
  ['traverse_graph', { slug: 'people/alice-example', depth: 2 }],
  ['wanted_pages', {}],
  ['get_timeline', { slug: 'companies/acme-example' }],
  ['get_versions', { slug: 'people/alice-example' }],
  ['whois', { query: 'alice' }],
  ['find_orphans', {}],
  ['rank_entities', {}],
  ['entity', { name: 'Alice Example' }],
  ['recall', { entity: 'people/alice-example' }],
  ['get_recent_salience', {}],
  ['find_anomalies', {}],
  ['chronicle_day', { date: '2026-03-02' }],
  ['chronicle_on_this_day', { date: '2026-03-02' }],
  ['chronicle_since', { date: '2026-01-01' }],
  ['chronicle_last_seen', { entity: 'people/alice-example' }],
  ['get_stats', {}],
  ['get_stats', { by: 'source,type' }],
  ['get_health', {}],
  ['sources_list', {}],
  ['whoami', {}],
  ['extraction_pending', {}],
  ['find_experts', { topic: 'search' }],
];

const label = (args: string[]) => args.map((a) => (a === FIXTURE ? '<fixture>' : /\s/.test(a) ? JSON.stringify(a) : a)).join(' ');
const mcpLabel = ([tool, args]: [string, Record<string, unknown>]) => `tools/call ${tool} ${JSON.stringify(args)}`;

/** One case's output on one brain, as the compare sees it. */
interface Out { exitCode: number; text: string; refusal: string | null; raw: Buffer; stderr: string }

const fromRun = (run: Run): Out => ({ exitCode: run.exitCode, text: latin1(run.stdout), refusal: refusedMember(run), raw: run.stdout, stderr: run.stderr });

/** Every file under `dir` as `== <path> (<bytes> bytes)` and its bytes, in path order: the export as one output. */
function treeBytes(dir: string): Buffer {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  return Buffer.concat(files.flatMap((f) => {
    const bytes = readFileSync(f);
    return [Buffer.from(`== ${relative(dir, f)} (${bytes.length} bytes)\n`, 'utf8'), bytes, Buffer.from('\n')];
  }));
}

async function markdownRun(brain: Brain, args: string[], i: number): Promise<Out> {
  if (args[0] !== 'export') return fromRun(await cli(brain, args));
  const dir = join(brain.home, `export-${i}`); // under the brain's home, so the brain-paths mask covers it
  const run = await cli(brain, args.map((a) => (a === '<export>' ? dir : a)));
  const files = treeBytes(dir);
  const raw = Buffer.concat([run.stdout, Buffer.from('\n== files ==\n'), files]);
  return { exitCode: run.exitCode, text: latin1(raw), refusal: refusedMember(run), raw, stderr: run.stderr };
}

// ---- MCP over stdio --------------------------------------------------------------------------------------------

/** The JSON-RPC requests of one session, in order: initialize, tools/list, then each call. */
function mcpRequests(): Array<{ label: string; message: Record<string, unknown> }> {
  const out = [
    { label: 'initialize', message: { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rust-cli-parity', version: '1' } } } },
    { label: 'tools/list', message: { method: 'tools/list', params: {} } },
    ...MCP_CALLS.map((call) => ({ label: mcpLabel(call), message: { method: 'tools/call', params: { name: call[0], arguments: call[1] } } })),
  ];
  return out.map((r, i) => ({ label: r.label, message: { jsonrpc: '2.0', id: i + 1, ...r.message } }));
}

/** One stdio `serve` session on `brain`: the raw bytes of the response line to each request, in request order. */
async function mcpSession(brain: Brain): Promise<Map<string, Out>> {
  const proc = Bun.spawn(['bun', 'run', CLI, 'serve'], { cwd: root, env: childEnv(brain), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const stderr = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader();
  let buf = Buffer.alloc(0);
  const nextLine = async (): Promise<Buffer | null> => {
    for (;;) {
      const nl = buf.indexOf(0x0a);
      if (nl >= 0) {
        const line = buf.subarray(0, nl);
        buf = buf.subarray(nl + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buf = Buffer.concat([buf, Buffer.from(value)]);
    }
  };
  const out = new Map<string, Out>();
  const killer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 300_000);
  try {
    for (const { label: name, message } of mcpRequests()) {
      proc.stdin.write(`${JSON.stringify(message)}\n`);
      proc.stdin.flush();
      let line: Buffer | null;
      for (;;) {
        line = await nextLine();
        if (line === null) break;
        const id = (parseJson(line.toString('utf8')) as { id?: unknown } | undefined)?.id;
        if (id === message.id) break; // server notifications in between are not responses
      }
      if (line === null) throw new Error(`MCP serve on the ${brain.name} brain closed before answering ${name}: ${await stderr}`);
      const body = parseJson(line.toString('utf8')) as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: unknown } | undefined;
      const text = body?.result?.content?.[0]?.text ?? '';
      // A JSON-RPC error, a reply with no result, and a tool error are failures (exit 1): two of them are never `equal`.
      const failed = !body?.result || body.error !== undefined || body.result.isError === true;
      out.set(name, { exitCode: failed ? 1 : 0, text: latin1(line), refusal: refusedMemberIn(text), raw: Buffer.from(line), stderr: '' });
      if (message.method === 'initialize') {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        proc.stdin.flush();
      }
    }
  } finally {
    proc.stdin.end();
    await proc.exited;
    clearTimeout(killer);
  }
  servePids.set(brain.name, proc.pid);
  return out;
}

// ---- the report ----------------------------------------------------------------------------------------------------

type State = 'equal' | 'refused' | 'diverged' | 'unproven' | 'no-engine';
interface Row { surface: Surface | 'setup'; command: string; state: State; note: string }
const table: Row[] = [];
const setupRows: Row[] = [];
const verdicts: CaseVerdict[] = [];
let rustArm: 'on' | 'no-engine' = 'on';
/** Per mask: values replaced in reference+control output, and in Rust output. */
const maskHits = { reference: new Map<string, number>(), rust: new Map<string, number>() };
const CASE_COUNT = COMMANDS.length + MARKDOWN.length + mcpRequests().length;

function printTable(): void {
  const row = (r: Row) => `  ${r.surface} | ${r.command} | ${r.state}${r.note ? ` (${r.note})` : ''}`;
  const lines = ['[rust parity] setup:', ...setupRows.map(row), '[rust parity] cases:', ...table.map(row)];
  const count = (s: State) => table.filter((r) => r.state === s).length;
  if (useMirror) lines.push('[rust parity] a Rust setup write was refused: reads were compared with the mirror (PGLite with the same completed writes)');
  lines.push('[rust parity] masks (values replaced: reference+control / Rust):',
    ...MASKS.map((m) => `  ${m.id}: ${maskHits.reference.get(m.id) ?? 0} / ${maskHits.rust.get(m.id) ?? 0} (${m.reason})`));
  lines.push(`[rust parity] ${count('equal')} equal (floor ${EQUAL_FLOOR}), ${count('refused')} refused, ${count('diverged')} diverged, ${count('unproven')} unproven, ${count('no-engine')} without a Rust engine, of ${CASE_COUNT} cases`);
  console.log(lines.join('\n'));
}

function dump(surface: Surface, i: number, name: string, out: Out): void {
  if (!DUMP_DIR) return;
  const dir = join(DUMP_DIR, surface);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${String(i).padStart(2, '0')}-${name}.out`), out.raw);
  if (out.stderr) writeFileSync(join(dir, `${String(i).padStart(2, '0')}-${name}.err`), out.stderr);
}

/**
 * Records and returns the row for one case: the reference and its control must print the same masked bytes (the
 * masks are complete), then the Rust output must too.
 */
function judge(surface: Surface, name: string, i: number, outs: { ref: Out; control: Out; rust: Out }): Row {
  const refBrain = useMirror ? brains.mirror : brains.pglite;
  const ctlBrain = useMirror ? brains['mirror-control'] : brains.control;
  dump(surface, i, refBrain.name, outs.ref);
  dump(surface, i, ctlBrain.name, outs.control);
  dump(surface, i, 'rust', outs.rust);
  const mask = (out: Out, brain: Brain, hits: Map<string, number>) =>
    applyMasks(out.text, MASKS, { surface, label: name, paths: pathMarks(brain), servePid: surface === 'mcp' ? servePids.get(brain.name) : undefined }, hits);
  const want = { exitCode: outs.ref.exitCode, text: mask(outs.ref, refBrain, maskHits.reference) };
  const control = { exitCode: outs.control.exitCode, text: mask(outs.control, ctlBrain, maskHits.reference) };
  const vsMirror = useMirror ? 'vs mirror' : '';
  const controlDiff = firstByteDiff(want.text, control.text);
  if (controlDiff || want.exitCode !== control.exitCode) {
    const why = controlDiff ? `the PGLite control differs, a mask is missing: ${describeDiff(controlDiff).replace(/PGLite/g, 'reference').replace(/Rust/g, 'control')}`
      : `the PGLite control exits ${control.exitCode}, the reference ${want.exitCode}`;
    const row: Row = { surface, command: name, state: 'unproven', note: [vsMirror, why].filter(Boolean).join(', ') };
    table.push(row);
    return row;
  }
  const got = { exitCode: outs.rust.exitCode, text: mask(outs.rust, brains.rust, maskHits.rust) };
  const verdict = verdictFor(want, got, outs.rust.refusal);
  const note = verdict.verdict === 'refused' ? `member ${verdict.member}`
    : verdict.verdict === 'diverged' ? [verdict.exit ? `exit ${verdict.exit.got}, PGLite exit ${verdict.exit.want}` : '', verdict.diff ? describeDiff(verdict.diff) : ''].filter(Boolean).join('; ')
      : verdict.verdict === 'unproven' ? `both exit ${want.exitCode}; a failure is told on stderr, which is not compared` : '';
  const row: Row = { surface, command: name, state: verdict.verdict, note: [vsMirror, note].filter(Boolean).join(', ') };
  table.push(row);
  verdicts.push(verdict);
  return row;
}

/** A case passes only `equal`; anything else fails with its row, which names the member or the first differing byte. */
function expectEqual(row: Row): void {
  expect(row).toEqual({ ...row, state: 'equal' });
}

describe.skipIf(!HAVE_ADDON)('a Rust brain prints the same bytes as a PGLite brain', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'gb-rust-cli-parity-'));
    brains.pglite = makeBrain('pglite');
    brains.control = makeBrain('pglite', 'control');
    brains.rust = makeBrain('rust');
    brains.mirror = makeBrain('pglite', 'mirror');
    brains['mirror-control'] = makeBrain('pglite', 'mirror-control');
    for (const args of SETUP) {
      const [pg, ctl, rust] = await Promise.all([cli(brains.pglite, args), cli(brains.control, args), cli(brains.rust, args)]);
      for (const [name, run] of [['PGLite', pg], ['control', ctl]] as const) {
        if (run.exitCode !== 0) throw new Error(`${name} setup ${label(args)} failed (${run.exitCode}): ${run.stdout}\n${run.stderr}`);
      }
      if (engineMissing(rust)) { rustArm = 'no-engine'; setupRows.push({ surface: 'setup', command: label(args), state: 'no-engine', note: 'the CLI has no rust engine value' }); continue; }
      if (rust.exitCode === 0) {
        for (const brain of [brains.mirror, brains['mirror-control']]) {
          const mirror = await cli(brain, args);
          if (mirror.exitCode !== 0) throw new Error(`${brain.name} setup ${label(args)} failed (${mirror.exitCode}): ${mirror.stdout}\n${mirror.stderr}`);
        }
      } else {
        useMirror = true;
      }
      const member = refusedMember(rust);
      setupRows.push({
        surface: 'setup', command: label(args), state: rust.exitCode === 0 ? 'equal' : member ? 'refused' : 'diverged',
        note: rust.exitCode === 0 ? 'ran' : member ? `member ${member}` : rust.stdout.toString('utf8').slice(0, 300) + rust.stderr.slice(0, 300),
      });
    }
  }, 600_000);

  afterAll(() => {
    printTable();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test('setup never ends in an untyped Rust failure', () => {
    expect(setupRows.filter((r) => r.state === 'diverged')).toEqual([]);
  });

  test('every setup write ran on the Rust brain (a refused write leaves the reads unproven on the fixture)', () => {
    expect(setupRows.filter((r) => r.state !== 'equal')).toEqual([]);
  });

  test('the CLI selects the Rust engine (a build without it must fail here, not pass as no-engine)', () => {
    // The addon is present (this block skips without it), so every setup row ran on the Rust brain.
    expect(rustArm).toBe('on');
    expect(setupRows.filter((r) => r.state === 'no-engine')).toEqual([]);
  });

  /**
   * Every case is judged here, in one fixed order (CLI, markdown, then the MCP sessions), so a test runner that
   * shuffles tests cannot change a verdict: an MCP session on a mirror that no CLI read has opened yet lists fewer
   * tools, and the floor and stale-mask checks must see every case. Each test below only asserts its stored row.
   */
  const caseRows = new Map<string, Row>();
  /** The full PGLite answer of each cli-json case: it keeps the fixture and the command honest. */
  const fullAnswers = new Map<string, { exitCode: number; json: boolean; stderr: string }>();
  const key = (surface: Surface, name: string) => `${surface}: ${name}`;

  beforeAll(async () => {
    if (rustArm !== 'on') return;
    const reference = useMirror ? brains.mirror : brains.pglite;
    const control = useMirror ? brains['mirror-control'] : brains.control;
    for (const [i, args] of COMMANDS.entries()) {
      const [pg, ref, ctl, rust] = await Promise.all([
        useMirror ? cli(brains.pglite, args) : null, cli(reference, args), cli(control, args), cli(brains.rust, args),
      ]);
      const full = pg ?? ref;
      fullAnswers.set(label(args), { exitCode: full.exitCode, json: parseJson(full.stdout.toString('utf8')) !== undefined, stderr: full.exitCode === 0 ? '' : full.stderr });
      caseRows.set(key('cli-json', label(args)), judge('cli-json', label(args), i, { ref: fromRun(ref), control: fromRun(ctl), rust: fromRun(rust) }));
    }
    for (const [i, args] of MARKDOWN.entries()) {
      const [ref, ctl, rust] = await Promise.all([markdownRun(reference, args, i), markdownRun(control, args, i), markdownRun(brains.rust, args, i)]);
      caseRows.set(key('markdown', label(args)), judge('markdown', label(args), i, { ref, control: ctl, rust }));
    }
    const [ref, ctl, rust] = await Promise.all([mcpSession(reference), mcpSession(control), mcpSession(brains.rust)]);
    for (const [i, { label: name }] of mcpRequests().entries()) {
      caseRows.set(key('mcp', name), judge('mcp', name, i, { ref: ref.get(name)!, control: ctl.get(name)!, rust: rust.get(name)! }));
    }
  }, 1_800_000);

  /** The stored row of one case; a build without the Rust engine value lists the case as `no-engine`, which fails. */
  const rowOf = (surface: Surface, name: string): Row => {
    if (rustArm !== 'on') {
      const row: Row = { surface, command: name, state: 'no-engine', note: '' };
      table.push(row);
      return row;
    }
    return caseRows.get(key(surface, name)) ?? { surface, command: name, state: 'unproven', note: 'the case was never judged' };
  };

  COMMANDS.forEach((args) => {
    test(`cli-json: ${label(args)}`, () => {
      const full = fullAnswers.get(label(args));
      if (full) expect(full).toEqual({ exitCode: 0, json: true, stderr: '' });
      expectEqual(rowOf('cli-json', label(args)));
    });
  });

  MARKDOWN.forEach((args) => {
    test(`markdown: ${label(args)}`, () => {
      expectEqual(rowOf('markdown', label(args)));
    });
  });

  mcpRequests().forEach(({ label: name }) => {
    test(`mcp: ${name}`, () => {
      expectEqual(rowOf('mcp', name));
    });
  });

  test(`at least EQUAL_FLOOR (${EQUAL_FLOOR}) cases are byte-equal`, () => {
    const floor = checkEqualFloor(verdicts, EQUAL_FLOOR);
    expect({ ...floor, judged: table.length }).toEqual({ ok: true, equal: floor.equal, floor: EQUAL_FLOOR, judged: CASE_COUNT });
  });

  test('every mask replaced at least one value (a mask that matches nothing is stale and must go)', () => {
    const stale = MASKS.filter((m) => (maskHits.reference.get(m.id) ?? 0) + (maskHits.rust.get(m.id) ?? 0) === 0).map((m) => m.id);
    expect(stale).toEqual([]);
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
        expect((parseJson(pgRun.stdout.toString('utf8')) as { shared?: unknown }).shared).toBe(c.shared);
        const bytes = (run: Run, brain: Brain) => pathsOf(brain).reduce((text, [path, mark]) => text.split(path).join(mark), run.stdout.toString('latin1'));
        expect({ exitCode: rustRun.exitCode, stdout: bytes(rustRun, rust) }).toEqual({ exitCode: pgRun.exitCode, stdout: bytes(pgRun, pg) });
      } finally {
        root = prev;
      }
    }, 240_000);
  });
});
