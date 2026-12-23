/** Real git repositories, a PATH-shimmed crontab and both database engines for the #13111 tests. */
import { spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hardenBrainRepo, isDurabilityHardened, type HardenOpts } from '../../src/core/brain-repo-durability.ts';
import type { CapabilityReport } from '../../src/core/capability.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import { withEnv } from './with-env.ts';

export function durabilityFixture(prefix: string) {
  const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const binDir = join(tmpRoot, 'bin');
  const cronStore = join(tmpRoot, 'fake-crontab.txt');
  const engines: BrainEngine[] = [];
  let closePostgres: (() => Promise<void>) | undefined;
  let seq = 0;

  function runGit(dir: string, ...args: string[]): string {
    return execFileSync('git', ['-C', dir, '-c', 'protocol.file.allow=always', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    }).trim();
  }

  function gitConfigGet(dir: string, key: string): string {
    try {
      return runGit(dir, 'config', '--local', '--get', key);
    } catch {
      return '';
    }
  }

  function gitConfigAll(dir: string, key: string): string[] {
    try {
      return runGit(dir, 'config', '--local', '--get-all', key)
        .split(/\r?\n/)
        .map((v) => v.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  function readCronTable(): string {
    return existsSync(cronStore) ? readFileSync(cronStore, 'utf8') : '';
  }

  function hasCredentialManaged(repoPath: string): boolean {
    return gitConfigGet(repoPath, 'gbrain.durability.managedcredential') === 'true';
  }

  function hardeningState(work: string) {
    return {
      hook: isDurabilityHardened(work),
      hookFile: existsSync(join(work, '.git', 'hooks', 'post-commit')),
      managedCredential: hasCredentialManaged(work),
      credHelper: gitConfigGet(work, 'credential.helper'),
    };
  }

  function makeWorkspaceRepo(name: string, subdirs: string[] = []): { work: string; bare: string } {
    const bare = join(tmpRoot, name + '-bare-' + (++seq) + '.git');
    const work = join(tmpRoot, name + '-work-' + seq);
    mkdirSync(bare, { recursive: true });
    runGit(bare, 'init', '--bare', '-q', '-b', 'main');
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '-q', bare, work], {
      stdio: 'ignore',
      env: process.env,
    });
    runGit(work, 'config', 'user.name', 'Alice Example');
    runGit(work, 'config', 'user.email', 'alice-example@example.invalid');
    writeFileSync(join(work, 'README.md'), '# Workspace\n');
    for (const sub of subdirs) {
      const dir = join(work, sub);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'note.md'), '# ' + sub + '\n');
    }
    runGit(work, 'add', '.');
    runGit(work, 'commit', '-q', '-m', 'init');
    runGit(work, 'push', '-q', 'origin', 'main');
    try {
      runGit(work, 'remote', 'set-head', 'origin', 'main');
    } catch { /* ignore */ }
    return { work, bare };
  }

  async function captureRun(fn: () => Promise<void>): Promise<{ exit: number | null; out: string; err: string }> {
    const lines: { out: string[]; err: string[] } = { out: [], err: [] };
    const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.out.push(a.join(' ')); });
    const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.err.push(a.join(' ')); });
    let exit: number | null = null;
    const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exit = code ?? 0;
      throw new Error('EXIT:' + (code ?? 0));
    }) as never);
    try {
      await fn();
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith('EXIT:')) throw err;
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }
    return { exit, out: lines.out.join('\n'), err: lines.err.join('\n') };
  }

  async function waitForOrigin(bare: string, expectedSha: string, ms = 25_000, branch = 'main'): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      try {
        if (runGit(bare, 'rev-parse', `refs/heads/${branch}`) === expectedSha) return true;
      } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  const KEYLESS: CapabilityReport = {
    embeddings: { available: false }, extraction: { available: false }, search: 'keyword-only', mode: 'keyless',
  };

  async function withDurabilityEnv(name: string, fn: (homeDir: string) => Promise<void>): Promise<void> {
    const homeDir = join(tmpRoot, 'home-' + name + '-' + (++seq));
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(cronStore, '', 'utf8');
    await withEnv({
      HOME: homeDir, GBRAIN_HOME: homeDir, PATH: binDir + ':' + (process.env.PATH ?? ''), GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
    }, () => fn(homeDir));
  }

  async function registerSource(engine: BrainEngine, id: string, localPath: string): Promise<void> {
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb)", [id, localPath]);
  }

  function hardenLocal(repoPath: string, sourceId: string, extra: Partial<HardenOpts> = {}) {
    return hardenBrainRepo({ repoPath, sourceId, pat: 'synthetic-pat', installCron: false, verify: false, ...extra });
  }

  async function start(): Promise<void> {
    mkdirSync(binDir, { recursive: true });
    writeFileSync(cronStore, '', 'utf8');
    const fakeCrontab = join(binDir, 'crontab');
    writeFileSync(
      fakeCrontab,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'STORE="' + cronStore + '"',
        'if [ "${1:-}" = "-l" ]; then',
        '  if [ -s "$STORE" ]; then cat "$STORE"; exit 0; else echo "no crontab for alice-example" >&2; exit 1; fi',
        'elif [ "${1:-}" = "-" ]; then',
        '  cat > "$STORE"',
        '  exit 0',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(fakeCrontab, 0o755);

    const fakeLaunchctl = join(binDir, 'launchctl');
    writeFileSync(fakeLaunchctl, '#!/usr/bin/env bash\nexit 0\n', 'utf8');
    chmodSync(fakeLaunchctl, 0o755);

    const gbrainShim = join(binDir, 'gbrain');
    writeFileSync(
      gbrainShim,
      '#!/usr/bin/env bash\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(join(import.meta.dir, '..', '..', 'src', 'cli.ts')) + ' "$@"\n',
      'utf8',
    );
    chmodSync(gbrainShim, 0o755);

    await withEnv({ GBRAIN_HOME: join(tmpRoot, 'boot-home'), GBRAIN_PGLITE_SNAPSHOT: undefined }, async () => {
      const lite = new PGLiteEngine();
      await lite.connect({});
      await lite.initSchema();
      engines.push(lite);

      if (process.env.DATABASE_URL) {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
        engines.push(pg.engine);
        closePostgres = pg.close;
      }
    });
  }

  async function stop(): Promise<void> {
    await engines[0]?.disconnect();
    await closePostgres?.();
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  return {
    tmpRoot, binDir, engines, start, stop, runGit, gitConfigGet, gitConfigAll, readCronTable, hardeningState, makeWorkspaceRepo, captureRun,
    waitForOrigin, KEYLESS, withDurabilityEnv, registerSource, hardenLocal,
  };
}
