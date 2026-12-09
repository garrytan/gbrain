/**
 * #10892 (part 2): Claude Code installed via npm updates itself by rewriting
 * its binary in place. A `claude` spawn that lands in that window fails with
 * ENOENT ("Executable not found in $PATH" or missing path) or ENOEXEC (Bun
 * throws synchronously from posix_spawn on a half-written binary) before the
 * child ever starts. Retry those two transient spawn failures with bounded
 * backoff while respecting AbortSignal and preserving non-transient errors.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import type { ChildProcess } from 'node:child_process';
import type { LanguageModelV2CallOptions } from '@ai-sdk/provider';
import {
  ClaudeCliLanguageModel,
  ClaudeCliProcessError,
  ClaudeCliSpawnError,
  DEFAULT_CLAUDE_CLI_SPAWN_RETRY_DELAYS_MS,
  claudeCliSpawnRetry,
} from '../src/core/ai/providers/claude-cli-language-model.ts';
import { spawn as realSpawn } from '../src/core/spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = mkdtempSync(join(tmpdir(), 'claude-cli-spawn-retry-10892-'));
const bin = join(dir, 'claude');
const runsPath = join(dir, 'runs');
const argvPath = join(dir, 'argv');

const SUCCESS_ENVELOPE = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'ok',
  stop_reason: 'end_turn',
  session_id: 'test-session',
  num_turns: 1,
  usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
};

const PROMPT = [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];

function errnoError(
  message: string,
  code?: string,
  extra?: { errno?: number; syscall?: string; spawnargs?: string[] },
): NodeJS.ErrnoException & { spawnargs?: string[] } {
  const err = new Error(message) as NodeJS.ErrnoException & { spawnargs?: string[] };
  if (code !== undefined) err.code = code;
  if (extra?.errno !== undefined) err.errno = extra.errno;
  if (extra?.syscall !== undefined) err.syscall = extra.syscall;
  if (extra?.spawnargs !== undefined) err.spawnargs = extra.spawnargs;
  return err;
}

function makeFakeChild(hooks: {
  onEnd?: (child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }) => void;
  onKill?: (signal?: NodeJS.Signals | number) => void;
}): ChildProcess {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: EventEmitter & { write: () => boolean; end: () => void };
    kill: (signal?: NodeJS.Signals | number) => boolean;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), {
    write: () => true,
    end: () => {
      queueMicrotask(() => hooks.onEnd?.(child));
    },
  });
  child.kill = (signal?: NodeJS.Signals | number) => {
    hooks.onKill?.(signal);
    return true;
  };
  return child as unknown as ChildProcess;
}

function fakeSuccessChild(): ChildProcess {
  return makeFakeChild({
    onEnd: (child) => {
      child.stdout.emit('data', JSON.stringify(SUCCESS_ENVELOPE) + '\n');
      child.emit('close', 0, null);
    },
  });
}

function fakeAsyncErrorChild(err: Error, alsoEmitClose = true): ChildProcess {
  return makeFakeChild({
    onEnd: (child) => {
      child.emit('error', err);
      if (alsoEmitClose) child.emit('close', -2, null);
    },
  });
}

function fakeProcessFailureChild(exitCode: number, stdout: string, stderr = ''): ChildProcess {
  return makeFakeChild({
    onEnd: (child) => {
      if (stdout) child.stdout.emit('data', stdout);
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', exitCode, null);
    },
  });
}

function installStubClaude(exitCode = 0, version = '2.1.334 (Claude Code)', targetBin = bin): void {
  writeFileSync(
    targetBin,
    [
      '#!/bin/sh',
      `if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi`,
      `echo run >> "${runsPath}"`,
      `: > "${argvPath}"`,
      `for a in "$@"; do printf '[%s]\n' "$a" >> "${argvPath}"; done`,
      'cat > /dev/null',
      exitCode === 0 ? `echo '${JSON.stringify(SUCCESS_ENVELOPE)}'` : `echo boom >&2; exit ${exitCode}`,
    ].join('\n') + '\n',
  );
  chmodSync(targetBin, 0o755);
}

function generate(
  abortSignal?: AbortSignal,
  extraEnv: Record<string, string | undefined> = { GBRAIN_CLAUDE_CLI_BIN: bin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: '1' },
) {
  return withEnv(extraEnv, () =>
    new ClaudeCliLanguageModel('claude-sonnet-5-5').doGenerate({ prompt: PROMPT, abortSignal } as LanguageModelV2CallOptions));
}

const stubRuns = () => (existsSync(runsPath) ? readFileSync(runsPath, 'utf8').split('\n').filter(Boolean).length : 0);

beforeAll(() => {
  expect(DEFAULT_CLAUDE_CLI_SPAWN_RETRY_DELAYS_MS).toEqual([1_000, 2_000, 5_000, 10_000]);
});

afterEach(() => {
  claudeCliSpawnRetry.delaysMs = DEFAULT_CLAUDE_CLI_SPAWN_RETRY_DELAYS_MS;
  claudeCliSpawnRetry.spawn = undefined;
  rmSync(bin, { force: true });
  rmSync(runsPath, { force: true });
  rmSync(argvPath, { force: true });
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('claude-cli spawn retry — deterministic unit cases (#10892)', () => {
  test('sync ENOEXEC throw followed by success retries and resolves', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      if (attempts === 1) throw errnoError("ENOEXEC: unknown error, posix_spawn '/usr/local/bin/claude'", 'ENOEXEC');
      return fakeSuccessChild();
    }) as typeof realSpawn;

    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(attempts).toBe(2);
  });

  test('sync ENOENT throw followed by success retries and resolves', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      if (attempts === 1) throw errnoError('Executable not found in $PATH: "claude"', 'ENOENT');
      return fakeSuccessChild();
    }) as typeof realSpawn;

    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(attempts).toBe(2);
  });

  test('async ENOENT error event (with Bun trailing close) retries and resolves', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      if (attempts === 1) return fakeAsyncErrorChild(errnoError('Executable not found in $PATH: "claude"', 'ENOENT'), true);
      return fakeSuccessChild();
    }) as typeof realSpawn;

    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(attempts).toBe(2);
  });

  test('async ENOEXEC error event retries and resolves', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      if (attempts === 1) return fakeAsyncErrorChild(errnoError("ENOEXEC: format error, posix_spawn 'claude'", 'ENOEXEC'));
      return fakeSuccessChild();
    }) as typeof realSpawn;

    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(attempts).toBe(2);
  });

  test('async Executable not found in $PATH error without errno code still retries', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      if (attempts === 1) return fakeAsyncErrorChild(errnoError('Executable not found in $PATH: "claude"'));
      return fakeSuccessChild();
    }) as typeof realSpawn;

    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(attempts).toBe(2);
  });

  test('mixed transient ENOENT then ENOEXEC recovers within retry budget', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1, 1];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      if (attempts === 1) return fakeAsyncErrorChild(errnoError('Executable not found in $PATH: "claude"', 'ENOENT'));
      if (attempts === 2) throw errnoError("ENOEXEC: unknown error, posix_spawn 'claude'", 'ENOEXEC');
      return fakeSuccessChild();
    }) as typeof realSpawn;

    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(attempts).toBe(3);
  });

  test('exhausted ENOENT retries reject with ClaudeCliSpawnError carrying errno/syscall without leaking spawnargs', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    const canary = 'SYSTEM_PROMPT_CANARY_10892_DO_NOT_LEAK';
    const raw = errnoError('Executable not found in $PATH: "claude"', 'ENOENT', {
      errno: -2,
      syscall: 'posix_spawn',
      spawnargs: ['claude', '--system-prompt', canary],
    });
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      return fakeAsyncErrorChild(raw);
    }) as typeof realSpawn;

    let caught: unknown;
    try {
      await withEnv({ GBRAIN_CLAUDE_CLI_BIN: bin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: '1' }, () =>
        new ClaudeCliLanguageModel('claude-sonnet-5-5').doGenerate({
          prompt: [{ role: 'system', content: canary }, ...PROMPT],
        } as LanguageModelV2CallOptions));
    } catch (err) {
      caught = err;
    }
    expect(attempts).toBe(3);
    expect(caught).toBeInstanceOf(ClaudeCliSpawnError);
    const spawnErr = caught as ClaudeCliSpawnError;
    expect(spawnErr.code).toBe('ENOENT');
    expect(spawnErr.errno).toBe(-2);
    expect(spawnErr.syscall).toBe('posix_spawn');
    expect(spawnErr.message).toContain('claude-cli spawn failed:');
    expect(spawnErr.cause).toBeUndefined();
    expect(inspect(spawnErr, { depth: 5, showHidden: true })).not.toContain(canary);
  });

  test('exhausted sync ENOEXEC retries reject with ClaudeCliSpawnError carrying errno/syscall without cause leak', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    const canary = 'SYNC_SYSTEM_PROMPT_CANARY_10892';
    const raw = errnoError("ENOEXEC: unknown error, posix_spawn 'claude'", 'ENOEXEC', {
      errno: -8,
      syscall: 'posix_spawn',
      spawnargs: ['claude', '--system-prompt', canary],
    });
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      throw raw;
    }) as typeof realSpawn;

    let caught: unknown;
    try {
      await generate();
    } catch (err) {
      caught = err;
    }
    expect(attempts).toBe(3);
    expect(caught).toBeInstanceOf(ClaudeCliSpawnError);
    const spawnErr = caught as ClaudeCliSpawnError;
    expect(spawnErr.code).toBe('ENOEXEC');
    expect(spawnErr.errno).toBe(-8);
    expect(spawnErr.syscall).toBe('posix_spawn');
    expect(spawnErr.message).toContain('claude-cli spawn failed:');
    expect(spawnErr.cause).toBeUndefined();
    expect(inspect(spawnErr, { depth: 5, showHidden: true })).not.toContain(canary);
  });

  test('non-transient EACCES (async and sync) fails immediately without retrying', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let asyncAttempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      asyncAttempts++;
      return fakeAsyncErrorChild(errnoError("EACCES: permission denied, posix_spawn '/tmp/ENOENT/claude'", 'EACCES'));
    }) as typeof realSpawn;

    let caughtAsync: unknown;
    try {
      await generate();
    } catch (err) {
      caughtAsync = err;
    }
    expect(asyncAttempts).toBe(1);
    expect(caughtAsync).toBeInstanceOf(ClaudeCliSpawnError);
    expect((caughtAsync as ClaudeCliSpawnError).code).toBe('EACCES');

    let syncAttempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      syncAttempts++;
      throw errnoError("EACCES: permission denied, posix_spawn 'claude'", 'EACCES');
    }) as typeof realSpawn;

    let caughtSync: unknown;
    try {
      await generate();
    } catch (err) {
      caughtSync = err;
    }
    expect(syncAttempts).toBe(1);
    expect(caughtSync).toBeInstanceOf(ClaudeCliSpawnError);
    expect((caughtSync as ClaudeCliSpawnError).code).toBe('EACCES');
  });

  test('auth/process error from a started child is never retried', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    const authEnvelope = JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      api_error_status: 401,
      result: 'Failed to authenticate: OAuth session expired and could not be refreshed',
      stop_reason: null,
      session_id: 's1',
      num_turns: 0,
    });
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      return fakeProcessFailureChild(1, authEnvelope);
    }) as typeof realSpawn;

    let caught: unknown;
    try {
      await generate();
    } catch (err) {
      caught = err;
    }
    expect(attempts).toBe(1);
    expect(caught).toBeInstanceOf(ClaudeCliProcessError);
    expect((caught as ClaudeCliProcessError).apiErrorStatus).toBe(401);
  });

  test('already-aborted signal rejects immediately without spawning', async () => {
    claudeCliSpawnRetry.delaysMs = [60_000];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      return fakeSuccessChild();
    }) as typeof realSpawn;

    const ac = new AbortController();
    ac.abort();
    await expect(generate(ac.signal)).rejects.toThrow('claude-cli adapter aborted');
    expect(attempts).toBe(0);
  });

  test('AbortController.abort during backoff ends immediately without hanging or retrying', async () => {
    claudeCliSpawnRetry.delaysMs = [60_000];
    let attempts = 0;
    const ac = new AbortController();
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      setTimeout(() => ac.abort(), 25);
      return fakeAsyncErrorChild(errnoError('Executable not found in $PATH: "claude"', 'ENOENT'));
    }) as typeof realSpawn;

    const started = Date.now();
    await expect(generate(ac.signal)).rejects.toThrow('claude-cli adapter aborted');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(attempts).toBe(1);
  });

  test('AbortSignal.timeout during backoff ends immediately and preserves TimeoutError', async () => {
    claudeCliSpawnRetry.delaysMs = [60_000];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      return fakeAsyncErrorChild(errnoError('Executable not found in $PATH: "claude"', 'ENOENT'));
    }) as typeof realSpawn;

    const started = Date.now();
    let caught: unknown;
    try {
      await generate(AbortSignal.timeout(50));
    } catch (err) {
      caught = err;
    }
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(attempts).toBe(1);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('TimeoutError');
  });

  test('abort during retried child execution kills the child with SIGTERM and stops', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    const killed: Array<NodeJS.Signals | number | undefined> = [];
    const ac = new AbortController();
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      if (attempts === 1) throw errnoError("ENOEXEC: unknown error, posix_spawn 'claude'", 'ENOEXEC');
      return makeFakeChild({
        onEnd: () => {
          setTimeout(() => ac.abort(), 15);
        },
        onKill: (sig) => {
          killed.push(sig);
        },
      });
    }) as typeof realSpawn;

    await expect(generate(ac.signal)).rejects.toThrow('claude-cli adapter aborted');
    expect(attempts).toBe(2);
    expect(killed).toEqual(['SIGTERM']);
  });

  test('exhausted code-less ENOEXEC error reports ENOEXEC rather than ENOENT', async () => {
    claudeCliSpawnRetry.delaysMs = [1];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      return fakeAsyncErrorChild(errnoError("ENOEXEC: unknown error, posix_spawn 'claude'"));
    }) as typeof realSpawn;

    let caught: unknown;
    try {
      await generate();
    } catch (err) {
      caught = err;
    }
    expect(attempts).toBe(2);
    expect(caught).toBeInstanceOf(ClaudeCliSpawnError);
    const spawnErr = caught as ClaudeCliSpawnError;
    expect(spawnErr.code).toBeUndefined();
    expect(spawnErr.retryable).toBe(true);
    expect(spawnErr.message).toContain('ENOEXEC');
    expect(spawnErr.message).not.toContain('ENOENT');
  });

  test('ERR_INVALID_ARG_VALUE with prompt text in raw message never leaks prompt and does not retry', async () => {
    claudeCliSpawnRetry.delaysMs = [1, 1];
    let attempts = 0;
    const canary = 'NUL_PROMPT_SECRET_CANARY_10892';
    claudeCliSpawnRetry.spawn = (() => {
      attempts++;
      throw errnoError(
        `The argument 'args[1]' must be a string without null bytes. Received '${canary}\\x00tail'`,
        'ERR_INVALID_ARG_VALUE',
      );
    }) as typeof realSpawn;

    let caught: unknown;
    try {
      await generate();
    } catch (err) {
      caught = err;
    }
    expect(attempts).toBe(1);
    expect(caught).toBeInstanceOf(ClaudeCliSpawnError);
    const spawnErr = caught as ClaudeCliSpawnError;
    expect(spawnErr.code).toBe('ERR_INVALID_ARG_VALUE');
    expect(spawnErr.retryable).toBe(false);
    expect(spawnErr.message).not.toContain(canary);
    expect(inspect(spawnErr, { depth: 5, showHidden: true })).not.toContain(canary);
  });
});

describe.skipIf(process.platform === 'win32')('claude-cli spawn retry — real POSIX spawn path (#10892)', () => {
  test('real ENOENT on spawn recovers once binary is installed', async () => {
    claudeCliSpawnRetry.delaysMs = [10, 10];
    let attempts = 0;
    claudeCliSpawnRetry.spawn = ((command: string, args: readonly string[], options: Parameters<typeof realSpawn>[2]) => {
      attempts++;
      const child = realSpawn(command, args, options);
      if (attempts === 1) {
        child.once('error', () => installStubClaude());
      }
      return child;
    }) as typeof realSpawn;

    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(attempts).toBe(2);
    expect(stubRuns()).toBe(1);
  });

  test('real ENOEXEC from a half-written binary recovers once replaced', async () => {
    claudeCliSpawnRetry.delaysMs = [10, 10];
    writeFileSync(bin, 'half-written binary\n');
    chmodSync(bin, 0o755);
    let attempts = 0;
    claudeCliSpawnRetry.spawn = ((command: string, args: readonly string[], options: Parameters<typeof realSpawn>[2]) => {
      attempts++;
      try {
        return realSpawn(command, args, options);
      } catch (err) {
        if (attempts === 1) installStubClaude();
        throw err;
      }
    }) as typeof realSpawn;

    const out = await generate();
    expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(attempts).toBe(2);
    expect(stubRuns()).toBe(1);
  });

  test('real ENOENT during --version probe retries and passes --setting-sources once installed', async () => {
    const probeBin = join(dir, 'claude-probe-enoent');
    claudeCliSpawnRetry.delaysMs = [40, 80, 160, 320];
    const timer = setTimeout(() => installStubClaude(0, '2.1.334 (Claude Code)', probeBin), 10);
    try {
      const out = await generate(undefined, { GBRAIN_CLAUDE_CLI_BIN: probeBin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: undefined });
      expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(stubRuns()).toBe(1);
      const argv = readFileSync(argvPath, 'utf8').trimEnd().split('\n').map(l => l.slice(1, -1));
      expect(argv).toContain('--setting-sources');
    } finally {
      clearTimeout(timer);
      rmSync(probeBin, { force: true });
    }
  });

  test('real missing binary exhausts retries and rejects with ClaudeCliSpawnError', async () => {
    claudeCliSpawnRetry.delaysMs = [5, 5];
    let caught: unknown;
    try {
      await generate();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ClaudeCliSpawnError);
    expect((caught as ClaudeCliSpawnError).code).toBe('ENOENT');
    expect((caught as ClaudeCliSpawnError).message).toMatch(/claude-cli spawn failed/);
  });

  test('real EACCES (non-executable file) fails immediately without retrying', async () => {
    claudeCliSpawnRetry.delaysMs = [60_000];
    writeFileSync(bin, '#!/bin/sh\necho hi\n');
    chmodSync(bin, 0o644);
    const started = Date.now();
    let caught: unknown;
    try {
      await generate();
    } catch (err) {
      caught = err;
    }
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(caught).toBeInstanceOf(ClaudeCliSpawnError);
    expect((caught as ClaudeCliSpawnError).code).toBe('EACCES');
  });

  test('real stub that starts and exits 1 is not retried', async () => {
    claudeCliSpawnRetry.delaysMs = [10, 10];
    installStubClaude(1);
    await expect(generate()).rejects.toThrow(/claude-cli exited 1/);
    expect(stubRuns()).toBe(1);
  });

  test('real ENOENT, EACCES, and NUL-byte ERR_INVALID_ARG_VALUE never leak --system-prompt', async () => {
    claudeCliSpawnRetry.delaysMs = [];
    const canary = 'REAL_BUN_SPAWNARGS_CANARY_10892';
    const callWithSystemPrompt = (sysContent: string) =>
      withEnv({ GBRAIN_CLAUDE_CLI_BIN: bin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: '1' }, () =>
        new ClaudeCliLanguageModel('claude-sonnet-5-5').doGenerate({
          prompt: [{ role: 'system', content: sysContent }, ...PROMPT],
        } as LanguageModelV2CallOptions));

    let enoentErr: unknown;
    try {
      await callWithSystemPrompt(canary);
    } catch (err) {
      enoentErr = err;
    }
    expect(enoentErr).toBeInstanceOf(ClaudeCliSpawnError);
    expect((enoentErr as ClaudeCliSpawnError).code).toBe('ENOENT');
    expect((enoentErr as ClaudeCliSpawnError).message).not.toContain(canary);
    expect(inspect(enoentErr, { depth: 5, showHidden: true })).not.toContain(canary);

    writeFileSync(bin, '#!/bin/sh\necho hi\n');
    chmodSync(bin, 0o644);
    let eaccesErr: unknown;
    try {
      await callWithSystemPrompt(canary);
    } catch (err) {
      eaccesErr = err;
    }
    expect(eaccesErr).toBeInstanceOf(ClaudeCliSpawnError);
    expect((eaccesErr as ClaudeCliSpawnError).code).toBe('EACCES');
    expect((eaccesErr as ClaudeCliSpawnError).message).not.toContain(canary);
    expect(inspect(eaccesErr, { depth: 5, showHidden: true })).not.toContain(canary);

    installStubClaude();
    let nulErr: unknown;
    try {
      await callWithSystemPrompt(`${canary}\0tail`);
    } catch (err) {
      nulErr = err;
    }
    expect(nulErr).toBeInstanceOf(ClaudeCliSpawnError);
    expect((nulErr as ClaudeCliSpawnError).code).toBe('ERR_INVALID_ARG_VALUE');
    expect((nulErr as ClaudeCliSpawnError).message).not.toContain(canary);
    expect(inspect(nulErr, { depth: 5, showHidden: true })).not.toContain(canary);
  });

  test('warm version cache from pre-2.1.314 CLI re-probes on spawn retry after upgrade', async () => {
    const upgradeBin = join(dir, 'claude-warm-upgrade');
    try {
      installStubClaude(0, '2.1.313 (Claude Code)', upgradeBin);
      await generate(undefined, { GBRAIN_CLAUDE_CLI_BIN: upgradeBin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: undefined });
      const oldArgv = readFileSync(argvPath, 'utf8').trimEnd().split('\n').map(l => l.slice(1, -1));
      expect(oldArgv).not.toContain('--setting-sources');

      rmSync(upgradeBin, { force: true });
      claudeCliSpawnRetry.delaysMs = [10, 10];
      let attempts = 0;
      claudeCliSpawnRetry.spawn = ((command: string, args: readonly string[], options: Parameters<typeof realSpawn>[2]) => {
        attempts++;
        const child = realSpawn(command, args, options);
        if (attempts === 1) {
          child.once('error', () => installStubClaude(0, '2.1.334 (Claude Code)', upgradeBin));
        }
        return child;
      }) as typeof realSpawn;

      const out = await generate(undefined, { GBRAIN_CLAUDE_CLI_BIN: upgradeBin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: undefined });
      expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(attempts).toBe(2);
      const newArgv = readFileSync(argvPath, 'utf8').trimEnd().split('\n').map(l => l.slice(1, -1));
      expect(newArgv).toContain('--setting-sources');
    } finally {
      rmSync(upgradeBin, { force: true });
    }
  });

  test('warm >=2.1.314 CLI never drops --setting-sources when retry probe still hits ENOENT', async () => {
    const isoBin = join(dir, 'claude-preserve-isolation');
    try {
      // 1. Warm the cache with 2.1.334 -> --setting-sources is passed.
      installStubClaude(0, '2.1.334 (Claude Code)', isoBin);
      await generate(undefined, { GBRAIN_CLAUDE_CLI_BIN: isoBin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: undefined });
      expect(readFileSync(argvPath, 'utf8')).toContain('--setting-sources');

      // 2. Delete binary during npm update; attempt 0 spawn fails ENOENT, attempt 1 --version
      // probe STILL sees ENOENT (retried without spawning --print!), and binary returns before attempt 2.
      rmSync(isoBin, { force: true });
      claudeCliSpawnRetry.delaysMs = [20, 80, 160, 320];
      const spawnArgvs: string[][] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      claudeCliSpawnRetry.spawn = ((command: string, args: readonly string[], options: Parameters<typeof realSpawn>[2]) => {
        spawnArgvs.push([...args]);
        const child = realSpawn(command, args, options);
        if (spawnArgvs.length === 1) {
          // Wait past attempt 1 (20ms) so attempt 1 hits ENOENT in --version probe, then reinstall before attempt 2.
          timer = setTimeout(() => installStubClaude(0, '2.1.335 (Claude Code)', isoBin), 45);
        }
        return child;
      }) as typeof realSpawn;

      try {
        const out = await generate(undefined, { GBRAIN_CLAUDE_CLI_BIN: isoBin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: undefined });
        expect(out.content).toEqual([{ type: 'text', text: 'ok' }]);
        expect(spawnArgvs.length).toBe(2);
        for (const args of spawnArgvs) {
          expect(args).toContain('--setting-sources');
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    } finally {
      rmSync(isoBin, { force: true });
    }
  });

  test('inconclusive --version probe (unparseable exit 0) during retry never overwrites a cached >=2.1.314 capability', async () => {
    const keepBin = join(dir, 'claude-keep-isolation');
    try {
      // 1. Warm the cache with 2.1.334 -> --setting-sources is passed.
      installStubClaude(0, '2.1.334 (Claude Code)', keepBin);
      await generate(undefined, { GBRAIN_CLAUDE_CLI_BIN: keepBin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: undefined });
      expect(readFileSync(argvPath, 'utf8')).toContain('--setting-sources');

      // 2. Simulate spawn ENOENT followed by a retry where --version prints garbled output
      // (exit 0, version === null) mid-update, then verify both the retried call AND a later
      // call keep --setting-sources instead of permanently caching takes=false.
      rmSync(keepBin, { force: true });
      claudeCliSpawnRetry.delaysMs = [10, 10];
      let attempts = 0;
      claudeCliSpawnRetry.spawn = ((command: string, args: readonly string[], options: Parameters<typeof realSpawn>[2]) => {
        attempts++;
        const child = realSpawn(command, args, options);
        if (attempts === 1) {
          child.once('error', () => installStubClaude(0, 'partial-update-garbage', keepBin));
        }
        return child;
      }) as typeof realSpawn;

      const retried = await generate(undefined, { GBRAIN_CLAUDE_CLI_BIN: keepBin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: undefined });
      expect(retried.content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(attempts).toBe(2);
      expect(readFileSync(argvPath, 'utf8')).toContain('--setting-sources');

      // 3. Subsequent call after cache survived must still pass --setting-sources.
      claudeCliSpawnRetry.spawn = undefined;
      await generate(undefined, { GBRAIN_CLAUDE_CLI_BIN: keepBin, GBRAIN_CLAUDE_CLI_USER_SETTINGS: undefined });
      expect(readFileSync(argvPath, 'utf8')).toContain('--setting-sources');
    } finally {
      rmSync(keepBin, { force: true });
    }
  });
});
