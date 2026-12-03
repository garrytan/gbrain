/**
 * scripts/stress/run.ts against a real PostgreSQL server: every database
 * iteration gets its own fresh database (CREATE DATABASE … TEMPLATE), a
 * gated arm that never connects fails, and owned databases are dropped after
 * the run and after Ctrl-C. Runs where DATABASE_URL names a test server
 * (test/postgres-unit-arms.txt, docs/TESTING.md#stress-gate).
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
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

const CLAIMS = "jobs:\n  claims:\n    steps:\n      - name: run\n        run: bash scripts/run-with-receipt.sh fixture-lane x -- bun test test/needs-addon.test.ts\n        env:\n          GBRAIN_TEST_REQUIRE_FIXTURE_ADDON: '1'\n      - run: bun scripts/require-executed-tests.ts dir fixture-lane\n";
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
    const r = spawnSync(process.execPath, [RUNNER, 'test/arm.test.ts', '--postgres', '--iterations', '3', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root, { STRESS_FIXTURE_LOG: log }), timeout: 180_000 });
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
    const r = spawnSync(process.execPath, [RUNNER, 'test/silent.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('the PostgreSQL arm never connected');
  }, 150_000);

  test('a database file that skips every test for a prerequisite its owning lane supplies is not stressed, not a never-connected failure', () => {
    const root = tree({
      'test/needs-addon.test.ts': needsAddon({ note: 'GBRAIN_TEST_REQUIRE_FIXTURE_ADDON' }),
      '.github/workflows/claims.yml': CLAIMS,
    });
    const r = spawnSync(process.execPath, [RUNNER, 'test/needs-addon.test.ts', '--postgres', '--iterations', '2', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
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
    const r = spawnSync(process.execPath, [RUNNER, 'test/needs-addon.test.ts', '--postgres', '--iterations', '1', '--out', out], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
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
      const r = spawnSync(process.execPath, [RUNNER, 'test/needs-addon.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
      expect(r.stdout).toContain('the PostgreSQL arm never connected');
    }, 150_000);
  }

  /** Runs scripts/run-e2e.sh on one fixture against a database of its own, created here and dropped afterwards. */
  async function onOwnDatabase(tag: string, body: (url: string, admin: ReturnType<typeof postgres>) => Promise<void>) {
    // A random name, dropped only after this call created it: two runs on one server never touch each other's database.
    const name = `gbrain_stress_${tag}_${randomUUID().replaceAll('-', '')}_test`;
    const admin = postgres(DB!, { max: 1, onnotice: () => {} });
    let created = false;
    try {
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      created = true;
      const url = new URL(DB!); url.pathname = `/${name}`;
      await body(url.toString(), admin);
    } finally {
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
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
    return spawnSync(process.execPath, [RUNNER, file, '--postgres', '--iterations', '1', '--out', out], { cwd: REPO, encoding: 'utf8', env, timeout: 150_000 });
  }

  test('an E2E file that runs its tests without touching the database passes stress: only an all-skipped arm must prove it connected', () => {
    const r = stressCheckout('test/e2e/db-guard.test.ts');
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('1 passed');
  }, 180_000);

  test('a stress run on the checkout leaves the ownership records of other runs in the checkout alone', () => {
    // A run in another PID namespace (a container on the same checkout) looks dead from here, so its record must not be swept.
    const ownedDir = join(REPO, '.context', 'test-stress', 'owned');
    mkdirSync(ownedDir, { recursive: true });
    const planted = join(ownedDir, `planted-${randomUUID()}.json`);
    const gone = spawnSync(process.execPath, ['-e', '0']).pid!;
    writeFileSync(planted, JSON.stringify({ pid: gone, server: 'planted.invalid:1', databases: [], compose: `gbrain-stress-planted-${randomUUID().slice(0, 8)}` }));
    try {
      const r = stressCheckout('test/e2e/db-guard.test.ts');
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
      expect(existsSync(planted)).toBe(true);
    } finally { rmSync(planted, { force: true }); }
  }, 180_000);

  for (const [file, unset, reason] of [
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
    const r = spawnSync(process.execPath, [RUNNER, 'test/gated.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('the PostgreSQL arm never connected');
    expect(r.stdout).not.toContain('platform-only tests');
  }, 150_000);

  test('a workflow that only mentions a database file does not excuse an arm that never connected', () => {
    const root = tree({
      'test/gated.test.ts': "import { test } from 'bun:test';\ntest.skipIf(!!process.env.DATABASE_URL)('runs only without a database', () => {});\n",
      '.github/workflows/heavy-tests.yml': "# test/gated.test.ts is mentioned here, but no step runs it\njobs: {}\n",
    });
    const r = spawnSync(process.execPath, [RUNNER, 'test/gated.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('the PostgreSQL arm never connected');
  }, 150_000);

  test('a database run that leaves no test report is not read as an owned all-skipped file', () => {
    const root = tree({
      'test/needs-addon.test.ts': "import { test } from 'bun:test';\nconst HAVE_ADDON = false;\nif (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_FIXTURE_ADDON === '1') throw new Error('missing addon');\nif (process.env.DATABASE_URL) process.exit(0);\ntest.skipIf(!HAVE_ADDON || !process.env.DATABASE_URL)('needs the addon and a database', () => {});\n",
      '.github/workflows/claims.yml': CLAIMS,
    });
    const r = spawnSync(process.execPath, [RUNNER, 'test/needs-addon.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { encoding: 'utf8', env: runnerEnv(root), timeout: 120_000 });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('the PostgreSQL arm never connected');
  }, 150_000);

  test('Ctrl-C stops the running file and drops every database the run created', async () => {
    const root = tree({ 'test/slow.test.ts': `${connect}import { test } from 'bun:test';\ntest.skipIf(!process.env.DATABASE_URL)('holds', async () => {\n  appendFileSync(process.env.STRESS_FIXTURE_LOG!, 'started\\n');\n  await new Promise(r => setTimeout(r, 60_000));\n}, 120_000);\n` });
    const log = join(root, 'started.txt');
    const child = spawn(process.execPath, [RUNNER, 'test/slow.test.ts', '--postgres', '--iterations', '1', '--out', join(root, 'out')], { env: runnerEnv(root, { STRESS_FIXTURE_LOG: log }), stdio: 'ignore' });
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
