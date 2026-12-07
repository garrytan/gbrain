/**
 * scripts/stress/run.ts against a real PostgreSQL server: every database
 * iteration gets its own fresh database (CREATE DATABASE … TEMPLATE), a
 * gated arm that never connects fails, and owned databases are dropped after
 * the run and after Ctrl-C. Runs where DATABASE_URL names a test server
 * (test/postgres-unit-arms.txt, docs/TESTING.md#stress-gate).
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import { sweepOwned } from '../../scripts/stress/run.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const REPO = join(import.meta.dir, '..', '..');
const RUNNER = join(REPO, 'scripts', 'stress', 'run.ts');
const DB = process.env.DATABASE_URL;
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-test-stress-pg-'));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body); }
  return root;
}
const runnerEnv = (root: string, extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, GBRAIN_STRESS_ROOT: root, GBRAIN_STRESS_ADMIN_URL: DB, ...extra };
  delete env.DATABASE_URL;
  return env;
};
async function stressDatabases(tag: string): Promise<string[]> {
  const sql = postgres(DB!, { max: 1, onnotice: () => {} });
  try { return (await sql`SELECT datname FROM pg_database WHERE datname LIKE ${`gbrain_stress_${tag}%`}`).map(r => String(r.datname)); } finally { await sql.end({ timeout: 5 }); }
}
const connect = `import postgres from ${JSON.stringify(join(REPO, 'vendor/postgres/src/index.js'))};\nimport { appendFileSync } from 'node:fs';\n`;

const CLAIMS = "on: [pull_request, push]\njobs:\n  claims:\n    steps:\n      - name: run\n        run: bash scripts/run-with-receipt.sh fixture-lane x -- bun test test/needs-addon.test.ts\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_ADDON: '1'\n          GBRAIN_TEST_RECEIPT_DIR: dir\n      - run: bun scripts/require-executed-tests.ts dir fixture-lane\n";
/** A database file that needs an addon it does not have. `note` makes it record its skip the way the real addon-gated files do
 *  (test/helpers/prerequisite-skip.ts), naming that variable; `noteFile` names another file instead of itself. */
const needsAddon = (o: { note?: string; noteFile?: string } = {}) => `import { test } from 'bun:test';
import { notePrerequisiteSkip } from ${JSON.stringify(join(REPO, 'test/helpers/prerequisite-skip.ts'))};
const HAVE_ADDON = false;
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_FIXTURE_ADDON === '1') throw new Error('missing addon');
${o.note ? `if (!HAVE_ADDON) notePrerequisiteSkip(${JSON.stringify(o.note)}, ${o.noteFile ? JSON.stringify(o.noteFile) : 'import.meta.path'});` : ''}
test.skipIf(!HAVE_ADDON || !process.env.DATABASE_URL)('needs the addon and a database', () => {});
`;

describe.skipIf(!DB)('test:stress with a database', () => {
  // These tests create and drop databases on DATABASE_URL's server: refuse one that is not a test database.
  beforeAll(() => assertSafeE2eDatabaseUrl(DB!));

  test('each database iteration gets a fresh database, and every one is dropped afterwards', async () => {
    const root = tree({ 'test/arm.test.ts': `${connect}import { test, expect } from 'bun:test';\ntest.skipIf(!process.env.DATABASE_URL)('postgres arm', async () => {\n  const sql = postgres(process.env.DATABASE_URL!, { max: 1 });\n  const [{ db }] = await sql\`SELECT current_database() AS db\`;\n  await sql\`CREATE TABLE leftover (id int)\`;\n  await sql.end();\n  appendFileSync(process.env.STRESS_FIXTURE_LOG!, db + '\\n');\n  expect(db).toMatch(/^gbrain_stress_.*_test$/);\n});\n` });
    const log = join(root, 'dbs.txt');
    const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/arm.test.ts', '--postgres', '--iterations', '3', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root, { STRESS_FIXTURE_LOG: log }), timeout: 180_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    const names = readFileSync(log, 'utf8').trim().split('\n');
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(3);
    const manifest = JSON.parse(readFileSync(join(root, 'out', 'stress-manifest.json'), 'utf8'));
    expect(manifest.files[0]).toMatchObject({ profile: 'postgres-arm', env: 'database', arm: 'pglite+postgres', status: 'pass' });
    for (const it of manifest.files[0].iterations) expect(it.databaseActivity).toBeGreaterThan(0);
    const tag = /^gbrain_stress_(\d+_[0-9a-f]+)_i\d+_test$/.exec(names[0]!)![1]!;
    expect(await stressDatabases(tag)).toEqual([]);
    expect(readdirSync(join(root, '.context', 'test-stress', 'owned'))).toEqual([]);
  }, 200_000);

  test('a gated arm that never reaches its database fails the iteration', () => {
    const root = tree({ 'test/silent.test.ts': "import { test } from 'bun:test';\ntest.skipIf(!process.env.DATABASE_URL)('claims a postgres arm', () => {});\n" });
    const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/silent.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('the PostgreSQL arm never connected');
  }, 150_000);

  test('a database file that skips every test for a prerequisite its owning lane supplies is not stressed, not a never-connected failure', () => {
    const root = tree({
      'test/needs-addon.test.ts': needsAddon({ note: 'GBRAIN_TEST_REQUIRE_FIXTURE_ADDON' }),
      '.github/workflows/claims.yml': CLAIMS,
    });
    const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/needs-addon.test.ts', '--postgres', '--iterations', '2', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.stdout).not.toContain('the PostgreSQL arm never connected');
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    const manifest = JSON.parse(readFileSync(join(root, 'out', 'stress-manifest.json'), 'utf8'));
    const arm = manifest.files.find((f: { profile: string }) => f.profile === 'postgres-arm');
    expect(arm).toMatchObject({ env: 'database', status: 'not-stressed', reason: expect.stringContaining('.github/workflows/claims.yml supplies the prerequisite') });
    expect(arm.iterations).toHaveLength(1);
  }, 150_000);

  test('a skip record is found when --out is a sibling directory whose name starts with the checkout\'s name', () => {
    const root = tree({
      'test/needs-addon.test.ts': needsAddon({ note: 'GBRAIN_TEST_REQUIRE_FIXTURE_ADDON' }),
      '.github/workflows/claims.yml': CLAIMS,
    });
    const out = `${root}-results`;
    dirs.push(out);
    const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/needs-addon.test.ts', '--postgres', '--iterations', '1', '--out', out], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.stdout).not.toContain('the PostgreSQL arm never connected');
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  }, 150_000);

  for (const [what, file] of [
    ['bare JUnit skips with no record of why', needsAddon()],
    ['a skip record that names a variable its owning lane does not set', needsAddon({ note: 'GBRAIN_TEST_REQUIRE_OTHER' })],
    ['a skip record written for another file', needsAddon({ note: 'GBRAIN_TEST_REQUIRE_FIXTURE_ADDON', noteFile: '/elsewhere/test/other.test.ts' })],
  ] as const) {
    test(`an owned database file whose arm never connected, with ${what}, fails: the skips may come from a bad DATABASE_URL or a pooler that is down`, () => {
      const root = tree({ 'test/needs-addon.test.ts': file, '.github/workflows/claims.yml': CLAIMS });
      const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/needs-addon.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
      expect(r.stdout).toContain('the PostgreSQL arm never connected');
    }, 150_000);
  }

  /** Reuse the real wrapper and helpers, but put fixture files and ownership records in a private checkout. */
  function e2eTree(files: Record<string, string>): string {
    const root = tree(files);
    for (const path of ['scripts', 'src', 'vendor', 'node_modules', 'package.json', 'bunfig.toml', 'tsconfig.json', 'test/helpers']) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      symlinkSync(join(REPO, path), join(root, path));
    }
    return root;
  }

  function stressFixture(root: string, file: string, extra: Record<string, string> = {}) {
    return spawnSync(process.execPath, ['--no-env-file', RUNNER, file, '--postgres', '--iterations', '1', '--out', join(root, 'out')], {
      cwd: root, encoding: 'utf8', env: runnerEnv(root, extra), timeout: 150_000,
    });
  }

  test('sweeping a folder preserves unrelated files, directories, malformed records and unowned names', async () => {
    const root = tree({ 'test/probe.test.ts': `${connect}import { test } from 'bun:test';
      test('connect', async () => { const sql = postgres(process.env.DATABASE_URL!); await sql\`SELECT 1\`; await sql.end(); });` });
    const owned = join(root, 'owned');
    mkdirSync(join(owned, 'directory.json'), { recursive: true });
    writeFileSync(join(owned, 'sentinel.txt'), 'keep');
    writeFileSync(join(owned, 'bad.json'), 'not json');
    const gone = spawnSync(process.execPath, ['--no-env-file', '-e', '0']).pid!;
    const u = new URL(DB!);
    const record = { pid: gone, server: `${u.hostname}:${u.port || '5432'}`, databases: [] as string[] };
    // The admin database must survive even if an invalid record asks the sweep to drop it.
    writeFileSync(join(owned, 'foreign.json'), JSON.stringify({ ...record, databases: [u.pathname.slice(1)] }));
    writeFileSync(join(owned, 'foreign-compose.json'), JSON.stringify({ ...record, compose: 'other-project' }));
    const name = `gbrain_stress_sweep_${randomUUID().replaceAll('-', '')}_test`;
    const admin = postgres(DB!, { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      writeFileSync(join(owned, 'stale.json'), JSON.stringify({ ...record, databases: [name] }));
      const r = stressFixture(root, 'test/probe.test.ts', { GBRAIN_STRESS_OWNED_DIR: owned });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      expect(readFileSync(join(owned, 'sentinel.txt'), 'utf8')).toBe('keep');
      expect(readdirSync(owned).sort()).toEqual(['bad.json', 'directory.json', 'foreign-compose.json', 'foreign.json', 'sentinel.txt']);
      expect((await admin`SELECT datname FROM pg_database WHERE datname = ${name}`).length).toBe(0);
    } finally {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    }
  }, 180_000);

  // These snippets run only in generated child files, never in this test process.
  const fixtureKey = 'process.env.WAKESHIFT_API_KEY';
  for (const setup of [`delete ${fixtureKey};`, `${fixtureKey} = 'fixture';`]) {
    test(`hermetic secret setup cannot explain a skipped database arm: ${setup}`, () => {
      const root = e2eTree({ 'test/e2e/managed.test.ts': `import { test } from 'bun:test';
        ${setup}
        test.skipIf(true)('postgres', () => {});` });
      const r = stressFixture(root, 'test/e2e/managed.test.ts');
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
      expect(r.stdout).toContain('the PostgreSQL arm never connected');
    }, 180_000);
  }

  test('a setup query cannot excuse all-skipped database tests through a platform mention', () => {
    const root = tree({
      'test/setup-query.test.ts': `${connect}import { test } from 'bun:test';
        void process.platform;
        const sql = postgres(process.env.DATABASE_URL!); await sql\`SELECT 1\`; await sql.end();
        test.skip('database arm', () => {});`,
      'test/postgres-unit-arms.txt': 'test/setup-query.test.ts\n',
    });
    const r = stressFixture(root, 'test/setup-query.test.ts');
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('zero tests executed');
  }, 180_000);

  test('one local passing test cannot hide a skipped PostgreSQL E2E arm', () => {
    const root = e2eTree({ 'test/e2e/mixed.test.ts': `import { test } from 'bun:test';
      test('local', () => {});
      const hasDatabase = () => false;
      test.skipIf(!hasDatabase())('postgres', () => {});` });
    const r = stressFixture(root, 'test/e2e/mixed.test.ts');
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('the PostgreSQL arm never connected');
  }, 180_000);

  test('a checkout .env cannot supply credentials or database URLs to the runner or its E2E child', () => {
    const root = e2eTree({
      '.env': 'ANTHROPIC_API_KEY=fixture-unwanted-key\nDATABASE_URL=postgres://prod.invalid/real\nGBRAIN_SUPAVISOR_URL=postgres://prod.invalid/real\nGBRAIN_PGBOUNCER_URL=postgres://prod.invalid/real\n',
      'test/e2e/environment.test.ts': `${connect}import { test, expect } from 'bun:test';
        test('only the supplied database is present', async () => {
          expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
          expect(process.env.GBRAIN_SUPAVISOR_URL).toBeUndefined();
          expect(process.env.GBRAIN_PGBOUNCER_URL).toBeUndefined();
          expect(process.env.DATABASE_URL).not.toContain('prod.invalid');
          const sql = postgres(process.env.DATABASE_URL!); await sql\`SELECT 1\`; await sql.end();
        });`,
    });
    const env = runnerEnv(root);
    for (const k of ['ANTHROPIC_API_KEY', 'GBRAIN_SUPAVISOR_URL', 'GBRAIN_PGBOUNCER_URL']) delete env[k];
    // Same entry point as stressCheckout, but a private cwd with an adversarial .env.
    const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/e2e/environment.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], {
      cwd: root, encoding: 'utf8', env, timeout: 150_000,
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  }, 180_000);

  /** Runs scripts/run-e2e.sh on one fixture against a database of its own, created here and dropped afterwards. */
  async function onOwnDatabase(tag: string, body: (url: string, admin: ReturnType<typeof postgres>) => Promise<void>) {
    // A random name, dropped only after this call created it: two runs on one server never touch each other's database.
    const name = `gbrain_stress_${tag}_${randomUUID().replaceAll('-', '')}_test`;
    const admin = postgres(DB!, { max: 1, onnotice: () => {} });
    const owned = join(REPO, '.context', 'test-stress', 'wrapper-fixtures-owned');
    mkdirSync(owned, { recursive: true });
    await sweepOwned(DB!, owned);
    const record = join(owned, `${process.pid}-${randomUUID()}.json`);
    const server = new URL(DB!);
    writeFileSync(record, JSON.stringify({ pid: process.pid, server: `${server.hostname}:${server.port || '5432'}`, databases: [name] }));
    let created = false;
    try {
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      created = true;
      const url = new URL(DB!); url.pathname = `/${name}`;
      await body(url.toString(), admin);
    } finally {
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
      rmSync(record, { force: true });
    }
  }
  /** The wrapper runs from the checkout and checks that the native report names the selected file, so it gets a real E2E file:
   *  test/e2e/db-guard.test.ts runs its tests without opening a database connection. */
  const CONNECTION_FREE = 'test/e2e/db-guard.test.ts';
  const wrapper = (url: string, extra: Record<string, string> = {}) =>
    spawnSync('bash', [join(REPO, 'scripts/run-e2e.sh'), CONNECTION_FREE], { cwd: REPO, encoding: 'utf8', env: { ...process.env, DATABASE_URL: url, ...extra }, timeout: 120_000 });
  const transactions = async (admin: ReturnType<typeof postgres>, url: string) =>
    Number((await admin`SELECT (xact_commit + xact_rollback)::int AS n FROM pg_stat_database WHERE datname = ${new URL(url).pathname.slice(1)}`)[0]?.n ?? 0);

  test('on a fresh stress database the E2E wrapper serves no transaction of its own before the first file', async () => {
    await onOwnDatabase('wrapper', async (url, admin) => {
      const r = wrapper(url, { GBRAIN_E2E_FRESH_DATABASE: '1' });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      expect(r.stdout).toContain('Files: 1 total, 1 passed, 0 failed');
      await Bun.sleep(1000);
      expect(await transactions(admin, url)).toBe(0);
    });
  }, 150_000);

  test('a reused database still has stale sessions cleared before the first file (scripts/ubicloud/ci-item.sh runs one file per wrapper call)', async () => {
    await onOwnDatabase('reused', async (url, admin) => {
      const stale = postgres(url, { max: 1, onnotice: () => {} });
      try {
        const [{ pid }] = await stale`SELECT pg_backend_pid()::int AS pid`;
        const r = wrapper(url);
        expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
        expect(r.stdout).toContain('Files: 1 total, 1 passed, 0 failed');
        expect((await admin`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}`).length).toBe(0);
      } finally { await stale.end({ timeout: 1 }).catch(() => {}); }
    });
  }, 150_000);

  test('the E2E wrapper keeps the PG17 requirement: a required PG17 server that is missing fails the file instead of skipping it', async () => {
    await onOwnDatabase('pg17', async url => {
      const env: Record<string, string | undefined> = { ...process.env, DATABASE_URL: url, GBRAIN_TEST_REQUIRE_SEED_PG17: '1' };
      delete env.GBRAIN_TEST_SEED_PG17_URL;
      const r = spawnSync('bash', [join(REPO, 'scripts/run-e2e.sh'), 'test/e2e/shadow-seed-pg17.test.ts'], { cwd: REPO, encoding: 'utf8', env, timeout: 120_000 });
      expect(r.status, `${r.stdout}\n${r.stderr}`).not.toBe(0);
      expect(`${r.stdout}\n${r.stderr}`).toContain('GBRAIN_TEST_REQUIRE_SEED_PG17');
    });
  }, 150_000);

  /** Runs the stress check on a real E2E file of this checkout, with `unset` removed from its environment. The run records the
   *  databases it owns in a private folder: the checkout's own folder holds the records of other runs, which this one must not sweep. */
  function stressCheckout(file: string, unset: string[] = []) {
    const out = mkdtempSync(join(tmpdir(), 'gbrain-test-stress-checkout-'));
    const owned = mkdtempSync(join(tmpdir(), 'gbrain-test-stress-owned-'));
    dirs.push(out, owned);
    const env: Record<string, string | undefined> = { ...process.env, GBRAIN_STRESS_ADMIN_URL: DB, GBRAIN_STRESS_OWNED_DIR: owned };
    for (const k of ['DATABASE_URL', 'GBRAIN_STRESS_ROOT', ...unset]) delete env[k];
    return spawnSync(process.execPath, ['--no-env-file', RUNNER, file, '--postgres', '--iterations', '1', '--out', out], { cwd: REPO, encoding: 'utf8', env, timeout: 150_000 });
  }

  test('an E2E file that runs its tests without touching the database passes stress: with no skipped database arm', () => {
    const r = stressCheckout('test/e2e/db-guard.test.ts');
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('1 passed');
  }, 180_000);

  test('a private ownership folder leaves records in the fixture checkout untouched', () => {
    const root = e2eTree({ 'test/e2e/local.test.ts': "import { test } from 'bun:test'; test('local', () => {});" });
    const ownedDir = join(root, '.context', 'test-stress', 'owned');
    mkdirSync(ownedDir, { recursive: true });
    const planted = join(ownedDir, 'planted.json');
    const gone = spawnSync(process.execPath, ['--no-env-file', '-e', '0']).pid!;
    writeFileSync(planted, JSON.stringify({ pid: gone, server: 'planted.invalid:1', databases: [], compose: `gbrain-stress-${gone}` }));
    const r = stressFixture(root, 'test/e2e/local.test.ts', { GBRAIN_STRESS_OWNED_DIR: join(root, 'private-owned') });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(existsSync(planted)).toBe(true);
  }, 180_000);

  for (const [file, unset, reason] of [
    ['test/e2e/install-real-hermes.serial.test.ts', ['GBRAIN_REAL_HERMES_E2E'], 'owning job in .github/workflows/heavy-tests.yml'],
    ['test/e2e/pgbouncer-teardown.test.ts', ['GBRAIN_PGBOUNCER_URL', 'GBRAIN_PGBOUNCER_DIRECT_URL'], 'without the PgBouncer fixture (GBRAIN_PGBOUNCER_URL)'],
    ['test/e2e/supavisor-read-pool.test.ts', ['GBRAIN_SUPAVISOR_URL'], 'without GBRAIN_SUPAVISOR_URL'],
    ['test/e2e/salience-llm-routing.test.ts', ['ANTHROPIC_API_KEY'], 'without ANTHROPIC_API_KEY'],
  ] as const) {
    test(`an E2E file that skips every test without ${unset[0]}, which this run does not have, is not stressed, as on master`, () => {
      const r = stressCheckout(file, [...unset]);
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      expect(r.stdout).toContain(reason);
      expect(r.stdout).toContain('1 not stressed');
    }, 180_000);
  }

  test('a platform skip rule does not excuse a database arm that never connected', () => {
    const root = tree({ 'test/gated.test.ts': "import { test } from 'bun:test';\nconst unix = process.platform !== 'win32';\ntest.skipIf(!unix || !!process.env.DATABASE_URL)('runs only without a database', () => {});\n" });
    const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/gated.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('the PostgreSQL arm never connected');
    expect(r.stdout).not.toContain('platform-only tests');
  }, 150_000);

  test('a workflow that only mentions a database file does not excuse an arm that never connected', () => {
    const root = tree({
      'test/gated.test.ts': "import { test } from 'bun:test';\ntest.skipIf(!!process.env.DATABASE_URL)('runs only without a database', () => {});\n",
      '.github/workflows/heavy-tests.yml': "# test/gated.test.ts is mentioned here, but no step runs it\njobs: {}\n",
    });
    const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/gated.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('the PostgreSQL arm never connected');
  }, 150_000);

  test('a database run that leaves no test report is not read as an owned all-skipped file', () => {
    const root = tree({
      'test/needs-addon.test.ts': "import { test } from 'bun:test';\nconst HAVE_ADDON = false;\nif (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_FIXTURE_ADDON === '1') throw new Error('missing addon');\nif (process.env.DATABASE_URL) process.exit(0);\ntest.skipIf(!HAVE_ADDON || !process.env.DATABASE_URL)('needs the addon and a database', () => {});\n",
      '.github/workflows/claims.yml': CLAIMS,
    });
    const r = spawnSync(process.execPath, ['--no-env-file', RUNNER, 'test/needs-addon.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('the PostgreSQL arm never connected');
  }, 150_000);

  test('Ctrl-C stops the running file and drops every database the run created', async () => {
    const root = tree({ 'test/slow.test.ts': `${connect}import { test } from 'bun:test';\ntest.skipIf(!process.env.DATABASE_URL)('holds', async () => {\n  appendFileSync(process.env.STRESS_FIXTURE_LOG!, 'started\\n');\n  await new Promise(r => setTimeout(r, 60_000));\n}, 120_000);\n` });
    const log = join(root, 'started.txt');
    const child = spawn(process.execPath, ['--no-env-file', RUNNER, 'test/slow.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { env: runnerEnv(root, { STRESS_FIXTURE_LOG: log }), stdio: 'ignore' });
    const exited = new Promise<number | null>(res => child.on('exit', code => res(code)));
    const deadline = Date.now() + 60_000;
    while (!existsSync(log) && Date.now() < deadline) await Bun.sleep(100);
    expect(existsSync(log)).toBe(true);
    const owned = join(root, '.context', 'test-stress', 'owned');
    const record = JSON.parse(readFileSync(join(owned, readdirSync(owned)[0]!), 'utf8')) as { databases: string[] };
    expect(record.databases.length).toBe(2);
    child.kill('SIGINT');
    expect(await exited).toBe(130);
    const tag = /^gbrain_stress_(\d+_[0-9a-f]+)_/.exec(record.databases[0]!)![1]!;
    expect(await stressDatabases(tag)).toEqual([]);
    expect(readdirSync(owned)).toEqual([]);
  }, 120_000);
});
