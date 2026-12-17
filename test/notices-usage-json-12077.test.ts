import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function notices(...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'notices-12077-'));
  try {
    const proc = Bun.spawnSync([process.execPath, 'src/cli.ts', 'notices', ...args, '--json'], {
      env: { ...process.env, GBRAIN_HOME: home },
    });
    let doc: any = null;
    try { doc = JSON.parse(proc.stdout.toString()); } catch { /* captured as null */ }
    return { exit: proc.exitCode, doc };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

for (const args of [[], ['mute'], ['week1', 'other']]) {
  test(`notices ${args.join(' ')} --json returns one usage error document`, () => {
    const r = notices(...args);
    expect(r.exit).toBe(2);
    expect(JSON.stringify(r.doc)).toContain('invalid_params');
  });
}

test('notices list --json keeps its success document', () => {
  const r = notices('list');
  expect(r.exit).toBe(0);
  expect(Array.isArray(r.doc?.muted)).toBe(true);
});
