/**
 * An explicit empty positional argument to `gbrain errors` must fail as invalid_params (exit 2),
 * never fall through to listing the full catalogue (#11156).
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function runErrorsCli(extraArgs: string[]): { exitCode: number; json: Record<string, unknown> | null } {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-errors-empty-'));
  try {
    const proc = Bun.spawnSync([process.execPath, 'src/cli.ts', 'errors', ...extraArgs], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: home, GBRAIN_HOME: home },
    });
    let json: Record<string, unknown> | null = null;
    try { json = JSON.parse(proc.stdout.toString()) as Record<string, unknown>; } catch { /* asserted by caller */ }
    return { exitCode: proc.exitCode, json };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('gbrain errors positional empty string handling (#11156)', () => {
  test('explicit empty string returns invalid_params with exit code 2', () => {
    const res = runErrorsCli(['', '--json']);
    expect(res.exitCode).toBe(2);
    expect(res.json?.code).toBe('invalid_params');
    expect(res.json?.codes).toBeUndefined();
  });

  test('omitting the positional argument still returns the catalogue with exit code 0', () => {
    const res = runErrorsCli(['--json']);
    expect(res.exitCode).toBe(0);
    expect(Array.isArray(res.json?.codes)).toBe(true);
    expect((res.json?.codes as unknown[]).length).toBeGreaterThan(0);
  });
});
