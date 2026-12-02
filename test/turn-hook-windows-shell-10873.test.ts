/**
 * #10873: verifyTurnHook runs through Git Bash on Windows instead of bare `sh`,
 * and fails cleanly with an actionable Git Bash message when bash.exe is absent.
 *
 * 1. Protects: Windows `gbrain setup` hook verification uses `gitBashPath()`
 *    instead of crashing with `ENOENT uv_spawn 'sh'`, and preserves Windows
 *    runtime environment variables while keeping provider keys stripped.
 * 2. Fails when: `verifyTurnHook` spawns `['sh', '-c', ...]` on `win32`, ignores
 *    a missing Git Bash binary, or drops Windows profile/system env keys.
 * 3. Why existing coverage misses it: `test/turn-hook-install-paths.test.ts` runs
 *    on POSIX with default `sh` and never exercises `platform: 'win32'`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { codexSetupTrustEntry, writeCodexSetupHooks } from '../src/core/bootstrap/codex-hooks.ts';
import { appendCodexTomlTable } from '../src/core/bootstrap/codex-toml.ts';
import { codexTurnRuleGroup, syncTurnRuleHook } from '../src/core/setup/turn-hook.ts';
import { hookEnv, verifyTurnHook } from '../src/core/setup/turn-hook-check.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function setupWiredHome(harness: 'claude-code' | 'codex') {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-win-turn-hook-'));
  roots.push(root);
  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, 'gbrain');
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`);
  chmodSync(bin, 0o755);
  const env: Record<string, string | undefined> = {
    HOME: home,
    USERPROFILE: home,
    GBRAIN_HOME: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    GBRAIN_HOOKS: undefined,
    GBRAIN_AGENT_INSTRUCTIONS: undefined,
  };
  return { home, bin, env };
}

describe('#10873 verifyTurnHook Windows Git Bash shell selection', () => {
  test('claude-code on win32 runs the hook through gitBashPath instead of bare sh', async () => {
    const { home, bin, env } = setupWiredHome('claude-code');
    await withEnv(env, async () => {
      const wired = syncTurnRuleHook({
        harness: 'claude-code',
        gbrainBin: bin,
        gbrainHome: home,
        rerun: 'gbrain setup claude-code',
      });
      expect(wired.action).toBe('write');

      const invocations: Array<{ argv: string[]; stdin?: string }> = [];
      const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
      const verdict = verifyTurnHook('claude-code', {
        platform: 'win32',
        bash: () => gitBash,
        run: (argv, stdin) => {
          invocations.push({ argv, stdin });
          return { ok: true, output: 'GBrain: before answering, check memory.' };
        },
      });

      expect(verdict.ok).toBe(true);
      expect(verdict.reason).toBe('ran');
      expect(invocations).toHaveLength(1);
      expect(invocations[0]!.argv[0]).toBe(gitBash);
      expect(invocations[0]!.argv[1]).toBe('-c');
      expect(invocations[0]!.argv[2]).toContain('hook user-prompt');
    });
  });

  test('claude-code on win32 fails cleanly without spawning when Git Bash is missing', async () => {
    const { home, bin, env } = setupWiredHome('claude-code');
    await withEnv(env, async () => {
      syncTurnRuleHook({
        harness: 'claude-code',
        gbrainBin: bin,
        gbrainHome: home,
        rerun: 'gbrain setup claude-code',
      });

      let called = false;
      const verdict = verifyTurnHook('claude-code', {
        platform: 'win32',
        bash: () => null,
        run: () => {
          called = true;
          return { ok: true, output: 'GBrain: before answering' };
        },
      });

      expect(called).toBe(false);
      expect(verdict.ok).toBe(false);
      expect(verdict.reason).toBe('hook_failed');
      expect(verdict.message).toContain('Git Bash');
      expect(verdict.message).toContain('CLAUDE_CODE_GIT_BASH_PATH');
    });
  });

  test('POSIX keeps sh and does not consult bash resolver', async () => {
    const { home, bin, env } = setupWiredHome('claude-code');
    await withEnv(env, async () => {
      syncTurnRuleHook({
        harness: 'claude-code',
        gbrainBin: bin,
        gbrainHome: home,
        rerun: 'gbrain setup claude-code',
      });

      let bashChecked = false;
      const invocations: string[][] = [];
      const verdict = verifyTurnHook('claude-code', {
        platform: 'linux',
        bash: () => {
          bashChecked = true;
          return null;
        },
        run: (argv) => {
          invocations.push(argv);
          return { ok: true, output: 'GBrain: before answering' };
        },
      });

      expect(bashChecked).toBe(false);
      expect(verdict.ok).toBe(true);
      expect(invocations).toHaveLength(1);
      expect(invocations[0]![0]).toBe('sh');
      expect(invocations[0]![1]).toBe('-c');
    });
  });

  test('codex on win32 reports unsupported POSIX shell without invoking Git Bash or run', async () => {
    const { home, env } = setupWiredHome('codex');
    await withEnv(env, async () => {
      // Seed hooks.json + config.toml directly because syncTurnRuleHook
      // intentionally returns 'print' for Codex on Windows drive paths.
      const codexDir = join(home, '.codex');
      const hooksPath = join(codexDir, 'hooks.json');
      const configPath = join(codexDir, 'config.toml');
      mkdirSync(codexDir, { recursive: true });
      const group = codexTurnRuleGroup('/usr/local/bin/gbrain', home, '/usr/local/bin/gbrain-hook');
      const written = writeCodexSetupHooks(hooksPath, {
        want: { UserPromptSubmit: group },
        owned: new Set(),
        preserve: new Set(),
      });
      const trust = codexSetupTrustEntry(hooksPath, 'UserPromptSubmit', written.indexes.UserPromptSubmit!, group);
      appendCodexTomlTable(configPath, ['hooks', 'state', trust.key], { trusted_hash: trust.trusted_hash }, 'test trust');

      let bashCalled = false;
      let runCalled = false;
      const verdict = verifyTurnHook('codex', {
        platform: 'win32',
        bash: () => {
          bashCalled = true;
          return 'D:\\Tools\\Git\\bin\\bash.exe';
        },
        run: () => {
          runCalled = true;
          return { ok: true, output: 'GBrain: before answering' };
        },
      });
      expect(bashCalled).toBe(false);
      expect(runCalled).toBe(false);
      expect(verdict.ok).toBe(false);
      expect(verdict.reason).toBe('hook_failed');
      expect(verdict.message).toContain('without a POSIX shell');
      expect(verdict.message).not.toContain('Git Bash');
    });
  });

  test('hookEnv keeps Windows runtime keys case-insensitively while stripping provider keys', () => {
    const winEnv = hookEnv('win32', {
      Path: 'C:\\Program Files\\Git\\bin',
      USERPROFILE: 'C:\\Users\\alice-example',
      SystemRoot: 'C:\\Windows',
      APPDATA: 'C:\\Users\\alice-example\\AppData\\Roaming',
      ANTHROPIC_API_KEY: 'dummy-provider-value-a',
      OPENAI_API_KEY: 'dummy-provider-value-b',
    });
    expect(winEnv.Path).toBe('C:\\Program Files\\Git\\bin');
    expect(winEnv.USERPROFILE).toBe('C:\\Users\\alice-example');
    expect(winEnv.SystemRoot).toBe('C:\\Windows');
    expect(winEnv.APPDATA).toBe('C:\\Users\\alice-example\\AppData\\Roaming');
    expect(winEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(winEnv.OPENAI_API_KEY).toBeUndefined();

    const posixEnv = hookEnv('linux', {
      PATH: '/usr/bin:/bin',
      Path: 'ignored-on-posix',
      USERPROFILE: 'ignored-on-posix',
      ANTHROPIC_API_KEY: 'dummy-provider-value-a',
    });
    expect(posixEnv.PATH).toBe('/usr/bin:/bin');
    expect(posixEnv.Path).toBeUndefined();
    expect(posixEnv.USERPROFILE).toBeUndefined();
    expect(posixEnv.ANTHROPIC_API_KEY).toBeUndefined();
  });
});
