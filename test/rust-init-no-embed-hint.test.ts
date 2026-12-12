import { test, expect } from 'bun:test';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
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
      GBRAIN_RUST_ENGINE_ADDON: addon, GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_INIT_SKIP_FIRST_RUN: '1' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

const DEFERRED = /^  --no-embedding: deferred setup — .*$/m;
const NO_EMBEDDING = ['--no-embedding', '--non-interactive'];

// NO-EMBED-HINT (Astra 6.3 p9): `init --rust --no-embedding` printed no deferred-setup line at all.
test('TS reference: init --pglite --no-embedding prints the deferred-setup line', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-no-embed-hint-pg-');
  try {
    const r = await gbrain(home, ['init', '--pglite', ...NO_EMBEDDING]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(DEFERRED);
    expect(r.out).toContain('(setting embedding_model through `gbrain config set` is refused by design)');
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);

test.skipIf(!HAVE_ADDON)('init --rust --no-embedding prints the deferred-setup line, without naming a command that does nothing', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-no-embed-hint-rust-');
  try {
    const r = await gbrain(home, ['init', '--rust', ...NO_EMBEDDING]);
    expect(r.code).toBe(0);
    const line = r.out.match(DEFERRED)?.[0];
    expect(line).toBeDefined();
    expect(line).toContain('(setting embedding_model through `gbrain config set` is refused by design)');
    // An in-place embedding upgrade does not exist for a Rust brain, so the line must not advertise one.
    expect(line).not.toContain('init --force');
    expect(line).toMatch(/not available yet/);
    // JSON mode keeps stdout to one document and puts the same line on stderr, as PGLite does.
    const home2 = mkdtempSync('/var/tmp/gbrain-init-no-embed-hint-rust-json-');
    try {
      const j = await gbrain(home2, ['init', '--rust', ...NO_EMBEDDING, '--json']);
      expect(j.out.trim().split('\n')).toHaveLength(1);
      expect(j.err).toContain(line!.trim());
    } finally { rmSync(home2, { recursive: true, force: true }); }
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);
