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
import { HOST_BRAIN_ID } from '../src/core/brain-registry.ts';
import { loadConfig } from '../src/core/config.ts';
import { noBrainError } from '../src/core/engine-connect.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainError } from '../src/core/types.ts';
import { preConnectStatusReason } from '../src/commands/serve-status.ts';
import { probeStatus } from '../src/mcp/status-mode.ts';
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
  test('resolveBrainId propagates loadMounts() GBrainError instead of falling back to host', () => {
    const badLoader = () => {
      throw new GBrainError('Malformed mounts.json', 'Unexpected token', 'Fix mounts.json');
    };
    const cwd = mktmp('cwd-12588-');
    expect(() => resolveBrainId(null, cwd, badLoader)).toThrow(/Malformed mounts.json/);
    // Explicit overrides still bypass tier 4 cleanly.
    expect(resolveBrainId(HOST_BRAIN_ID, cwd, badLoader)).toBe(HOST_BRAIN_ID);
    withEnv({ GBRAIN_BRAIN_ID: HOST_BRAIN_ID }, () => {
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

describe.if(Boolean(process.env.DATABASE_URL))('Postgres dual-engine verification for mount/init safety wave', () => {
  test('#12594 + #12588: init --url against live Postgres + init --pglite override warning + malformed mounts.json fail-closed', async () => {
    const pgUrl = process.env.DATABASE_URL!;
    const root = mktmp('pg-safety-wave-');
    const home = join(root, 'home');
    const teamDir = join(root, 'team');
    mkdirSync(home, { recursive: true });
    mkdirSync(teamDir, { recursive: true });

    // 1. Live Postgres init via --url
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
  });
});
