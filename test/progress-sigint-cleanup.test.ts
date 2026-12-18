/**
 * Ctrl-C on a command that owns no SIGINT handler runs the exit path's cleanup pass before the process ends.
 *
 * 1. Protects: when the shared progress reporter's handler is the only SIGINT listener (gbrain import, embed,
 *    extract and the other bulk commands), Ctrl-C ends the process through process-cleanup's pass, as SIGTERM does,
 *    so the DB locks it registered (the source filesystem lock of an import, the embed backfill lock) are released
 *    and an immediate rerun is not refused as "held by another process" or skipped as "another backfill is already
 *    running". The process still dies by SIGINT, so a calling shell script stops too. A command with its own SIGINT
 *    handler keeps it: the pass does not run behind it.
 * 2. Fails when: the reporter re-raises SIGINT without the pass, so registered cleanups never run on Ctrl-C.
 * 3. Real child processes and real signals; no database (a registered cleanup stands for the lock release).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..');
const dir = mkdtempSync(join(tmpdir(), 'gbrain-sigint-cleanup-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let runs = 0;

/** Runs `script` in a child, sends it SIGINT once it prints READY; `released` says whether its registered cleanup ran. */
async function sigintChild(script: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; released: boolean }> {
  const marker = join(dir, `released-${++runs}`);
  const proc = spawn(process.execPath, ['-e', script], { cwd: REPO, env: { ...process.env, FORCE_COLOR: '0', CLEANUP_MARKER: marker }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  proc.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })));
  for (let i = 0; !stdout.includes('READY\n'); i++) {
    if (i > 300) { proc.kill('SIGKILL'); throw new Error(`child never became ready: ${stdout} ${stderr}`); }
    await new Promise(r => setTimeout(r, 20));
  }
  proc.kill('SIGINT');
  const timer = setTimeout(() => proc.kill('SIGKILL'), 10_000);
  const result = await exited;
  clearTimeout(timer);
  return { ...result, stdout, stderr, released: existsSync(marker) };
}

const CHILD_PRELUDE = `
  const { createProgress } = await import('./src/core/progress.ts');
  const { registerCleanup } = await import('./src/core/process-cleanup.ts');
  registerCleanup('fixture-lock', async () => { (await import('node:fs')).writeFileSync(process.env.CLEANUP_MARKER, 'released'); });
`;

describe('Ctrl-C on a command without its own SIGINT handler', () => {
  test('runs the registered cleanups, then still dies by SIGINT', async () => {
    const result = await sigintChild(`${CHILD_PRELUDE}
      const progress = createProgress({ mode: 'json' });
      progress.start('sigint_cleanup', 1);
      process.stdout.write('READY\\n');
      setInterval(() => {}, 1000);
    `);
    expect(result.released).toBe(true);
    expect(result.signal).toBe('SIGINT');
    expect(result.stderr).toContain('"event":"abort"');
  }, 20_000);

  test('a command that owns SIGINT keeps it: the cleanup pass does not run behind its handler', async () => {
    const result = await sigintChild(`${CHILD_PRELUDE}
      process.once('SIGINT', () => { process.stdout.write('HANDLED\\n'); setTimeout(() => process.exit(0), 50); });
      const progress = createProgress({ mode: 'json' });
      progress.start('sigint_owned', 1);
      process.stdout.write('READY\\n');
      setInterval(() => {}, 1000);
    `);
    expect(result.stdout).toContain('HANDLED');
    expect(result.released).toBe(false);
    expect(result.code).toBe(0);
  }, 20_000);
});
