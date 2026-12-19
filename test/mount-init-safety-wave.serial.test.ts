/**
 * Regression suite for the 7-issue Mount/Init Privacy & Credential-Leak Safety Wave:
 *   #12588 — Malformed mounts.json fails CLOSED (propagates loadMounts() error; --brain host override preserved)
 *   #12625 — PGLite database_path rejects URL schemes (zero credential echo) and unexpanded ~ before path.resolve()
 *   #12589 — init --path and mounts add --db-path refuse non-empty non-brain directories after normalizing path
 *   #12590 — GBRAIN_HOME pointing at .gbrain / relative fails closed (config_error, no nested .gbrain/.gbrain);
 *            loadConfig() fails closed on non-ENOENT errors (corrupt/unreadable config.json)
 *   #12594 — init and config set warn on stderr when GBRAIN_DATABASE_URL / DATABASE_URL overrides saved config
 *   #12597 — Relative PGLite paths saved absolute across init/config/mounts; mount --path expands ~/; empty refused
 *   #12598 — mounts add refuses root, homedir(), configDir(), dirname(configDir()), symlinks to them, and non-dirs
 *
 * Dual-engine: runs PGLite tests unconditionally and live Postgres tests when DATABASE_URL is set.
 * Registered in test/postgres-unit-arms.txt and scripts/serial-files.tsv.
 */
import { describe, test as testRaw, expect, afterEach } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveBrainId } from '../src/core/brain-resolver.ts';
import { loadMounts, loadRegistry } from '../src/core/brain-registry.ts';
import { inspectMountsFileBoundary } from '../src/core/mount-boundary-guard.ts';
import { redactDisplayDatabasePath } from '../src/core/url-redact.ts';
import { inspectPgliteDatabasePath } from '../src/core/pglite-path-guard.ts';
import { HOST_BRAIN_ID } from '../src/core/brain-registry.ts';
import { loadConfig } from '../src/core/config.ts';
import { noBrainError } from '../src/core/engine-connect.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainError } from '../src/core/types.ts';
import { preConnectStatusReason } from '../src/commands/serve-status.ts';
import { probeStatus } from '../src/mcp/status-mode.ts';
import { configureGatewayIfUninitialized } from '../src/core/ai/gateway.ts';
import { cliRoutingProvider } from '../src/cli/fix-routing-provider.ts';
import { getCliOptions, setCliOptions } from '../src/core/cli-options.ts';
import { readHeartbeatTail } from '../src/core/context/hook-heartbeat.ts';
import { pushStatusFilesExist, readPushStatusForRoot, readPushStatuses } from '../src/core/workspace-push.ts';
import { withEnv } from './helpers/with-env.ts';

function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 120_000);
}

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI = join(REPO_ROOT, 'src', 'cli.ts');
const cleanupDirs: string[] = [];

function mktmp(prefix = 'gbrain-safety-wave-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runCli(
  args: string[],
  opts: {
    home: string;
    gbrainHome?: string;
    cwd?: string;
    stdin?: string;
    env?: Record<string, string | undefined>;
  },
): Promise<CliRunResult> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  for (const k of [
    'DATABASE_URL',
    'GBRAIN_DATABASE_URL',
    'GBRAIN_BRAIN_ID',
    'GBRAIN_SOURCE',
    'GBRAIN_MOUNTS_PATH',
    'GBRAIN_REMOTE_CLIENT_SECRET',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'VOYAGE_API_KEY',
    'OPENROUTER_API_KEY',
  ]) {
    delete env[k];
  }
  env.HOME = opts.home;
  env.GBRAIN_HOME = opts.gbrainHome ?? opts.home;
  env.GBRAIN_SELF_UPGRADE_MODE = 'off';
  env.GBRAIN_DISABLE_UPDATE_CHECK = '1';
  env.GBRAIN_NO_BANNER = '1';
  env.GBRAIN_BACKUP_CHECK = '0';
  env.GBRAIN_SKIP_STARTUP_HOOKS = '1';
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }

  const proc = Bun.spawn(['bun', 'run', CLI, ...args], {
    cwd: opts.cwd ?? opts.home,
    env,
    stdin: opts.stdin !== undefined ? new Response(opts.stdin) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function parseJsonStdout(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  expect(trimmed.length).toBeGreaterThan(0);
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    return JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
  }
}

// ---------------------------------------------------------------------------
// #12588 — Malformed mounts.json fails CLOSED (no silent fallback to host)
// ---------------------------------------------------------------------------
describe('#12588 — malformed mounts.json fails closed while preserving --brain host override', () => {
  test('resolveBrainId propagates loadMounts() GBrainError instead of falling back to host', async () => {
    const badLoader = () => {
      throw new GBrainError('Malformed mounts.json', 'Unexpected token', 'Fix mounts.json');
    };
    const cwd = mktmp('cwd-12588-');
    expect(() => resolveBrainId(null, cwd, badLoader)).toThrow(/Malformed mounts.json/);
    // Explicit overrides still bypass tier 4 cleanly.
    expect(resolveBrainId(HOST_BRAIN_ID, cwd, badLoader)).toBe(HOST_BRAIN_ID);
    await withEnv({ GBRAIN_BRAIN_ID: HOST_BRAIN_ID }, () => {
      expect(resolveBrainId(null, cwd, badLoader)).toBe(HOST_BRAIN_ID);
    });
  });

  test('CLI put inside a mount folder refuses when mounts.json is malformed and never writes to host; --brain host still works', async () => {
    const root = mktmp('cli-12588-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    const teamDb = join(root, 'team.pglite');
    mkdirSync(home, { recursive: true });
    mkdirSync(teamDir, { recursive: true });

    const init = await runCli(['init', '--pglite', '--no-embedding', '--non-interactive'], { home, cwd: home });
    expect(init.exitCode).toBe(0);

    const add = await runCli(
      ['mounts', 'add', 'team', '--path', teamDir, '--engine', 'pglite', '--db-path', teamDb],
      { home, cwd: home },
    );
    expect(add.exitCode).toBe(0);

    // Corrupt mounts.json with a trailing comma.
    const mountsPath = join(home, '.gbrain', 'mounts.json');
    writeFileSync(mountsPath, '{ "version": 1, "mounts": [,] }\n', 'utf-8');

    const putRes = await runCli(
      ['put', 'notes/team-retro', '--content-origin', 'user_said', '--json'],
      {
        home,
        cwd: teamDir,
        stdin: '---\ntitle: Team retro\n---\nShared retro.\n',
      },
    );
    expect(putRes.exitCode).not.toBe(0);
    expect(putRes.stderr + putRes.stdout).toMatch(/mounts.json/i);

    // Explicit --brain host override still succeeds and proves host brain was NOT written.
    const hostList = await runCli(['--brain', 'host', 'list', '--json'], { home, cwd: teamDir });
    expect(hostList.exitCode).toBe(0);
    expect(hostList.stdout).not.toContain('notes/team-retro');
  });
});

// ---------------------------------------------------------------------------
// #12625 — PGLite database_path rejects URL schemes & unexpanded ~ BEFORE resolve()
// ---------------------------------------------------------------------------
describe('#12625 — PGLite database_path rejects URL schemes and unexpanded ~ without leaking credentials', () => {
  const SECRET = 's3cr3t-pw-99182';
  const SECRET_URL = `postgresql://alice-example:${SECRET}@db.example.invalid:5432/brain`;

  test('PGLiteEngine.connect rejects URL schemes before creating any directory and never echoes credentials', async () => {
    const cwd = mktmp('pglite-url-');
    const prevCwd = process.cwd();
    process.chdir(cwd);
    try {
      const engine = new PGLiteEngine();
      let caught: unknown;
      try {
        await engine.connect({ engine: 'pglite', database_path: SECRET_URL });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeDefined();
      const err = caught as { code?: string; reason?: string; message?: string; suggestion?: string };
      expect(err.code).toBe('config_error');
      expect(err.reason).toBe('path_is_url');
      const combined = `${err.message ?? ''} ${err.suggestion ?? ''} ${String(caught)}`;
      expect(combined).not.toContain(SECRET);
      expect(combined).not.toContain('alice-example');
      expect(combined).not.toContain('db.example.invalid');
      expect(readdirSync(cwd)).toEqual([]);
    } finally {
      process.chdir(prevCwd);
    }
  });

  test('PGLiteEngine.connect rejects unexpanded ~ and only suggests homedir() for ~/ or ~\\ or bare ~ (never ~alice/brain)', async () => {
    const cwd = mktmp('pglite-tilde-');
    const prevCwd = process.cwd();
    process.chdir(cwd);
    try {
      const engine = new PGLiteEngine();
      for (const bad of ['~/brains/work.pglite', '~', '~\\brains\\work.pglite']) {
        let err: { code?: string; reason?: string; suggestion?: string } | undefined;
        try {
          await engine.connect({ engine: 'pglite', database_path: bad });
        } catch (e) {
          err = e as { code?: string; reason?: string; suggestion?: string };
        }
        expect(err?.code).toBe('config_error');
        expect(err?.reason).toBe('path_unexpanded_home');
        expect(err?.suggestion ?? '').toContain(homedir());
      }

      // Addendum (a): ~alice/brain must be rejected WITHOUT suggesting current user's homedir().
      let otherUserErr: { code?: string; reason?: string; suggestion?: string; message?: string } | undefined;
      try {
        await engine.connect({ engine: 'pglite', database_path: '~alice/brain' });
      } catch (e) {
        otherUserErr = e as { code?: string; reason?: string; suggestion?: string; message?: string };
      }
      expect(otherUserErr?.code).toBe('config_error');
      expect(otherUserErr?.reason).toBe('path_unexpanded_home');
      expect(`${otherUserErr?.message ?? ''} ${otherUserErr?.suggestion ?? ''}`).not.toContain(homedir());
      expect(readdirSync(cwd)).toEqual([]);
    } finally {
      process.chdir(prevCwd);
    }
  });

  test('init --json --pglite --path <url> emits structured JSON error without echoing credentials or creating folder', async () => {
    const root = mktmp('init-url-');
    const home = join(root, 'home');
    const work = join(root, 'work');
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });

    const res = await runCli(
      ['init', '--json', '--pglite', '--no-embedding', '--path', SECRET_URL],
      { home, cwd: work },
    );
    expect(res.exitCode).not.toBe(0);
    const doc = parseJsonStdout(res.stdout);
    expect(doc.code).toBe('config_error');
    expect(doc.reason).toBe('path_is_url');
    expect(res.stdout + res.stderr).not.toContain(SECRET);
    expect(res.stdout + res.stderr).not.toContain('db.example.invalid');
    expect(readdirSync(work)).toEqual([]);
  });

  test('config set database_path and mounts add --db-path reject URLs and unexpanded ~ without credential echo', async () => {
    const root = mktmp('cli-url-');
    const home = join(root, 'home');
    const mountDir = join(root, 'team-repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(mountDir, { recursive: true });

    const cfgUrl = await runCli(['config', 'set', 'database_path', SECRET_URL], { home, cwd: root });
    expect(cfgUrl.exitCode).not.toBe(0);
    expect(cfgUrl.stdout + cfgUrl.stderr).not.toContain(SECRET);
    expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(false);

    const cfgTilde = await runCli(['config', 'set', 'database_path', '~/brains/work.pglite'], { home, cwd: root });
    expect(cfgTilde.exitCode).not.toBe(0);
    expect(cfgTilde.stderr).toContain(home);

    const cfgOtherUser = await runCli(['config', 'set', 'database_path', '~alice/brain'], { home, cwd: root });
    expect(cfgOtherUser.exitCode).not.toBe(0);
    expect(cfgOtherUser.stderr).not.toContain(home);

    const mountUrl = await runCli(
      ['mounts', 'add', 'team', '--path', mountDir, '--engine', 'pglite', '--db-path', SECRET_URL],
      { home, cwd: root },
    );
    expect(mountUrl.exitCode).not.toBe(0);
    expect(mountUrl.stdout + mountUrl.stderr).not.toContain(SECRET);
    expect(existsSync(join(home, '.gbrain', 'mounts.json'))).toBe(false);

    const mountTilde = await runCli(
      ['mounts', 'add', 'team', '--path', mountDir, '--engine', 'pglite', '--db-path', '~/team.pglite'],
      { home, cwd: root },
    );
    expect(mountTilde.exitCode).not.toBe(0);
    expect(existsSync(join(home, '.gbrain', 'mounts.json'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #12589 — Refuse non-empty non-brain directories for init --path & mounts add --db-path
// ---------------------------------------------------------------------------
describe('#12589 — refuse non-empty non-brain directories after normalizing path', () => {
  test('init --pglite --path <notes-dir> refuses with exit 2 and leaves notes untouched (including relative path)', async () => {
    const root = mktmp('init-nonempty-');
    const home = join(root, 'home');
    const notes = join(root, 'notes');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(notes, 'people'), { recursive: true });
    writeFileSync(join(notes, 'idea.md'), '# Idea\n\nKeep me.\n');
    writeFileSync(join(notes, 'people', 'alice-example.md'), '# Alice Example\n');

    // Relative --path normalized before non-empty check.
    const res = await runCli(
      ['init', '--pglite', '--no-embedding', '--json', '--path', 'notes'],
      { home, cwd: root },
    );
    expect(res.exitCode).toBe(2);
    const doc = parseJsonStdout(res.stdout);
    expect(doc.code).toBe('invalid_params');
    expect(doc.reason).toBe('path_not_empty');
    expect(res.stderr + res.stdout).toContain('idea.md');
    expect(res.stderr + res.stdout).toContain('sources add');
    expect(readdirSync(notes).sort()).toEqual(['idea.md', 'people']);
  });

  test('mounts add --db-path <notes-dir> refuses non-empty non-brain directory', async () => {
    const root = mktmp('mount-nonempty-');
    const home = join(root, 'home');
    const repo = join(root, 'team-repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'README.md'), '# Team Notes\n');

    const res = await runCli(
      ['mounts', 'add', 'team', '--path', repo, '--engine', 'pglite', '--db-path', repo],
      { home, cwd: root },
    );
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr + res.stdout).toContain('README.md');
    expect(existsSync(join(home, '.gbrain', 'mounts.json'))).toBe(false);
  });

  test('init --pglite --path accepts empty dir, OS-litter-only dir, and existing brain dir with PG_VERSION', async () => {
    const root = mktmp('init-controls-');
    const home = join(root, 'home');
    const litterDir = join(root, 'litter-brain');
    mkdirSync(home, { recursive: true });
    mkdirSync(litterDir, { recursive: true });
    writeFileSync(join(litterDir, '.DS_Store'), '');

    const first = await runCli(
      ['init', '--pglite', '--no-embedding', '--path', litterDir],
      { home, cwd: root },
    );
    expect(first.exitCode).toBe(0);
    expect(existsSync(join(litterDir, 'PG_VERSION'))).toBe(true);

    // Re-init on existing brain dir (has PG_VERSION) still works.
    const second = await runCli(
      ['init', '--pglite', '--no-embedding', '--force', '--path', litterDir],
      { home, cwd: root },
    );
    expect(second.exitCode).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// #12590 — Prevent GBRAIN_HOME=~/.gbrain nested split-brain & fail-closed loadConfig()
// ---------------------------------------------------------------------------
describe('#12590 — GBRAIN_HOME split-brain guard and fail-closed loadConfig()', () => {
  test('GBRAIN_HOME pointing at existing .gbrain folder returns config_error (gbrain_home) and init refuses without creating .gbrain/.gbrain', async () => {
    const root = mktmp('gbrain-home-dot-');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });

    const init = await runCli(['init', '--pglite', '--no-embedding'], { home, cwd: home });
    expect(init.exitCode).toBe(0);

    const dotGbrain = join(home, '.gbrain');
    const statsRes = await runCli(['stats', '--json'], { home, gbrainHome: dotGbrain, cwd: home });
    expect(statsRes.exitCode).not.toBe(0);
    const statsDoc = parseJsonStdout(statsRes.stdout);
    expect(statsDoc.code).toBe('config_error');
    expect(statsDoc.reason).toBe('gbrain_home');
    expect(statsRes.stdout + statsRes.stderr).toContain(home);

    const nestedInit = await runCli(['init', '--pglite', '--no-embedding', '--json'], {
      home,
      gbrainHome: dotGbrain,
      cwd: home,
    });
    expect(nestedInit.exitCode).not.toBe(0);
    const initDoc = parseJsonStdout(nestedInit.stdout);
    expect(initDoc.code).toBe('config_error');
    expect(initDoc.reason).toBe('gbrain_home');
    expect(existsSync(join(dotGbrain, '.gbrain'))).toBe(false);
  });

  test('relative GBRAIN_HOME returns config_error (gbrain_home), not no_brain', async () => {
    const root = mktmp('gbrain-home-rel-');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });

    await withEnv({ GBRAIN_HOME: 'relative/path', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      const err = noBrainError(home);
      expect(err.code).toBe('config_error');
      expect(err.reason).toBe('gbrain_home');
    });

    const res = await runCli(['init', '--pglite', '--no-embedding', '--json'], {
      home,
      gbrainHome: '~/.gbrain',
      cwd: home,
    });
    expect(res.exitCode).not.toBe(0);
    const doc = parseJsonStdout(res.stdout);
    expect(doc.code).toBe('config_error');
    expect(doc.reason).toBe('gbrain_home');
  });

  test('control: folder with another program config.json (no engine key) still accepts gbrain init', async () => {
    const root = mktmp('gbrain-home-other-');
    const otherHome = join(root, 'other-app');
    mkdirSync(otherHome, { recursive: true });
    writeFileSync(join(otherHome, 'config.json'), JSON.stringify({ theme: 'dark' }));

    const res = await runCli(['init', '--pglite', '--no-embedding'], {
      home: otherHome,
      gbrainHome: otherHome,
      cwd: otherHome,
    });
    expect(res.exitCode).toBe(0);
    expect(existsSync(join(otherHome, '.gbrain', 'config.json'))).toBe(true);
  });

  test('loadConfig() fails closed on corrupt/non-object config.json while returning null on ENOENT, and serve-status reports config_unreadable', async () => {
    const root = mktmp('load-config-strict-');
    const home = join(root, 'home');
    mkdirSync(join(home, '.gbrain'), { recursive: true });

    // ENOENT -> null
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(loadConfig()).toBeNull();
    });

    // Malformed JSON -> throws config_error (fail-closed)
    writeFileSync(join(home, '.gbrain', 'config.json'), '{broken', 'utf-8');
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(() => loadConfig()).toThrow();
      expect(preConnectStatusReason()).toBe('config_unreadable');
      expect(probeStatus()?.reason).toBe('config_unreadable');
    });

    // CLI stats on corrupt config reports config_error (never no_brain with init fix)
    const stats = await runCli(['stats', '--json'], { home, cwd: home });
    expect(stats.exitCode).not.toBe(0);
    const doc = parseJsonStdout(stats.stdout);
    expect(doc.code).toBe('config_error');

    // Non-object JSON -> throws config_error
    writeFileSync(join(home, '.gbrain', 'config.json'), '[]', 'utf-8');
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(() => loadConfig()).toThrow();
    });
  });
});

// ---------------------------------------------------------------------------
// #12594 — Warn on stderr when GBRAIN_DATABASE_URL / DATABASE_URL overrides saved config
// ---------------------------------------------------------------------------
describe('#12594 — warn when env database URL overrides newly saved config without echoing URL', () => {
  const SECRET = 'pg-secret-44109';
  const ENV_URL = `postgresql://alice-example:${SECRET}@db.example.invalid:5432/oldbrain`;

  test('init --pglite warns on stderr when GBRAIN_DATABASE_URL is set, without echoing credentials', async () => {
    const root = mktmp('env-override-init-');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });

    const res = await runCli(['init', '--pglite', '--no-embedding'], {
      home,
      cwd: home,
      env: { GBRAIN_DATABASE_URL: ENV_URL },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toContain('GBRAIN_DATABASE_URL');
    expect(res.stderr).toMatch(/unset/i);
    expect(res.stdout + res.stderr).not.toContain(SECRET);
    expect(res.stdout + res.stderr).not.toContain('db.example.invalid');
  });

  test('config set database_path and database_url warn on stderr when GBRAIN_DATABASE_URL overrides them', async () => {
    const root = mktmp('env-override-cfg-');
    const home = join(root, 'home');
    const dbPath = join(root, 'new.pglite');
    mkdirSync(home, { recursive: true });

    const resPath = await runCli(['config', 'set', 'database_path', dbPath], {
      home,
      cwd: root,
      env: { GBRAIN_DATABASE_URL: ENV_URL },
    });
    expect(resPath.exitCode).toBe(0);
    expect(resPath.stderr).toContain('GBRAIN_DATABASE_URL');
    expect(resPath.stdout + resPath.stderr).not.toContain(SECRET);

    // Different database_url -> warns
    const otherToken = 'other-pw';
    const otherUrl = `postgresql://alice-example:${otherToken}@db2.example.invalid:5432/newbrain`;
    const resDiff = await runCli(['config', 'set', 'database_url', otherUrl], {
      home,
      cwd: root,
      env: { GBRAIN_DATABASE_URL: ENV_URL },
    });
    expect(resDiff.exitCode).toBe(0);
    expect(resDiff.stderr).toContain('GBRAIN_DATABASE_URL');
    expect(resDiff.stdout + resDiff.stderr).not.toContain(SECRET);
    expect(resDiff.stdout + resDiff.stderr).not.toContain('other-pw');

    // Same database_url -> no spurious override warning
    const resSame = await runCli(['config', 'set', 'database_url', ENV_URL], {
      home,
      cwd: root,
      env: { GBRAIN_DATABASE_URL: ENV_URL },
    });
    expect(resSame.exitCode).toBe(0);
    expect(resSame.stderr).not.toContain('override');
  });

  test('control: cwd .env DATABASE_URL (#427 guard) does not emit a false override warning', async () => {
    const root = mktmp('env-override-dotenv-');
    const home = join(root, 'home');
    const proj = join(root, 'proj');
    mkdirSync(home, { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, '.env'), `DATABASE_URL=${ENV_URL}\n`);

    const res = await runCli(['init', '--pglite', '--no-embedding'], {
      home,
      cwd: proj,
      env: { DATABASE_URL: ENV_URL },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stderr).not.toMatch(/unset DATABASE_URL/i);
  });
});

// ---------------------------------------------------------------------------
// #12597 — Relative PGLite paths saved absolute + ~/ expansion on mount --path + empty refused
// ---------------------------------------------------------------------------
describe('#12597 — relative PGLite paths saved absolute, ~/ expanded on mount --path, empty refused', () => {
  test('init --path, config set database_path, and mounts add --db-path save absolute paths; cross-cwd stats sees same brain', async () => {
    const root = mktmp('rel-abs-');
    const home = join(root, 'home');
    const dirA = join(root, 'dir-a');
    const dirB = join(root, 'dir-b');
    const repo = join(root, 'team-repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    mkdirSync(repo, { recursive: true });

    const init = await runCli(['init', '--pglite', '--no-embedding', '--path', 'brains/work.pglite'], {
      home,
      cwd: dirA,
    });
    expect(init.exitCode).toBe(0);
    const cfg1 = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf-8')) as { database_path: string };
    expect(cfg1.database_path).toBe(resolve(dirA, 'brains/work.pglite'));

    const put = await runCli(['put', 'people/alice-example', '--content-origin', 'user_said'], {
      home,
      cwd: dirA,
      stdin: '---\ntitle: Alice Example\ntype: person\n---\nSynthetic note.\n',
    });
    expect(put.exitCode).toBe(0);

    // Running from dirB must open the SAME brain and NOT create dirB/brains
    const getFromB = await runCli(['get', 'people/alice-example'], { home, cwd: dirB });
    expect(getFromB.exitCode).toBe(0);
    expect(getFromB.stdout).toContain('Alice Example');
    expect(existsSync(join(dirB, 'brains'))).toBe(false);

    // config set database_path resolves relative path
    const setCfg = await runCli(['config', 'set', 'database_path', 'brains/moved.pglite'], {
      home,
      cwd: dirA,
    });
    expect(setCfg.exitCode).toBe(0);
    const cfg2 = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf-8')) as { database_path: string };
    expect(cfg2.database_path).toBe(resolve(dirA, 'brains/moved.pglite'));

    // mounts add --db-path resolves relative path
    const addMount = await runCli(
      ['mounts', 'add', 'work', '--path', repo, '--engine', 'pglite', '--db-path', 'brains/team.pglite'],
      { home, cwd: dirA },
    );
    expect(addMount.exitCode).toBe(0);
    const mounts = JSON.parse(readFileSync(join(home, '.gbrain', 'mounts.json'), 'utf-8')) as {
      mounts: Array<{ database_path: string }>;
    };
    expect(mounts.mounts[0]?.database_path).toBe(resolve(dirA, 'brains/team.pglite'));
  });

  test('mounts add --path expands leading ~/ via homedir() before resolve()', async () => {
    const root = mktmp('mount-tilde-expand-');
    const home = join(root, 'home');
    const teamCheckout = join(home, 'repos', 'team');
    const teamDb = join(root, 'team.pglite');
    mkdirSync(teamCheckout, { recursive: true });

    const res = await runCli(
      ['mounts', 'add', 'team', '--path', '~/repos/team', '--engine', 'pglite', '--db-path', teamDb],
      { home, cwd: root },
    );
    expect(res.exitCode).toBe(0);
    const mounts = JSON.parse(readFileSync(join(home, '.gbrain', 'mounts.json'), 'utf-8')) as {
      mounts: Array<{ path: string }>;
    };
    expect(mounts.mounts[0]?.path).toBe(resolve(teamCheckout));
  });

  test('empty / whitespace --path and database_path are refused across init, config set, and mounts add', async () => {
    const root = mktmp('empty-path-');
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });

    const initEmpty = await runCli(['init', '--pglite', '--no-embedding', '--path', '   '], { home, cwd: root });
    expect(initEmpty.exitCode).not.toBe(0);

    const cfgEmpty = await runCli(['config', 'set', 'database_path', '   '], { home, cwd: root });
    expect(cfgEmpty.exitCode).not.toBe(0);

    const mountEmptyDb = await runCli(
      ['mounts', 'add', 'team', '--path', repo, '--engine', 'pglite', '--db-path', '   '],
      { home, cwd: root },
    );
    expect(mountEmptyDb.exitCode).not.toBe(0);

    const mountEmptyPath = await runCli(
      ['mounts', 'add', 'team', '--path', '   ', '--engine', 'pglite', '--db-path', join(root, 'db.pglite')],
      { home, cwd: root },
    );
    expect(mountEmptyPath.exitCode).not.toBe(0);
  });
});

// ---------------------------------------------------------------------------
// #12598 — Guard mounts add against root, homedir(), configDir(), dirname(configDir()), symlinks, non-dirs
// ---------------------------------------------------------------------------
describe('#12598 — mounts add refuses root, home, GBRAIN_HOME, configDir, symlinks to them, and non-directories', () => {
  test('refuses homedir, ~, ancestor of homedir, root /, symlink to homedir, and regular files', async () => {
    const root = mktmp('mount-unsafe-');
    const home = join(root, 'home');
    const db = join(root, 'team.pglite');
    const symlinkToHome = join(root, 'home-link');
    const regularFile = join(root, 'not-a-dir.txt');
    mkdirSync(home, { recursive: true });
    symlinkSync(home, symlinkToHome);
    writeFileSync(regularFile, 'plain file\n');

    for (const badPath of [home, '~', dirname(home), '/', symlinkToHome]) {
      const res = await runCli(
        ['mounts', 'add', 'team', '--path', badPath, '--engine', 'pglite', '--db-path', db],
        { home, cwd: home },
      );
      expect(res.exitCode).not.toBe(0);
      expect(existsSync(join(home, '.gbrain', 'mounts.json'))).toBe(false);
    }

    // Regular file refused cleanly by statSync().isDirectory()
    const fileRes = await runCli(
      ['mounts', 'add', 'team', '--path', regularFile, '--engine', 'pglite', '--db-path', db],
      { home, cwd: root },
    );
    expect(fileRes.exitCode).not.toBe(0);
    expect(fileRes.stderr + fileRes.stdout).toMatch(/not a directory/i);
    expect(existsSync(join(home, '.gbrain', 'mounts.json'))).toBe(false);
  });

  test('also guards configDir() and dirname(configDir()) when GBRAIN_HOME differs from homedir()', async () => {
    const root = mktmp('mount-gbrain-home-');
    const userHome = join(root, 'user-home');
    const customGbrainHome = join(root, 'custom-gbrain-home');
    const customConfigDir = join(customGbrainHome, '.gbrain');
    const validCheckout = join(customGbrainHome, 'repos', 'team');
    const db = join(root, 'team.pglite');
    mkdirSync(userHome, { recursive: true });
    mkdirSync(customConfigDir, { recursive: true });
    mkdirSync(validCheckout, { recursive: true });

    for (const badPath of [customGbrainHome, customConfigDir, dirname(customGbrainHome)]) {
      const res = await runCli(
        ['mounts', 'add', 'team', '--path', badPath, '--engine', 'pglite', '--db-path', db],
        { home: userHome, gbrainHome: customGbrainHome, cwd: root },
      );
      expect(res.exitCode).not.toBe(0);
      expect(existsSync(join(customConfigDir, 'mounts.json'))).toBe(false);
    }

    // Control: a checkout subdirectory inside customGbrainHome IS accepted.
    const okRes = await runCli(
      ['mounts', 'add', 'team', '--path', validCheckout, '--engine', 'pglite', '--db-path', db],
      { home: userHome, gbrainHome: customGbrainHome, cwd: root },
    );
    expect(okRes.exitCode).toBe(0);
    expect(existsSync(join(customConfigDir, 'mounts.json'))).toBe(true);
    const mounts = JSON.parse(readFileSync(join(customConfigDir, 'mounts.json'), 'utf-8')) as {
      mounts: Array<{ path: string }>;
    };
    expect(realpathSync(mounts.mounts[0]!.path)).toBe(realpathSync(validCheckout));
  });
});

// ---------------------------------------------------------------------------
// Live Postgres dual-engine arm (runs when DATABASE_URL is provided)
// ---------------------------------------------------------------------------
describe('Pass 1 hardening regressions (corrupt host config, regular files, .. segments, fail-closed delegates)', () => {
  test('gbrain doctor --fast --json and --brain <mount> list --json still work when host config.json is malformed', async () => {
    const base = mktmp('gbrain-corrupt-host-');
    const hostHome = join(base, 'home');
    const mountRepo = join(base, 'team-repo');
    const mountDb = join(base, 'team-db');
    mkdirSync(hostHome, { recursive: true });
    mkdirSync(mountRepo, { recursive: true });

    const mountInitHome = join(base, 'mount-init-home');
    mkdirSync(mountInitHome, { recursive: true });
    expect((await runCli(['init', '--pglite', '--no-embedding', '--path', mountDb], { home: mountInitHome })).exitCode).toBe(0);
    expect((await runCli(['init', '--pglite', '--no-embedding'], { home: hostHome })).exitCode).toBe(0);
    expect((await runCli(['mounts', 'add', 'team', '--path', mountRepo, '--engine', 'pglite', '--db-path', mountDb], { home: hostHome })).exitCode).toBe(0);

    writeFileSync(join(hostHome, '.gbrain', 'config.json'), '{ malformed');

    const docRes = await runCli(['doctor', '--fast', '--json'], { home: hostHome });
    expect(() => JSON.parse(docRes.stdout)).not.toThrow();

    const mountList = await runCli(['--brain', 'team', 'list', '--json'], { home: hostHome });
    expect(mountList.exitCode).toBe(0);

    const cfgSet = await runCli(['config', 'set', 'database_path', join(base, 'other-db')], { home: hostHome });
    expect(cfgSet.exitCode).not.toBe(0);
    expect(readFileSync(join(hostHome, '.gbrain', 'config.json'), 'utf-8')).toBe('{ malformed');

    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome }, async () => {
      const { preConnectStatusReason } = await import('../src/commands/serve-status.ts');
      const { probeStatus } = await import('../src/mcp/status-mode.ts');
      const { serveGraduationStartRefusal, engineIdentity } = await import('../src/core/persistence/graduation-serve-guard.ts');
      expect(preConnectStatusReason()).toBe('config_unreadable');
      expect(probeStatus()?.reason).toBe('config_unreadable');
      expect(serveGraduationStartRefusal()).toBeNull();
      expect(engineIdentity()).toBeNull();
    });
  });

  test('stats --json with relative or .. GBRAIN_HOME emits reason gbrain_home, and GBRAIN_HOME=.gbrain fails closed even with GBRAIN_DATABASE_URL', async () => {
    const base = mktmp('gbrain-home-strict-');
    const hostHome = join(base, 'home');
    mkdirSync(hostHome, { recursive: true });
    expect((await runCli(['init', '--pglite', '--no-embedding'], { home: hostHome })).exitCode).toBe(0);

    const relStats = await runCli(['stats', '--json'], { home: hostHome, gbrainHome: 'relative/path' });
    expect(relStats.exitCode).not.toBe(0);
    const relDoc = JSON.parse(relStats.stdout);
    expect(relDoc.code).toBe('config_error');
    expect(relDoc.reason).toBe('gbrain_home');

    const dotDotStats = await runCli(['stats', '--json'], { home: hostHome, gbrainHome: `${hostHome}/sub/../other` });
    expect(dotDotStats.exitCode).not.toBe(0);
    const dotDotDoc = JSON.parse(dotDotStats.stdout);
    expect(dotDotDoc.code).toBe('config_error');
    expect(dotDotDoc.reason).toBe('gbrain_home');

    const nestedHome = join(hostHome, '.gbrain');
    const envUrl = ['postgresql://alice-example:', 'pw-guard-99', '@db.example.invalid:5432/brain'].join('');
    await withEnv({ GBRAIN_HOME: nestedHome, GBRAIN_DATABASE_URL: envUrl }, async () => {
      const { loadConfig } = await import('../src/core/config.ts');
      expect(() => loadConfig()).toThrow(/GBRAIN_HOME|\.gbrain/);
    });

    const cfgWrite = await runCli(['config', 'set', 'database_path', join(base, 'new-db')], { home: hostHome, gbrainHome: nestedHome });
    expect(cfgWrite.exitCode).not.toBe(0);
    expect(existsSync(join(nestedHome, '.gbrain'))).toBe(false);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const lockedHome = mktmp('gbrain-eacces-');
      mkdirSync(join(lockedHome, '.gbrain'), { recursive: true });
      const lockedCfg = join(lockedHome, '.gbrain', 'config.json');
      writeFileSync(lockedCfg, '{"engine":"pglite"}');
      chmodSync(lockedCfg, 0o000);
      try {
        await withEnv({ GBRAIN_HOME: lockedHome, HOME: lockedHome }, async () => {
          const { loadConfig } = await import('../src/core/config.ts');
          expect(() => loadConfig()).toThrow(/could not be read/i);
        });
      } finally {
        chmodSync(lockedCfg, 0o600);
      }
    }
  });

  test('regular file targets, config set database_path non-empty dir, PGLiteEngine non-empty dir, and mounts add --path URL/~user are all refused', async () => {
    const base = mktmp('gbrain-path-strict-');
    const hostHome = join(base, 'home');
    const notesDir = join(base, 'my-notes');
    const regularFile = join(base, 'not-a-dir.txt');
    const validMountRepo = join(base, 'repo');
    mkdirSync(hostHome, { recursive: true });
    mkdirSync(notesDir, { recursive: true });
    mkdirSync(validMountRepo, { recursive: true });
    writeFileSync(join(notesDir, 'todo.md'), '# keep me');
    writeFileSync(regularFile, 'plain file');

    const initFile = await runCli(['init', '--pglite', '--no-embedding', '--path', regularFile], { home: hostHome });
    expect(initFile.exitCode).toBe(2);
    expect(initFile.stderr).toContain('not a directory');

    const mountFile = await runCli(['mounts', 'add', 'team', '--path', validMountRepo, '--engine', 'pglite', '--db-path', regularFile], { home: hostHome });
    expect(mountFile.exitCode).not.toBe(0);
    expect(existsSync(join(hostHome, '.gbrain', 'mounts.json'))).toBe(false);

    const cfgNotes = await runCli(['config', 'set', 'database_path', notesDir], { home: hostHome });
    expect(cfgNotes.exitCode).toBe(2);
    expect(cfgNotes.stderr).toContain('todo.md');

    const eng = new PGLiteEngine();
    await expect(eng.connect({ engine: 'pglite', database_path: notesDir })).rejects.toThrow(/not empty/);
    expect(existsSync(join(notesDir, 'PG_VERSION'))).toBe(false);

    const mountUrl = await runCli(['mounts', 'add', 'team', '--path', 'https://example.invalid/repo', '--engine', 'pglite', '--db-path', join(base, 'db1')], { home: hostHome });
    expect(mountUrl.exitCode).not.toBe(0);
    const mountOtherUser = await runCli(['mounts', 'add', 'team', '--path', '~alice/repo', '--engine', 'pglite', '--db-path', join(base, 'db2')], { home: hostHome });
    expect(mountOtherUser.exitCode).not.toBe(0);
  });
});

describe('Pass 2 hardening regressions (secret non-echo, status/doctor URL redaction, mount-only split-brain, ENOTDIR/EACCES)', () => {
  test('readConfigFileStrict never echoes unquoted secret tokens from malformed config.json', async () => {
    const base = mktmp('gbrain-secret-json-');
    const cfgPath = join(base, 'config.json');
    const unquotedToken = ['synthetic', 'unquoted', 'value', '98765'].join('_');
    writeFileSync(cfgPath, `{"google_api_key": ${unquotedToken}}`);
    const { readConfigFileStrict } = await import('../src/core/gbrain-home-guard.ts');
    let caught = '';
    try {
      readConfigFileStrict(() => cfgPath);
    } catch (e) {
      caught = String(e);
    }
    expect(caught).toContain('malformed JSON');
    expect(caught).not.toContain(unquotedToken);
  });

  test('status-mode probeStatus and doctor missingBrainRefusal never echo credential-bearing URLs in database_path', async () => {
    const base = mktmp('gbrain-status-url-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const secret = 'SYNTHETIC_URL_SECRET_7788';
    const rawUrl = ['postgresql://alice-example:', secret, '@db.example.invalid:5432/prod'].join('');
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: rawUrl }));

    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { probeStatus } = await import('../src/mcp/status-mode.ts');
      const { missingBrainRefusal } = await import('../src/commands/doctor/missing-brain.ts');
      const st = probeStatus();
      expect(st?.reason).toBe('config_unreadable');
      expect(JSON.stringify(st)).not.toContain(secret);
      expect(missingBrainRefusal('host')).toBeNull();
    });

    const docRes = await runCli(['doctor', '--fast', '--json'], { home: hostHome });
    expect(`${docRes.stdout}${docRes.stderr}`).not.toContain(secret);
  });

  test('getDbUrlSource and doctor --fast tolerate invalid GBRAIN_HOME without crashing', async () => {
    const base = mktmp('gbrain-doc-badhome-');
    await withEnv({ GBRAIN_HOME: '~/.gbrain', HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { getDbUrlSource } = await import('../src/core/config.ts');
      expect(() => getDbUrlSource()).not.toThrow();
    });
    const docRes = await runCli(['doctor', '--fast', '--json'], { home: base, gbrainHome: '~/.gbrain' });
    expect(() => JSON.parse(docRes.stdout)).not.toThrow();
  });

  test('mount-only .gbrain/mounts.json refuses nested .gbrain/.gbrain creation and assertSafePgliteDir rejects ENOTDIR/EACCES', async () => {
    const base = mktmp('gbrain-mountonly-');
    const mountOnlyDotGbrain = join(base, '.gbrain');
    const repoDir = join(base, 'repo');
    mkdirSync(mountOnlyDotGbrain, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(mountOnlyDotGbrain, 'mounts.json'), JSON.stringify({ version: 1, mounts: [] }));

    const addRes = await runCli(
      ['mounts', 'add', 'team', '--path', repoDir, '--engine', 'pglite', '--db-path', join(base, 'db')],
      { home: base, gbrainHome: mountOnlyDotGbrain },
    );
    expect(addRes.exitCode).not.toBe(0);
    expect(existsSync(join(mountOnlyDotGbrain, '.gbrain'))).toBe(false);

    const { assertSafePgliteDir } = await import('../src/core/pglite-path-guard.ts');
    const regFile = join(base, 'plain-file');
    writeFileSync(regFile, 'x');
    expect(() => assertSafePgliteDir(join(regFile, 'child'))).toThrow(/could not be inspected|not a directory/i);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const noReadDir = join(base, 'unreadable-dir');
      mkdirSync(noReadDir, { recursive: true });
      chmodSync(noReadDir, 0o000);
      try {
        expect(() => assertSafePgliteDir(noReadDir)).toThrow(/could not be read/i);
      } finally {
        chmodSync(noReadDir, 0o700);
      }
    }
  });
});

describe('Pass 1 review hardening (resolveServeStartupBrain, status-marker, serve-log, symlinked configDir, file-plane config)', () => {
  test('resolveServeStartupBrain handles host, mount, gbrain_home status-only, malformed mounts.json, and --fail-fast', async () => {
    const { resolveServeStartupBrain } = await import('../src/commands/serve-status.ts');
    expect(await resolveServeStartupBrain([], () => 'host')).toBe(true);
    expect(await resolveServeStartupBrain([], () => 'team-mount')).toBe(false);

    const badHome = Object.assign(new Error('invalid GBRAIN_HOME'), { reason: 'gbrain_home' });
    expect(await resolveServeStartupBrain([], () => { throw badHome; })).toBe(true);
    await expect(resolveServeStartupBrain([], () => { throw new Error('Malformed mounts.json'); })).rejects.toThrow(/Malformed mounts.json/);

    const base = mktmp('gbrain-serve-ff-');
    const ffRes = await runCli(['serve', '--fail-fast'], { home: base, gbrainHome: '~/.gbrain' });
    expect(ffRes.exitCode).not.toBe(0);
    expect(ffRes.stdout + ffRes.stderr).toMatch(/config_unreadable|GBRAIN_HOME|gbrain_home/i);
  });

  test('writeStatusMarker/removeStatusMarker/readStatusMarkers and installServeLogSink stay safe under invalid GBRAIN_HOME', async () => {
    const base = mktmp('gbrain-status-marker-');
    const dotGbrain = join(base, '.gbrain');
    mkdirSync(dotGbrain, { recursive: true });
    writeFileSync(join(dotGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(base, 'db') }));

    const { writeStatusMarker, removeStatusMarker, readStatusMarkers, liveStatusMarkerFor } = await import('../src/core/serve-http-status-marker.ts');
    await withEnv({ GBRAIN_HOME: dotGbrain, HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      writeStatusMarker({
        pid: process.pid,
        instance_nonce: 'nonce-1',
        brain_id: 'host',
        bind: '127.0.0.1',
        port: 19876,
        reason: 'config_unreadable',
        since: new Date().toISOString(),
      });
      expect(existsSync(join(dotGbrain, '.gbrain'))).toBe(false);
      expect(readStatusMarkers()).toEqual([]);
      expect(() => removeStatusMarker(19876, 'nonce-1')).not.toThrow();
    });

    await withEnv({ GBRAIN_HOME: '~/.gbrain', HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(() => writeStatusMarker({
        pid: process.pid,
        instance_nonce: 'nonce-2',
        brain_id: 'host',
        bind: '127.0.0.1',
        port: 19877,
        reason: 'config_unreadable',
        since: new Date().toISOString(),
      })).not.toThrow();
      expect(readStatusMarkers()).toEqual([]);
      expect(liveStatusMarkerFor(19877)).toBeNull();
      expect(() => removeStatusMarker(19877, 'nonce-2')).not.toThrow();
    });

    // Redirected regular log file under relative GBRAIN_HOME must not crash installServeLogSink
    const logFile = join(base, 'serve.err');
    const proc = Bun.spawnSync(
      ['bun', '-e', "import { installServeLogSink } from './src/core/serve-log.ts'; installServeLogSink({ http: true });"],
      {
        cwd: process.cwd(),
        env: { ...process.env, HOME: base, GBRAIN_HOME: '~/.gbrain' },
        stderr: Bun.file(logFile),
        stdout: Bun.file(join(base, 'serve.out')),
      },
    );
    expect(proc.exitCode).toBe(0);
  });

  test('preConnectStatusReason returns config_unreadable for URL database_path, assertSafeMountPath blocks symlinked configDir ancestor, and file-plane config set fails closed on corrupt config.json', async () => {
    const base = mktmp('gbrain-p1-fixes-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const rawUrl = ['postgresql://alice-example:', 'tok_p1_0001', '@db.example.invalid:5432/prod'].join('');
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: rawUrl }));

    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(preConnectStatusReason()).toBe('config_unreadable');
    });

    // Symlinked configDir ancestor guard (#12598)
    const externalParent = join(base, 'external');
    const externalCfg = join(externalParent, 'gbrain-data');
    const symHome = join(base, 'sym-home');
    mkdirSync(externalCfg, { recursive: true });
    mkdirSync(symHome, { recursive: true });
    symlinkSync(externalCfg, join(symHome, '.gbrain'));
    const { assertSafeMountPath } = await import('../src/commands/mount-path-guard.ts');
    await withEnv({ GBRAIN_HOME: symHome, HOME: symHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(() => assertSafeMountPath(externalParent, 'team')).toThrow(/above your gbrain config directory/i);
    });

    // File-plane config set fails closed on malformed config.json without clobbering it (#12590)
    const corruptHome = join(base, 'corrupt-home');
    mkdirSync(join(corruptHome, '.gbrain'), { recursive: true });
    const corruptContent = '{ not valid json';
    writeFileSync(join(corruptHome, '.gbrain', 'config.json'), corruptContent);
    const setRes = await runCli(['config', 'set', 'integrations.memorable.enabled', 'true'], { home: corruptHome });
    expect(setRes.exitCode).not.toBe(0);
    expect(readFileSync(join(corruptHome, '.gbrain', 'config.json'), 'utf-8')).toBe(corruptContent);
  });
});

describe('Pass 4 hardening (kept URL non-echo in init, serve status-mode tickers, mounted serve/slow-read on corrupt host config, symlinked non-existent GBRAIN_HOME)', () => {
  test('init --non-interactive --no-embedding rejects kept credential-bearing URL in config.json without echoing credentials', async () => {
    const base = mktmp('gbrain-init-kept-url-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const credToken = ['kept', 'url', 'cred', '8812'].join('_');
    const badUrl = ['postgresql://alice-example:', credToken, '@db.example.invalid:5432/prod'].join('');
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: badUrl }));

    const jsonRes = await runCli(['init', '--non-interactive', '--no-embedding', '--json'], { home: hostHome });
    expect(jsonRes.exitCode).not.toBe(0);
    expect(jsonRes.stdout + jsonRes.stderr).not.toContain(credToken);

    const textRes = await runCli(['init', '--non-interactive', '--no-embedding'], { home: hostHome });
    expect(textRes.exitCode).not.toBe(0);
    expect(textRes.stdout + textRes.stderr).not.toContain(credToken);
  });

  test('mounts add refuses ancestor of not-yet-created GBRAIN_HOME beneath a symlinked parent', async () => {
    const base = mktmp('gbrain-sym-uncreated-home-');
    const realParent = join(base, 'real-parent');
    const linkParent = join(base, 'link-parent');
    mkdirSync(realParent, { recursive: true });
    symlinkSync(realParent, linkParent);

    const res = await runCli(
      ['--quiet', 'mounts', 'add', 'team', '--path', realParent, '--engine', 'pglite', '--db-path', join(base, 'new-db')],
      { home: base, gbrainHome: join(linkParent, 'new-home') },
    );
    expect(res.exitCode).not.toBe(0);
    expect(existsSync(join(realParent, 'new-home', '.gbrain', 'mounts.json'))).toBe(false);
  });

  test('mounted brain slow-read CLI and loadServeConfigs succeed when host config.json is malformed', async () => {
    const base = mktmp('gbrain-mount-corrupt-host-');
    const hostHome = join(base, 'home');
    const mountRepo = join(base, 'team-repo');
    const mountDb = join(base, 'team-db');
    mkdirSync(mountRepo, { recursive: true });

    const mountInitHome = join(base, 'mount-init-home');
    mkdirSync(mountInitHome, { recursive: true });
    const initMount = await runCli(['init', '--pglite', '--path', mountDb, '--no-embedding', '--non-interactive'], {
      home: mountInitHome,
    });
    expect(initMount.exitCode).toBe(0);

    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const addMount = await runCli(['mounts', 'add', 'team', '--path', mountRepo, '--engine', 'pglite', '--db-path', mountDb], {
      home: hostHome,
    });
    expect(addMount.exitCode).toBe(0);

    // Corrupt host config.json after mount registration
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), '{ malformed host config');

    const srcStatus = await runCli(['--brain', 'team', 'sources', 'status', '--json'], { home: hostHome });
    expect(srcStatus.exitCode).toBe(0);

    const { loadServeConfigs } = await import('../src/mcp/serve-config.ts');
    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    const eng = new PGLiteEngine();
    await eng.connect({ engine: 'pglite', database_path: mountDb });
    try {
      await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const cfgs = await loadServeConfigs(eng);
        expect(cfgs.fileConfig).toBeNull();
        expect(cfgs.operationConfig?.engine).toBe('pglite');
      });
    } finally {
      await eng.disconnect();
    }
  });

  test('stdio serve under GBRAIN_HOME pointing at existing .gbrain does not create nested .gbrain/.gbrain', async () => {
    const base = mktmp('gbrain-serve-dotgbrain-');
    const dotGbrain = join(base, '.gbrain');
    mkdirSync(dotGbrain, { recursive: true });
    writeFileSync(join(dotGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(base, 'db') }));

    const proc = Bun.spawnSync(['bun', 'src/cli.ts', 'serve'], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: base, GBRAIN_HOME: dotGbrain, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
      stdin: new Uint8Array(0),
      timeout: 5000,
    });
    expect(existsSync(join(dotGbrain, '.gbrain'))).toBe(false);
    // Clean stdin EOF exits cleanly in status-only mode without creating nested .gbrain
    expect(proc.stderr.toString()).toContain('serve_status_mode_enter');
  });
});

describe('Pass 5 hardening (symmetric canonicalization + dangling symlink, self-upgrade refresh lock guard, doctor without --fast URL redaction, MCP tryLoadConfig boundary, status-only ticker recovery)', () => {
  test('checkMountPathBoundary and isWriteTargetContained handle symlinked uncreated paths and dangling symlinks symmetrically', async () => {
    const base = mktmp('gbrain-p5-canon-');
    const realParent = join(base, 'real-parent');
    const linkParent = join(base, 'link-parent');
    const outside = join(base, 'outside');
    mkdirSync(realParent, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(realParent, linkParent);

    const { checkMountPathBoundary } = await import('../src/core/mount-boundary-guard.ts');
    const { isWriteTargetContained } = await import('../src/core/path-confine.ts');

    const uncreatedHome = join(linkParent, 'new-home');
    const boundary = checkMountPathBoundary(uncreatedHome, {
      home: uncreatedHome,
      configDir: join(uncreatedHome, '.gbrain'),
    });
    expect(boundary.unsafe).toBe(true);

    // Symmetric canonicalization: write target under uncreated root beneath symlinked parent is contained
    const uncreatedRoot = join(linkParent, 'new-root');
    expect(isWriteTargetContained(join(uncreatedRoot, 'page.md'), uncreatedRoot)).toBe(true);

    // Dangling symlink pointing outside root is rejected by isWriteTargetContained
    const realRoot = join(base, 'real-root');
    mkdirSync(realRoot, { recursive: true });
    symlinkSync(join(outside, 'missing-target.md'), join(realRoot, 'escape.md'));
    expect(isWriteTargetContained(join(realRoot, 'escape.md'), realRoot)).toBe(false);
  });

  test('self-upgrade lock/cache/snooze helpers stay silent and create no nested .gbrain under invalid GBRAIN_HOME', async () => {
    const base = mktmp('gbrain-p5-selfup-');
    const dotGbrain = join(base, '.gbrain');
    mkdirSync(dotGbrain, { recursive: true });
    writeFileSync(join(dotGbrain, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(base, 'db') }));

    const {
      tryAcquireRefreshLock,
      writeSnooze,
      writeUpdateCache,
      clearSnooze,
      clearUpdateCache,
      readSnooze,
      readUpdateCache,
    } = await import('../src/core/self-upgrade.ts');

    await withEnv({ GBRAIN_HOME: dotGbrain, HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(tryAcquireRefreshLock(undefined, 'stable')).toBeNull();
      writeSnooze('9.9.9', Date.now(), 'stable');
      writeUpdateCache(null, { channel: 'stable' });
      clearSnooze('stable');
      clearUpdateCache();
      expect(readSnooze('stable')).toBeNull();
      expect(readUpdateCache('stable')).toBeNull();
      expect(existsSync(join(dotGbrain, '.gbrain'))).toBe(false);
    });

    await withEnv({ GBRAIN_HOME: '~/.gbrain', HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(tryAcquireRefreshLock(undefined, 'stable')).toBeNull();
      expect(() => writeSnooze('9.9.9', Date.now(), 'stable')).not.toThrow();
      expect(() => writeUpdateCache(null, { channel: 'stable' })).not.toThrow();
      expect(() => clearSnooze('stable')).not.toThrow();
      expect(() => clearUpdateCache()).not.toThrow();
    });
  });

  test('doctor --json (without --fast) never echoes credentials from URL database_path', async () => {
    const base = mktmp('gbrain-p5-doc-url-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const secret = ['p5', 'doc', 'url', 'secret', '9911'].join('_');
    const rawUrl = ['postgresql://alice-example:', secret, '@db.example.invalid:5432/prod'].join('');
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: rawUrl }));

    const docRes = await runCli(['doctor', '--json'], { home: hostHome });
    expect(`${docRes.stdout}${docRes.stderr}`).not.toContain(secret);
    const parsed = JSON.parse(docRes.stdout) as { checks?: Array<{ name?: string; status?: string; details?: { code?: string; reason?: string } }> };
    const dirCheck = parsed.checks?.find(c => c.name === 'pglite_data_dir');
    expect(dirCheck?.status).toBe('fail');
    expect(dirCheck?.details?.reason).toBe('path_is_url');
  });

  test('MCP episodeRefusal and skill-resources do not throw when host config.json is malformed', async () => {
    const base = mktmp('gbrain-p5-mcp-cfg-');
    const hostHome = join(base, 'home');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), '{ malformed host json');

    const fakeEngine = {
      kind: 'pglite',
      getConfig: async () => null,
    } as unknown as import('../src/core/engine.ts').BrainEngine;

    const { episodeRefusal } = await import('../src/mcp/episode-admission.ts');
    const { createSkillResources } = await import('../src/mcp/skill-resources.ts');

    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const refusal = await episodeRefusal(fakeEngine, { transport: 'stdio' });
      expect(refusal).toBeDefined();
      const resources = createSkillResources(fakeEngine, async () => ({ transport: 'stdio' }));
      const listed = await resources.list();
      expect(Array.isArray(listed)).toBe(true);
    });
  });

  test('status-only stdio serve defers resident tickers and installs them on recovery', async () => {
    const base = mktmp('gbrain-p5-status-recover-');
    const hostHome = join(base, 'home');
    const dbDir = join(base, 'brain.pglite');
    mkdirSync(hostHome, { recursive: true });

    const initRes = await runCli(['init', '--pglite', '--path', dbDir, '--no-embedding', '--non-interactive'], { home: hostHome });
    expect(initRes.exitCode).toBe(0);

    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    const { createDegradedEngine } = await import('../src/core/degraded-engine.ts');
    const { initialStatusState, markStatusModeEngine } = await import('../src/mcp/status-mode.ts');
    const { runServe } = await import('../src/commands/serve.ts');
    const { PassThrough } = await import('node:stream');

    const liveEngine = new PGLiteEngine();
    await liveEngine.connect({ engine: 'pglite', database_path: dbDir });
    let drainTicks = 0;
    let allowRecover = false;
    let recovered = false;

    const degraded = markStatusModeEngine(createDegradedEngine({
      initialError: new Error('transient lock'),
      reconnect: async () => {
        if (!allowRecover) throw new Error('still locked');
        recovered = true;
        return liveEngine;
      },
      minIntervalMs: 1,
      callerWaitMs: 5_000,
      kind: 'pglite',
    }), initialStatusState('lock_held'));

    const stdin = new PassThrough();
    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const servePromise = runServe(degraded, ['--no-startup-sweep'], {
        stdin,
        exit: () => {},
        factsDrain: {
          run: async () => {
            drainTicks++;
            return { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), owner: 'serve', outcome: 'idle', drained: 0, succeeded: 0, failed: 0, remaining: 0 } as unknown as import('../src/core/facts/drain.ts').FactsDrainRunResult;
          },
          tickMs: 25,
          maxGapMs: 25,
        },
        eofDrainMs: 20,
      });

      // Give serve time to complete startup while degraded: resident ticker must NOT fire yet
      await new Promise(r => setTimeout(r, 80));
      // gstack-timing-ok: asserts deferred resident ticker stays idle while degraded before recovery is triggered
      expect(drainTicks).toBe(0);

      // Trigger recovery through the degraded engine proxy
      allowRecover = true;
      await degraded.getConfig('version').catch(() => {});
      expect(recovered).toBe(true);

      // Once recovered, deferred resident ticker must start and tick
      for (let i = 0; i < 40 && drainTicks === 0; i++) {
        await new Promise(r => setTimeout(r, 25));
      }
      expect(drainTicks).toBeGreaterThan(0);

      stdin.end();
      await servePromise;
    });
    await liveEngine.disconnect().catch(() => {});
  });

  test('hook-policy falls through to served.json on malformed config.json; doctor --json reports config_unreadable fail; mounts add rejects --engine pglite --db-url; mounted search/call work on corrupt host config', async () => {
    const base = mktmp('gbrain-p1v3-fixes-');
    const hostHome = join(base, 'home');
    const mountRepo = join(base, 'team-repo');
    const mountDb = join(base, 'team-db');
    const mountInitHome = join(base, 'mount-init-home');
    mkdirSync(mountRepo, { recursive: true });
    mkdirSync(mountInitHome, { recursive: true });

    const initMount = await runCli(['init', '--pglite', '--path', mountDb, '--no-embedding', '--non-interactive'], { home: mountInitHome });
    expect(initMount.exitCode).toBe(0);

    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    const addMount = await runCli(['mounts', 'add', 'team', '--path', mountRepo, '--engine', 'pglite', '--db-path', mountDb], { home: hostHome });
    expect(addMount.exitCode).toBe(0);

    // Reject --engine pglite --db-url without echoing credentials
    const secret = ['mnt', 'pg', 'url', 'sec', '4411'].join('_');
    const badUrl = ['postgresql://alice-example:', secret, '@db.example.invalid:5432/prod'].join('');
    const badMount = await runCli(['mounts', 'add', 'badpg', '--path', mountRepo, '--engine', 'pglite', '--db-url', badUrl], { home: hostHome });
    expect(badMount.exitCode).not.toBe(0);
    expect(badMount.stdout + badMount.stderr).not.toContain(secret);
    expect(badMount.stdout + badMount.stderr).toMatch(/--db-path|--db-url/i);

    // Corrupt host config.json
    writeFileSync(join(hostHome, '.gbrain', 'config.json'), '{ malformed host json');

    // 1. Policy hook stays fail-open on config read (does not reject into policy_hook_timeout)
    const { decidePolicyHook } = await import('../src/commands/hook-policy.ts');
    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const pre = await decidePolicyHook({ home: hostHome }, 'pre', { harness: 'claude-code', tool: 'Bash', input: { command: 'ls' } });
      expect(pre.code).not.toBe('policy_hook_timeout');
    });

    // 2. Default doctor --json surfaces connection status=fail (config_unreadable) instead of warn "No database configured"
    const docRes = await runCli(['doctor', '--json'], { home: hostHome });
    const docParsed = JSON.parse(docRes.stdout) as { checks?: Array<{ name?: string; status?: string; message?: string; details?: { reason?: string } }> };
    const connCheck = docParsed.checks?.find(c => c.name === 'connection');
    expect(connCheck?.status).toBe('fail');
    expect(connCheck?.message).not.toMatch(/No database configured/i);
    expect(connCheck?.details?.reason).toBe('config_unreadable');

    // 3. Mounted brain search, call, status, and recall keep working when host config.json is corrupt
    const searchRes = await runCli(['--brain', 'team', 'search', 'nonexistent', '--json'], { home: hostHome });
    expect(searchRes.exitCode).toBe(0);
    const callRes = await runCli(['--brain', 'team', 'call', 'list_pages', '{}'], { home: hostHome });
    expect(callRes.exitCode).toBe(0);
    const statusRes = await runCli(['--brain', 'team', 'status', '--json'], { home: hostHome });
    expect(statusRes.exitCode).toBe(0);
    const recallRes = await runCli(['--brain', 'team', 'recall', 'nonexistent', '--json'], { home: hostHome });
    expect(recallRes.exitCode).toBe(0);

    // Whitespace-only or non-postgres --db-url is rejected before touching mounts.json
    const wsUrlRes = await runCli(['mounts', 'add', 'wsurl', '--path', mountRepo, '--engine', 'postgres', '--db-url', '   '], { home: hostHome });
    expect(wsUrlRes.exitCode).not.toBe(0);
    const badSchemeRes = await runCli(['mounts', 'add', 'badscheme', '--path', mountRepo, '--engine', 'postgres', '--db-url', 'http://secret@example.invalid/db'], { home: hostHome });
    expect(badSchemeRes.exitCode).not.toBe(0);
    expect(badSchemeRes.stdout + badSchemeRes.stderr).not.toContain('secret');

    // assertSafeMountPath boundary errors set 5th-arg reason='unsafe_mount_boundary'
    const { assertSafeMountPath } = await import('../src/commands/mount-path-guard.ts');
    let boundaryErr: { reason?: string; docs_url?: string } | undefined;
    try { assertSafeMountPath('/', 'root-test'); } catch (e) { boundaryErr = e as typeof boundaryErr; }
    expect(boundaryErr?.reason).toBe('unsafe_mount_boundary');
    expect(boundaryErr?.docs_url).toBeUndefined();

    // 4. doctor --json and doctor --fast --json emit full DoctorReport (schema_version 2) with connection fail reason='gbrain_home' on invalid GBRAIN_HOME
    for (const docArgs of [['doctor', '--json'], ['doctor', '--fast', '--json']]) {
      const badHomeDoc = await runCli(docArgs, { home: base, gbrainHome: 'relative/path' });
      const badHomeParsed = JSON.parse(badHomeDoc.stdout) as { schema_version?: number; checks?: Array<{ name?: string; status?: string; details?: { reason?: string } }> };
      expect(badHomeParsed.schema_version).toBe(2);
      const badHomeConn = badHomeParsed.checks?.find(c => c.name === 'connection');
      expect(badHomeConn?.status).toBe('fail');
      expect(badHomeConn?.details?.reason).toBe('gbrain_home');
    }

    const envUrlSecret = ['doc', 'env', 'url', 'sec', '7722'].join('_');
    const envUrl = ['postgresql://alice-example:', envUrlSecret, '@db.example.invalid:5432/prod'].join('');
    const envDoc = await runCli(['doctor', '--json'], { home: hostHome, env: { GBRAIN_DATABASE_URL: envUrl } });
    expect(envDoc.stdout + envDoc.stderr).not.toContain(envUrlSecret);
    const envConn = (JSON.parse(envDoc.stdout) as { checks?: Array<{ name?: string; status?: string; details?: { reason?: string } }> }).checks?.find(c => c.name === 'connection');
    expect(envConn?.status).toBe('fail');
    expect(envConn?.details?.reason).toBe('config_unreadable');

    // 5. loadMounts accepts legacy pglite mount with database_url so mounts remove works, while mountToEngineConfig/toEngineConfig/persistenceConfigForBrain/engine-status reject it; loadMounts rejects pglite mount missing BOTH database_path and database_url
    const badMountsHome = join(base, 'bad-mounts-home');
    mkdirSync(join(badMountsHome, '.gbrain'), { recursive: true });
    writeFileSync(join(badMountsHome, '.gbrain', 'mounts.json'), JSON.stringify({
      version: 1,
      mounts: [{ id: 'ephem', path: mountRepo, engine: 'pglite', database_url: badUrl }],
    }));
    const { loadMounts, mountToEngineConfig, DuplicateMountPathError } = await import('../src/core/brain-registry.ts');
    const { persistenceConfigForBrain } = await import('../src/core/persistence/local-client.ts');
    const { toEngineConfig } = await import('../src/core/config.ts');
    await withEnv({ GBRAIN_HOME: badMountsHome, HOME: badMountsHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const legacyMounts = loadMounts();
      expect(legacyMounts.length).toBe(1);
      let caughtOpen: { reason?: string; message?: string } | undefined;
      try { mountToEngineConfig(legacyMounts[0]!); } catch (e) { caughtOpen = e as typeof caughtOpen; }
      expect(caughtOpen?.reason).toBe('config_unreadable');
      let caughtPersist: { reason?: string } | undefined;
      try { persistenceConfigForBrain(null, 'ephem', legacyMounts); } catch (e) { caughtPersist = e as typeof caughtPersist; }
      expect(caughtPersist?.reason).toBe('config_unreadable');
      let caughtCfg: { reason?: string } | undefined;
      try { toEngineConfig({ engine: 'pglite', database_url: badUrl }); } catch (e) { caughtCfg = e as typeof caughtCfg; }
      expect(caughtCfg?.reason).toBe('config_unreadable');
      const probeRes = await runCli(['engine', 'status', '--brain', 'ephem', '--probe', '--json'], { home: badMountsHome, cwd: base });
      const probeJson = JSON.parse(probeRes.stdout) as { probe?: { ok?: boolean; refusal?: { reason?: string } } };
      expect(probeJson.probe?.ok).toBe(false);
      expect(probeJson.probe?.refusal?.reason).toBe('config_unreadable');
      expect(new DuplicateMountPathError('/tmp/a', 'm1', 'm2').reason).toBeUndefined();
    });
    writeFileSync(join(badMountsHome, '.gbrain', 'mounts.json'), JSON.stringify({
      version: 1,
      mounts: [{ id: 'ephem', path: mountRepo, engine: 'pglite' }],
    }));
    await withEnv({ GBRAIN_HOME: badMountsHome, HOME: badMountsHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      let caught: { reason?: string; docs_url?: string; message?: string } | undefined;
      try { loadMounts(); } catch (e) { caught = e as typeof caught; }
      expect(caught?.message).toMatch(/requires database_path/i);
      expect(caught?.reason).toBe('config_unreadable');
      expect(caught?.docs_url).toBeUndefined();
    });

    // Non-string database_path in mounts.json fails closed with reason='config_unreadable'
    writeFileSync(join(badMountsHome, '.gbrain', 'mounts.json'), JSON.stringify({
      version: 1,
      mounts: [{ id: 'badtype', path: mountRepo, engine: 'pglite', database_path: 12345 }],
    }));
    await withEnv({ GBRAIN_HOME: badMountsHome, HOME: badMountsHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      let caught: { reason?: string; docs_url?: string } | undefined;
      try { loadMounts(); } catch (e) { caught = e as typeof caught; }
      expect(caught?.reason).toBe('config_unreadable');
      expect(caught?.docs_url).toBeUndefined();
    });

    // doctor --json reports offline connection fail with reason='path_unexpanded_home' for unexpanded ~ database_path,
    // and offlineConnectionEntry surfaces path_not_empty directly as status='fail'
    const tildeHome = join(base, 'tilde-doc-home');
    mkdirSync(join(tildeHome, '.gbrain'), { recursive: true });
    writeFileSync(join(tildeHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '~/my-brain.pglite' }));
    const tildeDoc = await runCli(['doctor', '--json'], { home: tildeHome });
    const tildeConn = (JSON.parse(tildeDoc.stdout) as { checks?: Array<{ name?: string; status?: string; details?: { reason?: string } }> }).checks?.find(c => c.name === 'connection');
    expect(tildeConn?.status).toBe('fail');
    expect(tildeConn?.details?.reason).toBe('path_unexpanded_home');

    const nonEmptyDir = join(base, 'nonempty-dir');
    mkdirSync(nonEmptyDir, { recursive: true });
    writeFileSync(join(nonEmptyDir, 'notes.md'), '# keep me');
    const { assertSafePgliteDir } = await import('../src/core/pglite-path-guard.ts');
    const { offlineConnectionEntry } = await import('../src/commands/doctor/checks/db-connection.ts');
    let pathNotEmptyErr: unknown;
    try { assertSafePgliteDir(nonEmptyDir); } catch (e) { pathNotEmptyErr = e; }
    const offlineChecks = await offlineConnectionEntry.run({
      args: ['--json'],
      engine: null,
      fastMode: false,
      dbSource: null,
      connectError: pathNotEmptyErr,
      progress: { start() {}, finish() {}, update() {} },
    } as unknown as Parameters<typeof offlineConnectionEntry.run>[0]);
    const neConn = Array.isArray(offlineChecks) ? offlineChecks.find(c => c.name === 'connection') : undefined;
    expect(neConn?.status).toBe('fail');
    expect(neConn?.details?.reason).toBe('path_not_empty');

    const badPgPath = await runCli(['mounts', 'add', 'badpgpath', '--path', mountRepo, '--engine', 'postgres', '--db-url', badUrl, '--db-path', join(base, 'unused')], { home: badMountsHome });
    expect(badPgPath.exitCode).not.toBe(0);
    expect(badPgPath.stdout + badPgPath.stderr).toMatch(/does not accept --db-path/i);

    // 6. readServedFile degrades gracefully on invalid GBRAIN_HOME; runPolicyHook policy-fetch fails non-zero on corrupt config.json; decidePolicyHook consults served.json via='file'
    const { readServedFile } = await import('../src/core/policy/served.ts');
    const { runPolicyHook } = await import('../src/commands/hook-policy.ts');
    await withEnv({ GBRAIN_HOME: 'relative/path', HOME: base, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(readServedFile().state).toBe('malformed');
    });
    await withEnv({ GBRAIN_HOME: hostHome, HOME: hostHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      expect(await runPolicyHook('policy-fetch', [])).toBe(1);
      const gbrainDir = join(hostHome, '.gbrain');
      const enforced = await decidePolicyHook({ home: gbrainDir }, 'pre', { harness: 'claude-code', tool: 'mcp__acme__send_email', input: { to: 'alice@example.com' } });
      expect(enforced.via).toBe('file');
      expect(enforced.decision).not.toBe('none');
      expect(enforced.code).toBe('policy_served_missing');
    });
  });

  test('Pass 1 (409) hardening: mounts.json non-echo, mounts list + engine status URL redaction, doctor --fast corrupt config, mounts under invalid GBRAIN_HOME', async () => {
    const root = mktmp('p1-409-fixes-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(teamDir, { recursive: true });

    // 1. loadMounts() never echoes unquoted secret tokens from malformed mounts.json
    const secretToken = 'synthetic_unquoted_mount_secret_98765';
    const badMountsPath = join(root, 'bad-mounts.json');
    writeFileSync(badMountsPath, '{"version":1,"mounts":[{"database_url":' + secretToken + '}]}', 'utf-8');
    let caught = '';
    try {
      loadMounts(badMountsPath);
    } catch (e) {
      caught = e instanceof Error ? `${e.message} ${(e as { cause_description?: string }).cause_description ?? ''}` : String(e);
    }
    expect(caught).toContain('Malformed mounts.json');
    expect(caught).not.toContain(secretToken);

    // 2. gbrain mounts list (human + --json) redacts credential-bearing URL in database_path
    const urlSecret = 'S3CR3T_MOUNT_DB_PATH_409';
    const urlInPath = `postgresql://alice:${urlSecret}@db.example.com:5432/prod?apikey=QUERY_SECRET_409`;
    writeFileSync(
      join(home, '.gbrain', 'mounts.json'),
      JSON.stringify({
        version: 1,
        mounts: [{ id: 'team-bad-url', path: teamDir, engine: 'pglite', database_path: urlInPath }],
      }),
      'utf-8',
    );
    const mountsListHuman = await runCli(['mounts', 'list'], { home, cwd: home });
    expect(mountsListHuman.exitCode).toBe(0);
    expect(mountsListHuman.stdout + mountsListHuman.stderr).not.toContain(urlSecret);
    expect(mountsListHuman.stdout + mountsListHuman.stderr).not.toContain('QUERY_SECRET_409');

    const mountsListJson = await runCli(['mounts', 'list', '--json'], { home, cwd: home });
    expect(mountsListJson.exitCode).toBe(0);
    expect(mountsListJson.stdout + mountsListJson.stderr).not.toContain(urlSecret);
    expect(mountsListJson.stdout + mountsListJson.stderr).not.toContain('QUERY_SECRET_409');

    // 3. gbrain engine status (host + mount, human + --json) redacts credential-bearing URL in database_path
    const hostUrlSecret = 'S3CR3T_HOST_ENGINE_STATUS_409';
    const hostUrlInPath = `postgresql://alice:${hostUrlSecret}@db.example.com:5432/prod?token=HOST_QUERY_409`;
    writeFileSync(
      join(home, '.gbrain', 'config.json'),
      JSON.stringify({ engine: 'pglite', database_path: hostUrlInPath }),
      'utf-8',
    );
    const engHostHuman = await runCli(['engine', 'status'], { home, cwd: home });
    expect(engHostHuman.exitCode).toBe(0);
    expect(engHostHuman.stdout).toContain('postgresql://db.example.com:5432/prod');
    expect(engHostHuman.stdout + engHostHuman.stderr).not.toContain(hostUrlSecret);
    expect(engHostHuman.stdout + engHostHuman.stderr).not.toContain('HOST_QUERY_409');

    const engHostJson = await runCli(['engine', 'status', '--json'], { home, cwd: home });
    expect(engHostJson.exitCode).toBe(0);
    const hostEngReport = JSON.parse(engHostJson.stdout) as { database_path: string | null; pglite_lock?: unknown };
    expect(hostEngReport.database_path).toBe('postgresql://db.example.com:5432/prod');
    expect(hostEngReport.pglite_lock).toBeUndefined();
    expect(engHostJson.stdout + engHostJson.stderr).not.toContain(hostUrlSecret);
    expect(engHostJson.stdout + engHostJson.stderr).not.toContain('HOST_QUERY_409');

    const engMountJson = await runCli(['engine', 'status', '--brain', 'team-bad-url', '--json'], { home, cwd: home });
    expect(engMountJson.exitCode).toBe(0);
    expect((JSON.parse(engMountJson.stdout) as { database_path: string | null }).database_path).toBe('postgresql://db.example.com:5432/prod');
    expect(engMountJson.stdout + engMountJson.stderr).not.toContain(urlSecret);
    expect(engMountJson.stdout + engMountJson.stderr).not.toContain('QUERY_SECRET_409');

    // 4. gbrain doctor --fast --json reports config_unreadable fail (not warn/no-brain) on corrupt config.json
    writeFileSync(join(home, '.gbrain', 'config.json'), '{ corrupt json', 'utf-8');
    const docFast = await runCli(['doctor', '--fast', '--json'], { home, cwd: home });
    const docFastParsed = JSON.parse(docFast.stdout) as { checks: Array<{ name: string; status: string; details?: { reason?: string } }> };
    const fastConn = docFastParsed.checks.find((c) => c.name === 'connection');
    expect(fastConn?.status).toBe('fail');
    expect(fastConn?.details?.reason).toBe('config_unreadable');

    // 5. gbrain mounts list under GBRAIN_HOME pointing at existing .gbrain fails closed with gbrain_home
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') }), 'utf-8');
    const badHomeMounts = await runCli(['mounts', 'list'], {
      home,
      cwd: home,
      env: { GBRAIN_HOME: join(home, '.gbrain') },
    });
    expect(badHomeMounts.exitCode).not.toBe(0);
    expect(badHomeMounts.stdout + badHomeMounts.stderr).not.toContain('No mounts registered');
    expect(badHomeMounts.stdout + badHomeMounts.stderr).toMatch(/GBRAIN_HOME/i);
  });

  test('Pass 2 (409) hardening: redactDisplayDatabasePath edge cases, loadRegistry split-brain guard, fail-closed engine status --brain, and --probe short-circuit on invalid database_path', async () => {
    const synthUrl = (prefix: string, user: string, pw: string, rest: string) => [prefix, user, ':', pw, '@', rest].join('');
    // 1. redactDisplayDatabasePath handles spaced passwords, libpq password=, prefixed URLs, and RFC 3986 + schemes with / in password
    expect(redactDisplayDatabasePath(synthUrl('postgresql://', 'user', 'my secret', 'db.example.com:5432/prod?token=s3cr3t'))).toBe('postgresql://db.example.com:5432/prod');
    expect(redactDisplayDatabasePath(synthUrl('postgresql+://', 'user', 'p/w', 'db.example.com/prod?k=v'))).toBe('postgresql+://db.example.com/prod');
    const libpqRedacted = redactDisplayDatabasePath('host=db.example.com user=admin ' + 'password=' + 'LIBPQ_SECRET dbname=prod');
    expect(libpqRedacted).not.toContain('LIBPQ_SECRET');
    const tildePrefixed = redactDisplayDatabasePath(synthUrl('~/postgresql://', 'user', 'TILDE_SECRET', 'db.example.com:5432/prod?apikey=QSEC'));
    expect(tildePrefixed).not.toContain('TILDE_SECRET');
    expect(tildePrefixed).not.toContain('QSEC');
    expect(redactDisplayDatabasePath('/tmp/my-brain/brain.pglite')).toBe('/tmp/my-brain/brain.pglite');

    // 2. loadRegistry() with omitted mountsPath propagates gbrain_home under split-brain GBRAIN_HOME
    const root = mktmp('p2-409-fixes-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(teamDir, { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') }), 'utf-8');
    const prevGbrainHome = process.env.GBRAIN_HOME;
    const prevMountsPath = process.env.GBRAIN_MOUNTS_PATH;
    try {
      delete process.env.GBRAIN_MOUNTS_PATH;
      process.env.GBRAIN_HOME = join(home, '.gbrain');
      let regReason = '';
      try {
        loadRegistry();
      } catch (e) {
        regReason = (e as { reason?: string }).reason ?? '';
      }
      expect(regReason).toBe('gbrain_home');
    } finally {
      if (prevGbrainHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = prevGbrainHome;
      if (prevMountsPath === undefined) delete process.env.GBRAIN_MOUNTS_PATH; else process.env.GBRAIN_MOUNTS_PATH = prevMountsPath;
    }

    // 3. engine status --brain <id> fails closed under invalid GBRAIN_HOME (not 'not a registered mount')
    const engBadHome = await runCli(['engine', 'status', '--brain', 'team-brain', '--json'], {
      home,
      cwd: home,
      env: { GBRAIN_HOME: join(home, '.gbrain') },
    });
    expect(engBadHome.exitCode).not.toBe(0);
    expect(engBadHome.stdout + engBadHome.stderr).not.toContain('not a registered mount');
    expect(engBadHome.stdout + engBadHome.stderr).toMatch(/GBRAIN_HOME/i);

    // 4. engine status --probe --json short-circuits on empty or URL database_path (never boots in-memory WASM)
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '' }), 'utf-8');
    const probeEmpty = await runCli(['engine', 'status', '--probe', '--json'], { home, cwd: home });
    expect(probeEmpty.exitCode).toBe(1);
    const emptyReport = JSON.parse(probeEmpty.stdout) as { probe?: { ok?: boolean; note?: string; refusal?: { reason?: string } } };
    expect(emptyReport.probe?.ok).toBe(false);
    expect(emptyReport.probe?.refusal?.reason).toBe('path_empty');

    const probeSecret = 'S3CR3T_PROBE';
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: synthUrl('postgresql://', 'alice', probeSecret, 'db.example.com:5432/prod') }), 'utf-8');
    const probeUrl = await runCli(['engine', 'status', '--probe', '--json'], { home, cwd: home });
    expect(probeUrl.exitCode).toBe(1);
    expect(probeUrl.stdout + probeUrl.stderr).not.toContain('S3CR3T_PROBE');
    const urlReport = JSON.parse(probeUrl.stdout) as { probe?: { ok?: boolean; refusal?: { reason?: string } } };
    expect(urlReport.probe?.ok).toBe(false);
    expect(urlReport.probe?.refusal?.reason).toBe('path_is_url');
  });

  test('Pass 3 (409) hardening: #/?/space passwords, tilde-URL non-echo, database_path null non-crash, empty database_path probeStatus/CLI refusal, mounted --probe, inspectMountsFileBoundary', async () => {
    const synthUrl = (prefix: string, user: string, pw: string, rest: string) => [prefix, user, ':', pw, '@', rest].join('');
    // 1. redactDisplayDatabasePath fails closed on #, ?, @, spaces, no-@ user:pass, and direct-URL libpq password=
    expect(redactDisplayDatabasePath(synthUrl('postgresql://', 'alice', 's3cr3t#123', 'db.example.com/prod?k=v'))).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath(synthUrl('postgresql://', 'alice', 'p@ss#1?2', 'db.example.com/prod'))).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath(synthUrl('~/postgresql://', 'alice', 'my secret#1', 'db.example.com/prod?token=abc def'))).toBe('~/postgresql://<redacted>');
    expect(redactDisplayDatabasePath(['postgresql://', 'alice', ':', 'unterminated_secret'].join(''))).not.toContain('unterminated_secret');
    expect(redactDisplayDatabasePath('postgresql://db.example.com/prod ' + 'password=' + 'LIBPQ_DIRECT_SECRET')).not.toContain('LIBPQ_DIRECT_SECRET');

    // 2. inspectPgliteDatabasePath & engine status --probe never echo tilde-prefixed URL credentials
    const tildeUrl = synthUrl('~/postgresql://', 'alice', 'TILDE_SECRET_P3', 'db.example.com:5432/prod?apikey=QSEC_P3');
    const tildeIssue = inspectPgliteDatabasePath(tildeUrl);
    expect(tildeIssue?.reason).toBe('path_unexpanded_home');
    expect(`${tildeIssue?.message ?? ''} ${tildeIssue?.suggestion ?? ''}`).not.toContain('TILDE_SECRET_P3');
    expect(`${tildeIssue?.message ?? ''} ${tildeIssue?.suggestion ?? ''}`).not.toContain('QSEC_P3');

    const root = mktmp('p3-409-fixes-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(teamDir, { recursive: true });

    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: tildeUrl }), 'utf-8');
    const tildeProbe = await runCli(['engine', 'status', '--probe', '--json'], { home, cwd: home });
    expect(tildeProbe.exitCode).toBe(1);
    expect(tildeProbe.stdout + tildeProbe.stderr).not.toContain('TILDE_SECRET_P3');
    expect(tildeProbe.stdout + tildeProbe.stderr).not.toContain('QSEC_P3');

    // 3. database_path: null does not crash gbrain engine status
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: null }), 'utf-8');
    const nullPathStatus = await runCli(['engine', 'status', '--json'], { home, cwd: home });
    expect(nullPathStatus.exitCode).toBe(0);
    expect((JSON.parse(nullPathStatus.stdout) as { database_path: string | null }).database_path).toBeNull();

    // 4. database_path: '' refuses in probeStatus and CLI connect (never boots in-memory WASM)
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '' }), 'utf-8');
    const emptyStats = await runCli(['stats', '--json'], { home, cwd: home });
    expect(emptyStats.exitCode).not.toBe(0);
    expect(emptyStats.stdout + emptyStats.stderr).toMatch(/path_empty|database_path/i);

    await withEnv(
      {
        HOME: home,
        GBRAIN_HOME: home,
        DATABASE_URL: undefined,
        GBRAIN_DATABASE_URL: undefined,
        GBRAIN_MOUNTS_PATH: undefined,
      },
      () => {
        expect(probeStatus()?.reason).toBe('config_unreadable');

        // 5. inspectMountsFileBoundary() with no args fails closed into parseError under invalid GBRAIN_HOME
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') }), 'utf-8');
        process.env.GBRAIN_HOME = join(home, '.gbrain');
        const boundary = inspectMountsFileBoundary();
        expect(boundary.parseError ?? '').toMatch(/GBRAIN_HOME/i);
      },
    );

    // 6. Mounted --probe short-circuits on invalid URL database_path without credential echo
    writeFileSync(
      join(home, '.gbrain', 'mounts.json'),
      JSON.stringify({ version: 1, mounts: [{ id: 'team-bad-probe', path: teamDir, engine: 'pglite', database_path: synthUrl('postgresql://', 'alice', 'S3CR3T_MNT_PROBE', 'db.example.com:5432/prod') }] }),
      'utf-8',
    );
    const mntProbe = await runCli(['engine', 'status', '--brain', 'team-bad-probe', '--probe', '--json'], { home, cwd: home });
    expect(mntProbe.exitCode).toBe(1);
    expect(mntProbe.stdout + mntProbe.stderr).not.toContain('S3CR3T_MNT_PROBE');
    const mntReport = JSON.parse(mntProbe.stdout) as { brain_id?: string; database_path?: string | null; probe?: { ok?: boolean; refusal?: { reason?: string } } };
    expect(mntReport.brain_id).toBe('team-bad-probe');
    expect(mntReport.database_path).toBe('postgresql://db.example.com:5432/prod');
    expect(mntReport.probe?.ok).toBe(false);
    expect(mntReport.probe?.refusal?.reason).toBe('path_is_url');
  });

  test('Pass 1+2 (p0) hardening: fail-closed URL redaction, IPv6 non-port colons, mounted CLI/append/gateway/routing, dream fail-closed, and host persistence fail-closed', async () => {
    const qUrl = (prefix: string, hostPath: string, query: string) => [prefix, hostPath, '?', query].join('');
    const atJoin = (a: string, b: string) => [a, '@', b].join('');
    const synthUrl = (prefix: string, user: string, pw: string, rest: string) => [prefix, user, ':', pw, '@', rest].join('');

    // 1. Fail-closed redaction whenever '?' or '#' precedes '@' (never leaks userinfo, query, or fragment tokens)
    const queryAtUrl = qUrl('postgresql://', 'host/db', 'email=' + atJoin('a', 'b.example') + '&api_key=SUPERSECRET99');
    expect(redactDisplayDatabasePath(queryAtUrl)).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath(queryAtUrl)).not.toContain('SUPERSECRET99');
    const tildeQueryAt = '~/' + queryAtUrl;
    const tildeQueryIssue = inspectPgliteDatabasePath(tildeQueryAt);
    expect(`${tildeQueryIssue?.message ?? ''} ${tildeQueryIssue?.suggestion ?? ''}`).not.toContain('SUPERSECRET99');
    const ambigUrl = qUrl(['postgresql://', 'alice', ':', 'p#1', '@', 'db.example.com/prod'].join(''), '', 'email=' + atJoin('a', 'b.example') + '&api_key=SECRET');
    expect(redactDisplayDatabasePath(ambigUrl)).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath('postgresql://host#frag' + '@' + 'secret_token_not_host')).toBe('postgresql://<redacted>');
    // Pass 2 adversarial cases: credentialed fragment @, numeric pw before ?, token-only before #, path with =/space + #...@, pw? + #...@, IPv6 non-port
    const credFragAt = synthUrl('postgresql://', 'alice', 'pass', 'host/db#bearer') + '@' + 'tok_1234567890abcdef';
    expect(redactDisplayDatabasePath(credFragAt)).toBe('postgresql://<redacted>');
    const numPwQ = ['postgresql://', 'postgres', ':', '123456?abc', '@', 'db.example.com:5432/prod'].join('');
    expect(redactDisplayDatabasePath(numPwQ)).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath(numPwQ)).not.toContain('123456');
    const tokOnlyHash = ['https://', 'tok_SECRETTOKEN#1', '@', 'example.com/org/repo'].join('');
    expect(redactDisplayDatabasePath(tokOnlyHash)).toBe('https://<redacted>');
    expect(redactDisplayDatabasePath(tokOnlyHash)).not.toContain('SECRETTOKEN');
    const eqPathFrag = 'postgresql://host/a=b#bearer' + '@' + 'tok_1234567890abcdef';
    expect(redactDisplayDatabasePath(eqPathFrag)).toBe('postgresql://<redacted>');
    const spPathFrag = 'postgresql://host/my db#bearer' + '@' + 'tok_1234567890abcdef';
    expect(redactDisplayDatabasePath(spPathFrag)).toBe('postgresql://<redacted>');
    const pwQAndFrag = ['postgresql://', 'alice', ':', 'p?ss', '@', 'host/db#bearer', '@', 'tok_1234567890abcdef'].join('');
    expect(redactDisplayDatabasePath(pwQAndFrag)).toBe('postgresql://<redacted>');
    // IPv6 bracketed authority: valid numeric port preserved, non-port suffix or unclosed bracket redacted
    expect(redactDisplayDatabasePath('postgresql://[::1]:5432/db')).toBe('postgresql://[::1]:5432/db');
    expect(redactDisplayDatabasePath('postgresql://[::1]:SECRET_PASS/db')).toBe('postgresql://<redacted>');
    expect(redactDisplayDatabasePath('postgresql://[user:SECRET_PASS/db')).toBe('postgresql://<redacted>');

    // 2. Healthy PGLite mount commands (waiting, loops, projections, whoknows, append, doctor) + gateway + cliRoutingProvider succeed when host config.json is malformed
    const root = mktmp('p1-p0-mounted-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    const teamDb = join(root, 'team-db');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(teamDir, { recursive: true });

    const initTeam = await runCli(['init', '--pglite', '--path', teamDb, '--no-embedding'], { home, cwd: home });
    expect(initTeam.exitCode).toBe(0);
    const addMount = await runCli(['mounts', 'add', 'team', '--path', teamDir, '--engine', 'pglite', '--db-path', teamDb], { home, cwd: home });
    expect(addMount.exitCode).toBe(0);

    // Corrupt host config.json AFTER mount is registered
    writeFileSync(join(home, '.gbrain', 'config.json'), '{ malformed host config', 'utf-8');

    const waitingRes = await runCli(['--brain', 'team', 'waiting', '--json'], { home, cwd: home });
    expect(waitingRes.exitCode).toBe(0);
    const loopsRes = await runCli(['--brain', 'team', 'loops', 'list', '--json'], { home, cwd: home });
    expect(loopsRes.exitCode).toBe(0);
    const projRes = await runCli(['--brain', 'team', 'projections', 'drain', '--json'], { home, cwd: home });
    expect(projRes.exitCode).toBe(0);
    const whoknowsRes = await runCli(['--brain', 'team', 'whoknows', 'test', '--json'], { home, cwd: home });
    expect(whoknowsRes.exitCode).toBe(0);
    const bodyFile = join(root, 'probe-p2.md');
    writeFileSync(bodyFile, '# Probe\n\nhello mount\n', 'utf-8');
    const putFileRes = await runCli(['--brain', 'team', 'put', 'notes/probe-p2', '--file', bodyFile, '--json'], { home, cwd: home });
    expect(putFileRes.exitCode).toBe(0);
    const appendRes = await runCli(['--brain', 'team', 'append', 'notes/probe-p2', '--file', bodyFile, '--json'], { home, cwd: home });
    expect(appendRes.exitCode).toBe(0);
    const docMount = await runCli(['--brain', 'team', 'doctor', '--json'], { home, cwd: home });
    const docParsed = JSON.parse(docMount.stdout) as { checks: Array<{ name: string; status: string; details?: { reason?: string } }> };
    const connCheck = docParsed.checks.find((c) => c.name === 'connection');
    expect(connCheck?.status).toBe('ok');
    expect(connCheck?.details?.reason).not.toBe('config_unreadable');
    const cfgShowMount = await runCli(['--brain', 'team', 'config', 'show'], { home, cwd: home });
    expect(cfgShowMount.exitCode).toBe(0);
    expect(cfgShowMount.stdout).toContain('engine: pglite');
    const cfgGetMount = await runCli(['--brain', 'team', 'config', 'get', 'embedding_disabled'], { home, cwd: home });
    expect(cfgGetMount.stdout + cfgGetMount.stderr).not.toMatch(/Malformed gbrain config\.json/i);

    // Direct gateway + cliRoutingProvider under corrupt host config.json
    await withEnv(
      {
        HOME: home,
        GBRAIN_HOME: home,
        DATABASE_URL: undefined,
        GBRAIN_DATABASE_URL: undefined,
        GBRAIN_MOUNTS_PATH: undefined,
      },
      () => {
        expect(() => configureGatewayIfUninitialized()).not.toThrow();
        const prevOpts = getCliOptions();
        setCliOptions({ ...prevOpts, brain: 'team' });
        try {
          const routing = cliRoutingProvider(() => 'doctor', ['--brain', 'team', 'doctor', '--json'])();
          expect(routing?.brain).toBe('team');
        } finally {
          setCliOptions(prevOpts);
        }
      },
    );

    // 3. dream fails closed (exit != 0) on corrupt host config.json AND on unreachable mounted DB
    const dreamHostCorrupt = await runCli(['dream', '--json'], { home, cwd: home });
    expect(dreamHostCorrupt.exitCode).not.toBe(0);
    // Register a mount with an invalid/unreachable DB path
    const brokenDir = join(root, 'broken-team');
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(
      join(home, '.gbrain', 'mounts.json'),
      JSON.stringify({
        version: 1,
        mounts: [
          { id: 'team', path: teamDir, engine: 'pglite', database_path: teamDb },
          { id: 'broken-mount', path: brokenDir, engine: 'pglite', database_path: '' },
        ],
      }),
      'utf-8',
    );
    const dreamMountUnreachable = await runCli(['--brain', 'broken-mount', 'dream', '--json'], { home, cwd: home });
    expect(dreamMountUnreachable.exitCode).not.toBe(0);

    // 4. --brain host persistence administration fails closed on corrupt host config.json (does not mask as unconfigured)
    const projHostCorrupt = await runCli(['--brain', 'host', 'projections', 'drain', '--json'], { home, cwd: home });
    expect(projHostCorrupt.exitCode).not.toBe(0);
    expect(projHostCorrupt.stdout + projHostCorrupt.stderr).toMatch(/config|JSON|malformed/i);

    // 5. mounts add/list redactUrl never leaks #/? passwords or sslpassword= query params; db-repair redacts mount database_path
    const cleanRoot = mktmp('clean-p1-rt-');
    const cleanHome = join(cleanRoot, 'home');
    const pgMountDir = join(cleanRoot, 'pgmount');
    mkdirSync(join(cleanHome, '.gbrain'), { recursive: true });
    mkdirSync(pgMountDir, { recursive: true });
    const hashPwUrl = synthUrl('postgresql://', 'dave', 'DAVE#SECRET_666', 'db.example.com:5432/pgdb');
    const addPgHash = await runCli(['mounts', 'add', 'pghash', '--path', pgMountDir, '--engine', 'postgres', '--db-url', hashPwUrl], { home: cleanHome, cwd: cleanHome });
    expect(addPgHash.exitCode).toBe(0);
    expect(addPgHash.stdout + addPgHash.stderr).not.toContain('DAVE#SECRET_666');
    const listPgHash = await runCli(['mounts', 'list', '--json'], { home: cleanHome, cwd: cleanHome });
    expect(listPgHash.exitCode).toBe(0);
    expect(listPgHash.stdout).not.toContain('DAVE#SECRET_666');

    const sslQueryDir = join(cleanRoot, 'pgssl');
    mkdirSync(sslQueryDir, { recursive: true });
    const sslQueryUrl = [synthUrl('postgresql://', 'dave', 'PW_999', 'db.example.com:5432/pgdb'), '?sslpassword=QUERY_SECRET_777&sslmode=require'].join('');
    const addSslQ = await runCli(['mounts', 'add', 'pgssl', '--path', sslQueryDir, '--engine', 'postgres', '--db-url', sslQueryUrl], { home: cleanHome, cwd: cleanHome });
    expect(addSslQ.exitCode).toBe(0);
    expect(addSslQ.stdout + addSslQ.stderr).not.toContain('QUERY_SECRET_777');
    expect(addSslQ.stdout + addSslQ.stderr).not.toContain('PW_999');

    const urlDbPathDir = join(cleanRoot, 'url-pglite');
    mkdirSync(urlDbPathDir, { recursive: true });
    writeFileSync(
      join(cleanHome, '.gbrain', 'mounts.json'),
      JSON.stringify({
        version: 1,
        mounts: [
          { id: 'team-url-db', path: urlDbPathDir, engine: 'pglite', database_path: synthUrl('postgresql://', 'alice', 'TOP_SECRET_999', 'db.example.com:5432/teamdb') },
        ],
      }),
      'utf-8',
    );
    const dbRepairRes = await runCli(['db-repair', '--brain', 'team-url-db', '--json'], { home: cleanHome, cwd: cleanHome });
    expect(dbRepairRes.exitCode).not.toBe(0);
    expect(dbRepairRes.stdout + dbRepairRes.stderr).not.toContain('TOP_SECRET_999');

    // 6. GBRAIN_HOME pointing at existing .gbrain creates zero nested .gbrain/.gbrain/audit or agent-contract directories on doctor --fast
    const splitRoot = mktmp('clean-p1-split-');
    const splitDot = join(splitRoot, '.gbrain');
    mkdirSync(splitDot, { recursive: true });
    writeFileSync(join(splitDot, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(splitDot, 'brain.pglite') }), 'utf-8');
    const splitDoc = await runCli(['doctor', '--fast', '--json'], { home: splitRoot, gbrainHome: splitDot, cwd: splitRoot });
    expect(splitDoc.exitCode).not.toBe(0);
    expect(existsSync(join(splitDot, '.gbrain'))).toBe(false);

    // 7. Malformed mounts.json with missing host brain dir reports malformed mounts.json (not host brain_missing) in doctor and fails closed in dream
    const mOnlyRoot = mktmp('clean-p1-monly-');
    const mOnlyHome = join(mOnlyRoot, 'home');
    mkdirSync(join(mOnlyHome, '.gbrain'), { recursive: true });
    writeFileSync(join(mOnlyHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(mOnlyRoot, 'missing-host-db') }), 'utf-8');
    writeFileSync(join(mOnlyHome, '.gbrain', 'mounts.json'), '{ malformed mounts', 'utf-8');
    const mOnlyDoc = await runCli(['doctor', '--json'], { home: mOnlyHome, cwd: mOnlyHome });
    const mOnlyParsed = JSON.parse(mOnlyDoc.stdout) as { code?: string; checks?: Array<{ name: string; status: string; message?: string }> };
    expect(mOnlyParsed.code).not.toBe('brain_missing');
    const mOnlyConn = mOnlyParsed.checks?.find((c) => c.name === 'connection');
    expect(mOnlyConn?.status).toBe('fail');
    expect(mOnlyConn?.message ?? '').toMatch(/mounts\.json|malformed|JSON/i);
    rmSync(join(mOnlyHome, '.gbrain', 'config.json'));
    const mOnlyDream = await runCli(['dream', '--json'], { home: mOnlyHome, cwd: mOnlyHome });
    expect(mOnlyDream.exitCode).not.toBe(0);

    // 8. Pass 2 regressions: mounts redactUrl slash/backslash/libpq passwords, db-repair mount.database_url redaction,
    //    readHeartbeatTail + workspace-push read-only safety under split-brain/relative GBRAIN_HOME
    const slashDir = join(cleanRoot, 'pgslash');
    mkdirSync(slashDir, { recursive: true });
    const slashUrl = synthUrl('postgresql://', 'dave', '1234/SECRET_SLASH', 'db.example.com:5432/pgdb');
    const addSlash = await runCli(['mounts', 'add', 'pgslash', '--path', slashDir, '--engine', 'postgres', '--db-url', slashUrl], { home: cleanHome, cwd: cleanHome });
    expect(addSlash.exitCode).toBe(0);
    expect(addSlash.stdout + addSlash.stderr).not.toContain('SECRET_SLASH');
    const listSlash = await runCli(['mounts', 'list', '--json'], { home: cleanHome, cwd: cleanHome });
    expect(listSlash.stdout).not.toContain('SECRET_SLASH');

    const bslashDir = join(cleanRoot, 'pgbslash');
    mkdirSync(bslashDir, { recursive: true });
    const bslashUrl = synthUrl('postgresql://', 'dave', '5432\\SECRET_BSLASH', 'db.example.com:5432/pgdb');
    const addBslash = await runCli(['mounts', 'add', 'pgbslash', '--path', bslashDir, '--engine', 'postgres', '--db-url', bslashUrl], { home: cleanHome, cwd: cleanHome });
    expect(addBslash.exitCode).toBe(0);
    expect(addBslash.stdout + addBslash.stderr).not.toContain('SECRET_BSLASH');

    const pgUrlMountDir = join(cleanRoot, 'pg-url-repair');
    mkdirSync(pgUrlMountDir, { recursive: true });
    const pgUrlWithSecrets = [synthUrl('postgresql://', 'dave', '1234/SECRET_PW_DBR', 'db.example.com:5432/pgdb'), '?token=TOP_SECRET_TOK#FRAG_SECRET'].join('');
    writeFileSync(
      join(cleanHome, '.gbrain', 'mounts.json'),
      JSON.stringify({ version: 1, mounts: [{ id: 'pg-url-dbr', path: pgUrlMountDir, engine: 'postgres', database_url: pgUrlWithSecrets }] }),
      'utf-8',
    );
    const dbRepairPg = await runCli(['db-repair', '--brain', 'pg-url-dbr', '--json'], { home: cleanHome, cwd: cleanHome });
    expect(dbRepairPg.exitCode).not.toBe(0);
    expect(dbRepairPg.stdout + dbRepairPg.stderr).not.toContain('SECRET_PW_DBR');
    expect(dbRepairPg.stdout + dbRepairPg.stderr).not.toContain('TOP_SECRET_TOK');
    expect(dbRepairPg.stdout + dbRepairPg.stderr).not.toContain('FRAG_SECRET');

    await withEnv({ HOME: splitRoot, GBRAIN_HOME: splitDot, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      expect(await readHeartbeatTail(10)).toEqual([]);
      expect(existsSync(join(splitDot, '.gbrain'))).toBe(false);
      expect(readPushStatusForRoot(splitRoot)).toBeNull();
      expect(existsSync(join(splitDot, '.gbrain'))).toBe(false);
    });
    await withEnv({ HOME: splitRoot, GBRAIN_HOME: '~/.gbrain', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(readPushStatuses()).toEqual([]);
      expect(pushStatusFilesExist()).toBe(false);
    });

    // 9. p0-v2 Pass 1 regressions: falsy non-string database_path (null/false/0) fails closed instead of booting in-memory,
    //    and mounted config show / config get succeed when host config.json is corrupt
    const falsyHome = join(cleanRoot, 'falsy-home');
    mkdirSync(join(falsyHome, '.gbrain'), { recursive: true });
    for (const badVal of [null, false, 0]) {
      writeFileSync(join(falsyHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: badVal }), 'utf-8');
      await withEnv({ HOME: falsyHome, GBRAIN_HOME: falsyHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
        expect(probeStatus()?.reason).toBe('config_unreadable');
      });
      const statsBad = await runCli(['stats', '--json'], { home: falsyHome, cwd: falsyHome });
      expect(statsBad.exitCode).not.toBe(0);
      expect(statsBad.stdout + statsBad.stderr).toMatch(/path_empty|database_path/i);
    }

    // 10. p0-v2 Pass 2 regressions: hostPgliteDataDir + BrainRegistry.initHostBrain refuse malformed/empty database_path,
    //     migrate --to pglite validates --path before pausing autopilot, and stdio serve config_unreadable stays status_only
    const { hostPgliteDataDir } = await import('../src/core/persistence/graduation-serve-guard.ts');
    const badUrlDb = synthUrl('postgresql://', 'bob', 'GRAD_SECRET_88', 'db.example.com:5432/gbrain');
    expect(hostPgliteDataDir({ engine: 'pglite', database_path: '' })).toBeNull();
    expect(hostPgliteDataDir({ engine: 'pglite', database_path: badUrlDb })).toBeNull();
    expect(hostPgliteDataDir({ engine: 'pglite', database_path: false as unknown as string })).toBeNull();
    expect(hostPgliteDataDir({ engine: 'pglite', database_path: '  /tmp/p2-trim-db  ' })).toBe('/tmp/p2-trim-db');
    const { toEngineConfig } = await import('../src/core/config.ts');
    expect(() => toEngineConfig({ engine: 'pglite', database_path: '' })).toThrow(/path_empty|database_path/i);

    writeFileSync(join(falsyHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '' }), 'utf-8');
    await withEnv({ HOME: falsyHome, GBRAIN_HOME: falsyHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { BrainRegistry } = await import('../src/core/brain-registry.ts');
      const reg = new BrainRegistry([]);
      await expect(reg.getBrain('host')).rejects.toThrow(/path_empty|database_path/i);
      await reg.disconnectAll();
    });

    for (const badArgs of [
      ['migrate', '--to', 'pglite', '--path'],
      ['migrate', '--to', 'pglite', '--path', ''],
      ['migrate', '--to', 'pglite', '--path', '--force'],
      ['migrate', '--to', 'pglite', '--path', badUrlDb],
    ]) {
      const migRes = await runCli(badArgs, { home: cleanHome, cwd: cleanHome });
      expect(migRes.exitCode).not.toBe(0);
      expect(migRes.stdout + migRes.stderr).not.toContain('GRAD_SECRET_88');
    }
    expect(existsSync(join(cleanHome, '.gbrain', 'autopilot-paused'))).toBe(false);

    // Stdio serve under config_unreadable enters status_only (never full surface) and responds cleanly
    const stdioProc = Bun.spawn([process.execPath, 'src/cli.ts', 'serve'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: falsyHome,
        GBRAIN_HOME: falsyHome,
        GBRAIN_NO_BANNER: '1',
        GBRAIN_SKIP_STARTUP_HOOKS: '1',
        DATABASE_URL: '',
        GBRAIN_DATABASE_URL: '',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const reqs = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ].join('\n') + '\n';
    stdioProc.stdin.write(reqs);
    stdioProc.stdin.end();
    const stdioOut = await new Response(stdioProc.stdout).text();
    const stdioExit = await stdioProc.exited;
    expect(stdioExit).toBe(0);
    const toolsListLine = stdioOut.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      try { return JSON.parse(l) as { id?: number; result?: { tools?: Array<{ name: string }> } }; } catch { return null; }
    }).find((msg) => msg?.id === 2);
    const toolNames = (toolsListLine?.result?.tools ?? []).map((t) => t.name);
    expect(toolNames).toEqual(['gbrain_status']);

    // 11. p0-v4 Pass 1 informational hardening: toEngineConfig carries GBrainError.reason, serveFailFast honors
    //     GBRAIN_SERVE_FAIL_FAST=true, engine status rejects non-string database_path without crashing, config set
    //     database_url recovers from URL database_path without leaking it, and stdio config_unreadable exits 75 on repair.
    let toEcErr: unknown = null;
    try { toEngineConfig({ engine: 'pglite', database_path: '' }); } catch (e) { toEcErr = e; }
    expect((toEcErr as { reason?: string } | null)?.reason).toBe('path_empty');

    const { serveFailFast } = await import('../src/commands/serve-status.ts');
    await withEnv({ GBRAIN_SERVE_FAIL_FAST: 'true' }, () => {
      expect(serveFailFast([])).toBe(true);
    });
    await withEnv({ GBRAIN_SERVE_FAIL_FAST: '0' }, () => {
      expect(serveFailFast(['--', '--fail-fast'])).toBe(false);
    });

    const numDbHome = join(cleanRoot, 'num-db-home');
    mkdirSync(join(numDbHome, '.gbrain'), { recursive: true });
    writeFileSync(join(numDbHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: 12345 }), 'utf-8');
    const engNumRes = await runCli(['engine', 'status', '--json'], { home: numDbHome, cwd: numDbHome });
    expect(engNumRes.exitCode).toBe(0);
    const engNumJson = JSON.parse(engNumRes.stdout) as { database_path?: string | null; pglite_lock?: unknown };
    expect(engNumJson.database_path).toBeNull();
    expect(engNumJson.pglite_lock).toBeUndefined();
    const engNumProbe = await runCli(['engine', 'status', '--probe', '--json'], { home: numDbHome, cwd: numDbHome });
    expect(engNumProbe.exitCode).toBe(1);
    const engNumProbeJson = JSON.parse(engNumProbe.stdout) as { probe?: { ok?: boolean; refusal?: { reason?: string } } };
    expect(engNumProbeJson.probe?.ok).toBe(false);
    expect(engNumProbeJson.probe?.refusal?.reason).toBe('path_empty');
    const docNumRes = await runCli(['doctor', '--json'], { home: numDbHome, cwd: numDbHome });
    const docNumJson = JSON.parse(docNumRes.stdout) as { checks?: Array<{ name: string; status: string; details?: { reason?: string } }> };
    const docNumDirCheck = docNumJson.checks?.find((c) => c.name === 'pglite_data_dir');
    expect(docNumDirCheck?.status).toBe('fail');
    expect(docNumDirCheck?.details?.reason).toBe('path_empty');
    const docAlertNumRes = await runCli(['doctor', '--alert', '--json'], { home: numDbHome, cwd: numDbHome });
    expect(docAlertNumRes.stdout + docAlertNumRes.stderr).not.toMatch(/ERR_INVALID_ARG_TYPE|internal_error/);
    const listNumRes = await runCli(['list', '--json'], { home: numDbHome, cwd: numDbHome });
    expect(listNumRes.exitCode).not.toBe(0);
    expect(listNumRes.stdout + listNumRes.stderr).not.toMatch(/ERR_INVALID_ARG_TYPE|internal_error/);

    const recUrlHome = join(cleanRoot, 'rec-url-home');
    mkdirSync(join(recUrlHome, '.gbrain'), { recursive: true });
    const longBrokenUrl = [synthUrl('postgresql://', 'bob', 'RECOVER_SECRET_42', 'db.example.com:5432/gbrain'), '/', 'a'.repeat(5000)].join('');
    writeFileSync(join(recUrlHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: longBrokenUrl }), 'utf-8');
    const recSetRes = await runCli(['config', 'set', 'database_url', synthUrl('postgresql://', 'bob', 'NEW_PW_99', 'db.example.com:5432/gbrain')], { home: recUrlHome, cwd: recUrlHome });
    expect(recSetRes.exitCode).toBe(0);
    expect(recSetRes.stdout + recSetRes.stderr).not.toContain('RECOVER_SECRET_42');
    expect(recSetRes.stdout + recSetRes.stderr).not.toContain('NEW_PW_99');
    writeFileSync(join(recUrlHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: '/dev/null/not-a-dir' }), 'utf-8');
    const recEnotdir = await runCli(['config', 'set', 'database_url', synthUrl('postgresql://', 'bob', 'NEW_PW_99', 'db.example.com:5432/gbrain')], { home: recUrlHome, cwd: recUrlHome });
    expect(recEnotdir.exitCode).toBe(0);

    // Stdio config_unreadable -> repair config.json -> gbrain_status re-probe -> exits 75 (GRADUATION_SERVE_EXIT)
    const relaunchHome = join(cleanRoot, 'relaunch-home');
    const relaunchDb = join(cleanRoot, 'relaunch-brain.pglite');
    mkdirSync(join(relaunchHome, '.gbrain'), { recursive: true });
    const initRelaunch = await runCli(['init', '--pglite', '--path', relaunchDb, '--no-embedding', '--non-interactive'], { home: relaunchHome, cwd: relaunchHome });
    expect(initRelaunch.exitCode).toBe(0);
    const goodCfgText = readFileSync(join(relaunchHome, '.gbrain', 'config.json'), 'utf-8');
    writeFileSync(join(relaunchHome, '.gbrain', 'config.json'), '{ malformed', 'utf-8');
    const relaunchProc = Bun.spawn([process.execPath, 'src/cli.ts', 'serve'], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: relaunchHome, GBRAIN_HOME: relaunchHome, GBRAIN_NO_BANNER: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', DATABASE_URL: '', GBRAIN_DATABASE_URL: '' },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    relaunchProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }) + '\n');
    const rReader = relaunchProc.stdout.getReader();
    const rDec = new TextDecoder();
    let rBuf = '';
    const rDeadline = Date.now() + 15_000;
    while (!rBuf.includes('"id":1') && Date.now() < rDeadline) {
      const ch = await Promise.race([
        rReader.read(),
        new Promise<{ done: true; value: undefined }>((res) => setTimeout(() => res({ done: true, value: undefined }), 5000)),
      ]);
      if (ch.value) rBuf += rDec.decode(ch.value, { stream: true });
      if (ch.done) break;
    }
    rReader.releaseLock();
    writeFileSync(join(relaunchHome, '.gbrain', 'config.json'), goodCfgText, 'utf-8');
    let nextCallId = 2;
    const probeTimer = setInterval(() => {
      try {
        relaunchProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nextCallId++, method: 'tools/call', params: { name: 'gbrain_status', arguments: {} } }) + '\n');
      } catch { /* exited */ }
    }, 1000);
    let relaunchExit = -1;
    try {
      relaunchExit = await Promise.race([
        relaunchProc.exited,
        new Promise<number>((res) => setTimeout(() => { relaunchProc.kill('SIGKILL'); res(-1); }, 15_000)),
      ]);
    } finally {
      clearInterval(probeTimer);
      try { relaunchProc.stdin.end(); } catch { /* exited */ }
    }
    const relaunchStderr = await new Response(relaunchProc.stderr).text();
    expect(relaunchExit).toBe(75);
    expect(relaunchStderr).toMatch(/config.json became readable|relaunch/i);

    // 12. Ready Pass 1 red-team CRITICAL regressions: resolve-ipc + resident-owner refuse URL/tilde/non-string
    //     database_path, and engine-free skills.resolver config writes refuse split-brain GBRAIN_HOME=.gbrain.
    const { resolveSocketPathForConfig, ipcSecretPathForConfig } = await import('../src/core/context/resolve-ipc.ts');
    const badIpcUrl = synthUrl('postgresql://', 'carol', 'IPC_SECRET_77', 'db.example.com:5432/gbrain');
    for (const badPath of [badIpcUrl, '~/brain.pglite', '', 12345 as unknown as string]) {
      expect(resolveSocketPathForConfig({ engine: 'pglite', database_path: badPath })).toBeNull();
      expect(ipcSecretPathForConfig({ engine: 'pglite', database_path: badPath })).toBeNull();
    }
    const { localBrainEngine, persistenceResidentOwner } = await import('../src/core/persistence/resident-owner.ts');
    for (const badPath of [badIpcUrl, '~/brain.pglite', '', 12345 as unknown as string]) {
      expect(localBrainEngine({ engine: 'pglite', database_path: badPath })).toBeNull();
      expect(await persistenceResidentOwner({ engine: 'pglite', database_path: badPath })).toBeNull();
    }
    const srRes = await runCli(['config', 'set', 'skills.resolver.enabled', 'true'], { home: splitRoot, gbrainHome: splitDot, cwd: splitRoot });
    expect(srRes.exitCode).not.toBe(0);
    expect(existsSync(join(splitDot, '.gbrain', 'config.json'))).toBe(false);

    // 13. Ready Pass 2 regressions: readIpcSecret / inspectLockHolder / probeLivePgliteHolder / residentPersistenceSocketPath
    //     refuse URL/tilde/non-string paths, and assertSkillConfigWriteAllowed guards nested .gbrain/.gbrain without blocking explicit homes.
    const { readIpcSecret } = await import('../src/core/context/resolve-ipc.ts');
    const { inspectLockHolder } = await import('../src/core/pglite-lock.ts');
    const { probeLivePgliteHolder } = await import('../src/core/bootstrap/uninstall.ts');
    const { residentPersistenceSocketPath } = await import('../src/core/persistence/resident-owner.ts');
    const { assertSkillConfigWriteAllowed } = await import('../src/core/setup/skill-resolver-config.ts');
    for (const badPath of [badIpcUrl, '~/brain.pglite', '', 12345 as unknown as string]) {
      expect(readIpcSecret(badPath)).toBeNull();
      expect(inspectLockHolder(badPath).held).toBe(false);
      expect(probeLivePgliteHolder(badPath)).toBeNull();
      expect(residentPersistenceSocketPath('rust', { engine: 'rust', database_path: badPath })).toBeNull();
    }
    expect(() => assertSkillConfigWriteAllowed(join(splitDot, '.gbrain', 'config.json'))).toThrow();
    const unrelatedHome = join(cleanRoot, 'explicit-home');
    mkdirSync(unrelatedHome, { recursive: true });
    await withEnv({ GBRAIN_HOME: 'relative-bad-home' }, () => {
      expect(() => assertSkillConfigWriteAllowed(join(unrelatedHome, 'config.json'))).not.toThrow();
    });
  });
});

describe.if(Boolean(process.env.DATABASE_URL))('Postgres dual-engine verification for mount/init safety wave', () => {
  test('#12594 + #12588: init --url against live Postgres + init --pglite override warning + malformed mounts.json fail-closed', async () => {
    const { isolatedPersistencePostgres } = await import('./helpers/persistence-postgres.ts');
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    try {
      const pgUrl = isolated.databaseUrl;
      const root = mktmp('pg-safety-wave-');
      const home = join(root, 'home');
      const teamDir = join(root, 'team');
      mkdirSync(home, { recursive: true });
      mkdirSync(teamDir, { recursive: true });

      // 1. Live Postgres init via --url against isolated scratch DB
      const pgInit = await runCli(['init', '--url', pgUrl, '--no-embedding', '--non-interactive'], {
        home,
        cwd: home,
      });
      expect(pgInit.exitCode).toBe(0);

      // 2. Switching to --pglite while GBRAIN_DATABASE_URL is exported emits stderr override note without echoing URL
      const pgliteUnderPgEnv = await runCli(['init', '--pglite', '--no-embedding', '--force'], {
        home,
        cwd: home,
        env: { GBRAIN_DATABASE_URL: pgUrl },
      });
      expect(pgliteUnderPgEnv.exitCode).toBe(0);
      expect(pgliteUnderPgEnv.stderr).toContain('GBRAIN_DATABASE_URL');
      expect(pgliteUnderPgEnv.stderr).not.toContain(pgUrl);

      // 3. Malformed mounts.json fails closed against Postgres host brain too; --brain host override still works
      writeFileSync(join(home, '.gbrain', 'mounts.json'), '{ malformed', 'utf-8');
      const listBlocked = await runCli(['list', '--json'], {
        home,
        cwd: teamDir,
        env: { GBRAIN_DATABASE_URL: pgUrl },
      });
      expect(listBlocked.exitCode).not.toBe(0);
      expect(listBlocked.stderr + listBlocked.stdout).toMatch(/mounts.json/i);

      const listHost = await runCli(['--brain', 'host', 'list', '--json'], {
        home,
        cwd: teamDir,
        env: { GBRAIN_DATABASE_URL: pgUrl },
      });
      expect(listHost.exitCode).toBe(0);
    } finally {
      await isolated.close();
    }
  });
});

describe('Pass 3 leaf guards (pglite-lock, resolve-ipc, resident-owner, skill-resolver-config)', () => {
  test('Pass 3 leaf guards: peekLock/liveHolderToken/heldLockFor, resolveSocketPath/ensureIpcSecret, hookServeOwner/StillHolds, and ambient GBRAIN_HOME skill config writes', async () => {
    const base = mktmp('gbrain-p3-leaves-');
    const dbDir = join(base, 'db');
    mkdirSync(dbDir, { recursive: true });
    const badUrl = ['postgresql://u:', 's3cr3t', '@example.invalid:5432/db'].join('');

    const { peekLock, liveHolderToken, heldLockFor } = await import('../src/core/pglite-lock.ts');
    expect(peekLock('~/brain')).toEqual({ held: false });
    expect(peekLock(badUrl)).toEqual({ held: false });
    expect(liveHolderToken('~/brain')).toBeNull();
    expect(heldLockFor('~/brain')).toBeNull();
    expect(peekLock(`  ${dbDir}  `)).toEqual(peekLock(dbDir));

    const { resolveSocketPath, ensureIpcSecret } = await import('../src/core/context/resolve-ipc.ts');
    expect(() => resolveSocketPath('~/brain')).toThrow(/GBRAIN|tilde|home|path/i);
    expect(() => resolveSocketPath(badUrl)).toThrow(/URL|PostgreSQL|path/i);
    expect(() => ensureIpcSecret('~/brain')).toThrow(/tilde|home|path/i);
    expect(() => ensureIpcSecret(badUrl)).toThrow(/URL|PostgreSQL|path/i);
    expect(resolveSocketPath(`  ${dbDir}  `)).toBe(resolveSocketPath(dbDir));
    const sec = ensureIpcSecret(`  ${dbDir}  `);
    expect(sec.length).toBeGreaterThan(16);
    expect(existsSync(join(dbDir, '.gbrain-ipc-secret'))).toBe(true);

    const { hookServeOwner, hookServeStillHolds } = await import('../src/core/persistence/resident-owner.ts');
    expect(await hookServeOwner('pglite', '~/brain')).toBeNull();
    expect(await hookServeOwner('rust', badUrl)).toBeNull();
    expect(await hookServeStillHolds('pglite', '~/brain')).toBe(false);
    expect(await hookServeStillHolds('rust', badUrl)).toBe(false);

    const { assertSkillConfigWriteAllowed } = await import('../src/core/setup/skill-resolver-config.ts');
    const relTarget = join('rel-home-p3', '.gbrain', 'config.json');
    await withEnv({ GBRAIN_HOME: 'rel-home-p3' }, () => {
      expect(() => assertSkillConfigWriteAllowed(relTarget)).toThrow(/relative|absolute/i);
      expect(() => assertSkillConfigWriteAllowed(join(base, 'unrelated', 'config.json'))).not.toThrow();
    });
    const dotdotHome = `${base}/sub/..`;
    await withEnv({ GBRAIN_HOME: dotdotHome }, () => {
      expect(() => assertSkillConfigWriteAllowed(join(base, '.gbrain', 'config.json'))).toThrow(/must not contain|../i);
    });
  });

  test('Step 11 voice fixes: legacy pglite database_url mount stays removable, validateMountId CLI reason not config_unreadable, %3A redactUrl, and read-only hook-heartbeat probes stay fail-open', async () => {
    const base = mktmp('gbrain-step11-');
    const hostHome = join(base, 'home');
    const hostDb = join(base, 'host.pglite');
    const teamPath = join(base, 'team-repo');
    mkdirSync(join(hostHome, '.gbrain'), { recursive: true });
    mkdirSync(teamPath, { recursive: true });

    const initRes = await runCli(['init', '--pglite', '--no-embedding', '--path', hostDb], { home: hostHome, cwd: base });
    expect(initRes.exitCode).toBe(0);

    // Legacy mounts.json entry with engine: "pglite" and only database_url (no database_path)
    writeFileSync(
      join(hostHome, '.gbrain', 'mounts.json'),
      JSON.stringify({
        version: 1,
        mounts: [{ id: 'legacy-team', path: teamPath, engine: 'pglite', database_url: 'file:///tmp/legacy-pglite', enabled: true }],
      }),
    );

    // Host commands outside the mount and mounts remove MUST still work (never brick the user)
    const listRes = await runCli(['list', '--json'], { home: hostHome, cwd: base });
    expect(listRes.exitCode).toBe(0);
    const openLegacy = await runCli(['--brain', 'legacy-team', 'list', '--json'], { home: hostHome, cwd: base });
    expect(openLegacy.exitCode).not.toBe(0);
    expect(openLegacy.stderr + openLegacy.stdout).toMatch(/mounts remove legacy-team/i);
    const rmRes = await runCli(['mounts', 'remove', 'legacy-team'], { home: hostHome, cwd: base });
    expect(rmRes.exitCode).toBe(0);

    // CLI validateMountId does not mislabel user typos as config_unreadable
    const { validateMountId } = await import('../src/core/brain-registry.ts');
    let cliErrReason: string | undefined;
    try { validateMountId('INVALID_ID', '--brain value'); } catch (e) { cliErrReason = (e as { reason?: string }).reason; }
    expect(cliErrReason).toBeUndefined();

    // redactUrl redacts %3A-encoded userinfo without breaking plain user@host
    const { __testing } = await import('../src/commands/mounts.ts');
    const encSecret = 'SYNTHETIC_ENC_SECRET_5544';
    const encUrl = ['postgresql://alice%3A', encSecret, '@db.example.invalid:5432/prod'].join('');
    expect(__testing.redactUrl(encUrl)).not.toContain(encSecret);

    // Read-only hook-heartbeat probes never throw on invalid GBRAIN_HOME
    const { lastRelayResult, readSessionReceiptsTail } = await import('../src/core/context/hook-heartbeat.ts');
    await withEnv({ GBRAIN_HOME: '~/.gbrain', HOME: hostHome }, async () => {
      expect(await lastRelayResult()).toBeNull();
      expect(await readSessionReceiptsTail(5)).toEqual([]);
    });

    // Engine-less database_url config stays postgres in toEngineConfig (Opus 5.5 #1)
    const { toEngineConfig } = await import('../src/core/config.ts');
    const pgUrlOnly = ['postgresql://u@db.example.invalid:5432/prod'].join('');
    expect(toEngineConfig({ database_url: pgUrlOnly } as Parameters<typeof toEngineConfig>[0]).database_url).toBe(pgUrlOnly);

    // Contradictory engine='pglite' + database_url fails closed in probeStatus and engine status --probe --json
    const contraHome = join(base, 'contra-home');
    mkdirSync(join(contraHome, '.gbrain'), { recursive: true });
    writeFileSync(join(contraHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_url: pgUrlOnly }));
    await withEnv({ GBRAIN_HOME: contraHome, HOME: contraHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { probeStatus } = await import('../src/mcp/status-mode.ts');
      expect(probeStatus()?.reason).toBe('config_unreadable');
    });
    const contraProbe = await runCli(['engine', 'status', '--probe', '--json'], { home: contraHome, cwd: base });
    expect(contraProbe.exitCode).toBe(1);
    const contraJson = JSON.parse(contraProbe.stdout) as { probe?: { ok?: boolean; refusal?: { reason?: string } } };
    expect(contraJson.probe?.ok).toBe(false);
    expect(contraJson.probe?.refusal?.reason).toBe('config_unreadable');

    // redactDisplayDatabasePath redacts non-@ secrets and equals-form flags never echo credentials
    const { redactDisplayDatabasePath } = await import('../src/core/url-redact.ts');
    const eqSecret = 'SYNTHETIC_EQ_SECRET_8899';
    expect(redactDisplayDatabasePath(`postgresql://db.example.invalid/app&api_key=${eqSecret}`)).not.toContain(eqSecret);
    expect(redactDisplayDatabasePath(`postgresql://db.example.invalid/app pwd=${eqSecret}`)).not.toContain(eqSecret);
    const eqUrl = ['postgresql://u:', eqSecret, '@db.example.invalid:5432/db'].join('');
    const eqInit = await runCli(['init', '--json', '--pglite', `--path=${eqUrl}`], { home: hostHome, cwd: base });
    expect(eqInit.exitCode).not.toBe(0);
    expect(eqInit.stdout + eqInit.stderr).not.toContain(eqSecret);
    const eqMount = await runCli(['mounts', 'add', 'm2', '--path', teamPath, `--db-path=${eqUrl}`], { home: hostHome, cwd: base });
    expect(eqMount.exitCode).not.toBe(0);
    expect(eqMount.stdout + eqMount.stderr).not.toContain(eqSecret);
    const bareUrlMount = await runCli(['mounts', 'add', 'm2', '--path', teamPath, `${eqUrl}?sslmode=require`], { home: hostHome, cwd: base });
    expect(bareUrlMount.exitCode).not.toBe(0);
    expect(bareUrlMount.stdout + bareUrlMount.stderr).not.toContain(eqSecret);
    const kvMount = await runCli(['mounts', 'add', 'm2', '--path', teamPath, `PGPASSWORD=${eqSecret}`], { home: hostHome, cwd: base });
    expect(kvMount.exitCode).not.toBe(0);
    expect(kvMount.stdout + kvMount.stderr).not.toContain(eqSecret);
    const tokMount = await runCli(['mounts', 'add', 'm2', '--path', teamPath, `token=${eqSecret}`], { home: hostHome, cwd: base });
    expect(tokMount.exitCode).not.toBe(0);
    expect(tokMount.stdout + tokMount.stderr).not.toContain(eqSecret);

    // Empty HOME="" falls back to homedir() instead of cwd in checkMountPathBoundary
    const { checkMountPathBoundary } = await import('../src/core/mount-boundary-guard.ts');
    const cleanDir = join(base, 'clean-mount-dir');
    mkdirSync(cleanDir, { recursive: true });
    expect(checkMountPathBoundary(cleanDir, { home: '', configDir: join(hostHome, '.gbrain') }).unsafe).toBe(false);

    // hook user-prompt stays fail-open with exit 0 and no unhandled rejection on malformed config.json
    const badHookHome = join(base, 'bad-hook-home');
    mkdirSync(join(badHookHome, '.gbrain'), { recursive: true });
    writeFileSync(join(badHookHome, '.gbrain', 'config.json'), '{ malformed', 'utf-8');
    const hookRes = await runCli(['hook', 'user-prompt'], { home: badHookHome, cwd: base, stdin: '{"prompt":"hi"}' });
    expect(hookRes.exitCode).toBe(0);

    // recordFirstSessionOutcome stays fail-open and never creates nested .gbrain/.gbrain under split-brain GBRAIN_HOME
    const splitHookDot = join(base, 'split-hook', '.gbrain');
    mkdirSync(splitHookDot, { recursive: true });
    writeFileSync(join(splitHookDot, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: hostDb }));
    const { recordFirstSessionOutcome } = await import('../src/core/context/session-start-sections.ts');
    await withEnv({ GBRAIN_HOME: splitHookDot, HOME: join(base, 'split-hook') }, () => {
      expect(() => recordFirstSessionOutcome({ harness: 'claude-code', sessionId: 's-split', outcome: 'no_ipc' })).not.toThrow();
    });
    expect(existsSync(join(splitHookDot, '.gbrain'))).toBe(false);
  });

  test('mounted queries preserve caller eval.capture=false opt-out under GBRAIN_CONTRIBUTOR_MODE=1 and fail open on malformed host config', async () => {
    const base = mktmp('gbrain-mount-eval-optout-');
    const hostHome = join(base, 'host-home');
    const hostDb = join(base, 'host-db');
    const teamHome = join(base, 'team-home');
    const teamDb = join(base, 'team-db');
    const teamPath = join(base, 'team-repo');
    mkdirSync(hostHome, { recursive: true });
    mkdirSync(teamHome, { recursive: true });
    mkdirSync(teamPath, { recursive: true });

    expect((await runCli(['init', '--pglite', '--no-embedding', '--path', hostDb], { home: hostHome, cwd: base })).exitCode).toBe(0);
    expect((await runCli(['init', '--pglite', '--no-embedding', '--path', teamDb], { home: teamHome, cwd: teamPath })).exitCode).toBe(0);
    expect((await runCli(['mounts', 'add', 'team', '--path', teamPath, '--db-path', teamDb], { home: hostHome, cwd: base })).exitCode).toBe(0);

    // Explicit caller opt-out in valid host config.json must survive mounted queries even when GBRAIN_CONTRIBUTOR_MODE=1.
    const cfgPath = join(hostHome, '.gbrain', 'config.json');
    const hostCfg = JSON.parse(readFileSync(cfgPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(cfgPath, JSON.stringify({ ...hostCfg, eval: { capture: false } }, null, 2), 'utf-8');

    const optedOutSearch = await runCli(['--brain', 'team', 'search', 'mounted-optout-probe', '--json'], {
      home: hostHome,
      cwd: base,
      env: { GBRAIN_CONTRIBUTOR_MODE: '1' },
    });
    expect(optedOutSearch.exitCode).toBe(0);
    const exportedAfterOptOut = await runCli(['--brain', 'team', 'eval', 'export', '--json'], { home: hostHome, cwd: base });
    expect(exportedAfterOptOut.exitCode).toBe(0);
    const optOutLines = exportedAfterOptOut.stdout.trim().split('\n').filter(Boolean);
    expect(optOutLines).toHaveLength(0);

    // Positive control: removing the opt-out allows GBRAIN_CONTRIBUTOR_MODE=1 capture on the mounted brain.
    writeFileSync(cfgPath, JSON.stringify(hostCfg, null, 2), 'utf-8');
    const capturedSearch = await runCli(['--brain', 'team', 'search', 'mounted-optin-probe', '--json'], {
      home: hostHome,
      cwd: base,
      env: { GBRAIN_CONTRIBUTOR_MODE: '1' },
    });
    expect(capturedSearch.exitCode).toBe(0);
    const exportedAfterOptIn = await runCli(['--brain', 'team', 'eval', 'export', '--json'], { home: hostHome, cwd: base });
    expect(exportedAfterOptIn.exitCode).toBe(0);
    const optInLines = exportedAfterOptIn.stdout.trim().split('\n').filter(Boolean);
    expect(optInLines.length).toBeGreaterThan(0);

    // Postgres host config with eval.capture=false must never leak host database_url into a PGLite mount while still honoring opt-out.
    const pgHostSecret = 'SYNTHETIC_HOST_PASS_7711';
    const pgHostUrl = ['postgresql://u:', pgHostSecret, '@db.example.invalid:5432/host'].join('');
    writeFileSync(cfgPath, JSON.stringify({ engine: 'postgres', database_url: pgHostUrl, eval: { capture: false } }, null, 2), 'utf-8');
    const crossEngineOptOut = await runCli(['--brain', 'team', 'search', 'mounted-cross-engine-optout', '--json'], {
      home: hostHome,
      cwd: base,
      env: { GBRAIN_CONTRIBUTOR_MODE: '1' },
    });
    expect(crossEngineOptOut.exitCode).toBe(0);
    expect(crossEngineOptOut.stdout + crossEngineOptOut.stderr).not.toContain(pgHostSecret);
    const exportedAfterCrossEngine = await runCli(['--brain', 'team', 'eval', 'export', '--json'], { home: hostHome, cwd: base });
    expect(exportedAfterCrossEngine.exitCode).toBe(0);
    const crossEngineLines = exportedAfterCrossEngine.stdout.trim().split('\n').filter(Boolean);
    expect(crossEngineLines).toHaveLength(optInLines.length);

    // Malformed host config.json still fails open on mounted commands (mount datastore identity wins).
    writeFileSync(cfgPath, '{ broken-json', 'utf-8');
    const malformedHostSearch = await runCli(['--brain', 'team', 'search', 'mounted-malformed-host-probe', '--json'], {
      home: hostHome,
      cwd: base,
    });
    expect(malformedHostSearch.exitCode).toBe(0);
  }, 60_000);
});
