/**
 * Regression tests for Astra W3a group K2:
 *   - archived source rejected by sources default, config set sources.default, and sources attach
 *   - unknown source rejected by all three setters with unknown_source
 *   - archiving the currently active sources.default succeeds with active_default_archived warning/notice
 *     (unmanaged CLI + managed persistence administration + managed CLI) without auto-redirect/restore
 *   - archiving a non-default source emits NO active_default_archived notice or warning
 *   - after explicit sources restore, all three setters accept the restored source
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'cli.ts');

const suiteTempDirs: string[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string, suite = false): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  (suite ? suiteTempDirs : tempDirs).push(dir);
  return dir;
}

let templateUnmanagedDb = '';
let managedCliHome = '';
let managedAdminHome = '';
let managedAdminEngine: PGLiteEngine;

async function seedSources(engine: PGLiteEngine): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name, archived)
     VALUES ('beta', 'Beta Source', false),
            ('gamma', 'Gamma Source', false)`,
  );
  await engine.executeRaw(
    `INSERT INTO sources (id, name, archived, archived_at, archive_expires_at)
     VALUES ('old', 'Old Source', true, now(), now() + interval '72 hours')`,
  );
  await engine.setConfig('sources.default', 'beta');
}

beforeAll(async () => {

  // 1. Template on-disk unmanaged PGLite store copied per CLI test.
  const templateRoot = makeTempDir('gbrain-k2-template-', true);
  templateUnmanagedDb = join(templateRoot, 'brain.pglite');
  const unmanagedSeed = new PGLiteEngine();
  try {
    await unmanagedSeed.connect({ engine: 'pglite', database_path: templateUnmanagedDb });
    await unmanagedSeed.initSchema();
    await seedSources(unmanagedSeed);
  } finally {
    await unmanagedSeed.disconnect();
  }

  // 2. Managed on-disk store + registered CLI writer for managed CLI sources archive test.
  managedCliHome = makeTempDir('gbrain-k2-managed-cli-', true);
  const managedCliDb = join(managedCliHome, '.gbrain', 'brain.pglite');
  mkdirSync(dirname(managedCliDb), { recursive: true });
  cpSync(templateUnmanagedDb, managedCliDb, { recursive: true });
  writeFileSync(
    join(managedCliHome, '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'pglite', database_path: managedCliDb, embedding_disabled: true }, null, 2) + '\n',
    'utf8',
  );
  const managedCliSeed = new PGLiteEngine();
  try {
    await managedCliSeed.connect({ engine: 'pglite', database_path: managedCliDb });
    await withEnv(
      { GBRAIN_HOME: managedCliHome, HOME: managedCliHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined },
      async () => {
        await registerLocalWriter(managedCliSeed, 'cli');
        await managedCliSeed.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      },
    );
    await disposePersistenceConsumer(managedCliSeed);
  } finally {
    await managedCliSeed.disconnect();
  }

  // 3. In-memory managed engine for direct runPersistenceAdministration tests.
  managedAdminHome = makeTempDir('gbrain-k2-managed-admin-', true);
  managedAdminEngine = new PGLiteEngine();
  await managedAdminEngine.connect({ database_url: '' });
  await managedAdminEngine.initSchema();
  await seedSources(managedAdminEngine);
  await withEnv(
    { GBRAIN_HOME: managedAdminHome, HOME: managedAdminHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined },
    async () => {
      await registerLocalWriter(managedAdminEngine, 'cli');
      await managedAdminEngine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    },
  );
}, 90_000);

afterAll(async () => {
  await disposePersistenceConsumer(managedAdminEngine).catch(() => {});
  await managedAdminEngine?.disconnect().catch(() => {});
  while (suiteTempDirs.length > 0) {
    const dir = suiteTempDirs.pop();
    if (!dir) continue;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function cloneSeededBrain(): { home: string; cwd: string } {
  const home = makeTempDir('gbrain-k2-home-');
  const cwd = makeTempDir('gbrain-k2-cwd-');
  const dbPath = join(home, '.gbrain', 'brain.pglite');
  mkdirSync(dirname(dbPath), { recursive: true });
  cpSync(templateUnmanagedDb, dbPath, { recursive: true });
  writeFileSync(
    join(home, '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'pglite', database_path: dbPath, embedding_disabled: true }, null, 2) + '\n',
    'utf8',
  );
  return { home, cwd };
}

interface CliRunOpts {
  home: string;
  cwd: string;
  timeoutMs?: number;
}

interface CliRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCli(args: string[], opts: CliRunOpts): Promise<CliRunResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  delete env.DATABASE_URL;
  delete env.GBRAIN_DATABASE_URL;
  delete env.GBRAIN_REMOTE_CLIENT_SECRET;
  delete env.GBRAIN_BRAIN_ID;
  delete env.GBRAIN_SOURCE;
  delete env.GBRAIN_SOURCE_ID;
  delete env.GBRAIN_MOUNTS_PATH;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  delete env.XDG_CONFIG_HOME;

  env.HOME = opts.home;
  env.GBRAIN_HOME = opts.home;
  env.GBRAIN_TELEMETRY = 'off';
  env.GBRAIN_SELF_UPGRADE_MODE = 'off';
  env.GBRAIN_SKIP_STARTUP_HOOKS = '1';
  env.GBRAIN_INIT_SKIP_FIRST_RUN = '1';
  env.GBRAIN_NO_AUTOPILOT_INSTALL = '1';
  env.GBRAIN_INIT_SKIP_EMBED_CHECK = '1';
  env.GBRAIN_SETUP_SKIP_AUDIENCE = '1';
  env.CI = '1';

  const proc = Bun.spawn({
    cmd: [process.execPath, '--no-env-file', '--no-install', CLI_PATH, ...args],
    cwd: opts.cwd,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const timeoutMs = opts.timeoutMs ?? 60_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill('SIGTERM'); } catch { /* exited */ }
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* exited */ } }, 2_000).unref();
  }, timeoutMs);
  timer.unref();

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`CLI timed out after ${timeoutMs}ms: gbrain ${args.join(' ')}\nstderr:\n${stderr}`);
    }
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timer);
  }
}

async function readDefaultSource(home: string, cwd: string): Promise<string> {
  const res = await runCli(['config', 'get', 'sources.default'], { home, cwd });
  expect(res.exitCode).toBe(0);
  return res.stdout.trim();
}

describe('source default & attach archive guard (K2)', () => {
  test('archived source is rejected by sources default, config set sources.default, and sources attach without mutating state', async () => {
    const { home, cwd } = cloneSeededBrain();

    // 1. gbrain sources default old (human and --json)
    const defHuman = await runCli(['sources', 'default', 'old'], { home, cwd });
    expect(defHuman.exitCode).toBe(1);
    expect(defHuman.stderr).toContain('archived_source_default');
    expect(defHuman.stderr).toContain('gbrain sources list --json');
    expect(defHuman.stderr).toContain('gbrain sources restore old');

    const defJson = await runCli(['sources', 'default', 'old', '--json'], { home, cwd });
    expect(defJson.exitCode).toBe(1);
    const defDoc = JSON.parse(defJson.stdout) as { code: string; message: string; suggestion: string };
    expect(defDoc.code).toBe('archived_source_default');
    expect(defDoc.message).toContain('gbrain sources restore old');
    expect(defDoc.suggestion).toContain('gbrain sources list --json');
    expect(defDoc.suggestion).toContain('gbrain sources restore old');
    expect(await readDefaultSource(home, cwd)).toBe('beta');

    // 2. gbrain config set sources.default old (human and --json)
    const cfgHuman = await runCli(['config', 'set', 'sources.default', 'old'], { home, cwd });
    expect(cfgHuman.exitCode).toBe(1);
    expect(cfgHuman.stderr).toContain('Error [archived_source_default]');
    expect(cfgHuman.stderr).toContain('gbrain sources list --json');
    expect(cfgHuman.stderr).toContain('gbrain sources restore old');
    // Exactly one clean error block on human stderr (no duplicated Error [archived_source_default]).
    expect((cfgHuman.stderr.match(/Error \[archived_source_default\]/g) ?? []).length).toBe(1);

    const cfgJson = await runCli(['config', 'set', 'sources.default', 'old', '--json'], { home, cwd });
    expect(cfgJson.exitCode).toBe(1);
    const cfgDoc = JSON.parse(cfgJson.stdout) as { code: string; message: string; suggestion: string };
    expect(cfgDoc.code).toBe('archived_source_default');
    expect(cfgDoc.suggestion).toContain('gbrain sources list --json');
    expect(cfgDoc.suggestion).toContain('gbrain sources restore old');
    expect(await readDefaultSource(home, cwd)).toBe('beta');

    // 3a. gbrain sources attach old with pre-existing .gbrain-source pinned to beta
    const pinnedDir = makeTempDir('gbrain-k2-pinned-');
    const pinFile = join(pinnedDir, '.gbrain-source');
    writeFileSync(pinFile, 'beta\n', 'utf8');

    const attachPinnedHuman = await runCli(['sources', 'attach', 'old'], { home, cwd: pinnedDir });
    expect(attachPinnedHuman.exitCode).toBe(1);
    expect(attachPinnedHuman.stderr).toContain('archived_source_default');
    expect(attachPinnedHuman.stderr).toContain('gbrain sources restore old');
    expect(readFileSync(pinFile, 'utf8')).toBe('beta\n');

    const attachPinnedJson = await runCli(['sources', 'attach', 'old', '--json'], { home, cwd: pinnedDir });
    expect(attachPinnedJson.exitCode).toBe(1);
    const attachPinnedDoc = JSON.parse(attachPinnedJson.stdout) as { code: string; message: string; suggestion: string };
    expect(attachPinnedDoc.code).toBe('archived_source_default');
    expect(attachPinnedDoc.message).toContain('"beta"');
    expect(attachPinnedDoc.suggestion).toContain('gbrain sources list --json');
    expect(attachPinnedDoc.suggestion).toContain('gbrain sources restore old');
    expect(readFileSync(pinFile, 'utf8')).toBe('beta\n');

    // 3b. gbrain sources attach old in a fresh directory with NO .gbrain-source
    const freshDir = makeTempDir('gbrain-k2-fresh-');
    const freshPin = join(freshDir, '.gbrain-source');

    const attachFreshHuman = await runCli(['sources', 'attach', 'old'], { home, cwd: freshDir });
    expect(attachFreshHuman.exitCode).toBe(1);
    expect(attachFreshHuman.stderr).toContain('archived_source_default');
    expect(existsSync(freshPin)).toBe(false);

    const attachFreshJson = await runCli(['sources', 'attach', 'old', '--json'], { home, cwd: freshDir });
    expect(attachFreshJson.exitCode).toBe(1);
    expect((JSON.parse(attachFreshJson.stdout) as { code: string }).code).toBe('archived_source_default');
    expect(existsSync(freshPin)).toBe(false);
  }, 120_000);

  test('unknown source missing-src is rejected by all three setters with unknown_source and preserves prior state', async () => {
    const { home, cwd } = cloneSeededBrain();
    const pinnedDir = makeTempDir('gbrain-k2-unk-pinned-');
    const pinFile = join(pinnedDir, '.gbrain-source');
    writeFileSync(pinFile, 'beta\n', 'utf8');
    const freshDir = makeTempDir('gbrain-k2-unk-fresh-');

    const defHuman = await runCli(['sources', 'default', 'missing-src'], { home, cwd });
    expect(defHuman.exitCode).toBe(1);
    expect(defHuman.stderr).toContain('unknown_source');

    const defJson = await runCli(['sources', 'default', 'missing-src', '--json'], { home, cwd });
    expect(defJson.exitCode).toBe(1);
    expect((JSON.parse(defJson.stdout) as { code: string }).code).toBe('unknown_source');

    const cfgHuman = await runCli(['config', 'set', 'sources.default', 'missing-src'], { home, cwd });
    expect(cfgHuman.exitCode).toBe(1);
    expect(cfgHuman.stderr).toContain('Error [unknown_source]');
    expect((cfgHuman.stderr.match(/Error \[unknown_source\]/g) ?? []).length).toBe(1);

    const cfgJson = await runCli(['config', 'set', 'sources.default', 'missing-src', '--json'], { home, cwd });
    expect(cfgJson.exitCode).toBe(1);
    expect((JSON.parse(cfgJson.stdout) as { code: string }).code).toBe('unknown_source');
    expect(await readDefaultSource(home, cwd)).toBe('beta');

    const attachPinned = await runCli(['sources', 'attach', 'missing-src', '--json'], { home, cwd: pinnedDir });
    expect(attachPinned.exitCode).toBe(1);
    expect((JSON.parse(attachPinned.stdout) as { code: string }).code).toBe('unknown_source');
    expect(readFileSync(pinFile, 'utf8')).toBe('beta\n');

    const attachFresh = await runCli(['sources', 'attach', 'missing-src'], { home, cwd: freshDir });
    expect(attachFresh.exitCode).toBe(1);
    expect(attachFresh.stderr).toContain('unknown_source');
    expect(existsSync(join(freshDir, '.gbrain-source'))).toBe(false);
  }, 120_000);

  test('unmanaged CLI: archiving active default warns and emits active_default_archived without changing sources.default; non-default stays silent', async () => {
    const { home, cwd } = cloneSeededBrain();

    // Non-default source gamma: NO warning or active_default_archived notice.
    const nonDefJson = await runCli(['sources', 'archive', 'gamma', '--json'], { home, cwd });
    expect(nonDefJson.exitCode).toBe(0);
    const nonDefPayload = JSON.parse(nonDefJson.stdout) as { archived?: boolean; notices?: Array<{ code: string }> };
    expect(nonDefPayload.archived).toBe(true);
    expect(nonDefPayload.notices ?? []).toEqual([]);
    expect(nonDefJson.stderr).not.toContain('Warning:');
    expect(nonDefJson.stderr).not.toContain('active_default_archived');
    expect(await readDefaultSource(home, cwd)).toBe('beta');

    // Restore gamma and archive in human mode: also no Warning.
    expect((await runCli(['sources', 'restore', 'gamma'], { home, cwd })).exitCode).toBe(0);
    const nonDefHuman = await runCli(['sources', 'archive', 'gamma'], { home, cwd });
    expect(nonDefHuman.exitCode).toBe(0);
    expect(nonDefHuman.stderr).not.toContain('Warning:');

    // Active default beta (human): succeeds, warns on stderr, leaves sources.default = beta.
    const defHuman = await runCli(['sources', 'archive', 'beta'], { home, cwd });
    expect(defHuman.exitCode).toBe(0);
    expect(defHuman.stderr).toContain('Warning:');
    expect(defHuman.stderr).toContain('sources.default still points at archived source "beta"');
    expect(defHuman.stderr).toContain('Nothing was automatically restored or redirected.');
    expect(await readDefaultSource(home, cwd)).toBe('beta');

    // Restore beta, then archive with --json: succeeds, emits active_default_archived notice + stderr Warning, keeps sources.default = beta.
    expect((await runCli(['sources', 'restore', 'beta'], { home, cwd })).exitCode).toBe(0);
    const defJson = await runCli(['sources', 'archive', 'beta', '--json'], { home, cwd });
    expect(defJson.exitCode).toBe(0);
    expect(defJson.stderr).toContain('Warning:');
    const defPayload = JSON.parse(defJson.stdout) as {
      archived?: boolean;
      notices?: Array<{ code: string; kind: string; source_id: string; message: string }>;
    };
    expect(defPayload.archived).toBe(true);
    expect(defPayload.notices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'active_default_archived',
          kind: 'safety',
          source_id: 'beta',
        }),
      ]),
    );
    expect(await readDefaultSource(home, cwd)).toBe('beta');
  }, 120_000);

  test('managed lifecycle (runPersistenceAdministration + CLI sources archive) emits active_default_archived only for active default', async () => {
    // 1. Direct runPersistenceAdministration on in-memory managed PGLite engine.
    await withEnv(
      { GBRAIN_HOME: managedAdminHome, HOME: managedAdminHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined },
      async () => {
        const nonDefResult = await runPersistenceAdministration(managedAdminEngine, 'source_lifecycle', {
          action: 'archive',
          source_id: 'gamma',
        });
        expect(nonDefResult.state).toBe('committed');
        expect(nonDefResult.notices).toBeUndefined();
        expect(await managedAdminEngine.getConfig('sources.default')).toBe('beta');

        const defResult = await runPersistenceAdministration(managedAdminEngine, 'source_lifecycle', {
          action: 'archive',
          source_id: 'beta',
        });
        expect(defResult.state).toBe('committed');
        expect(defResult.notices).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: 'active_default_archived',
              kind: 'safety',
              source_id: 'beta',
            }),
          ]),
        );
        expect(await managedAdminEngine.getConfig('sources.default')).toBe('beta');
      },
    );

    // 2. Managed CLI path (runSourceLifecycleCli): archives non-default silently, warns + emits notice for active default.
    const managedCwd = makeTempDir('gbrain-k2-managed-cwd-');
    const managedNonDef = await runCli(['sources', 'archive', 'gamma', '--json'], { home: managedCliHome, cwd: managedCwd });
    expect(managedNonDef.exitCode).toBe(0);
    const managedNonDefDoc = JSON.parse(managedNonDef.stdout) as { state?: string; notices?: Array<{ code: string }> };
    expect(managedNonDefDoc.state).toBe('committed');
    expect(managedNonDefDoc.notices ?? []).toEqual([]);
    expect(managedNonDef.stderr).not.toContain('Warning:');

    const managedDef = await runCli(['sources', 'archive', 'beta', '--json'], { home: managedCliHome, cwd: managedCwd });
    expect(managedDef.exitCode).toBe(0);
    expect(managedDef.stderr).toContain('Warning:');
    expect(managedDef.stderr).toContain('sources.default still points at archived source "beta"');
    const managedDefDoc = JSON.parse(managedDef.stdout) as {
      state?: string;
      notices?: Array<{ code: string; kind: string; source_id: string }>;
    };
    expect(managedDefDoc.state).toBe('committed');
    expect(managedDefDoc.notices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'active_default_archived',
          kind: 'safety',
          source_id: 'beta',
        }),
      ]),
    );
    expect(await readDefaultSource(managedCliHome, managedCwd)).toBe('beta');
  }, 120_000);

  test('after explicit sources restore old, sources default, config set sources.default, and sources attach all succeed', async () => {
    const { home, cwd } = cloneSeededBrain();
    const attachDir = makeTempDir('gbrain-k2-restored-attach-');

    const restoreRes = await runCli(['sources', 'restore', 'old'], { home, cwd });
    expect(restoreRes.exitCode).toBe(0);

    const defRes = await runCli(['sources', 'default', 'old', '--json'], { home, cwd });
    expect(defRes.exitCode).toBe(0);
    expect(JSON.parse(defRes.stdout)).toEqual({ source_id: 'old', default: 'old' });
    expect(await readDefaultSource(home, cwd)).toBe('old');

    // Reset default to beta, then verify config set sources.default old succeeds.
    expect((await runCli(['sources', 'default', 'beta'], { home, cwd })).exitCode).toBe(0);
    expect(await readDefaultSource(home, cwd)).toBe('beta');

    const cfgRes = await runCli(['config', 'set', 'sources.default', 'old'], { home, cwd });
    expect(cfgRes.exitCode).toBe(0);
    expect(await readDefaultSource(home, cwd)).toBe('old');

    const attachRes = await runCli(['sources', 'attach', 'old', '--json'], { home, cwd: attachDir });
    expect(attachRes.exitCode).toBe(0);
    expect(JSON.parse(attachRes.stdout)).toEqual({ source_id: 'old', attached: attachDir });
    expect(readFileSync(join(attachDir, '.gbrain-source'), 'utf8').trim()).toBe('old');
  }, 120_000);

  test('review hardening: unmanaged sources archive --dry-run does not mutate and sources attach tolerates a directory at .gbrain-source', async () => {
    const { home, cwd } = cloneSeededBrain();
    const dryRes = await runCli(['sources', 'archive', '--dry-run', 'beta', '--json'], { home, cwd });
    expect(dryRes.exitCode).toBe(0);
    const dryDoc = JSON.parse(dryRes.stdout) as { id: string; dry_run: boolean; archived: boolean; warning?: string; notices?: Array<{ code: string }> };
    expect(dryDoc.id).toBe('beta');
    expect(dryDoc.dry_run).toBe(true);
    expect(dryDoc.archived).toBe(false);
    expect(dryDoc.warning).toContain('Would archive active default source "beta"');
    expect(dryDoc.notices).toBeUndefined();
    // Already-archived source dry-run reports an idempotent no-op.
    const dryArchived = await runCli(['sources', 'archive', '--dry-run', 'old', '--json'], { home, cwd });
    expect(dryArchived.exitCode).toBe(0);
    expect(JSON.parse(dryArchived.stdout)).toMatchObject({ id: 'old', dry_run: true, archived: true, noop: true });
    // Confirm beta is still active (sources default beta still succeeds!).
    const stillActive = await runCli(['sources', 'default', 'beta', '--json'], { home, cwd });
    expect(stillActive.exitCode).toBe(0);

    // If .gbrain-source is a directory, sources attach old still returns typed archived_source_default instead of EISDIR.
    const dirDotfileCwd = makeTempDir('gbrain-k2-dir-dotfile-');
    mkdirSync(join(dirDotfileCwd, '.gbrain-source'));
    const attachDirErr = await runCli(['sources', 'attach', 'old', '--json'], { home, cwd: dirDotfileCwd });
    expect(attachDirErr.exitCode).toBe(1);
    expect(JSON.parse(attachDirErr.stdout)).toMatchObject({ code: 'archived_source_default' });

  }, 120_000);
});

describe('source default SAVEPOINT fallback on pre-v34 schema', () => {
  let legacyEngine: PGLiteEngine;

  beforeAll(async () => {
    const legacyDbPath = join(makeTempDir('gbrain-k2-legacy-savepoint-', true), 'brain.pglite');
    legacyEngine = new PGLiteEngine();
    await legacyEngine.connect({ engine: 'pglite', database_path: legacyDbPath });
    await legacyEngine.executeRaw('CREATE TABLE config (key text primary key, value text, updated_at timestamptz default now())');
    await legacyEngine.executeRaw('CREATE TABLE sources (id text primary key, name text, local_path text, last_commit text, last_sync_at timestamptz, config jsonb, created_at timestamptz)');
    await legacyEngine.executeRaw("INSERT INTO sources(id, name) VALUES ('legacy-src', 'Legacy')");
  }, 60_000);

  afterAll(async () => {
    await legacyEngine?.disconnect();
  });

  test('setDefaultSourceSafely recovers via SAVEPOINT inside engine.transaction() without 25P02', async () => {
    const { setDefaultSourceSafely } = await import('../src/core/source-default-guard.ts');
    await setDefaultSourceSafely(legacyEngine, 'legacy-src');
    expect(await legacyEngine.getConfig('sources.default')).toBe('legacy-src');
  });
});
