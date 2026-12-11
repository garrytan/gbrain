/**
 * #10053: `gbrain dream` must fail non-zero and never print "Brain is healthy"
 * when a brain is configured but the database is unreachable.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function runDream(args: string[], extraEnv: Record<string, string>): {
  stdout: string;
  stderr: string;
  status: number;
} {
  const result = spawnSync('bun', ['run', 'src/cli.ts', 'dream', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    timeout: 30_000,
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status ?? -1,
  };
}

describe('#10053: gbrain dream fails non-zero on unreachable configured DB', () => {
  test('human mode exits 1 and never says "Brain is healthy"', () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-dream-10053-'));
    const tmpBrain = mkdtempSync(join(tmpdir(), 'gbrain-dream-10053-brain-'));
    try {
      mkdirSync(join(tmpHome, '.gbrain'), { recursive: true });
      writeFileSync(join(tmpHome, '.gbrain', 'config.json'), JSON.stringify({
        engine: 'postgres',
        database_url: 'postgresql://nobody@127.0.0.1:1/nodb',
      }));
      const res = runDream(['--dir', tmpBrain, '--phase', 'lint'], {
        GBRAIN_HOME: tmpHome,
        DATABASE_URL: '',
        GBRAIN_DATABASE_URL: '',
      });
      expect(res.status).toBe(1);
      expect(res.stdout).not.toContain('Brain is healthy');
      expect(res.stderr).toContain('database unreachable');
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
      rmSync(tmpBrain, { recursive: true, force: true });
    }
  });

  test('--json mode exits 1 with status=failed and reason=database_unreachable', () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-dream-10053-json-'));
    const tmpBrain = mkdtempSync(join(tmpdir(), 'gbrain-dream-10053-brain-'));
    try {
      mkdirSync(join(tmpHome, '.gbrain'), { recursive: true });
      writeFileSync(join(tmpHome, '.gbrain', 'config.json'), JSON.stringify({
        engine: 'postgres',
        database_url: 'postgresql://nobody@127.0.0.1:1/nodb',
      }));
      const res = runDream(['--dir', tmpBrain, '--phase', 'lint', '--json'], {
        GBRAIN_HOME: tmpHome,
        DATABASE_URL: '',
        GBRAIN_DATABASE_URL: '',
      });
      expect(res.status).toBe(1);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.status).toBe('failed');
      expect(parsed.reason).toBe('database_unreachable');
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
      rmSync(tmpBrain, { recursive: true, force: true });
    }
  });

  test('direct runDream(null) without databaseUnreachable still succeeds cleanly without claiming "Brain is healthy"', async () => {
    const { runDream: runDreamDirect } = await import('../src/commands/dream.ts');
    const tmpBrain = mkdtempSync(join(tmpdir(), 'gbrain-dream-10053-nodirect-'));
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
    try {
      const report = await runDreamDirect(null, ['--dir', tmpBrain, '--phase', 'lint']);
      expect(report).toBeDefined();
      expect(report?.status).toBe('clean');
      const printed = logs.join('\n');
      expect(printed).not.toContain('Brain is healthy');
      expect(printed).toContain('database not connected');
    } finally {
      console.log = origLog;
      rmSync(tmpBrain, { recursive: true, force: true });
    }
  });
});
