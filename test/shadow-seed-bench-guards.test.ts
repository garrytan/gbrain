/**
 * scripts/bench/shadow-seed-coverage.ts: what a resumed run is allowed to remove.
 *
 * Protects: `--resume-home` names a directory the benchmark removes at the end of the run unless `--keep` is given, so a
 * directory that is not a home this benchmark made for that database (a cov-* directory under the work directory whose
 * config names the database) is refused before anything is registered for removal, and survives a failed run.
 * Regression it catches: a failed run, even one that never reached its database, deleting an unrelated directory.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', 'scripts', 'bench', 'shadow-seed-coverage.ts');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-bench-guard-'));
  dirs.push(d);
  return d;
}

function run(workDir: string, home: string): { code: number | null; result: { ok?: boolean; stage?: string } } {
  const r = spawnSync(process.execPath, [SCRIPT, '--mode', 'coverage', '--resume-home', home, '--resume-database', 'gbrain_seedbench_cov_guard',
    '--database-url', 'postgres://postgres@127.0.0.1:1/postgres', '--work-dir', workDir, '--run-id', 'guard'], { encoding: 'utf8', timeout: 120_000 });
  const lines = r.stdout.trim().split('\n');
  return { code: r.status, result: JSON.parse(lines[lines.length - 1] ?? '{}') };
}

describe('--resume-home', () => {
  test('a directory that is not a home this benchmark made is refused and left in place', () => {
    const work = scratch();
    const unrelated = join(scratch(), 'my-notes');
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, 'keep.txt'), 'x');
    const { code, result } = run(work, unrelated);
    expect(code).toBe(1);
    expect(result.ok).toBe(false);
    expect(existsSync(join(unrelated, 'keep.txt'))).toBe(true);
  });

  test('a cov-* directory under the work directory with no config naming the database is refused and left in place', () => {
    const work = scratch();
    const home = join(work, 'cov-guard-abc123');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgres://elsewhere/db' }));
    const { code, result } = run(work, home);
    expect(code).toBe(1);
    expect(result.ok).toBe(false);
    expect(existsSync(join(home, '.gbrain', 'config.json'))).toBe(true);
  });

  test('a refused home never touches the database server: the resume database is not dropped', async () => {
    const work = scratch();
    const unrelated = join(scratch(), 'my-notes');
    mkdirSync(unrelated);
    // A stand-in for the admin server that counts connections: the DROP of the resume database needs one.
    let connections = 0;
    const server = createServer(sock => { connections += 1; sock.destroy(); });
    await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
    const port = (server.address() as { port: number }).port;
    try {
      const child = spawn(process.execPath, [SCRIPT, '--mode', 'coverage', '--resume-home', unrelated, '--resume-database', 'gbrain_seedbench_cov_guard',
        '--database-url', `postgres://postgres@127.0.0.1:${port}/postgres`, '--work-dir', work, '--run-id', 'guard'], { stdio: 'ignore' });
      const code = await new Promise<number | null>(res => child.on('exit', res));
      expect(code).toBe(1);
      expect(connections).toBe(0);
    } finally {
      server.close();
    }
  }, 120_000);
});
