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
 * The bytes are compared raw. The only rewriting is the MASKS list: each entry names one value that two runs of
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
 *  - `refused`: the Rust brain answered with a refusal. It fails unless its Rust arm, exact case, code and member
 *    exactly match the CLI-only checked-in approval fixture and include its reason. An approved refusal still proves
 *    nothing and never counts as equal. A brain still switches to Rust only when every command is `equal`.
 *  - `diverged`: anything else. The row names the first differing byte and the case fails.
 *  - `unproven`: the reference and its control differ after the masks (a missing mask), or both runs failed (their
 *    failure is told on stderr, which is not compared). The case fails.
 * The run fails when any case is `diverged` or `unproven`, when a setup write diverges, or when fewer cases are
 * `equal` than EQUAL_FLOOR, so a run that proves less than before cannot pass. EQUAL_FLOOR only goes up, in the same
 * change that adds equal cases. A build whose CLI cannot select the Rust engine at all (`Unknown engine type: "rust"`) fails too. The table
 * goes to stdout at the end of the file. The pure parts of the proof live in test/helpers/rust-parity-proof.ts and
 * are checked in test/rust-parity-proof.test.ts.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the agent-facing bytes of the read commands, the markdown a page renders to and the MCP tool results,
 *    end to end (flag parsing, operation dispatch, engine members, rendering), on a Rust brain.
 * 2. Fails when: a Rust member answers differently from PGLite by one byte (or from the mirror when a setup write
 *    was refused), a case is unproven, or the proof itself weakens (a missing or stale mask, fewer equal cases than
 *    the floor). Every unapproved refusal fails.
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
  applyMasks, approvedRefusal, checkEqualFloor, describeDiff, failsRun, firstByteDiff, latin1, mcpExchange, PARITY_MASKS, refusalIn, refusalKey,
  staleRefusalApprovals, verdictFor, whoamiBytes,
  type CaseState, type CaseVerdict, type PathMark, type Refusal, type RefusalApproval, type Surface,
} from './helpers/rust-parity-proof.ts';
import approvalFixture from './fixtures/rust-cli-parity-expected-refusals.json';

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

/** The named masks: test/helpers/rust-parity-proof.ts (PARITY_MASKS), checked in test/rust-parity-proof.test.ts. */
const MASKS = PARITY_MASKS;

/**
 * The fewest cases that must end `equal` (the ratchet). Pinned to the real count of the last full run with a fresh
 * addon: raise it in the same change that adds equal cases; lowering it is an owner decision, never a way to pass. 21 = 19 cli-json and the MCP `initialize` and `tools/list`; all 58
 * others end `refused`. A Rust setup write is refused today, so these 21 compare a Rust brain with a PGLite mirror that
 * has no pages: they prove the empty-brain bytes, not the fixture reads.
 */
const EQUAL_FLOOR = 21;

// ---- brains --------------------------------------------------------------------------------------------------------

type Backend = 'pglite' | 'rust';
interface Brain { backend: Backend; name: BrainName; home: string; db: string }
type BrainName = 'pglite' | 'control' | 'rust' | 'mirror' | 'mirror-control';
interface Run { exitCode: number; stdout: Buffer; stderr: string }
interface RefusalFixture { version: number; refusals: RefusalApproval[] }
const refusalFixture = approvalFixture as RefusalFixture;
if (refusalFixture.version !== 1 || !Array.isArray(refusalFixture.refusals)) throw new Error('rust CLI refusal fixture must be version 1 with a refusals array');
const REFUSAL_APPROVALS = refusalFixture.refusals;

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

/** stdout parsed as JSON, or undefined when it is not JSON. */
function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** A refusal reported by either CLI stream, or null when the run is successful or its error is not a refusal envelope. */
function refusal(run: Run): Refusal | null {
  if (run.exitCode === 0) return null;
  return refusalIn(run.stdout.toString('utf8')) ?? refusalIn(run.stderr);
}

/** The CLI of this build cannot select the Rust engine (no `rust` engine value yet). */
function engineMissing(run: Run): boolean {
  return run.exitCode !== 0 && /Unknown engine type: \\?"rust\\?"/.test(run.stdout.toString('utf8') + run.stderr);
}

// ---- the cases -----------------------------------------------------------------------------------------------------

/** Writes that build each brain, in order. Their outcome is reported; a diverged one fails the run, a refused one does not. */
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
interface Out { exitCode: number; text: string; refusal: Refusal | null; raw: Buffer; stderr: string }

const fromRun = (run: Run): Out => ({ exitCode: run.exitCode, text: latin1(run.stdout), refusal: refusal(run), raw: run.stdout, stderr: run.stderr });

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
  return { exitCode: run.exitCode, text: latin1(raw), refusal: refusal(run), raw, stderr: run.stderr };
}

// ---- MCP over stdio --------------------------------------------------------------------------------------------

/** The JSON-RPC requests of one session, in order: initialize, tools/list, then each call. */
function mcpRequests(): Array<{ label: string; message: { id: number; method: string } & Record<string, unknown> }> {
  const out = [
    { label: 'initialize', message: { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rust-cli-parity', version: '1' } } } },
    { label: 'tools/list', message: { method: 'tools/list', params: {} } },
    ...MCP_CALLS.map((call) => ({ label: mcpLabel(call), message: { method: 'tools/call', params: { name: call[0], arguments: call[1] } } })),
  ];
  return out.map((r, i) => ({ label: r.label, message: { jsonrpc: '2.0', id: i + 1, ...r.message } }));
}

/** One stdio `serve` session on `brain`: the raw bytes of the reply to each request, in request order. */
async function mcpSession(brain: Brain): Promise<Map<string, Out>> {
  const proc = Bun.spawn(['bun', 'run', CLI, 'serve'], { cwd: root, env: childEnv(brain), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const stderr = new Response(proc.stderr).text();
  const replies = await mcpExchange(proc, mcpRequests(), { timeoutMs: 300_000, who: `the ${brain.name} brain`, stderr });
  servePids.set(brain.name, proc.pid);
  const out = new Map<string, Out>();
  for (const [name, r] of replies) out.set(name, { exitCode: r.exitCode, text: latin1(r.raw), refusal: refusalIn(r.text), raw: r.raw, stderr: r.note });
  return out;
}

// ---- the report ----------------------------------------------------------------------------------------------------

type State = CaseState;
type RefusalArm = 'rust';
interface Row { surface: Surface | 'setup'; command: string; state: State; note: string }
const table: Row[] = [];
const observedRefusalKeys = new Set<string>();

function refusalState(surface: Surface | 'setup', command: string, found: Refusal): { state: State; note: string } {
  const row = { arm: 'rust' as RefusalArm, surface, case: command, code: found.code, ...(found.member === undefined ? {} : { member: found.member }) };
  observedRefusalKeys.add(refusalKey(row));
  const approval = approvedRefusal(REFUSAL_APPROVALS, row);
  return approval
    ? { state: 'approved-refusal', note: `approved ${found.code}${found.member ? ` member ${found.member}` : ''}: ${approval.reason}` }
    : { state: 'refused', note: `${found.code}${found.member ? ` member ${found.member}` : ''}` };
}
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
  const refused = [...setupRows, ...table].filter((r) => r.state === 'refused');
  const approved = [...setupRows, ...table].filter((r) => r.state === 'approved-refusal');
  lines.push(`[rust parity] checked-in refusal approvals by arm: rust ${REFUSAL_APPROVALS.filter((r) => r.arm === 'rust').length}`);
  lines.push(`[rust parity] unapproved refusals (failing): ${refused.length}`, ...refused.map((r) => `  ${r.surface} | ${r.command} | ${r.note}`));
  lines.push(`[rust parity] approved exact refusals (reported, not equal): ${approved.length}`, ...approved.map((r) => `  ${r.surface} | ${r.command} | ${r.note}`));
  lines.push(`[rust parity] ${count('equal')} equal (floor ${EQUAL_FLOOR}), ${count('approved-refusal')} approved refusals, ${count('refused')} unapproved refusals, ${count('diverged')} diverged, ${count('unproven')} unproven, ${count('no-engine')} without a Rust engine, of ${CASE_COUNT} cases`);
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
  const refusal = verdict.verdict === 'refused' && outs.rust.refusal ? refusalState(surface, name, outs.rust.refusal) : null;
  const note = refusal?.note
    ?? (verdict.verdict === 'diverged' ? [verdict.exit ? `exit ${verdict.exit.got}, PGLite exit ${verdict.exit.want}` : '', verdict.diff ? describeDiff(verdict.diff) : ''].filter(Boolean).join('; ')
      : verdict.verdict === 'unproven' ? `both exit ${want.exitCode}; a failure is told on stderr, which is not compared` : '');
  const row: Row = { surface, command: name, state: refusal?.state ?? verdict.verdict, note: [vsMirror, note].filter(Boolean).join(', ') };
  table.push(row);
  verdicts.push(verdict);
  return row;
}

/** A case fails the run when failsRun says so (diverged, unproven, no engine); the failure shows its row and first differing byte. */
function expectGate(row: Row): void {
  expect({ ...row, failsRun: failsRun(row.state) }).toEqual({ ...row, failsRun: false });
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
      const found = refusal(rust);
      const refusalRow = found ? refusalState('setup', label(args), found) : null;
      setupRows.push({
        surface: 'setup', command: label(args), state: rust.exitCode === 0 ? 'equal' : refusalRow?.state ?? 'diverged',
        note: rust.exitCode === 0 ? 'ran' : refusalRow?.note ?? rust.stdout.toString('utf8').slice(0, 300) + rust.stderr.slice(0, 300),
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

  test('no setup write fails the run (only an exact approved refusal may use the mirror)', () => {
    expect(setupRows.filter((r) => failsRun(r.state))).toEqual([]);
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
      expectGate(rowOf('cli-json', label(args)));
    });
  });

  MARKDOWN.forEach((args) => {
    test(`markdown: ${label(args)}`, () => {
      expectGate(rowOf('markdown', label(args)));
    });
  });

  mcpRequests().forEach(({ label: name }) => {
    test(`mcp: ${name}`, () => {
      expectGate(rowOf('mcp', name));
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

  test('every checked-in refusal approval was exercised (stale approvals must go)', () => {
    expect(staleRefusalApprovals(REFUSAL_APPROVALS, observedRefusalKeys)).toEqual([]);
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
        const bytes = (run: Run, brain: Brain) => whoamiBytes(run.stdout, pathMarks(brain));
        expect({ exitCode: rustRun.exitCode, stdout: bytes(rustRun, rust) }).toEqual({ exitCode: pgRun.exitCode, stdout: bytes(pgRun, pg) });
      } finally {
        root = prev;
      }
    }, 240_000);
  });
});
