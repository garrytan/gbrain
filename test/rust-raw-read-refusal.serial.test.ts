/**
 * A command that still reads through raw SQL answers a Rust brain with the typed refusal and nothing else:
 * `engine_capability_missing`, reason `raw_sql`, exit 1, and nothing written.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the refusal shape that every `known-gap` row of scripts/rust-raw-reads-baseline.tsv promises. A row's
 *    reason says "the user sees engine_capability_missing, reason raw_sql"; this test runs one such command
 *    (`gbrain sources set-trust`, the row for src/commands/sources-trust.ts runSetTrust) on a brain `gbrain init --rust`
 *    made, and checks the exit code, the JSON error on stdout (with --json) and the same refusal on stderr (without it).
 *    `sources list` on the same brain is the positive control: a command that does not read raw SQL still works, so the
 *    refusal is the command's and not a broken brain.
 * 2. Fails when: set-trust exits with anything but 1, prints its error under another code or reason (a rethrow with
 *    another message, a generic command_failed, a crash), leaves the error off stdout under --json or off stderr
 *    without it, or reports that it wrote something (the detail line must say `outcome=none written=nothing`); or
 *    `init --rust` or `sources list` stops working on the fresh brain.
 * 3. Existing coverage: scripts/check-rust-raw-reads.ts reads the source, not the running command;
 *    test/rust-fresh-init-e2e.serial.test.ts runs the commands a fresh Rust brain must serve and never one that
 *    refuses; test/rust-cli-parity.serial.test.ts compares served commands with PGLite. No test runs a refusing
 *    command and checks what the user sees.
 * 4. Seams: none. Real CLI, one child process per command, a fresh home. No embedding server is needed: `init --rust`
 *    with a named local model writes the brain without embedding anything. The Rust arm needs the addon
 *    (GBRAIN_TEST_RUST_ENGINE_ADDON, which the child gets as GBRAIN_RUST_ENGINE_ADDON, else
 *    rust/target/addon/gbrain_engine.<target>.node, which `bun run rust:build` writes; the test preload strips a bare
 *    GBRAIN_RUST_ENGINE_ADDON from the runner's own environment) and the file skips without it; GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const ADDON = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON || (TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '');
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 and the Rust addon ${ADDON || '(no addon target for this platform)'} does not exist; run bun run rust:build`);

const MODEL = 'ollama:all-minilm';
// The child sees only these variables from this process: no provider key, database URL or gbrain setting can reach it.
const PASSED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ'];

interface Run { code: number; stdout: string; stderr: string }

function childEnv(home: string): Record<string, string> {
  const env: Record<string, string> = { HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_RUST_ENGINE_ADDON: ADDON };
  for (const key of PASSED_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  return env;
}

/** The real CLI in `home`. A hung child is killed before the test's own timeout, so no child outlives the file. */
async function gbrain(home: string, args: string[], timeoutMs = 60_000): Promise<Run> {
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env: childEnv(home), stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs, killSignal: 'SIGKILL' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

const REFUSAL_DETAIL = 'member=executeRaw capability=raw_sql outcome=none written=nothing';

describe.skipIf(!HAVE_ADDON)('a raw-SQL command on a fresh Rust brain', () => {
  let home = '';

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-raw-read-refusal-'));
    mkdirSync(join(home, 'tmp'), { recursive: true });
    const init = await gbrain(home, ['init', '--rust', '--embedding-model', MODEL, '--json']);
    if (init.code !== 0) throw new Error(`init --rust exited ${init.code}: ${(init.stderr || init.stdout).slice(-600)}`);
  }, 120_000);

  afterAll(() => {
    if (home) rmSync(home, { recursive: true, force: true });
  });

  test('sources list works on the brain init made (positive control)', async () => {
    const run = await gbrain(home, ['sources', 'list', '--json']);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout) as { sources?: Array<{ id: string }> } | Array<{ id: string }>;
    const sources = Array.isArray(parsed) ? parsed : parsed.sources ?? [];
    expect(sources.map(s => s.id)).toContain('default');
  }, 90_000);

  test('sources set-trust --json exits 1 with the typed refusal engine_capability_missing, reason raw_sql', async () => {
    const run = await gbrain(home, ['sources', 'set-trust', 'default', 'operator_curated', '--json']);
    expect(run.code).toBe(1);
    const err = JSON.parse(run.stdout) as Record<string, unknown>;
    expect(err.error).toBe('engine_capability_missing');
    expect(err.code).toBe('engine_capability_missing');
    expect(err.reason).toBe('raw_sql');
    expect(err.class).toBe('caller');
    expect(err.retryable).toBe(false);
    expect(String(err.message)).toContain('does not support executeRaw');
    expect(String(err.message)).toContain('nothing ran');
    expect(err.detail).toBe(REFUSAL_DETAIL);
    expect(err.docs_cmd).toEqual(['gbrain', 'errors', 'engine_capability_missing']);
  }, 90_000);

  test('sources set-trust without --json prints the same refusal on stderr and nothing on stdout', async () => {
    const run = await gbrain(home, ['sources', 'set-trust', 'default', 'operator_curated']);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('Error [engine_capability_missing]:');
    expect(run.stderr).toContain('does not support executeRaw');
  }, 90_000);

  test('the refused set-trust leaves the sources list as it was', async () => {
    const before = await gbrain(home, ['sources', 'list', '--json']);
    expect(before.code).toBe(0);
    await gbrain(home, ['sources', 'set-trust', 'default', 'operator_curated', '--json']);
    const after = await gbrain(home, ['sources', 'list', '--json']);
    expect(after.code).toBe(0);
    expect(after.stdout).toBe(before.stdout);
  }, 150_000);
});
