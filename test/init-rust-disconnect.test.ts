import { test, expect } from 'bun:test';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const child = resolve(import.meta.dir, 'fixtures/init-rust-disconnect-child.ts');

/** initRust in an isolated HOME against a fake engine whose disconnect throws. */
async function run(mode: 'success' | 'primary'): Promise<{ result: string; configSaved: boolean }> {
  const home = mkdtempSync('/var/tmp/gbrain-init-rust-disconnect-');
  try {
    const p = Bun.spawn(['bun', '--no-env-file', child, mode, join(home, 'store.rust')], {
      cwd: home, env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp', GBRAIN_NO_ONBOARD_NUDGE: '1' }, stdout: 'pipe', stderr: 'pipe',
    });
    const [out] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { result: out.split('\n').find(l => l.startsWith('RESULT')) ?? out, configSaved: existsSync(join(home, '.gbrain/config.json')) };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

// INIT-ERRORS (Astra 6.3 p9): the unconditional finally-disconnect used to replace the init outcome.
test('a failing disconnect does not turn a successful Rust init into a failure', async () => {
  expect(await run('success')).toEqual({ result: 'RESULT ok', configSaved: true });
}, 60_000);

test('a failing disconnect does not replace the primary init error', async () => {
  expect(await run('primary')).toEqual({ result: 'RESULT error: primary failure', configSaved: false });
}, 60_000);
