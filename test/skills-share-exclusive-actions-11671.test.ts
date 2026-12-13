/**
 * #11671: gbrain skills share ran the first matching proposal action, so
 * --list swallowed a --reject and --approve won over --reject. The actions are
 * alternatives: a mix is a usage error before any proposal is read.
 * Scratch GBRAIN_HOME and HOME, no brain.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function env(): NodeJS.ProcessEnv {
  const root = mkdtempSync(join(tmpdir(), 'skshare-')); dirs.push(root);
  const e = { ...process.env, GBRAIN_HOME: join(root, 'gh'), HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'home', '.claude'), CLAUDECODE: '', CLAUDE_CODE_ENTRYPOINT: '', CODEX_HOME: '', CODEX_SANDBOX: '', CODEX_CI: '' };
  mkdirSync(e.GBRAIN_HOME!, { recursive: true });
  return e;
}
function share(args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(ROOT, 'src/cli.ts'), 'skills', 'share', ...args, '--json'], { cwd: ROOT, env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  return { code: r.exitCode, out: r.stdout.toString() };
}

describe('skills share takes one proposal action (#11671)', () => {
  for (const args of [
    ['--list', '--reject', 'p-1'],
    ['--reject', 'p-1', '--list'],
    ['--approve', 'p-1', '--reject', 'p-1', '--yes'],
    ['--show', 'p-1', '--approve', 'p-1'],
  ]) {
    test(args.join(' ') + ' is refused as usage', () => {
      const r = share(args);
      expect(r.code).toBe(2);
      const body = JSON.parse(r.out);
      expect(body.code).toBe('invalid_params');
      expect(body.message).toContain('Pass only one of --list, --show, --approve or --reject');
    });
  }

  test('--list alone is not refused as a conflict', () => {
    const r = share(['--list']);
    expect(r.out).not.toContain('Pass only one of');
  });
});
