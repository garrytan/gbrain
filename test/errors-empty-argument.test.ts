import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('an explicit empty error code is rejected, not treated as a catalogue request', () => {
  const home = mkdtempSync(join(tmpdir(), 'errors-empty-'));
  try {
    const result = Bun.spawnSync([process.execPath, 'src/cli.ts', 'errors', '', '--json'], {
      cwd: process.cwd(),
      env: { HOME: home, GBRAIN_HOME: home },
    });
    let output: Record<string, unknown> | null = null;
    try { output = JSON.parse(result.stdout.toString()) as Record<string, unknown>; } catch { /* asserted below */ }
    expect(output?.codes).toBeUndefined();
    expect(result.exitCode).toBe(2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
