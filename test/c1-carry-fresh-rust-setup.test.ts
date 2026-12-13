/** Selected setup migration must finish on a genuinely fresh Rust brain; no queue workaround or config edit. */
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';

const addon = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON ?? join(import.meta.dir, '../rust/target/addon', `gbrain_engine.${detectAddonTarget()}.node`);
if (!existsSync(addon) && process.env.GBRAIN_TEST_RUST_ARM === '1') throw new Error(`required Rust addon missing: ${addon}`);

test.skipIf(!existsSync(addon))('fresh init --rust records selected setup migration 0.53.0 complete', async () => {
  const home = mkdtempSync('/var/tmp/c1-setup-');
  const env = { GBRAIN_RUST_ENGINE_ADDON: addon, GBRAIN_INIT_SKIP_FIRST_RUN: '1', TMPDIR: '/var/tmp' };
  try {
    const init = await runCli(['init', '--rust', '--no-embedding', '--non-interactive', '--json'], { home, cwd: home, env, timeoutMs: 120_000 });
    expect(init.exitCode, init.stderr).toBe(0);
    const applied = await runCli(['apply-migrations', '--migration', '0.53.0', '--yes', '--no-autopilot-install', '--json'], { home, cwd: home, env, timeoutMs: 120_000 });
    expect(applied.exitCode, applied.stdout + applied.stderr).toBe(0);
    expect(JSON.parse(applied.stdout).results).toEqual([{ version: '0.53.0', status: 'complete' }]);
    const ledger = readFileSync(join(home, '.gbrain/migrations/completed.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(ledger.some(row => row.version === '0.53.0' && row.status === 'complete')).toBe(true);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 240_000);
