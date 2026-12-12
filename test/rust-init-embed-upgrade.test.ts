import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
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

/** Every file under `dir` (relative path, size, content hash): a store that was never opened stays identical. */
function snapshot(dir: string, rel = ''): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap(e => {
    const p = join(rel, e.name);
    return e.isDirectory() ? snapshot(dir, p) : [`${p} ${createHash('sha256').update(readFileSync(join(dir, p))).digest('hex')}`];
  }).sort();
}

/** A keyless Rust brain plus the exact bytes of its config and store, for "nothing changed" checks. */
async function rustBrain(home: string) {
  const r = await gbrain(home, ['init', '--rust', '--no-embedding', '--non-interactive', '--json']);
  expect({ code: r.code, err: r.err }).toMatchObject({ code: 0 });
  const configFile = join(home, '.gbrain/config.json');
  const store = join(home, '.gbrain/brain.rust');
  return { state: () => ({ config: readFileSync(configFile, 'utf8'), store: snapshot(store) }) };
}

const UPGRADE = ['--embedding-model', 'openai:text-embedding-3-small', '--skip-embed-check', '--non-interactive'];
const UNAVAILABLE = /embedding upgrade on a rust brain is not available yet/i;

// EMBED-UPGRADE (Astra 6.3 p9): `init --force --embedding-model` on a Rust brain exited 0 and changed nothing; `init --force --rust` was internal_error.
test.skipIf(!HAVE_ADDON)('init --force --embedding-model on a Rust brain refuses with one structured error and changes nothing', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-embed-upgrade-a-');
  try {
    const brain = await rustBrain(home);
    const before = brain.state();
    const r = await gbrain(home, ['init', '--force', ...UPGRADE, '--json']);
    expect(r.code).toBe(1);
    expect(r.out.trim().split('\n')).toHaveLength(1);
    const doc = JSON.parse(r.out);
    expect(doc).toMatchObject({ status: 'error', code: 'engine_capability_missing' });
    expect(doc.message).toMatch(UNAVAILABLE);
    expect(brain.state()).toEqual(before);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);

test.skipIf(!HAVE_ADDON)('the same refusal in text mode, without --force', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-embed-upgrade-b-');
  try {
    const brain = await rustBrain(home);
    const before = brain.state();
    const r = await gbrain(home, ['init', ...UPGRADE]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(UNAVAILABLE);
    expect(r.out).not.toContain('kept');
    expect(brain.state()).toEqual(before);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);

test.skipIf(!HAVE_ADDON)('init --force --rust over the existing store is a structured refusal, not internal_error', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-embed-upgrade-c-');
  try {
    const brain = await rustBrain(home);
    const before = brain.state();
    const withModel = await gbrain(home, ['init', '--force', '--rust', ...UPGRADE, '--json']);
    expect(withModel.code).toBe(1);
    expect(JSON.parse(withModel.out)).toMatchObject({ status: 'error', code: 'engine_capability_missing' });
    const plain = await gbrain(home, ['init', '--force', '--rust', '--no-embedding', '--non-interactive', '--json']);
    expect(plain.code).toBe(1);
    expect(JSON.parse(plain.out)).toMatchObject({ status: 'error', code: 'config_error' });
    expect(brain.state()).toEqual(before);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 120_000);

const doctorFix = async (home: string) => {
  const r = await gbrain(home, ['doctor', '--only', 'embeddings', '--json']);
  const doc = JSON.parse(r.out.slice(r.out.indexOf('{')));
  return doc.checks.find((c: { name: string }) => c.name === 'embeddings').fix as { command?: string; why: string };
};

test('TS reference: doctor on a keyless PGLite brain still suggests the in-place upgrade command', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-embed-upgrade-pg-');
  try {
    expect((await gbrain(home, ['init', '--pglite', '--no-embedding', '--non-interactive', '--json'])).code).toBe(0);
    expect((await doctorFix(home)).command).toContain('gbrain init --force --embedding-model');
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 180_000);

test.skipIf(!HAVE_ADDON)('doctor on a keyless Rust brain does not point at a command that does nothing', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-embed-upgrade-d-');
  try {
    await rustBrain(home);
    const fix = await doctorFix(home);
    expect(fix.command ?? '').not.toContain('init --force');
    expect(fix.why).toMatch(UNAVAILABLE);
    expect(fix.why).not.toContain('PGLite');
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 180_000);
