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

/** Every `gbrain init ...` command an init transcript tells the user to run, with the model placeholder filled in. */
function advertisedInitCommands(stderr: string): string[][] {
  return [...stderr.matchAll(/`(gbrain init [^`]*)`/g)].map(m => m[1].replace('<id>', 'openai:text-embedding-3-small').split(/\s+/).slice(1));
}

// INIT-ROUTING (Astra 6.3 p9): keyless guidance is shared with PGLite and tells a Rust brain to run `--force --pglite`.
test('TS reference: keyless PGLite init advertises an upgrade that keeps the PGLite engine', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-audit-routing-pg-');
  try {
    const r = await gbrain(home, ['init', '--pglite', '--non-interactive', '--json']);
    expect({ code: r.code, err: r.err }).toMatchObject({ code: 0 });
    const cmds = advertisedInitCommands(r.err);
    expect(cmds.length).toBeGreaterThan(0);
    for (const c of cmds) expect(c.includes('--rust') || c.includes('--supabase') || c.includes('--url')).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);

test.skipIf(!HAVE_ADDON)('keyless Rust init never advertises a command that moves the brain off the Rust store', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-audit-routing-rust-');
  try {
    const r = await gbrain(home, ['init', '--rust', '--non-interactive', '--json']);
    expect({ code: r.code, err: r.err }).toMatchObject({ code: 0 });
    const before = config(home);
    expect(before).toMatchObject({ engine: 'rust', embedding_disabled: true });
    // Following any advertised init command keeps the configured engine and store path (or refuses).
    for (const cmd of advertisedInitCommands(r.err)) {
      const f = await gbrain(home, [...cmd, '--skip-embed-check', '--non-interactive', '--json']);
      expect({ cmd: cmd.join(' '), engine: config(home).engine, path: config(home).database_path, code: f.code })
        .toMatchObject({ cmd: cmd.join(' '), engine: 'rust', path: before.database_path });
    }
    // The guidance must be engine-specific: no other engine selector for a Rust brain.
    expect(r.err).not.toContain('--pglite');
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 180_000);
