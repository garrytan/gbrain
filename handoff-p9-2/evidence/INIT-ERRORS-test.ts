import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';

const cli = resolve(import.meta.dir, '../src/cli.ts');
const TARGET = detectAddonTarget();
const addon = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = existsSync(addon);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`Required Rust test addon ${addon} is unavailable`);

/** Black-box CLI run in an isolated HOME with no provider keys and no inherited environment. */
async function gbrain(home: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn(['bun', '--no-env-file', cli, ...args], {
    cwd: home, env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp',
      GBRAIN_RUST_ENGINE_ADDON: addon, GBRAIN_NO_ONBOARD_NUDGE: '1' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}
const config = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain/config.json'), 'utf8'));

// INIT-ERRORS (Astra 6.3 p9, should-fix): init-rust.ts throws a plain Error on a failed embedding preflight.
const BAD_DIMS = ['--embedding-model', 'openai:text-embedding-3-small', '--embedding-dimensions', '7', '--skip-embed-check', '--non-interactive', '--json'];

test('TS reference: PGLite init reports a failed embedding preflight as config_error/preflight_failed', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-audit-errors-pg-');
  try {
    const r = await gbrain(home, ['init', '--pglite', ...BAD_DIMS]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ status: 'error', reason: 'preflight_failed', code: 'config_error' });
    expect(existsSync(join(home, '.gbrain/config.json'))).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);

test.skipIf(!HAVE_ADDON)('Rust init reports a failed embedding preflight the same structured way', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-audit-errors-rust-');
  try {
    const r = await gbrain(home, ['init', '--rust', ...BAD_DIMS]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ status: 'error', reason: 'preflight_failed', code: 'config_error' });
    expect(existsSync(join(home, '.gbrain/config.json'))).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);
