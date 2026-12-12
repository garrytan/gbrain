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

// INIT-OPTIONS (Astra 6.3 p9): init.ts parses --search-mode / --surface but never hands them to initRust.
test('TS reference: PGLite init persists an explicit --search-mode and pins --surface in its notices', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-audit-options-pg-');
  try {
    const r = await gbrain(home, ['init', '--pglite', '--db-only', '--no-embedding', '--non-interactive', '--search-mode', 'tokenmax', '--surface', 'verbs', '--json']);
    expect({ code: r.code, err: r.err }).toMatchObject({ code: 0 });
    expect(r.err).toContain('"phase":"search_mode_picker","mode":"tokenmax"');
    expect(r.out).toContain('--surface verbs');
    expect((await gbrain(home, ['config', 'get', 'search.mode'])).out.trim()).toBe('tokenmax');
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);

test.skipIf(!HAVE_ADDON)('Rust init honors explicit --search-mode and --surface or refuses them before writing anything', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-audit-options-rust-');
  try {
    const r = await gbrain(home, ['init', '--rust', '--db-only', '--no-embedding', '--non-interactive', '--search-mode', 'tokenmax', '--surface', 'verbs', '--json']);
    if (r.code !== 0) {
      // Acceptable alternative: a structured refusal before any mutation.
      expect(JSON.parse(r.out)).toMatchObject({ status: 'error' });
      expect(existsSync(join(home, '.gbrain/config.json'))).toBe(false);
      return;
    }
    expect(config(home)).toMatchObject({ engine: 'rust' });
    const mode = await gbrain(home, ['config', 'get', 'search.mode']);
    expect({ mode: mode.out.trim(), pickerLine: r.err.includes('"phase":"search_mode_picker","mode":"tokenmax"') })
      .toEqual({ mode: 'tokenmax', pickerLine: true });
    expect(r.out).toContain('--surface verbs');
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);
