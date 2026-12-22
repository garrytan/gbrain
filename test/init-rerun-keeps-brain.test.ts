/**
 * #12346: re-running `gbrain init` never points config.json at another, empty brain. Plain init keeps a configured
 * Postgres URL; `init --pglite` keeps a configured PGLite path unless --path names another. Explicit engine flags still
 * switch. The live Postgres half is test/e2e/datastore-targeting-postgres.test.ts; here the URL points at a closed
 * loopback port, so the connect fails right after the routing under test.
 */
import { afterAll, describe, expect, test as testRaw } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const CLOSED_URL = 'postgresql://postgres:postgres@127.0.0.1:9/gbrain_kept';
const homes: string[] = [];
const test = (name: string, fn: () => Promise<void>) => testRaw(name, fn, 240_000);
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

function setup(config: (home: string) => Record<string, unknown>) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-init-rerun-')));
  homes.push(home);
  mkdirSync(join(home, '.gbrain'));
  mkdirSync(join(home, 'cwd'));
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config(home)));
  return home;
}

async function gbrain(home: string, args: string[], stdin?: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], {
    env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1', ...env },
    cwd: join(home, 'cwd'), stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

const readConfig = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as Record<string, unknown>;
const defaultBrain = (home: string) => join(home, '.gbrain', 'brain.pglite');
const PAGE = '---\ntitle: Alice Example\ntype: person\n---\nAlice Example works on the synthetic project.\n';

describe('#12346 plain init keeps a configured Postgres brain', () => {
  for (const flags of [[], ['--json'], ['--search-mode', 'balanced']]) {
    test(`init --no-embedding ${flags.join(' ')}`.trim(), async () => {
      const home = setup(() => ({ engine: 'postgres', database_url: CLOSED_URL }));
      const r = await gbrain(home, ['init', '--no-embedding', ...flags]);
      const cfg = readConfig(home);
      expect({ engine: cfg.engine, database_url: cfg.database_url, database_path: cfg.database_path })
        .toEqual({ engine: 'postgres', database_url: CLOSED_URL, database_path: undefined });
      expect(existsSync(defaultBrain(home))).toBe(false);
      expect(r.stdout).not.toMatch(/"engine":\s*"pglite"/);
      expect(r.stderr).toContain('Existing postgres engine preserved');
    });
  }

  for (const flags of [[], ['--non-interactive']]) {
    test(`a config with a database_url and no engine is the Postgres brain every other command opens: init --no-embedding ${flags.join(' ')}`.trim(), async () => {
      const home = setup(() => ({ database_url: CLOSED_URL }));
      const r = await gbrain(home, ['init', '--no-embedding', ...flags]);
      expect(readConfig(home).database_url).toBe(CLOSED_URL);
      expect(readConfig(home).database_path).toBeUndefined();
      expect(existsSync(defaultBrain(home))).toBe(false);
      expect(r.stderr).not.toContain('--url');
    });
  }

  test('--path names a local brain: a database_url without an engine is never connected to in its place', async () => {
    const config = { database_url: CLOSED_URL };
    const home = setup(() => config);
    const named = join(home, 'named.pglite');
    const refused = await gbrain(home, ['init', '--non-interactive', '--no-embedding', '--path', named]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('--non-interactive requires --url');
    expect(readConfig(home)).toEqual(config);
    const forced = await gbrain(home, ['init', '--force', '--no-embedding', '--path', named]);
    expect(forced.code, forced.stderr).toBe(0);
    expect(forced.stderr).not.toContain('postgres engine preserved');
    expect(readConfig(home)).toMatchObject({ engine: 'pglite', database_path: named });

    const local = setup((h) => ({ database_path: join(h, 'work.pglite') })), other = join(local, 'other.pglite');
    const kept = await gbrain(local, ['init', '--non-interactive', '--no-embedding', '--path', other]);
    expect(kept.code, kept.stderr).toBe(0);
    expect(readConfig(local)).toMatchObject({ engine: 'pglite', database_path: other });
  });

  test('control: --pglite still switches a Postgres config to the default PGLite path', async () => {
    const home = setup(() => ({ engine: 'postgres', database_url: CLOSED_URL }));
    const r = await gbrain(home, ['init', '--pglite', '--no-embedding']);
    expect(r.code, r.stderr).toBe(0);
    expect(readConfig(home)).toMatchObject({ engine: 'pglite', database_path: defaultBrain(home) });
  });
});

describe('#12346 init --pglite keeps a PGLite brain at its own path', () => {
  test('a config with a database_path and no engine keeps that path', async () => {
    const home = setup((h) => ({ database_path: join(h, 'work.pglite'), embedding_disabled: true }));
    const r = await gbrain(home, ['init', '--no-embedding']);
    expect(r.code, r.stderr).toBe(0);
    expect(readConfig(home)).toMatchObject({ engine: 'pglite', database_path: join(home, 'work.pglite') });
    expect(existsSync(defaultBrain(home))).toBe(false);
  });

  test('the page written before the re-run is still found after it; --path still names another brain', async () => {
    const home = setup(() => ({}));
    const work = join(home, 'brains', 'work.pglite');
    const first = await gbrain(home, ['init', '--pglite', '--no-embedding', '--path', work]);
    expect(first.code, first.stderr).toBe(0);
    const put = await gbrain(home, ['put', 'people/alice-example', '--content-origin', 'user_said'], PAGE);
    expect(put.code, put.stderr).toBe(0);

    const again = await gbrain(home, ['init', '--pglite', '--no-embedding']);
    expect(again.code, again.stderr).toBe(0);
    expect(readConfig(home)).toMatchObject({ engine: 'pglite', database_path: work });
    expect(existsSync(defaultBrain(home))).toBe(false);
    const get = await gbrain(home, ['get', 'people/alice-example']);
    expect(get.code, get.stderr).toBe(0);
    expect(get.stdout).toContain('synthetic project');

    const other = join(home, 'brains', 'other.pglite');
    const named = await gbrain(home, ['init', '--pglite', '--no-embedding', '--path', other]);
    expect(named.code, named.stderr).toBe(0);
    expect(readConfig(home).database_path).toBe(other);
  });

  test('reinit-pglite re-creates the brain at its own path, where its printed rollback expects it', async () => {
    const home = setup(() => ({}));
    const work = join(home, 'brains', 'work.pglite');
    const first = await gbrain(home, ['init', '--pglite', '--no-embedding', '--db-only', '--path', work]);
    expect(first.code, first.stderr).toBe(0);
    const reinit = ['reinit-pglite', '--embedding-model', 'openai:text-embedding-3-small', '--embedding-dimensions', '1536', '--no-sync', '--yes'];
    const asked = await gbrain(home, reinit);
    const hash = /--expect (ph_[0-9a-f]+)/.exec(asked.stdout + asked.stderr)?.[1];
    expect(hash, asked.stderr).toBeDefined();
    const run = await gbrain(home, [...reinit, '--expect', hash!], undefined, { GBRAIN_INIT_SKIP_EMBED_CHECK: '1', OPENAI_API_KEY: 'synthetic' });
    expect(run.code, run.stdout + run.stderr).toBe(0);
    expect(readConfig(home).database_path).toBe(work);
    expect(existsSync(join(work, 'PG_VERSION'))).toBe(true);
    expect(existsSync(join(`${work}.bak`, 'PG_VERSION'))).toBe(true);
    expect(existsSync(defaultBrain(home))).toBe(false);
  });
});
