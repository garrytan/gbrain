/**
 * Regression tests for Astra W3a groups A1/K1 and A2:
 *   - database_path canonicalization across all 4 writers (init, mounts, config, migrate)
 *   - multi-CWD CLI stability (A1) & cross-brain --brain routing (K1)
 *   - fail-closed legacy relative / foreign-OS database_path refusal (host, mount isolation, doctor P0, remote redaction)
 *   - re-init custom database_path retention and ~/.gbrain/brain.pglite escape hatch (A2)
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { buildChecks } from '../src/commands/doctor.ts';
import { initPGLite } from '../src/commands/init.ts';
import { runMigrateEngine } from '../src/commands/migrate-engine.ts';
import { toAgentError, type RenderContext } from '../src/core/agent-output.ts';
import { loadMounts } from '../src/core/brain-registry.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { loadConfigFileOnly, saveConfig } from '../src/core/config.ts';
import {
  assertHostDatabasePath,
  canonicalizeDatabasePath,
  databasePathRelativeError,
  isLegacyRelativeDatabasePath,
  remoteDatabasePathRelativeError,
} from '../src/core/database-path.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { statusHeadline, statusModeErrorResult, statusPayload, type StatusModeState } from '../src/mcp/status-mode.ts';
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

let emptyTemplateDb = '';
let migrateSource: PGLiteEngine;

beforeAll(async () => {
  const templateRoot = makeTempDir('gbrain-w3a-template-', true);
  emptyTemplateDb = join(templateRoot, 'empty.pglite');
  const templateEngine = new PGLiteEngine();
  try {
    await templateEngine.connect({ engine: 'pglite', database_path: emptyTemplateDb });
    await templateEngine.initSchema();
  } finally {
    await templateEngine.disconnect();
  }

  migrateSource = new PGLiteEngine();
  await migrateSource.connect({});
  await migrateSource.initSchema();
}, 90_000);

afterAll(async () => {
  await migrateSource?.disconnect().catch(() => {});
  while (suiteTempDirs.length > 0) {
    const dir = suiteTempDirs.pop();
    if (!dir) continue;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

beforeEach(() => {
  _resetCliExitVerdictForTests();
});

afterEach(() => {
  _resetCliExitVerdictForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function cloneEmptyPgliteStore(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  cpSync(emptyTemplateDb, dbPath, { recursive: true });
}

interface CliRunOpts {
  home: string;
  cwd: string;
  stdin?: string;
  env?: Record<string, string | undefined>;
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

  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }

  const proc = Bun.spawn({
    cmd: [process.execPath, '--no-env-file', '--no-install', CLI_PATH, ...args],
    cwd: opts.cwd,
    env,
    stdin: opts.stdin !== undefined ? new Blob([opts.stdin]) : 'ignore',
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

function readJsonFile<T = Record<string, unknown>>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

const HTTP_RENDER: RenderContext = {
  transport: 'http',
  isCallable: () => false,
  preapproved: () => false,
};

describe('database-path unit contract and remote redaction', () => {
  test('canonicalizeDatabasePath resolves relative, tilde, and POSIX absolute paths and rejects empty', () => {
    expect(canonicalizeDatabasePath('./rel/store.pglite', { cwd: '/work/acme-example', platform: 'linux' }))
      .toBe('/work/acme-example/rel/store.pglite');
    expect(canonicalizeDatabasePath('../shared/store.pglite', { cwd: '/work/acme-example/sub', platform: 'linux' }))
      .toBe('/work/acme-example/shared/store.pglite');
    expect(canonicalizeDatabasePath('~/.gbrain/brain.pglite', { homeDir: '/home/alice-example', platform: 'linux' }))
      .toBe('/home/alice-example/.gbrain/brain.pglite');
    expect(canonicalizeDatabasePath('~', { homeDir: '/home/alice-example', platform: 'linux' }))
      .toBe('/home/alice-example');
    expect(canonicalizeDatabasePath('/srv/gbrain//nested/../brain.pglite', { platform: 'linux' }))
      .toBe('/srv/gbrain/brain.pglite');

    expect(() => canonicalizeDatabasePath('   ', { platform: 'linux' })).toThrow(OperationError);
    try {
      canonicalizeDatabasePath('', { platform: 'linux' });
    } catch (err) {
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('invalid_params');
    }
  });

  test('isLegacyRelativeDatabasePath detects relative and foreign-OS paths on POSIX', () => {
    expect(isLegacyRelativeDatabasePath('./legacy.pglite', 'linux')).toBe(true);
    expect(isLegacyRelativeDatabasePath('brain.pglite', 'linux')).toBe(true);
    expect(isLegacyRelativeDatabasePath('/var/lib/gbrain/brain.pglite', 'linux')).toBe(false);
    expect(isLegacyRelativeDatabasePath(null, 'linux')).toBe(false);
    expect(isLegacyRelativeDatabasePath(undefined, 'linux')).toBe(false);
    expect(isLegacyRelativeDatabasePath('   ', 'linux')).toBe(true);

    // Foreign Windows absolute path is NOT host-absolute on POSIX.
    const winPath = 'C:\\Users\\alice-example\\brain.pglite';
    expect(isLegacyRelativeDatabasePath(winPath, 'linux')).toBe(true);
    expect(isLegacyRelativeDatabasePath(winPath, 'win32')).toBe(false);
  });

  test('databasePathRelativeError and assertHostDatabasePath explain foreign-OS and host/mount repairs', () => {
    const winPath = 'C:\\Users\\alice-example\\brain.pglite';
    const foreignErr = databasePathRelativeError({
      brainId: 'host',
      storedPath: winPath,
      configPath: '/home/alice-example/.gbrain/config.json',
      platform: 'linux',
    });
    expect(foreignErr.code).toBe('database_path_relative');
    expect(foreignErr.message).toContain('foreign-OS path');
    expect(foreignErr.message).toContain('side_effects: none');
    expect(foreignErr.fix?.argv).toEqual(['gbrain', 'config', 'set', 'database_path', '<ABSOLUTE_PATH>']);

    const mountErr = databasePathRelativeError({
      brainId: 'mint',
      storedPath: './rel.pglite',
      mountsPath: '/home/alice-example/.gbrain/mounts.json',
      mountPath: '/srv/alice-example/mint',
      platform: 'linux',
    });
    expect(mountErr.code).toBe('database_path_relative');
    expect(mountErr.message).toContain('mount "mint"');
    expect(mountErr.suggestion).toContain('gbrain mounts remove mint');
    expect(mountErr.suggestion).toContain('gbrain mounts add mint');
    expect(mountErr.fix?.ask_user).toBe(true);

    expect(() => assertHostDatabasePath('/abs/brain.pglite', '/home/alice-example/.gbrain/config.json')).not.toThrow();
    expect(() => assertHostDatabasePath(null, '/home/alice-example/.gbrain/config.json')).not.toThrow();
    expect(() => assertHostDatabasePath('./rel.pglite', '/home/alice-example/.gbrain/config.json')).toThrow(OperationError);
  });

  test('remote: true, remoteDatabasePathRelativeError, and HTTP toAgentError redact ALL host paths', () => {
    const storedPath = './secret-rel-dir/store.pglite';
    const configPath = '/home/alice-example/private-host/.gbrain/config.json';
    const mountsPath = '/home/alice-example/private-host/.gbrain/mounts.json';
    const mountPath = '/srv/acme-example/mint-clone';

    const remoteDirect = databasePathRelativeError({
      brainId: 'mint',
      storedPath,
      configPath,
      mountsPath,
      mountPath,
      remote: true,
    });
    const remoteStandalone = remoteDatabasePathRelativeError();
    expect(remoteDirect.code).toBe('database_path_relative');
    expect(remoteDirect.message).toBe(remoteStandalone.message);
    expect(remoteDirect.fix?.actor).toBe('host_admin');
    expect(remoteDirect.fix?.ask_user).toBe(true);

    const localMountErr = databasePathRelativeError({
      brainId: 'mint',
      storedPath,
      configPath,
      mountsPath,
      mountPath,
      platform: 'linux',
    });
    const localHostErr = databasePathRelativeError({
      brainId: 'host',
      storedPath,
      configPath,
      platform: 'linux',
    });

    const httpMountEnvelope = toAgentError(localMountErr, { transport: 'http', op: 'get_page', render: HTTP_RENDER });
    const httpHostEnvelope = toAgentError(localHostErr, { transport: 'http', op: 'get_page', render: HTTP_RENDER });

    for (const payload of [remoteDirect, httpMountEnvelope, httpHostEnvelope]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(storedPath);
      expect(serialized).not.toContain('secret-rel-dir');
      expect(serialized).not.toContain(configPath);
      expect(serialized).not.toContain(mountsPath);
      expect(serialized).not.toContain(mountPath);
      expect(serialized).not.toContain('alice-example');
      expect(serialized).not.toContain('acme-example');
      expect(serialized).not.toContain('mint-clone');
    }
    expect(httpMountEnvelope.code).toBe('database_path_relative');
    expect(httpMountEnvelope.side_effects).toBe('none');
    expect(httpHostEnvelope.code).toBe('database_path_relative');
    expect(httpHostEnvelope.side_effects).toBe('none');
  });
});

describe('all 4 database_path writers canonicalize relative paths to absolute on disk', () => {
  test('1. init CLI and direct initPGLite canonicalize relative database_path', async () => {
    const home = makeTempDir('gbrain-w3a-init-home-');
    const workDir = makeTempDir('gbrain-w3a-init-cwd-');
    const expectedCliPath = join(workDir, 'rel', 'store.pglite');

    const res = await runCli(
      ['init', '--pglite', '--no-embedding', '--non-interactive', '--path', './rel/store.pglite'],
      { home, cwd: workDir },
    );
    expect(res.exitCode).toBe(0);

    const cfg = readJsonFile<{ engine: string; database_path: string }>(join(home, '.gbrain', 'config.json'));
    expect(cfg.engine).toBe('pglite');
    expect(isAbsolute(cfg.database_path)).toBe(true);
    expect(cfg.database_path).toBe(expectedCliPath);
    expect(existsSync(expectedCliPath)).toBe(true);

    // Direct initPGLite path canonicalization with a relative customPath.
    const directHome = makeTempDir('gbrain-w3a-direct-init-home-');
    const directTargetDir = makeTempDir('gbrain-w3a-direct-init-target-');
    const expectedDirectPath = join(directTargetDir, 'rel', 'direct.pglite');
    const relDirectPath = relative(process.cwd(), expectedDirectPath);
    expect(isAbsolute(relDirectPath)).toBe(false);

    const origLog = console.log;
    const origErr = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      await withEnv(
        {
          GBRAIN_HOME: directHome,
          HOME: directHome,
          DATABASE_URL: undefined,
          GBRAIN_DATABASE_URL: undefined,
          GBRAIN_TELEMETRY: 'off',
          GBRAIN_SELF_UPGRADE_MODE: 'off',
          GBRAIN_INIT_SKIP_FIRST_RUN: '1',
          GBRAIN_NO_AUTOPILOT_INSTALL: '1',
          GBRAIN_INIT_SKIP_EMBED_CHECK: '1',
          GBRAIN_SETUP_SKIP_AUDIENCE: '1',
        },
        async () => {
          await initPGLite({
            jsonOutput: true,
            apiKey: null,
            customPath: relDirectPath,
            aiOpts: { noEmbedding: true },
            skipEmbedCheck: true,
          });
          const saved = loadConfigFileOnly();
          expect(saved?.engine).toBe('pglite');
          expect(saved?.database_path).toBe(expectedDirectPath);
          expect(isAbsolute(saved?.database_path ?? '')).toBe(true);
        },
      );
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  }, 120_000);

  test('2. mounts add canonicalizes relative --db-path to absolute in mounts.json', async () => {
    const home = makeTempDir('gbrain-w3a-mounts-home-');
    const mintDir = makeTempDir('gbrain-w3a-mounts-mint-');

    const res = await runCli(
      ['mounts', 'add', 'mint', '--path', mintDir, '--engine', 'pglite', '--db-path', './store.pglite'],
      { home, cwd: mintDir },
    );
    expect(res.exitCode).toBe(0);

    const mountsFile = readJsonFile<{ version: number; mounts: Array<{ id: string; database_path?: string }> }>(
      join(home, '.gbrain', 'mounts.json'),
    );
    const mint = mountsFile.mounts.find(m => m.id === 'mint');
    expect(mint).toBeDefined();
    expect(isAbsolute(mint?.database_path ?? '')).toBe(true);
    expect(mint?.database_path).toBe(join(mintDir, 'store.pglite'));
  });

  test('3. config set database_path canonicalizes relative path and repairs legacy relative host config without opening DB', async () => {
    const home = makeTempDir('gbrain-w3a-cfg-home-');
    const workDir = makeTempDir('gbrain-w3a-cfg-cwd-');
    const cfgPath = join(home, '.gbrain', 'config.json');

    const relRes = await runCli(['config', 'set', 'database_path', './cfg-store.pglite'], { home, cwd: workDir });
    expect(relRes.exitCode).toBe(0);
    const cfgAfterRel = readJsonFile<{ engine: string; database_path: string }>(cfgPath);
    expect(cfgAfterRel.engine).toBe('pglite');
    expect(isAbsolute(cfgAfterRel.database_path)).toBe(true);
    expect(cfgAfterRel.database_path).toBe(join(workDir, 'cfg-store.pglite'));

    // Seed a broken legacy relative config; repair via --brain host without opening/creating any DB.
    writeJsonFile(cfgPath, { engine: 'pglite', database_path: './legacy-broken.pglite', embedding_disabled: true });
    const repairDir = makeTempDir('gbrain-w3a-cfg-repair-cwd-');
    const absTarget = join(makeTempDir('gbrain-w3a-cfg-abs-'), 'repaired.pglite');

    const repairRes = await runCli(
      ['config', 'set', 'database_path', absTarget, '--brain', 'host'],
      { home, cwd: repairDir },
    );
    expect(repairRes.exitCode).toBe(0);
    const cfgRepaired = readJsonFile<{ engine: string; database_path: string }>(cfgPath);
    expect(cfgRepaired.database_path).toBe(absTarget);
    expect(existsSync(join(repairDir, 'legacy-broken.pglite'))).toBe(false);
    expect(existsSync(absTarget)).toBe(false);
  });

  test('4. migrate-engine writer canonicalizes relative --path when migrating to pglite', async () => {
    const home = makeTempDir('gbrain-w3a-mig-home-');
    const otherCwd = makeTempDir('gbrain-w3a-mig-cwd-');
    const targetParent = makeTempDir('gbrain-w3a-mig-target-');
    const expectedTarget = join(targetParent, 'migrated.pglite');
    const relTarget = relative(process.cwd(), expectedTarget);
    expect(isAbsolute(relTarget)).toBe(false);

    const origLog = console.log;
    console.log = () => {};
    try {
      await withEnv(
        {
          GBRAIN_HOME: home,
          HOME: home,
          DATABASE_URL: undefined,
          GBRAIN_DATABASE_URL: undefined,
        },
        async () => {
          saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' });
          await migrateSource.putPage('notes/migrated-canary', {
            type: 'note',
            title: 'Migrated Canary',
            compiled_truth: 'Migrated through relative target path.',
            timeline: '',
            frontmatter: {},
          });

          await runMigrateEngine(migrateSource, ['--to', 'pglite', '--path', relTarget]);
          expect(currentExitCode()).toBe(0);

          const saved = loadConfigFileOnly();
          expect(saved?.engine).toBe('pglite');
          expect(isAbsolute(saved?.database_path ?? '')).toBe(true);
          expect(saved?.database_path).toBe(expectedTarget);
        },
      );
    } finally {
      console.log = origLog;
    }

    // Read the migrated note via CLI from a different CWD to confirm the canonicalized config works end-to-end.
    const readMigrated = await runCli(['get', 'notes/migrated-canary', '--include-content', '--json'], {
      home,
      cwd: otherCwd,
    });
    expect(readMigrated.exitCode).toBe(0);
    expect(readMigrated.stdout).toContain('Migrated through relative target path.');
  }, 120_000);
});

describe('multi-CWD CLI stability (A1) and cross-brain routing (K1)', () => {
  test('A1: init with relative --path from dirA persists absolute path and shares one store across dirA and dirB', async () => {
    const home = makeTempDir('gbrain-w3a-a1-home-');
    const dirA = makeTempDir('gbrain-w3a-a1-dirA-');
    const dirB = makeTempDir('gbrain-w3a-a1-dirB-');

    const initRes = await runCli(
      ['init', '--pglite', '--no-embedding', '--non-interactive', '--path', './local.pglite'],
      { home, cwd: dirA },
    );
    expect(initRes.exitCode).toBe(0);

    const cfg = readJsonFile<{ database_path: string }>(join(home, '.gbrain', 'config.json'));
    expect(cfg.database_path).toBe(join(dirA, 'local.pglite'));

    const putA = await runCli(['put', 'notes/from-a', '--json'], {
      home,
      cwd: dirA,
      stdin: '---\ntype: note\ntitle: Note A\n---\n# Note A\n\nAlpha payload from dirA.\n',
    });
    expect(putA.exitCode).toBe(0);

    const getAFromB = await runCli(['get', 'notes/from-a', '--include-content', '--json'], { home, cwd: dirB });
    expect(getAFromB.exitCode).toBe(0);
    expect(getAFromB.stdout).toContain('Alpha payload from dirA.');

    const putB = await runCli(['put', 'notes/from-b', '--json'], {
      home,
      cwd: dirB,
      stdin: '---\ntype: note\ntitle: Note B\n---\n# Note B\n\nBeta payload from dirB.\n',
    });
    expect(putB.exitCode).toBe(0);

    // Crucial: dirB must NEVER have sprouted a shadow ./local.pglite cluster.
    expect(existsSync(join(dirB, 'local.pglite'))).toBe(false);

    for (const cwd of [dirA, dirB]) {
      const readA = await runCli(['get', 'notes/from-a', '--include-content', '--json'], { home, cwd });
      expect(readA.exitCode).toBe(0);
      expect(readA.stdout).toContain('Alpha payload from dirA.');

      const readB = await runCli(['get', 'notes/from-b', '--include-content', '--json'], { home, cwd });
      expect(readB.exitCode).toBe(0);
      expect(readB.stdout).toContain('Beta payload from dirB.');
    }
  }, 120_000);

  test('K1: mounts with relative --db-path canonicalize and --brain mint from plum CWD writes/reads ONLY mint', async () => {
    const home = makeTempDir('gbrain-w3a-k1-home-');
    const hostDb = join(home, '.gbrain', 'host.pglite');
    const mintDir = makeTempDir('gbrain-w3a-k1-mint-');
    const plumDir = makeTempDir('gbrain-w3a-k1-plum-');
    const mintDb = join(mintDir, 'store.pglite');
    const plumDb = join(plumDir, 'store.pglite');

    cloneEmptyPgliteStore(hostDb);
    cloneEmptyPgliteStore(mintDb);
    cloneEmptyPgliteStore(plumDb);
    writeJsonFile(join(home, '.gbrain', 'config.json'), {
      engine: 'pglite',
      database_path: hostDb,
      embedding_disabled: true,
    });

    const addMint = await runCli(
      ['mounts', 'add', 'mint', '--path', mintDir, '--engine', 'pglite', '--db-path', './store.pglite'],
      { home, cwd: mintDir },
    );
    expect(addMint.exitCode).toBe(0);

    const addPlum = await runCli(
      ['mounts', 'add', 'plum', '--path', plumDir, '--engine', 'pglite', '--db-path', './store.pglite'],
      { home, cwd: plumDir },
    );
    expect(addPlum.exitCode).toBe(0);

    const mountsFile = readJsonFile<{ mounts: Array<{ id: string; database_path: string }> }>(
      join(home, '.gbrain', 'mounts.json'),
    );
    expect(mountsFile.mounts.find(m => m.id === 'mint')?.database_path).toBe(mintDb);
    expect(mountsFile.mounts.find(m => m.id === 'plum')?.database_path).toBe(plumDb);

    // From plumDir CWD, target --brain mint.
    const putMint = await runCli(['put', 'notes/cross-route', '--brain', 'mint', '--json'], {
      home,
      cwd: plumDir,
      stdin: '---\ntype: note\ntitle: Mint Target\n---\n# Mint Target\n\nRouted exclusively to mint.\n',
    });
    expect(putMint.exitCode).toBe(0);
    const putPayload = JSON.parse(putMint.stdout) as { slug?: string; revision?: string };
    expect(putPayload.slug).toBe('notes/cross-route');
    expect(typeof putPayload.revision).toBe('string');

    const getMintFromPlum = await runCli(
      ['get', 'notes/cross-route', '--brain', 'mint', '--include-content', '--json'],
      { home, cwd: plumDir },
    );
    expect(getMintFromPlum.exitCode).toBe(0);
    const getMintPayload = JSON.parse(getMintFromPlum.stdout) as { revision?: string };
    expect(getMintPayload.revision).toBe(putPayload.revision);
    expect(getMintFromPlum.stdout).toContain('Routed exclusively to mint.');

    // Verify page + revision landed ONLY in mint and NOT in plum or host.
    const getPlum = await runCli(['get', 'notes/cross-route', '--brain', 'plum', '--json'], {
      home,
      cwd: plumDir,
    });
    expect(getPlum.exitCode).not.toBe(0);

    const listMint = await runCli(['list', '--brain', 'mint', '--json'], { home, cwd: plumDir });
    expect(listMint.exitCode).toBe(0);
    const mintPages = JSON.parse(listMint.stdout) as Array<{ slug: string }>;
    expect(mintPages.map(p => p.slug)).toEqual(['notes/cross-route']);

    const listPlum = await runCli(['list', '--brain', 'plum', '--json'], { home, cwd: plumDir });
    expect(listPlum.exitCode).toBe(0);
    expect(JSON.parse(listPlum.stdout)).toEqual([]);

    const listHost = await runCli(['list', '--json'], { home, cwd: plumDir });
    expect(listHost.exitCode).toBe(0);
    expect(JSON.parse(listHost.stdout)).toEqual([]);
  }, 120_000);
});

describe('legacy relative and foreign-OS database_path fail-closed refusals', () => {
  test('host config with ./legacy.pglite refuses get, init, and backup create with exit 3 and zero side effects', async () => {
    const home = makeTempDir('gbrain-w3a-legacy-host-home-');
    const workDir = makeTempDir('gbrain-w3a-legacy-host-cwd-');
    const cfgPath = join(home, '.gbrain', 'config.json');
    writeJsonFile(cfgPath, {
      engine: 'pglite',
      database_path: './legacy.pglite',
      embedding_disabled: true,
    });
    const originalConfig = readFileSync(cfgPath, 'utf8');
    const backupOut = join(workDir, 'snapshot.tar.gz');

    const commands: string[][] = [
      ['get', 'notes/probe', '--json'],
      ['init', '--pglite', '--no-embedding', '--non-interactive', '--json'],
      ['backup', 'create', '--output', backupOut, '--json'],
    ];

    for (const args of commands) {
      const res = await runCli(args, { home, cwd: workDir });
      expect(res.exitCode).toBe(3);
      const doc = JSON.parse(res.stdout) as { code: string; side_effects?: string; message?: string };
      expect(doc.code).toBe('database_path_relative');
      expect(doc.side_effects).toBe('none');
      expect(existsSync(join(workDir, 'legacy.pglite'))).toBe(false);
      expect(existsSync(backupOut)).toBe(false);
      expect(readFileSync(cfgPath, 'utf8')).toBe(originalConfig);
    }
  }, 120_000);

  test('mounts isolation: healthy host and --brain good keep working while --brain bad fails closed without redirecting to host', async () => {
    const home = makeTempDir('gbrain-w3a-mount-iso-home-');
    const hostDb = join(home, '.gbrain', 'host.pglite');
    const goodDir = makeTempDir('gbrain-w3a-mount-good-');
    const badDir = makeTempDir('gbrain-w3a-mount-bad-');
    const workDir = makeTempDir('gbrain-w3a-mount-work-');
    const goodDb = join(goodDir, 'good.pglite');

    cloneEmptyPgliteStore(hostDb);
    cloneEmptyPgliteStore(goodDb);
    writeJsonFile(join(home, '.gbrain', 'config.json'), {
      engine: 'pglite',
      database_path: hostDb,
      embedding_disabled: true,
    });

    const mountsPath = join(home, '.gbrain', 'mounts.json');
    writeJsonFile(mountsPath, {
      version: 1,
      mounts: [
        { id: 'good', path: goodDir, engine: 'pglite', database_path: goodDb, enabled: true },
        { id: 'bad', path: badDir, engine: 'pglite', database_path: './rel.pglite', enabled: true },
      ],
    });

    // loadMounts must NOT throw when one mount carries a legacy relative database_path.
    const loaded = loadMounts(mountsPath);
    expect(loaded.map(m => m.id)).toEqual(['good', 'bad']);

    // Host brain reads and writes cleanly.
    const hostPut = await runCli(['put', 'notes/host-ok', '--json'], {
      home,
      cwd: workDir,
      stdin: '---\ntype: note\ntitle: Host OK\n---\n# Host OK\n\nHost stays healthy.\n',
    });
    expect(hostPut.exitCode).toBe(0);
    const hostGet = await runCli(['get', 'notes/host-ok', '--include-content', '--json'], { home, cwd: workDir });
    expect(hostGet.exitCode).toBe(0);
    expect(hostGet.stdout).toContain('Host stays healthy.');

    // Healthy mount (--brain good) reads and writes cleanly.
    const goodPut = await runCli(['put', 'notes/good-ok', '--brain', 'good', '--json'], {
      home,
      cwd: workDir,
      stdin: '---\ntype: note\ntitle: Good OK\n---\n# Good OK\n\nGood mount stays healthy.\n',
    });
    expect(goodPut.exitCode).toBe(0);
    const goodGet = await runCli(['get', 'notes/good-ok', '--brain', 'good', '--include-content', '--json'], {
      home,
      cwd: workDir,
    });
    expect(goodGet.exitCode).toBe(0);
    expect(goodGet.stdout).toContain('Good mount stays healthy.');

    // Broken mount (--brain bad) fails closed with exit 3, never redirects to host, creates no DB, names mount + repair.
    const badGet = await runCli(['get', 'notes/host-ok', '--brain', 'bad', '--json'], { home, cwd: workDir });
    expect(badGet.exitCode).toBe(3);
    const badGetDoc = JSON.parse(badGet.stdout) as { code: string; side_effects?: string; message: string; suggestion: string };
    expect(badGetDoc.code).toBe('database_path_relative');
    expect(badGetDoc.side_effects).toBe('none');
    expect(badGetDoc.message).toContain('mount "bad"');
    expect(badGetDoc.suggestion).toContain('gbrain mounts remove bad');
    expect(badGetDoc.suggestion).toContain('gbrain mounts add bad');
    expect(badGet.stdout).not.toContain('Host stays healthy.');

    const badPut = await runCli(['put', 'notes/bad-write', '--brain', 'bad', '--json'], {
      home,
      cwd: workDir,
      stdin: '---\ntype: note\ntitle: Bad Write\n---\n# Bad Write\n\nMust never land.\n',
    });
    expect(badPut.exitCode).toBe(3);
    const badPutDoc = JSON.parse(badPut.stdout) as { code: string; side_effects?: string };
    expect(badPutDoc.code).toBe('database_path_relative');
    expect(badPutDoc.side_effects).toBe('none');

    expect(existsSync(join(workDir, 'rel.pglite'))).toBe(false);
    expect(existsSync(join(badDir, 'rel.pglite'))).toBe(false);

    // Confirm badPut did NOT silently land in host.
    const hostCheckBad = await runCli(['get', 'notes/bad-write', '--json'], { home, cwd: workDir });
    expect(hostCheckBad.exitCode).not.toBe(0);
  }, 120_000);

  test('foreign-OS Windows path in host config fails closed with exit 3 and creates no DB', async () => {
    const home = makeTempDir('gbrain-w3a-foreign-home-');
    const workDir = makeTempDir('gbrain-w3a-foreign-cwd-');
    writeJsonFile(join(home, '.gbrain', 'config.json'), {
      engine: 'pglite',
      database_path: 'C:\\Users\\alice-example\\brain.pglite',
      embedding_disabled: true,
    });

    const res = await runCli(['get', 'notes/probe', '--json'], { home, cwd: workDir });
    expect(res.exitCode).toBe(3);
    const doc = JSON.parse(res.stdout) as { code: string; side_effects?: string; message: string };
    expect(doc.code).toBe('database_path_relative');
    expect(doc.side_effects).toBe('none');
    expect(doc.message).toContain('foreign-OS path');
    expect(readdirSync(workDir)).toEqual([]);
  });

  test('doctor --only database_path_relative reports P0 failure without opening DB, ok once fixed, and remote redacts host paths', async () => {
    const home = makeTempDir('gbrain-w3a-doctor-home-');
    const workDir = makeTempDir('gbrain-w3a-doctor-cwd-');
    const mintDir = makeTempDir('gbrain-w3a-doctor-mint-');
    const cfgPath = join(home, '.gbrain', 'config.json');
    const mountsPath = join(home, '.gbrain', 'mounts.json');

    writeJsonFile(cfgPath, {
      engine: 'pglite',
      database_path: './secret-host-rel.pglite',
      embedding_disabled: true,
    });
    writeJsonFile(mountsPath, {
      version: 1,
      mounts: [{ id: 'mint', path: mintDir, engine: 'pglite', database_path: './secret-mount-rel.pglite', enabled: true }],
    });

    const failDocRes = await runCli(['doctor', '--only', 'database_path_relative', '--json'], { home, cwd: workDir });
    const failReport = JSON.parse(failDocRes.stdout) as {
      priority_counts: { p0_failures: number };
      checks: Array<{ name: string; status: string; details?: { code?: string; side_effects?: string }; message: string }>;
    };
    expect(failReport.priority_counts.p0_failures).toBeGreaterThanOrEqual(1);
    const dbCheck = failReport.checks.find(c => c.name === 'database_path_relative');
    expect(dbCheck?.status).toBe('fail');
    expect(dbCheck?.details?.code).toBe('database_path_relative');
    expect(dbCheck?.details?.side_effects).toBe('none');
    expect(dbCheck?.message).toContain('./secret-host-rel.pglite');
    expect(dbCheck?.message).toContain('mount "mint"');
    expect(existsSync(join(workDir, 'secret-host-rel.pglite'))).toBe(false);
    expect(existsSync(join(workDir, 'secret-mount-rel.pglite'))).toBe(false);

    // Remote doctor check + HTTP status-mode helpers must leak NO host paths.
    await withEnv(
      {
        GBRAIN_HOME: home,
        HOME: home,
        GBRAIN_MOUNTS_PATH: undefined,
        DATABASE_URL: undefined,
        GBRAIN_DATABASE_URL: undefined,
      },
      async () => {
        const remoteChecks = await buildChecks(
          null,
          ['--only', 'database_path_relative', '--json'],
          undefined,
          undefined,
          undefined,
          { remote: true },
        );
        const remoteDbCheck = remoteChecks.find(c => c.name === 'database_path_relative');
        expect(remoteDbCheck?.status).toBe('fail');
        expect(remoteDbCheck?.details?.code).toBe('database_path_relative');
        const remoteSerialized = JSON.stringify(remoteChecks);
        expect(remoteSerialized).not.toContain(home);
        expect(remoteSerialized).not.toContain(mintDir);
        expect(remoteSerialized).not.toContain('secret-host-rel.pglite');
        expect(remoteSerialized).not.toContain('secret-mount-rel.pglite');
        expect(remoteSerialized).not.toContain('config.json');
        expect(remoteSerialized).not.toContain('mounts.json');

        const connErr = databasePathRelativeError({
          brainId: 'host',
          storedPath: './secret-host-rel.pglite',
          configPath: cfgPath,
        });
        const remoteConnChecks = await buildChecks(
          null,
          ['--only', 'connection', '--json'],
          'config-file-path',
          connErr,
          undefined,
          { remote: true },
        );
        const remoteConnSerialized = JSON.stringify(remoteConnChecks);
        expect(remoteConnSerialized).not.toContain(home);
        expect(remoteConnSerialized).not.toContain('secret-host-rel.pglite');
        expect(remoteConnSerialized).not.toContain('config.json');
      },
    );

    const statusState: StatusModeState = {
      reason: 'database_path_relative',
      brain_path: './secret-host-rel.pglite',
      config_path: '/home/alice-example/.gbrain/config.json',
      recovered: false,
      checked_at: Date.now(),
    };
    const httpPayload = statusPayload(statusState, 'http');
    const httpErrResult = statusModeErrorResult(statusState, 'get_page', 'http');
    expect(httpErrResult.isError).toBe(true);
    for (const surface of [httpPayload, httpErrResult]) {
      const serialized = JSON.stringify(surface);
      expect(serialized).not.toContain('secret-host-rel.pglite');
      expect(serialized).not.toContain('alice-example');
      expect(serialized).not.toContain('config.json');
    }

    // Fix both host config and mount to absolute paths -> doctor reports ok with 0 P0 failures.
    const fixedHostDb = join(home, '.gbrain', 'fixed-host.pglite');
    const fixedMountDb = join(mintDir, 'fixed-mint.pglite');
    const fixHost = await runCli(['config', 'set', 'database_path', fixedHostDb, '--brain', 'host'], { home, cwd: workDir });
    expect(fixHost.exitCode).toBe(0);
    writeJsonFile(mountsPath, {
      version: 1,
      mounts: [{ id: 'mint', path: mintDir, engine: 'pglite', database_path: fixedMountDb, enabled: true }],
    });

    const okDocRes = await runCli(['doctor', '--only', 'database_path_relative', '--json'], { home, cwd: workDir });
    expect(okDocRes.exitCode).toBe(0);
    const okReport = JSON.parse(okDocRes.stdout) as {
      priority_counts: { p0_failures: number };
      checks: Array<{ name: string; status: string }>;
    };
    expect(okReport.priority_counts.p0_failures).toBe(0);
    expect(okReport.checks.find(c => c.name === 'database_path_relative')?.status).toBe('ok');
  }, 120_000);
});

describe('re-init path retention and tilde escape hatch (A2)', () => {
  test('re-init without --path retains custom store and data; --path ~/.gbrain/brain.pglite switches back to default', async () => {
    const home = makeTempDir('gbrain-w3a-a2-home-');
    const customParent = makeTempDir('gbrain-w3a-a2-custom-');
    const workDir = makeTempDir('gbrain-w3a-a2-cwd-');
    const customDb = join(customParent, 'custom-store.pglite');
    const cfgPath = join(home, '.gbrain', 'config.json');

    const firstInit = await runCli(
      ['init', '--pglite', '--no-embedding', '--non-interactive', '--path', customDb],
      { home, cwd: workDir },
    );
    expect(firstInit.exitCode).toBe(0);
    expect(readJsonFile<{ database_path: string }>(cfgPath).database_path).toBe(customDb);

    const putRes = await runCli(['put', 'notes/retained-a2', '--json'], {
      home,
      cwd: workDir,
      stdin: '---\ntype: note\ntitle: Retained Note\n---\n# Retained Note\n\nStill here after re-init.\n',
    });
    expect(putRes.exitCode).toBe(0);

    // Re-init WITHOUT --path: must retain customDb and keep the note intact.
    const reinitRes = await runCli(
      ['init', '--pglite', '--no-embedding', '--non-interactive'],
      { home, cwd: workDir },
    );
    expect(reinitRes.exitCode).toBe(0);
    expect(readJsonFile<{ database_path: string }>(cfgPath).database_path).toBe(customDb);
    const combinedOutput = `${reinitRes.stdout}\n${reinitRes.stderr}`;
    expect(combinedOutput).toContain(customDb);
    expect(combinedOutput).toContain(`--path ${join(home, '.gbrain', 'brain.pglite')}`);

    const readAfterReinit = await runCli(['get', 'notes/retained-a2', '--include-content', '--json'], {
      home,
      cwd: workDir,
    });
    expect(readAfterReinit.exitCode).toBe(0);
    expect(readAfterReinit.stdout).toContain('Still here after re-init.');

    // Explicit tilde escape hatch switches back to join(home, '.gbrain', 'brain.pglite').
    const escapeRes = await runCli(
      ['init', '--pglite', '--no-embedding', '--non-interactive', '--path', '~/.gbrain/brain.pglite'],
      { home, cwd: workDir },
    );
    expect(escapeRes.exitCode).toBe(0);
    expect(readJsonFile<{ database_path: string }>(cfgPath).database_path).toBe(join(home, '.gbrain', 'brain.pglite'));
  }, 120_000);

  test('review hardening: direct openers, reinit-pglite, leading-space paths, rust engine preservation, file-only database_path, postgres leftover, and HTTP statusHeadline', async () => {
    // 1. Leading-space and whitespace-only paths are refused (never trimmed before host-absolute check).
    expect(isLegacyRelativeDatabasePath(' /srv/brain', 'linux')).toBe(true);
    expect(isLegacyRelativeDatabasePath('   ', 'linux')).toBe(true);
    expect(isLegacyRelativeDatabasePath('/srv/brain', 'linux')).toBe(false);
    expect(isLegacyRelativeDatabasePath('memory://', 'linux')).toBe(true);
    expect(isLegacyRelativeDatabasePath(':memory:', 'linux')).toBe(true);

    // 2. Direct openers (sources writer status, embeddings enable) and reinit-pglite refuse BEFORE opening/moving anything.
    const home = makeTempDir('gbrain-w3a-direct-home-');
    const workDir = makeTempDir('gbrain-w3a-direct-cwd-');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: './legacy.pglite' }));

    const writerRes = await runCli(['sources', 'writer', 'status', '--json'], { home, cwd: workDir });
    expect(writerRes.exitCode).toBe(3);
    expect(writerRes.stdout + writerRes.stderr).toContain('database_path_relative');
    expect(existsSync(join(workDir, 'legacy.pglite'))).toBe(false);

    const embRes = await runCli(['embeddings', 'enable', '--embedding-model', 'openai:text-embedding-3-small', '--json'], { home, cwd: workDir });
    expect(embRes.exitCode).toBe(3);
    expect(embRes.stdout + embRes.stderr).toContain('database_path_relative');
    expect(existsSync(join(workDir, 'legacy.pglite'))).toBe(false);

    // Seed a folder at ./legacy.pglite to prove reinit-pglite refuses BEFORE moving it to .bak.
    const existingStore = join(workDir, 'legacy.pglite');
    mkdirSync(existingStore, { recursive: true });
    writeFileSync(join(existingStore, 'marker.txt'), 'keep');
    const reinitRes = await runCli(['reinit-pglite', '--embedding-model', 'openai:text-embedding-3-small', '--embedding-dimensions', '1536', '--yes', '--json'], { home, cwd: workDir });
    expect(reinitRes.exitCode).toBe(3);
    expect(reinitRes.stdout + reinitRes.stderr).toContain('database_path_relative');
    expect(existsSync(join(existingStore, 'marker.txt'))).toBe(true);
    expect(existsSync(existingStore + '.bak')).toBe(false);

    // 3. config set database_path preserves engine: 'rust'.
    const rustHome = makeTempDir('gbrain-w3a-rust-cfg-');
    const rustTarget = join(rustHome, 'store.rust');
    mkdirSync(join(rustHome, '.gbrain'), { recursive: true });
    writeFileSync(join(rustHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: './legacy.rust' }));
    const rustFix = await runCli(['config', 'set', 'database_path', rustTarget], { home: rustHome, cwd: workDir });
    expect(rustFix.exitCode).toBe(0);
    expect(readJsonFile<{ engine: string; database_path: string }>(join(rustHome, '.gbrain', 'config.json'))).toMatchObject({
      engine: 'rust',
      database_path: rustTarget,
    });

    // 4. File-only { database_path } without engine still retains custom path and refuses legacy relative path on init.
    const inferredHome = makeTempDir('gbrain-w3a-inferred-home-');
    mkdirSync(join(inferredHome, '.gbrain'), { recursive: true });
    writeFileSync(join(inferredHome, '.gbrain', 'config.json'), JSON.stringify({ database_path: './legacy.pglite' }));
    const inferredRefuse = await runCli(['init', '--pglite', '--no-embedding', '--non-interactive', '--json'], { home: inferredHome, cwd: workDir });
    expect(inferredRefuse.exitCode).toBe(3);
    expect(inferredRefuse.stdout + inferredRefuse.stderr).toContain('database_path_relative');

    // 5. Postgres config with a leftover relative database_path is NOT flagged by doctor database_path_relative.
    const pgHome = makeTempDir('gbrain-w3a-pg-leftover-');
    mkdirSync(join(pgHome, '.gbrain'), { recursive: true });
    writeFileSync(join(pgHome, '.gbrain', 'config.json'), JSON.stringify({
      engine: 'postgres',
      database_url: 'postgres://localhost:5432/gbrain',
      database_path: './stale-pglite',
    }));
    const pgDoc = await runCli(['doctor', '--only', 'database_path_relative', '--json'], { home: pgHome, cwd: workDir });
    const pgReport = JSON.parse(pgDoc.stdout) as { checks: Array<{ name: string; status: string }> };
    expect(pgReport.checks.find(c => c.name === 'database_path_relative')?.status).toBe('ok');

    // 6. statusHeadline(state, 'http') redacts host paths.
    const httpHeadline = statusHeadline({
      reason: 'database_path_relative',
      config_path: '/secret/home/.gbrain/config.json',
      brain_path: './secret-rel.pglite',
      checked_at: Date.now(),
      recovered: false,
    }, 'http');
    expect(httpHeadline).not.toContain('/secret/home');
    expect(httpHeadline).not.toContain('./secret-rel.pglite');
  }, 120_000);

  test('round-2 review hardening: trailing-space POSIX paths, pglite+leftover url, pglite-repair/migrate-graduation guards, mount engine-status probe, and distinct GBRAIN_HOME hint', async () => {
    // 1. Trailing-space POSIX absolute paths are preserved verbatim (trim only rejects blank input).
    expect(canonicalizeDatabasePath('/tmp/my brain ', { platform: 'linux' })).toBe('/tmp/my brain ');
    expect(() => canonicalizeDatabasePath('   ', { platform: 'linux' })).toThrow();

    // 2. Explicit engine: 'pglite' with a leftover database_url in config.json STILL enforces database_path validation.
    const staleUrlHome = makeTempDir('gbrain-r2-stale-url-');
    const workDir = makeTempDir('gbrain-r2-cwd-');
    mkdirSync(join(staleUrlHome, '.gbrain'), { recursive: true });
    writeFileSync(join(staleUrlHome, '.gbrain', 'config.json'), JSON.stringify({
      engine: 'pglite',
      database_path: './legacy-stale.pglite',
      database_url: 'postgres://localhost:5432/leftover',
    }));
    const existingStore = join(workDir, 'legacy-stale.pglite');
    mkdirSync(existingStore, { recursive: true });
    writeFileSync(join(existingStore, 'marker.txt'), 'keep');
    const reinitStale = await runCli(['reinit-pglite', '--embedding-model', 'openai:text-embedding-3-small', '--embedding-dimensions', '1536', '--yes', '--json'], { home: staleUrlHome, cwd: workDir });
    expect(reinitStale.exitCode).toBe(3);
    expect(reinitStale.stdout + reinitStale.stderr).toContain('database_path_relative');
    expect(existsSync(join(existingStore, 'marker.txt'))).toBe(true);
    expect(existsSync(existingStore + '.bak')).toBe(false);
    const docStale = await runCli(['doctor', '--only', 'database_path_relative', '--json'], { home: staleUrlHome, cwd: workDir });
    const docStaleReport = JSON.parse(docStale.stdout) as { checks: Array<{ name: string; status: string }> };
    expect(docStaleReport.checks.find(c => c.name === 'database_path_relative')?.status).toBe('fail');

    // 3. pglite-repair (without --path) and migrate --to postgres --plan refuse legacy relative database_path before touching CWD.
    const relHome = makeTempDir('gbrain-r2-rel-');
    const relCwd = makeTempDir('gbrain-r2-rel-cwd-');
    mkdirSync(join(relHome, '.gbrain'), { recursive: true });
    writeFileSync(join(relHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: './cwd-target.pglite' }));
    const repairRefuse = await runCli(['pglite-repair', '--dry-run', '--json'], { home: relHome, cwd: relCwd });
    expect(repairRefuse.exitCode).toBe(3);
    expect(repairRefuse.stdout + repairRefuse.stderr).toContain('database_path_relative');
    expect(existsSync(join(relCwd, 'cwd-target.pglite'))).toBe(false);
    const migRefuse = await runCli(['migrate', '--to', 'postgres', '--plan', '--url', 'postgres://localhost:5432/unused', '--json'], { home: relHome, cwd: relCwd });
    expect(migRefuse.exitCode).not.toBe(0);
    expect(migRefuse.stdout + migRefuse.stderr).toContain('database_path_relative');
    expect(existsSync(join(relCwd, 'cwd-target.pglite'))).toBe(false);

    // 4. engine status --brain <mount> --probe names the mount in mounts.json (never host config.json).
    const mountHome = makeTempDir('gbrain-r2-mount-');
    const mountDir = makeTempDir('gbrain-r2-mount-dir-');
    mkdirSync(join(mountHome, '.gbrain'), { recursive: true });
    writeFileSync(join(mountHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(mountHome, '.gbrain', 'brain.pglite') }));
    writeJsonFile(join(mountHome, '.gbrain', 'mounts.json'), {
      version: 1,
      mounts: [{ id: 'side', path: mountDir, engine: 'pglite', database_path: './rel-mount.pglite', enabled: true }],
    });
    const statusProbe = await runCli(['engine', 'status', '--probe', '--json'], { home: mountHome, cwd: relCwd, env: { GBRAIN_BRAIN_ID: 'side' } });
    expect(statusProbe.exitCode).toBe(1);
    const probeDoc = JSON.parse(statusProbe.stdout) as { probe?: { ok: boolean; note?: string; refusal?: { code: string; message: string } } };
    expect(probeDoc.probe?.ok).toBe(false);
    expect(probeDoc.probe?.refusal?.code).toBe('database_path_relative');
    expect(probeDoc.probe?.refusal?.message).toContain('mount "side"');
    expect(probeDoc.probe?.refusal?.message).not.toContain('config.json');

    // 5. Distinct GBRAIN_HOME vs HOME prints the effective GBRAIN_HOME default path (never ~/.gbrain/brain.pglite).
    const osHome = makeTempDir('gbrain-r2-oshome-');
    const customGbrainHome = makeTempDir('gbrain-r2-gbrainhome-');
    const customDb = join(customGbrainHome, 'alt-store.pglite');
    const initA = await runCli(['init', '--pglite', '--no-embedding', '--non-interactive', '--path', customDb], {
      home: osHome,
      cwd: workDir,
      env: { GBRAIN_HOME: customGbrainHome },
    });
    expect(initA.exitCode).toBe(0);
    const initB = await runCli(['init', '--pglite', '--no-embedding', '--non-interactive'], {
      home: osHome,
      cwd: workDir,
      env: { GBRAIN_HOME: customGbrainHome },
    });
    expect(initB.exitCode).toBe(0);
    expect(initB.stderr).toContain(join(customGbrainHome, '.gbrain', 'brain.pglite'));
    expect(initB.stderr).not.toContain('~/.gbrain/brain.pglite');
  }, 120_000);

  test('corrective controls: engine-less precedence with stale URL, memory sentinels across two CWDs, Windows MSYS/drive-relative paths, and mount-safe extract-attendance-repair', async () => {
    const { usesLocalDatabasePath } = await import('../src/core/database-path.ts');
    const workDir = makeTempDir('gbrain-r3-cwd-');
    const workDirB = makeTempDir('gbrain-r3-cwd-b-');

    // 1. Engine-less config with BOTH database_path and stale database_url matches loadConfig() (selects PGLite),
    //    while explicit overrides (--path, engine: 'postgres', GBRAIN_DATABASE_URL) remain preserved.
    expect(usesLocalDatabasePath({ database_path: './rel.pglite', database_url: 'postgres://stale:5432/old' })).toBe(true);
    expect(usesLocalDatabasePath({ database_url: 'postgres://real:5432/db' })).toBe(false);
    expect(usesLocalDatabasePath({ engine: 'postgres', database_path: './stale', database_url: 'postgres://real:5432/db' })).toBe(false);

    const ambigHome = makeTempDir('gbrain-r3-ambig-home-');
    const ambigCustomDb = join(ambigHome, 'kept-custom.pglite');
    mkdirSync(join(ambigHome, '.gbrain'), { recursive: true });
    // First init a real PGLite store at ambigCustomDb, then edit config.json to omit engine and add stale database_url.
    expect((await runCli(['init', '--pglite', '--no-embedding', '--non-interactive', '--path', ambigCustomDb], { home: ambigHome, cwd: workDir })).exitCode).toBe(0);
    writeJsonFile(join(ambigHome, '.gbrain', 'config.json'), {
      database_path: ambigCustomDb,
      database_url: 'postgres://127.0.0.1:1/stale-unused',
      embedding_disabled: true,
    });
    // init --non-interactive (no flags, no env URL) must keep PGLite at ambigCustomDb rather than connecting to stale Postgres URL.
    const reinitAmbig = await runCli(['init', '--non-interactive', '--no-embedding'], { home: ambigHome, cwd: workDir });
    expect(reinitAmbig.exitCode).toBe(0);
    expect(readJsonFile<{ engine?: string; database_path?: string }>(join(ambigHome, '.gbrain', 'config.json'))).toMatchObject({
      engine: 'pglite',
      database_path: ambigCustomDb,
    });
    // Same engine-less config with a relative database_path + stale URL must be flagged by doctor.
    const ambigRelHome = makeTempDir('gbrain-r3-ambig-rel-');
    mkdirSync(join(ambigRelHome, '.gbrain'), { recursive: true });
    writeJsonFile(join(ambigRelHome, '.gbrain', 'config.json'), {
      database_path: './rel-ambig.pglite',
      database_url: 'postgres://127.0.0.1:1/stale-unused',
    });
    const ambigDoc = await runCli(['doctor', '--only', 'database_path_relative', '--json'], { home: ambigRelHome, cwd: workDir });
    const ambigReport = JSON.parse(ambigDoc.stdout) as { checks: Array<{ name: string; status: string }> };
    expect(ambigReport.checks.find(c => c.name === 'database_path_relative')?.status).toBe('fail');

    // 2. Both memory:// and :memory: are rejected on write (never resolved to disk) and refused on open across two isolated CWDs.
    for (const sentinel of ['memory://', ':memory:']) {
      expect(isLegacyRelativeDatabasePath(sentinel, 'linux')).toBe(true);
      expect(() => canonicalizeDatabasePath(sentinel, { cwd: workDir, platform: 'linux' })).toThrow(/not a valid persistent database_path/);

      const memHome = makeTempDir('gbrain-r3-mem-');
      mkdirSync(join(memHome, '.gbrain'), { recursive: true });
      writeJsonFile(join(memHome, '.gbrain', 'config.json'), { engine: 'pglite', database_path: sentinel });
      const resA = await runCli(['get', 'notes/none', '--json'], { home: memHome, cwd: workDir });
      const resB = await runCli(['get', 'notes/none', '--json'], { home: memHome, cwd: workDirB });
      expect(resA.exitCode).toBe(3);
      expect(resB.exitCode).toBe(3);
      expect(resA.stdout + resA.stderr).toContain('database_path_relative');
      expect(existsSync(join(workDir, 'memory:'))).toBe(false);
      expect(existsSync(join(workDir, ':memory:'))).toBe(false);
      expect(existsSync(join(workDirB, 'memory:'))).toBe(false);
      expect(existsSync(join(workDirB, ':memory:'))).toBe(false);
    }

    // 3. Windows MSYS (/c/..., /cygdrive/c/...) and drive-relative (C:rel, \root-rel) paths are refused as raw saved paths,
    //    while explicit write conversion canonicalizeDatabasePath('/c/data/brain', { platform: 'win32' }) -> 'C:\data\brain' stays intact.
    expect(isLegacyRelativeDatabasePath('/c/data/brain', 'win32')).toBe(true);
    expect(isLegacyRelativeDatabasePath('/cygdrive/c/data/brain', 'win32')).toBe(true);
    expect(isLegacyRelativeDatabasePath('C:rel\\brain', 'win32')).toBe(true);
    expect(isLegacyRelativeDatabasePath('\\root-rel', 'win32')).toBe(true);
    expect(isLegacyRelativeDatabasePath('C:\\native\\brain', 'win32')).toBe(false);
    expect(isLegacyRelativeDatabasePath('\\\\server\\share\\brain', 'win32')).toBe(false);
    expect(canonicalizeDatabasePath('/c/data/brain', { cwd: 'D:\\work', platform: 'win32' })).toBe('C:\\data\\brain');
    expect(canonicalizeDatabasePath('/cygdrive/c/data/brain', { cwd: 'D:\\work', platform: 'win32' })).toBe('C:\\data\\brain');
    expect(() => canonicalizeDatabasePath('C:rel\\brain', { cwd: 'D:\\work', platform: 'win32' })).toThrow(/Drive-relative/);

    // 4. Mount-safe extract-attendance-repair refuses a relative mount path naming mount + mounts.json (never host config.json).
    const attHome = makeTempDir('gbrain-r3-att-');
    const attMountDir = makeTempDir('gbrain-r3-att-mdir-');
    mkdirSync(join(attHome, '.gbrain'), { recursive: true });
    writeJsonFile(join(attHome, '.gbrain', 'config.json'), { engine: 'pglite', database_path: join(attHome, '.gbrain', 'brain.pglite') });
    writeJsonFile(join(attHome, '.gbrain', 'mounts.json'), {
      version: 1,
      mounts: [{ id: 'side', path: attMountDir, engine: 'pglite', database_path: './rel-att.pglite', enabled: true }],
    });
    // Even if ./rel-att.pglite/PG_VERSION exists in CWD, attendance repair must refuse with mount-aware error (not host config fix).
    mkdirSync(join(workDir, 'rel-att.pglite'), { recursive: true });
    writeFileSync(join(workDir, 'rel-att.pglite', 'PG_VERSION'), '17\n');
    const attRes = await runCli(['extract', 'links', '--source', 'db', '--repair-attendance', '--source-id', 'default', '--dry-run', '--json'], {
      home: attHome,
      cwd: workDir,
      env: { GBRAIN_BRAIN_ID: 'side' },
    });
    expect(attRes.exitCode).not.toBe(0);
    const attOut = attRes.stdout + attRes.stderr;
    expect(attOut).toContain('database_path_relative');
    expect(attOut).toContain('mount "side"');
    expect(attOut).not.toContain('config set database_path');
  }, 120_000);
});
