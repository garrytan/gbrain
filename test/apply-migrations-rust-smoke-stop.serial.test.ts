/**
 * `gbrain apply-migrations` on a fresh Rust brain runs v0.11.0 to completion, its `gbrain jobs smoke` phase
 * included, and stops at the next real refusal: v0.14.0's schema phase needs the raw_sql capability. It reports no
 * owner_unavailable and stops at nothing earlier.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the orchestration lock of a Rust brain is a file lock beside the store, so the runner does not become
 *    the store's owner, and v0.11.0's synchronous `gbrain jobs smoke` child opens the brain itself. The minion queue
 *    runs on a Rust brain through typed engine members, so that smoke passes and v0.11.0 is recorded complete. The
 *    chain then stops at v0.14.0's schema phase (an executeRaw read of minion_jobs.max_stalled's default), which
 *    must stop there and name the raw_sql capability. When v0.14.0 is ported, move this pin to the next stop.
 * 2. Fails when: apply-migrations exits 0, v0.11.0 or its smoke phase is not recorded complete, any migration before
 *    v0.14.0 fails, the smoke reports owner_unavailable, or the v0.14.0 stop does not carry the raw_sql refusal.
 * 3. Existing coverage: test/apply-migrations-orchestration-lock-rust.serial.test.ts runs the lock with a stubbed
 *    migration list; no test runs the real migration chain on a Rust brain.
 * 4. Seams: the real CLI entry (src/cli.ts, one child process per command) on a temp GBRAIN_HOME. It needs the addon
 *    `bun run rust:build` writes; it skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

  test('applies v0.11.0 with its jobs smoke, then stops at v0.14.0\'s schema on the named raw_sql refusal', async () => {
    const init = await cli(['init', '--rust', '--no-embedding', '--non-interactive', '--json']);
    expect({ step: 'init', exitCode: init.exitCode }, init.stderr + init.stdout).toEqual({ step: 'init', exitCode: 0 });
    const applied = await cli(['apply-migrations', '--yes', '--no-autopilot-install']);
    const text = init.stdout + init.stderr + applied.stdout + applied.stderr;
    const ledger = join(home, '.gbrain', 'migrations', 'completed.jsonl');
    const v0110 = (existsSync(ledger) ? readFileSync(ledger, 'utf8') : '').split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { version?: string; status?: string; phases?: { name: string; status: string }[] })
      .filter(entry => entry.version === '0.11.0');
    const last = v0110.at(-1);
    expect({
      exitCode: applied.exitCode,
      v0110Status: last?.status ?? null,
      v0110Smoke: last?.phases?.find(phase => phase.name === 'smoke')?.status ?? null,
      smokeFailed: /jobs smoke\)/.test(text),
      stoppedAtV0140Schema: /Migration v0\.14\.0 failed \(schema: [^\n]*needs the raw_sql capability/.test(applied.stdout + applied.stderr),
      ownerUnavailable: /owner_unavailable/.test(text),
      earlierStop: /Migration v0\.(?:[0-9]|1[0-3])\.\d+(?:\.\d+)? (?:failed|reported status=failed)/.test(text),
    }, text.slice(0, 4000)).toEqual({ exitCode: 1, v0110Status: 'complete', v0110Smoke: 'complete', smokeFailed: false,
      stoppedAtV0140Schema: true, ownerUnavailable: false, earlierStop: false });
  }, 300_000);
});
