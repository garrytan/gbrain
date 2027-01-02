/**
 * Shared test harness for the Mount/Init Privacy & Credential-Leak Safety Wave
 * serial suites (mount-init-safety-wave*.serial.test.ts).
 */
import { test as testRaw, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export function test(name: string, fn: () => void | Promise<unknown>, timeoutMs = 120_000): void {
  testRaw(name, fn, timeoutMs);
}

export const REPO_ROOT = resolve(import.meta.dir, '..', '..');
export const CLI = join(REPO_ROOT, 'src', 'cli.ts');

export function createTempDirFactory(): {
  mktmp: (prefix?: string) => string;
  cleanup: () => void;
} {
  const cleanupDirs: string[] = [];
  return {
    mktmp(prefix = 'gbrain-safety-wave-'): string {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      cleanupDirs.push(dir);
      return dir;
    },
    cleanup(): void {
      while (cleanupDirs.length > 0) {
        const dir = cleanupDirs.pop();
        if (!dir) continue;
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      }
    },
  };
}

export interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runCli(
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

export function parseJsonStdout(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  expect(trimmed.length).toBeGreaterThan(0);
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    return JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>;
  }
}
