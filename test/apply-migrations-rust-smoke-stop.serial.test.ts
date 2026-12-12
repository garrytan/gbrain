/**
 * A fresh Rust brain finishes its setup migrations with no hand steps: `gbrain init --rust` records v0.11.0 (its
 * `gbrain jobs smoke` phase included), v0.14.0, v0.22.4 and v0.28.0 complete, and v0.53.0 partial. `gbrain
 * apply-migrations` then stops at the next real refusal: v0.53.0's content-checkpoints phase reads `sources` with
 * executeRaw (src/core/shared-skills/migration.ts), which needs the raw_sql capability. It reports no
 * owner_unavailable and stops at nothing earlier.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the orchestration lock of a Rust brain is a file lock beside the store, so the runner does not become
 *    the store's owner, and v0.11.0's synchronous `gbrain jobs smoke` child opens the brain itself. The minion queue
 *    runs on a Rust brain through typed engine members, so that smoke passes; v0.14.0, v0.22.4 and v0.28.0 run on
 *    typed members too. The chain then stops at v0.53.0's content-checkpoints phase, which must stop there and name
 *    the raw_sql capability. When v0.53.0 is ported, move this pin to the next stop, or to all migrations applied.
 * 2. Fails when: init does not exit 0, a setup migration before v0.53.0 is not recorded complete after init,
 *    v0.11.0's smoke phase is not complete, apply-migrations exits 0, any migration before v0.53.0 fails, the smoke
 *    reports owner_unavailable, or the v0.53.0 stop is not the content-checkpoints raw_sql refusal.
 * 3. Existing coverage: test/apply-migrations-orchestration-lock-rust.serial.test.ts runs the lock with a stubbed
 *    migration list; no other test runs the real migration chain on a Rust brain.
 * 4. Seams: the real CLI entry (src/cli.ts, one child process per command) on a temp GBRAIN_HOME, without the test
 *    preload's GBRAIN_INIT_SKIP_FIRST_RUN, so init runs its first-run setup migrations as a user's would. It needs the addon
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
// A stop before v0.53.0, in each form apply-migrations prints (src/commands/apply-migrations.ts): "failed (...); the
// chain stopped there.", "has failed phases (reported status=...)" and "reported status=failed.".
const EARLIER_STOP = /Migration v0\.(?:[0-9]|[1-4][0-9]|5[0-2])\.\d+(?:\.\d+)? (?:failed|has failed phases|reported status=failed)/;
let home = '';

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of Object.keys(out)) {
    if (/^(DATABASE_URL|GBRAIN_DATABASE_URL|GBRAIN_BRAIN_ID|GBRAIN_SOURCE|GBRAIN_RUST_ENGINE_ADDON|GBRAIN_INIT_SKIP_FIRST_RUN)$/.test(key)) delete out[key];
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

  test('init completes the setup migrations up to v0.53.0, which stops at content-checkpoints on the named raw_sql refusal', async () => {
    const init = await cli(['init', '--rust', '--no-embedding', '--non-interactive', '--json']);
    expect({ step: 'init', exitCode: init.exitCode }, init.stderr + init.stdout).toEqual({ step: 'init', exitCode: 0 });
    const ledger = join(home, '.gbrain', 'migrations', 'completed.jsonl');
    type Entry = { version?: string; status?: string; phases?: { name: string; status: string }[] };
    const readLedger = (): Entry[] => (existsSync(ledger) ? readFileSync(ledger, 'utf8') : '').split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as Entry);
    const latest = (entries: Entry[], version: string) => entries.filter(entry => entry.version === version).at(-1);
    const setup = (entries: Entry[]) => Object.fromEntries(['0.11.0', '0.14.0', '0.22.4', '0.28.0', '0.53.0']
      .map(version => [version, latest(entries, version)?.status ?? null]));
    const afterInit = readLedger();
    const applied = await cli(['apply-migrations', '--yes', '--no-autopilot-install']);
    const text = init.stdout + init.stderr + applied.stdout + applied.stderr;
    const v0530 = latest(readLedger(), '0.53.0');
    expect({
      afterInit: setup(afterInit),
      v0110Smoke: latest(afterInit, '0.11.0')?.phases?.find(phase => phase.name === 'smoke')?.status ?? null,
      exitCode: applied.exitCode,
      v0530Failed: (v0530?.phases ?? []).filter(phase => phase.status === 'failed').map(phase => phase.name),
      smokeFailed: /jobs smoke\)/.test(text),
      stoppedAtV0530: /Migration v0\.53\.0 failed \(content-checkpoints: [^\n]*needs the raw_sql capability/.test(applied.stdout + applied.stderr),
      ownerUnavailable: /owner_unavailable/.test(text),
      earlierStop: EARLIER_STOP.test(text),
    }, text.slice(0, 4000)).toEqual({
      afterInit: { '0.11.0': 'complete', '0.14.0': 'complete', '0.22.4': 'complete', '0.28.0': 'complete', '0.53.0': 'partial' },
      v0110Smoke: 'complete', exitCode: 1, v0530Failed: ['content-checkpoints'], smokeFailed: false,
      stoppedAtV0530: true, ownerUnavailable: false, earlierStop: false,
    });
  }, 300_000);
});

test('the earlier-stop pattern matches every stop form apply-migrations prints, and not the v0.53.0 stop', () => {
  const samples = [
    'Error [migration_failed]: Migration v0.14.0 failed (schema: needs the raw_sql capability); the chain stopped there.',
    'Migration v0.14.0 has failed phases (reported status=partial); recording as partial.',
    'Migration v0.14.0 reported status=failed.',
  ];
  expect(samples.map(line => EARLIER_STOP.test(line))).toEqual([true, true, true]);
  expect([
    'Migration v0.53.0 failed (content-checkpoints: needs the raw_sql capability); the chain stopped there.',
    'Migration v0.53.0 reported status=failed.',
    'Migration v0.14.0 complete.',
  ].map(line => EARLIER_STOP.test(line))).toEqual([false, false, false]);
});
