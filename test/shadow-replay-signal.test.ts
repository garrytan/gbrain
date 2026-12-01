/**
 * The nightly replay's SIGTERM stop survives the CLI's process-wide signal handler.
 *
 * Protects: under the handlers cli.ts installs, one SIGTERM reaches the replay's stop handler once (the seed then stops
 * at its next checkpoint and reports seed_partial) instead of the generic handler's cleanup and exit 143, which would
 * cut an import call short and leave the replay lock behind. Runs in a child process, so no handler reaches this runner.
 */
import { expect, test } from 'bun:test';
import { join } from 'node:path';

test('one SIGTERM under the CLI signal handlers reaches the replay stop handler once and does not exit 143', async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'helpers', 'shadow-replay-signal-child.ts'), '1500'], { stdout: 'pipe', stderr: 'pipe' });
  const reader = child.stdout.getReader();
  let out = '';
  while (!out.includes('READY')) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  expect(out).toContain('READY');
  child.kill('SIGTERM');
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  const code = await child.exited;
  expect({ code, out: out.trim().split('\n') }).toEqual({ code: 0, out: ['READY', 'STOP 1', 'DONE 1'] });
}, 30_000);
