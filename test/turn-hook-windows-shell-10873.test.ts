/**
 * The install-time hook check runs the hook through Git Bash on Windows, not a
 * bare `sh` that Bun cannot resolve there (#10873).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { verifyTurnHook } from '../src/core/setup/turn-hook-check.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
let root = '';
let env: Record<string, string | undefined> = {};
let bin = '';
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-win-shell-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'bin'));
  bin = join(root, 'bin', 'gbrain');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
  chmodSync(bin, 0o755);
  env = { HOME: home, GBRAIN_HOME: home, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: undefined, GBRAIN_HOOKS: undefined, CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined };
  await runCli(['setup', 'claude-code', '--instructions-only', '--gbrain-bin', bin, '--json'], { env, cwd: root });
});
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

test('on Windows the hook check starts the hook with Git Bash, not a bare sh', async () => {
  await withEnv(env, async () => {
    const seen: string[][] = [];
    const run = (argv: string[]) => { seen.push(argv); return { ok: true, output: 'GBrain: before answering' }; };
    verifyTurnHook('claude-code', { run, platform: 'win32', bash: () => 'C:\\Program Files\\Git\\bin\\bash.exe' });
    expect(seen[0]?.[0]).toBe('C:\\Program Files\\Git\\bin\\bash.exe');
    seen.length = 0;
    verifyTurnHook('claude-code', { run, platform: 'linux' });
    expect(seen[0]?.[0]).toBe('sh');
  });
});
