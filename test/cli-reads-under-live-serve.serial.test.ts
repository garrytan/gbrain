/**
 * CLI reads under a live PGLite serve (gskills G8): the stdio `gbrain serve`
 * that `gbrain setup claude-code|codex` wires up holds the brain's
 * single-writer lock, so a skill script's `gbrain find`, `list`, `search`,
 * `query`, `backlinks`, `tags`, `timeline`, `graph`, `whois`,
 * `entity` and `waiting` used to fail `pglite_busy`. They now go
 * through that serve's persistence socket and print what the same command
 * prints with no serve running: same JSON (degraded stamp and notices
 * included), exit 0.
 *
 * Fails when: a listed read refuses or opens its own engine while a serve owns
 * the brain, or its delegated output differs from the cold output.
 *
 * Lane: serial (spawns a real serve and cold PGLite inits).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { inspectLockHolder } from '../src/core/pglite-lock.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const home = mkdtempSync(join(tmpdir(), 'gbrain-g8-reads-'));
const cli = (args: string[], extra: Record<string, string> = {}) => runCli(args, { home, cwd: home, timeoutMs: 90_000, env: extra });
const env = (): Record<string, string> => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'DATABASE_URL' && k !== 'GBRAIN_DATABASE_URL') e[k] = v;
  return { ...e, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
};
let serve: ReturnType<typeof Bun.spawn> | null = null;

const READS: Array<[string, string[]]> = [
  ['find', ['find', 'alice', '--json']],
  ['list', ['list', '--json']],
  ['search', ['search', 'alice', '--json']],
  ['query', ['query', 'alice', '--json']],
  ['backlinks', ['backlinks', 'companies/acme-example', '--json']],
  ['tags', ['tags', 'people/alice-example', '--json']],
  ['timeline', ['timeline', 'people/alice-example', '--json']],
  ['graph', ['graph', 'people/alice-example', '--json']],
  ['whois', ['whois', 'alice', '--json']],
  ['entity', ['entity', 'people/alice-example', '--json']],
  ['waiting', ['waiting', '--json', '--as-of', '2026-01-01T00:00:00.000Z']],
  ['stats', ['stats', '--json']],
  ['stats --by source,type', ['stats', '--by', 'source,type', '--json']],
  ['conflicts', ['conflicts', 'people/alice-example', '--json']],
  ['entity-timeline', ['entity-timeline', 'people/alice-example', '--json']],
  ['query --explain-target', ['query', 'zzzz', '--explain-target', 'people/alice-example', '--json']],
];
/** Human output that reads the serve's retrieval meta: the empty-result cause after "No results.". */
const TEXT_READS: Array<[string, string[]]> = [
  ['search (no results)', ['search', 'zzzz']],
  ['find (outside-guest page)', ['find', 'notes/guestnote-zz']],
  ['list (outside-guest page)', ['list', '--source', 'guests']],
  ['stats (text)', ['stats']],
  ['stats --by type (text)', ['stats', '--by', 'type']],
];
const GUEST_LINE = '[outside guest · unattributed · ';
/** #12508: reads that call no model or embedding provider. */
const PROVIDER_FREE: Array<[string, string[]]> = [
  ...READS.filter(([name]) => ['find', 'list', 'backlinks', 'tags', 'timeline', 'graph', 'whois', 'entity', 'waiting'].includes(name)),
  ['links', ['links', 'people/alice-example', '--json']],
  ['history', ['history', 'people/alice-example', '--json']],
  ['search-exact', ['search-exact', 'Alice', '--json']],
  ['search --match keyword', ['search', 'alice', '--match', 'keyword', '--json']],
];
const KEY = { OPENAI_API_KEY: 'synthetic-placeholder' };
const coldKeyed = new Map<string, string>();
const cold = new Map<string, string>();
const coldText = new Map<string, string>();
let coldEntityMiss: number | null = null;
/** Fields that differ between any two runs (timing, and the read-touch stamp the previous read wrote). */
const VOLATILE = new Set(['latency_ms', 'last_retrieved_at']);
/**
 * The explain-target fix retries the serve's own arguments, which carry the source as routing and no `--json`, so
 * its argv and command name the same retry without those flags; every other field matches the cold run.
 */
const VOLATILE_FOR: Record<string, string[]> = { 'query --explain-target': ['argv', 'command'] };
const stable = (stdout: string, name = '') => {
  const skip = new Set([...VOLATILE, ...(VOLATILE_FOR[name] ?? [])]);
  return JSON.stringify(JSON.parse(stdout), (k, v) => (skip.has(k) ? undefined : v));
};

beforeAll(async () => {
  expect((await cli(['init', '--pglite', '--no-embedding'])).exitCode).toBe(0);
  const page = '---\ntitle: Alice Example\ntype: person\n---\nAlice works at Acme. See [[companies/acme-example]].\n';
  const put = Bun.spawn({ cmd: [process.execPath, '--no-env-file', CLI, 'put', 'people/alice-example'], cwd: home, env: env(), stdin: new Blob([page]), stdout: 'ignore', stderr: 'pipe' });
  expect(await put.exited).toBe(0);
  // A second federated source: an unpinned read spans both, with or without a serve.
  mkdirSync(join(home, 'notes'));
  expect((await cli(['sources', 'add', 'notes', '--path', join(home, 'notes')])).exitCode).toBe(0);
  const note = Bun.spawn({ cmd: [process.execPath, '--no-env-file', CLI, 'put', 'notes/alice-notes', '--source', 'notes'], cwd: home, env: env(),
    stdin: new Blob(['---\ntitle: Alice Notes\ntype: concept\n---\nNotes about Alice.\n']), stdout: 'ignore', stderr: 'pipe' });
  expect(await note.exited).toBe(0);
  // An outside-guest source: its page's human output carries the guest warning line, with or without a serve.
  expect((await cli(['sources', 'add', 'guests'])).exitCode).toBe(0);
  const guest = Bun.spawn({ cmd: [process.execPath, '--no-env-file', CLI, 'put', 'notes/guestnote-zz', '--source', 'guests'], cwd: home, env: env(),
    stdin: new Blob(['---\ntitle: Guest Note\ntype: note\n---\nA note an outside guest left.\n']), stdout: 'ignore', stderr: 'pipe' });
  expect(await guest.exited).toBe(0);
  const databasePath = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')).database_path as string;
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: databasePath });
  // initGuestSource refuses a source that already holds pages, so the fixture writes the two guest records itself.
  await engine.executeRaw(`UPDATE sources SET config = config || '{"federated": true, "guest": true}'::jsonb WHERE id = 'guests'`);
  await engine.executeRaw("INSERT INTO guest_sources (source_id, writers) VALUES ('guests', ARRAY[]::text[])");
  await engine.disconnect();
  coldEntityMiss = (await cli(['entity', 'nobody-zzz', '--json'], { GBRAIN_FAIL_ON_EMPTY: '1' })).exitCode;
  for (const [name, args] of READS) {
    const r = await cli(args);
    expect(r.exitCode).toBe(0);
    cold.set(name, stable(r.stdout, name));
  }
  for (const [name, args] of TEXT_READS) {
    const r = await cli(args);
    expect(r.exitCode).toBe(0);
    coldText.set(name, r.stdout);
  }
  for (const [name, args] of PROVIDER_FREE) {
    const r = await cli(args, KEY);
    expect(r.exitCode).toBe(0);
    coldKeyed.set(name, stable(r.stdout, name));
  }
  serve = Bun.spawn({ cmd: [process.execPath, '--no-env-file', CLI, 'serve'], cwd: home, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    env: env() });
  // Until the serve holds the brain, a read succeeds by opening the brain itself, so it proves nothing about the serve.
  const deadline = Date.now() + 60_000;
  for (let owner = inspectLockHolder(databasePath); !owner.held || owner.pid !== serve.pid; owner = inspectLockHolder(databasePath)) {
    if (serve.exitCode !== null) throw new Error(`serve exited early (${serve.exitCode})`);
    if (Date.now() > deadline) throw new Error('serve never held the brain');
    await Bun.sleep(100);
  }
  // From here every read goes through the serve; its first answer proves the listener is up.
  for (;;) {
    const r = await cli(['get', 'people/alice-example']);
    if (r.exitCode === 0) break;
    if (Date.now() > deadline) throw new Error(`serve never answered: ${r.stderr}`);
    await Bun.sleep(500);
  }
}, 240_000);

afterAll(async () => {
  serve?.kill();
  await serve?.exited;
  rmSync(home, { recursive: true, force: true });
});

describe('read-only CLI commands while a live serve owns the PGLite brain', () => {
  for (const [name, args] of READS) {
    test(`gbrain ${name} answers through the serve with the cold path's JSON`, async () => {
      const r = await cli(args);
      expect(r.stderr).not.toContain('pglite_busy');
      expect(r.exitCode).toBe(0);
      expect(stable(r.stdout, name)).toBe(cold.get(name)!);
    }, 90_000);
  }
  for (const [name, args] of TEXT_READS) {
    test(`gbrain ${name} prints the cold path's text through the serve`, async () => {
      const r = await cli(args);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe(coldText.get(name)!);
    }, 90_000);
  }

  test('an outside-guest page keeps its warning line through the serve', async () => {
    for (const name of ['find (outside-guest page)', 'list (outside-guest page)']) {
      expect(coldText.get(name)!).toContain(GUEST_LINE);
      expect((await cli(TEXT_READS.find(([n]) => n === name)![1])).stdout).toContain(GUEST_LINE);
    }
  }, 90_000);

  test('the federated set reaches both sources, as with no serve', async () => {
    const slugs = (JSON.parse((await cli(['list', '--json'])).stdout) as Array<{ slug: string }>).map(p => p.slug);
    expect(slugs).toContain('people/alice-example');
    expect(slugs).toContain('notes/alice-notes');
  }, 90_000);

  test('an entity miss exits 12 under GBRAIN_FAIL_ON_EMPTY=1, as with no serve', async () => {
    expect(coldEntityMiss).toBe(12);
    expect((await cli(['entity', 'nobody-zzz', '--json'], { GBRAIN_FAIL_ON_EMPTY: '1' })).exitCode).toBe(12);
  }, 90_000);

  test('a skill resolver setting changed while the serve runs refuses nothing on PGLite', async () => {
    const set = await cli(['config', 'set', 'skills.resolver.top_k', '7']);
    expect(set.exitCode, set.stderr).toBe(0);
    const r = await cli(['search', 'alice', '--json']);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(stable(r.stdout)).toBe(cold.get('search')!);
  }, 90_000);

  test('a read whose settings the serve does not share never answers from the serve', async () => {
    const r = await cli(['search', 'alice', '--json'], { GBRAIN_SEARCH_EXCLUDE: 'people/' });
    expect(r.stdout).not.toContain('people/alice-example');
    expect(r.exitCode).not.toBe(0);
  }, 90_000);

  test('#12508: a provider key only this shell has never blocks a read that calls no provider, and changes nothing in its answer', async () => {
    for (const [name, args] of PROVIDER_FREE) {
      const r = await cli(args, KEY);
      expect(r.stderr, name).not.toContain('pglite_busy');
      expect(r.exitCode, name).toBe(0);
      expect(stable(r.stdout, name), name).toBe(coldKeyed.get(name)!);
    }
  }, 120_000);

  test('#12508: a read that can call a provider is refused by name, with a way forward that leaves the serve running', async () => {
    const r = await cli(['search', 'alice', '--json'], KEY);
    expect(r.exitCode).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ error: 'pglite_busy', reason: 'live_serve', detail: 'read_env_differs=OPENAI_API_KEY', retryable: false });
    expect(r.stderr).toContain('env -u OPENAI_API_KEY gbrain');
    expect(r.stdout + r.stderr).not.toContain('kill');
    expect(r.stdout + r.stderr).not.toContain(KEY.OPENAI_API_KEY);
    const setting = await cli(['list', '--json'], { GBRAIN_SEARCH_EXCLUDE: 'people/' });
    expect(setting.exitCode).toBe(1);
    expect(setting.stderr).toContain('GBRAIN_SEARCH_EXCLUDE');
  }, 90_000);

  test('gbrain call with GBRAIN_CALL_SERVE_PROVIDERS=1 takes the serve\'s provider settings, and still refuses when the pages it would see differ', async () => {
    const ask = ['call', 'search', '{"query":"alice"}'];
    const accept = { ...KEY, GBRAIN_CALL_SERVE_PROVIDERS: '1' };
    expect((await cli(ask, KEY)).stdout).toContain('pglite_busy');
    const answered = await cli(ask, accept);
    expect(answered.exitCode).toBe(0);
    expect(answered.stdout).toContain('people/alice-example');
    const hidden = await cli(ask, { ...accept, GBRAIN_SEARCH_EXCLUDE: 'people/' });
    expect(hidden.exitCode).not.toBe(0);
    expect(hidden.stdout).not.toContain('people/alice-example');
  }, 90_000);

  test('zero-LLM stats, conflicts, and entity-timeline still delegate through the live serve when provider keys, search excludes, schema pack, or PG timeout differ', async () => {
    const extraEnv = {
      OPENAI_API_KEY: 'test',
      GBRAIN_SEARCH_EXCLUDE: 'people/',
      GBRAIN_SCHEMA_PACK: 'different-pack',
      GBRAIN_STATEMENT_TIMEOUT: '1234',
    };
    for (const [name, args] of [
      ['stats', ['stats', '--json']],
      ['conflicts', ['conflicts', 'people/alice-example', '--json']],
      ['entity-timeline', ['entity-timeline', 'people/alice-example', '--json']],
    ] as Array<[string, string[]]>) {
      const r = await cli(args, extraEnv);
      expect(r.stderr, `${name} hit pglite_busy with mismatched provider env`).not.toContain('pglite_busy');
      expect(r.exitCode).toBe(0);
      expect(stable(r.stdout, name)).toBe(cold.get(name)!);
    }
  }, 90_000);
});
