/**
 * #13794: on a managed brain used from the command line alone, a page write is
 * committed and pushed before the command exits.
 *
 * A write publishes its file and queues the Git commit; only a running
 * consumer drained that queue, and a one-shot command stopped it at exit. With
 * no `gbrain serve` the last writes stayed uncommitted and unpushed while the
 * rules tell agents not to commit pages themselves.
 *
 * Protects, through the real CLI on PGLite and Postgres: after each write
 * command the checkout is clean and the commit is on the remote; an effect that
 * would call a provider stays queued; when Git cannot commit, the command says
 * so on stderr and keeps its own exit code, and the next command catches up.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { waitFor } from './helpers/wait-for.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { selectClaimableCheckoutEffect } from '../src/core/engine-sql/persistence-effect-scans.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const CLI = join(import.meta.dir, '../src/cli.ts');
const run = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(['git', '-c', 'user.name=Alice Example', '-c', 'user.email=alice@example.com', ...args], { cwd, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' } });
  if (r.exitCode) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.toString().trim();
};

for (const backend of testBackends()) {
  describe(`CLI writes reach Git without a running serve (${backend})`, () => {
    let home: string, brain: string, remote: string;
    let close: (() => Promise<void>) | undefined;
    let pg: BrainEngine | undefined;
    let pglite: PGLiteEngine;

    async function cli(args: string[], stdin?: string, env: Record<string, string> = {}) {
      const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], {
        cwd: brain, stdout: 'pipe', stderr: 'pipe', stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
        env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, GBRAIN_DISABLE_UPDATE_CHECK: '1', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0', GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
          GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Alice Example', GIT_AUTHOR_EMAIL: 'alice@example.com', GIT_COMMITTER_NAME: 'Alice Example', GIT_COMMITTER_EMAIL: 'alice@example.com', ...env },
      });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { stdout, stderr, code };
    }
    async function sql<T>(text: string, params: unknown[] = []): Promise<T[]> {
      if (pg) return pg.executeRaw<T>(text, params);
      await pglite.connect({ database_path: JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')).database_path });
      try { return await pglite.executeRaw<T>(text, params); } finally { await pglite.disconnect(); }
    }
    const put = (slug: string, body = 'body') => cli(['put', slug, '--source', 'brain', '--content-origin', 'user_said'], `# ${slug}\n\n${body}\n`);
    const pending = () => run(brain, 'status', '--porcelain', '--untracked-files=all', '--', 'notes');
    const pushed = () => run(remote, 'log', '--format=%H', '-1', 'main') === run(brain, 'rev-parse', 'HEAD');

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), `gbrain-cli-git-${backend}-`));
      brain = join(home, 'brain'); remote = join(home, 'remote.git');
      run(home, 'init', '-q', '--bare', '-b', 'main', remote);
      run(home, 'clone', '-q', remote, brain);
      writeFileSync(join(brain, 'README.md'), '# Brain\n');
      run(brain, 'checkout', '-q', '-B', 'main');
      run(brain, 'add', 'README.md'); run(brain, 'commit', '-q', '-m', 'start'); run(brain, 'push', '-q', '-u', 'origin', 'main');
      const init = ['--non-interactive', '--no-embedding'];
      if (backend === 'postgres') {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        close = isolated.close; pg = isolated.engine;
        const [database] = await pg.executeRaw<{ name: string }>('SELECT current_database() AS name');
        const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${database!.name}`;
        init.push('--url', url.toString());
      } else { init.push('--pglite'); pglite = new PGLiteEngine(); }
      const admin = (intent: string) => ['--admin-intent', intent, '--expected-state', 'STATE'];
      const setup = [['init', ...init], ['sources', 'add', 'brain', '--path', brain, '--no-federated'],
        ...(backend === 'postgres' ? [['sources', 'writer', 'claim', 'brain', '--path', brain, ...admin('writer_claim')], ['sources', 'writer', 'activate', '--confirm-quiesced', ...admin('writer_activate')]] : []),
        ['sources', 'writer', 'git-durability', 'brain', '--enable', ...admin('writer_git_durability')]];
      for (const args of setup) {
        const state = args.includes('STATE') ? JSON.parse((await cli(['sources', 'writer', 'status', 'brain', '--json'])).stdout).admin_state : '';
        const r = await cli(args.map((arg) => (arg === 'STATE' ? String(state) : arg)));
        expect(r.code, `${args.join(' ')}\n${r.stdout}\n${r.stderr}`).toBe(0);
      }
    }, 240_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });

    test('each put leaves a clean checkout and its commit on the remote', async () => {
      for (const i of [1, 2, 3]) {
        const r = await put(`notes/page-${i}`);
        expect(r.code, r.stderr).toBe(0);
        expect(pending(), r.stderr).toBe('');
        expect(run(brain, 'ls-files', `notes/page-${i}.md`)).toBe(`notes/page-${i}.md`);
      }
      expect(await sql("SELECT DISTINCT state FROM persistence_effects WHERE kind='git'")).toEqual([{ state: 'committed' }]);
      await waitFor(pushed, { timeoutMs: 20_000, label: 'the last commit on the remote' });
    }, 180_000);

    test('when the push cannot land, the command says so, keeps its exit code, and the next one catches up', async () => {
      renameSync(remote, `${remote}.away`);
      const held = await put('notes/held');
      renameSync(`${remote}.away`, remote);
      expect(held.code, held.stderr).toBe(0);
      expect(held.stderr).toContain('1 saved page change has not reached Git yet (commit and push)');
      expect(pending()).toBe('');
      expect(pushed()).toBe(false);
      const next = await put('notes/after');
      expect(next.code, next.stderr).toBe(0);
      expect(pushed()).toBe(true);
    }, 120_000);

    test('a push slower than the brain\'s own close bound still ends before the command does', async () => {
      const hook = join(remote, 'hooks', 'pre-receive'), landed = join(home, 'landed');
      writeFileSync(hook, `#!/bin/sh\nsleep 3\ntouch '${landed}'\n`, { mode: 0o755 });
      try {
        const r = await cli(['put', 'notes/slow', '--source', 'brain', '--content-origin', 'user_said'], '# Slow\n\nbody\n', { GBRAIN_PGLITE_CLOSE_TIMEOUT_MS: '1000' });
        expect(r.code, r.stderr).toBe(0);
        expect(existsSync(landed)).toBe(true);
        expect(pushed()).toBe(true);
        expect(r.stderr).not.toContain('close exceeded');
        expect(await sql("SELECT DISTINCT state FROM persistence_effects WHERE kind='git' AND data->>'slug'='notes/slow'")).toEqual([{ state: 'committed' }]);
      } finally { rmSync(hook, { force: true }); }
    }, 120_000);
  });
}

describe('the pass before exit', () => {
  test('claims Git work only: an effect that would call a provider stays queued', async () => {
    const seen: string[] = [];
    const exec = { executeRaw: async (sql: string) => { seen.push(sql); return []; } } as never;
    expect(await selectClaimableCheckoutEffect(exec, '00000000-0000-4000-8000-000000000000', [])).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("AND e.kind IN ('git','withdrawal-mirror') ORDER BY e.next_attempt_at");
  });
});
