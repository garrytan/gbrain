import { test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const cli = resolve(import.meta.dir, '../src/cli.ts');
const addon = resolve(import.meta.dir, '../rust/target/addon/gbrain_engine.linux-x64-glibc.node');

test.skipIf(!existsSync(addon) && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED !== '1')('init --rust creates an unmanaged Rust brain without edited config', async () => {
  expect(existsSync(addon)).toBe(true);
  const home = mkdtempSync('/var/tmp/gbrain-init-rust-');
  try {
    const child = Bun.spawn(['bun', '--no-env-file', cli, 'init', '--rust', '--no-embedding', '--non-interactive', '--json'], {
      cwd: home, env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp',
        GBRAIN_RUST_ENGINE_ADDON: addon, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, err }).toMatchObject({ code: 0 });
    expect(JSON.parse(out)).toMatchObject({ status: 'success', engine: 'rust', pages: 0 });
    const config = JSON.parse(readFileSync(join(home, '.gbrain/config.json'), 'utf8'));
    expect(config).toMatchObject({ engine: 'rust', database_path: join(home, '.gbrain/brain.rust'), embedding_disabled: true });
    expect(config.storage).toBeUndefined();
    expect(existsSync(join(config.database_path, 'records.redb'))).toBe(true);
    expect(existsSync(join(home, '.gbrain/brain.pglite'))).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 60_000);

test.skipIf(!existsSync(addon) && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED !== '1')('init --rust --non-interactive on a fresh home with no config.json makes a Rust brain and exits 0', async () => {
  expect(existsSync(addon)).toBe(true);
  const home = mkdtempSync('/var/tmp/gbrain-init-rust-plain-');
  try {
    expect(existsSync(join(home, '.gbrain/config.json'))).toBe(false);
    const child = Bun.spawn(['bun', '--no-env-file', cli, 'init', '--rust', '--non-interactive'], {
      cwd: home, env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp',
        GBRAIN_RUST_ENGINE_ADDON: addon, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const [, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, err: code === 0 ? '' : err }).toEqual({ code: 0, err: '' });
    const config = JSON.parse(readFileSync(join(home, '.gbrain/config.json'), 'utf8'));
    expect(config).toMatchObject({ engine: 'rust', database_path: join(home, '.gbrain/brain.rust') });
    expect(existsSync(join(config.database_path, 'records.redb'))).toBe(true);
    expect(existsSync(join(home, '.gbrain/brain.pglite'))).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 60_000);

test('init keeps existing unknown-flag error bytes', async () => {
  const home = mkdtempSync('/var/tmp/gbrain-init-flags-');
  try {
    const child = Bun.spawn(['bun', '--no-env-file', cli, 'init', '--migrate-only', '--dry-run'], {
      cwd: home, env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: '/var/tmp', GBRAIN_NO_ONBOARD_NUDGE: '1' }, stdout: 'pipe', stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toBe("[gbrain notice release_channel] This install now follows the stable channel: weekly releases promoted after testing. To get every release instead, run: gbrain config set self_upgrade.channel alpha\nError [unknown_flag]: unknown flag --dry-run for 'gbrain init'\nFix: gbrain init --help\nDocs: https://github.com/garrytan/gbrain/blob/master/docs/guides/error-codes.md#unknown_flag\n");
    expect(existsSync(join(home, '.gbrain/config.json'))).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
