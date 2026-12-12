/**
 * `gbrain apply-migrations` on a fresh Rust brain runs v0.11.0 and stops at its smoke phase on the named raw_sql
 * refusal, not on owner_unavailable, and stops at nothing earlier.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the orchestration lock of a Rust brain is a file lock beside the store, so the runner does not become
 *    the store's owner, and v0.11.0's synchronous `gbrain jobs smoke` child opens the brain itself. Until the queue
 *    runs on a Rust brain, that child stops at the typed raw_sql refusal of the queue's start; the chain must stop
 *    there and name it.
 * 2. Fails when: apply-migrations exits 0 or stops before v0.11.0, the smoke child reports owner_unavailable, or the
 *    smoke failure does not carry the raw_sql capability refusal.
 * 3. Existing coverage: test/apply-migrations-orchestration-lock-rust.serial.test.ts runs the lock with a stubbed
 *    migration list; no test runs the real migration chain on a Rust brain.
 * 4. Seams: the real CLI entry (src/cli.ts, one child process per command) on a temp GBRAIN_HOME. It needs the addon
 *    `bun run rust:build` writes; it skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const ADDON = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  || (TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '');
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${ADDON || 'no addon target'} does not exist; run bun run rust:build`);
}

interface Run { exitCode: number; stdout: string; stderr: string }
let home = '';

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of Object.keys(out)) {
    if (/^(DATABASE_URL|GBRAIN_DATABASE_URL|GBRAIN_BRAIN_ID|GBRAIN_SOURCE|GBRAIN_RUST_ENGINE_ADDON)$/.test(key)) delete out[key];
    if (/(_API_KEY|_API_TOKEN)(__|$)/.test(key)) delete out[key];
  }
  return { ...out, HOME: home, GBRAIN_HOME: home, TMPDIR: join(home, 'tmp'), GBRAIN_SELF_UPGRADE_MODE: 'off',
    GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', GBRAIN_NO_ONBOARD_NUDGE: '1', TZ: 'UTC', GBRAIN_RUST_ENGINE_ADDON: ADDON };
}

async function cli(args: string[]): Promise<Run> {
  const proc = Bun.spawn([process.execPath, 'run', CLI, ...args], { cwd: home, env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

describe.skipIf(!HAVE_ADDON)('apply-migrations on a fresh Rust brain', () => {
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'gb-rust-smoke-stop-'));
    mkdirSync(join(home, 'tmp'), { recursive: true });
  });
  afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  test('stops at v0.11.0\'s smoke on the named raw_sql refusal, with no owner_unavailable and no earlier stop', async () => {
    const init = await cli(['init', '--rust', '--no-embedding', '--non-interactive', '--json']);
    expect({ step: 'init', exitCode: init.exitCode }, init.stderr + init.stdout).toEqual({ step: 'init', exitCode: 0 });
    const applied = await cli(['apply-migrations', '--yes', '--no-autopilot-install']);
    const text = applied.stdout + applied.stderr;
    expect({
      exitCode: applied.exitCode,
      stoppedAtSmoke: /Migration v0\.11\.0 failed \(smoke: [^\n]*jobs smoke\)/.test(text),
      rawSqlRefusal: /needs the raw_sql capability/.test(text),
      ownerUnavailable: /owner_unavailable/.test(text),
      earlierStop: /Migration v0\.(?:[0-9]|10)\.\d+(?:\.\d+)? (?:failed|reported status=failed)/.test(text),
    }, text.slice(0, 4000)).toEqual({ exitCode: 1, stoppedAtSmoke: true, rawSqlRefusal: true, ownerUnavailable: false, earlierStop: false });
  }, 300_000);
});
