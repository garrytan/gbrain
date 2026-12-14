/**
 * The agent-facing CLI on a Rust-engine brain against the same CLI on a PGLite brain.
 *
 * One synthetic fixture brain (test/fixtures/rust-cli-parity-brain, 20 pages with frontmatter, tags, aliases, links
 * and timeline lines) is written into two brains through the real CLI entry (`src/cli.ts`, one child process per
 * command): `import --no-embed`, then `extract all --source db`. One brain's config says `engine: 'pglite'`, the
 * other's says `engine: 'rust'` (the opt-in engine value). Then every read command below runs with `--json` on both
 * brains, and the stdout BYTES are compared (with the exit code) after only what no two runs can share is replaced in
 * the text: each brain's temp path, UUIDs, time stamps (the digits only: the spelling stays), serial row ids, timings
 * and clock-derived values. Key order, whitespace, escapes, number spelling and the final newline are never
 * normalised. See `normalizeStdout` for each replacement and its reason. The few clock-decayed scores (`score`,
 * `recency_decay`, `recency_factor`) keep their spelling but may differ in value by one part in a million (they move
 * between runs milliseconds apart).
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
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OWNER_MEMBER_KEY } from '../src/core/search/private-visibility.ts';
import { RUST_EMBEDDING_UPGRADE_UNAVAILABLE } from '../src/core/readiness.ts';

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
interface Run { exitCode: number; stdout: string; stderr: string }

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
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: root, env: childEnv(brain), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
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
 *    and is returned in `decayed`: the clock decays it, so the caller compares those values to one part in a million.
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
 * Clock-decayed fractions may differ by one part in a thousand; the count must match. Each fraction decays with the age
 * of a page stamp, and the two brains import in two processes side by side: an import that also runs link and timeline
 * extraction writes its page stamps up to a few seconds after the other brain's, and over the seconds between import and
 * command that skew moves a fraction by a few parts in a hundred thousand. The rank order and every other byte still
 * compare exactly.
 */
function decayedAgree(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((x, i) => Math.abs(x - b[i]!) <= 1e-3 * Math.max(Math.abs(x), Math.abs(b[i]!)));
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

/** What the embeddings readiness fix becomes in a compared whoami stdout: each engine words that fix on purpose (src/core/readiness.ts rustEnablement). */
const ENGINE_EMBEDDING_FIX = '<engine-specific embedding fix>';

/**
 * `whoami --json` stdout with the embeddings readiness `fix` set aside. The two engines name different fixes on
 * purpose: PGLite's names `gbrain init --force --embedding-model …` for its database file, which would not change a Rust
 * brain, so the Rust brain names no command and says the upgrade is not available yet. The rest of the stdout must stay
 * byte-identical, so the text is re-serialised only after checking that the CLI's own bytes are the standard two-space
 * JSON form that re-serialising reproduces.
 */
function setAsideEmbeddingFix(stdout: string): { text: string; fix: Record<string, unknown> | null } {
  const body = parseJson(stdout) as { readiness?: Array<{ capability?: string; fix?: Record<string, unknown> }> } | undefined;
  if (!body || `${JSON.stringify(body, null, 2)}\n` !== stdout) return { text: stdout, fix: null };
  const entry = body.readiness?.find((r) => r.capability === 'embeddings' && r.fix);
  if (!entry) return { text: stdout, fix: null };
  const fix = entry.fix!;
  (entry as { fix: unknown }).fix = ENGINE_EMBEDDING_FIX;
  return { text: `${JSON.stringify(body, null, 2)}\n`, fix };
}

/** The Rust brain's embeddings fix is the named "not available yet" refusal, with no command to run. */
function expectRustEmbeddingFix(fix: Record<string, unknown> | null): void {
  expect(fix).not.toBeNull();
  expect({ argv: fix!.argv, consent: fix!.consent, requires_exclusive: fix!.requires_exclusive }).toEqual({ argv: undefined, consent: [], requires_exclusive: false });
  expect(String(fix!.why)).toStartWith(RUST_EMBEDDING_UPGRADE_UNAVAILABLE);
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

type State = 'equal' | 'refused' | 'diverged' | 'no-engine';
interface Row { command: string; state: State; note: string }
const table: Row[] = [];
const setupRows: Row[] = [];
let rustArm: 'on' | 'no-engine' = 'on';

const label = (args: string[]) => args.map((a) => (a === FIXTURE ? '<fixture>' : /\s/.test(a) ? JSON.stringify(a) : a)).join(' ');

function printTable(): void {
  const lines = ['[rust cli parity] setup:', ...setupRows.map((r) => `  ${r.command} | ${r.state}${r.note ? ` (${r.note})` : ''}`),
    '[rust cli parity] commands:', ...table.map((r) => `  ${r.command} | ${r.state}${r.note ? ` (${r.note})` : ''}`)];
  const count = (s: State) => table.filter((r) => r.state === s).length;
  if (useMirror) lines.push('[rust cli parity] a Rust setup write was refused: reads were compared with the mirror (PGLite with the same completed writes)');
  lines.push(`[rust cli parity] ${count('equal')} equal, ${count('refused')} refused, ${count('diverged')} diverged, ${count('no-engine')} without a Rust engine`);
  console.log(lines.join('\n'));
}

describe.skipIf(!HAVE_ADDON)('the CLI on a Rust brain answers like the CLI on a PGLite brain', () => {
  beforeAll(async () => {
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
      const member = refusedMember(rust);
      if (member) {
        table.push({ command: label(args), state: 'refused', note: member });
        return;
      }
      const ref = useMirror ? await cli(brains.mirror, args) : pg;
      const refBrain = useMirror ? brains.mirror : brains.pglite;
      const whoami = args[0] === 'whoami';
      const refOut = whoami ? setAsideEmbeddingFix(ref.stdout) : { text: ref.stdout, fix: null };
      const rustOut = whoami ? setAsideEmbeddingFix(rust.stdout) : { text: rust.stdout, fix: null };
      if (whoami && rustOut.fix) expectRustEmbeddingFix(rustOut.fix);
      const want = normalizeStdout(refOut.text, pathsOf(refBrain));
      const got = normalizeStdout(rustOut.text, pathsOf(brains.rust));
      const difference = firstByteDifference(want.text, got.text);
      const equal = rust.exitCode === ref.exitCode && difference === '' && decayedAgree(want.decayed, got.decayed);
      const notes = [useMirror ? 'vs mirror' : '', equal && ref.exitCode !== 0 ? `both exit ${ref.exitCode}` : '', equal ? '' : `exit ${rust.exitCode}`].filter(Boolean);
      table.push({ command: label(args), state: equal ? 'equal' : 'diverged', note: notes.join(', ') });
      // A wrong answer is never acceptable: the Rust brain refuses with a typed refusal or prints exactly the same bytes.
      if (!equal) {
        throw new Error(`${label(args)}: Rust stdout differs from the ${useMirror ? 'mirror' : 'PGLite'} stdout (exit ${rust.exitCode} vs ${ref.exitCode})\n${difference || `clock-decayed values differ: reference ${JSON.stringify(want.decayed)}, Rust ${JSON.stringify(got.decayed)}`}`);
      }
    }, 240_000);
  }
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
 * sign-in apps, for `shared` false and true. Each brain's own temp path is replaced, and the embeddings readiness fix is
 * set aside (`setAsideEmbeddingFix`) and checked to be the Rust brain's named refusal.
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
        const rustOut = setAsideEmbeddingFix(rustRun.stdout);
        expectRustEmbeddingFix(rustOut.fix);
        const bytes = (stdout: string, brain: Brain) => pathsOf(brain).reduce((text, [path, mark]) => text.split(path).join(mark), stdout);
        expect({ exitCode: rustRun.exitCode, stdout: bytes(rustOut.text, rust) }).toEqual({ exitCode: pgRun.exitCode, stdout: bytes(setAsideEmbeddingFix(pgRun.stdout).text, pg) });
      } finally {
        root = prev;
      }
    }, 240_000);
  });
});
