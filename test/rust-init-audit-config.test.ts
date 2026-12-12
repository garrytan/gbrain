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

// INIT-CONFIG (Astra 6.3 p9): forced Rust init builds a fresh config object and saveConfig renames it over the old file.
function seedConfig(home: string): void {
  const dir = join(home, '.gbrain');
  Bun.spawnSync(['mkdir', '-p', dir]);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    engine: 'pglite', database_path: join(dir, 'brain.pglite'), embedding_disabled: true, schema_pack: 'gbrain-base-v2',
    mcp: { publish_skills: false },
    self_upgrade: { mode: 'auto', channel: 'alpha', mode_prompted: true },
    protocol_installed_at: '2026-01-01T00:00:00.000Z',
  }, null, 2) + '\n', { mode: 0o600 });
}
const UNRELATED = { mcp: { publish_skills: false }, self_upgrade: { mode: 'auto', channel: 'alpha', mode_prompted: true }, protocol_installed_at: '2026-01-01T00:00:00.000Z' };

test('TS reference: forced PGLite init keeps unrelated existing settings', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-audit-config-pg-');
  try {
    seedConfig(home);
    const r = await gbrain(home, ['init', '--pglite', '--force', '--path', join(home, 'new.pglite'), '--no-embedding', '--non-interactive', '--json']);
    expect({ code: r.code, err: r.err }).toMatchObject({ code: 0 });
    expect(config(home)).toMatchObject({ engine: 'pglite', database_path: join(home, 'new.pglite'), ...UNRELATED });
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);

test.skipIf(!HAVE_ADDON)('forced Rust init keeps unrelated existing settings, including explicit opt-outs', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-audit-config-rust-');
  try {
    seedConfig(home);
    const r = await gbrain(home, ['init', '--rust', '--force', '--path', join(home, 'new.rust'), '--no-embedding', '--non-interactive', '--json']);
    expect({ code: r.code, err: r.err }).toMatchObject({ code: 0 });
    const cfg = config(home);
    expect(cfg).toMatchObject({ engine: 'rust', database_path: join(home, 'new.rust'), embedding_disabled: true, ...UNRELATED });
    expect(cfg.database_url).toBeUndefined();
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);
