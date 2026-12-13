/**
 * C1 carry: the Rust engine's `engine_db_checks` note stays out of doctor's check vocabulary, so SQL brains keep
 * master's doctor output byte for byte.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract, every engine: `engine_db_checks` is not a doctor check. It is not a `--only` name (CLI or MCP
 *    `run_doctor`), not in an unknown-name refusal's "Valid names" list, and no full or budget-limited report
 *    manufactures it on an entry's behalf.
 *  - Contract, SQL brains (as master): `doctor --only engine_db_checks` refuses as an unknown check, exit 2; an
 *    ops run whose budget expires reports the same checks and exit code 0.
 *  - Regression: listing the note in the connection entry's `emits` (needed so the registry's AST guard matches
 *    the run) also made it a `--only` name and a budget placeholder on every engine. On PGLite,
 *    `doctor --only engine_db_checks` then printed a not-applicable line and exited 1, every unknown-name refusal
 *    listed it, and a budget-expired ops run gained an unknown `engine_db_checks` check and exited 1.
 *  - Why existing coverage misses it: test/c1-carry-fresh-rust-doctor.test.ts runs plain `doctor --json` only;
 *    the registry golden is an AST walk, not a run.
 *  - Seam: none. Real CLI init and doctor in child processes, and the real `run_doctor` parameter check.
 *
 * The Rust case is gated like test/c1-carry-fresh-rust-doctor.test.ts: it skips without the built addon; any
 * addon-requiring flag with no addon fails the run.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { DOCTOR_CHECK_REGISTRY, doctorCheckNames, opsCheckNames } from '../src/commands/doctor/registry.ts';
import { runRemoteDoctorTier } from '../src/commands/doctor/remote-tier.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1'
  || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
  || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`an addon-requiring arm was set (GBRAIN_TEST_REQUIRE_RUST_ADDON, GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_RUST_ARM) but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const CLI = resolve(import.meta.dir, '../src/cli.ts');
const NOTE = 'engine_db_checks';

const homes: string[] = [];
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

async function cli(home: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const env = {
    PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: '', TMPDIR: join(home, 'tmp'), LANG: 'C.UTF-8', TZ: 'UTC',
    GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_INIT_SKIP_FIRST_RUN: '1', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_BACKUP_CHECK: 'off',
  };
  const child = Bun.spawn(['bun', '--no-env-file', CLI, ...args], { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

async function freshBrain(shape: string[]): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-c1-doctor-vocab-'));
  homes.push(home);
  mkdirSync(join(home, 'tmp'), { recursive: true });
  const r = await cli(home, ['init', ...shape, '--json']);
  expect({ code: r.code, err: r.code === 0 ? '' : r.err }).toEqual({ code: 0, err: '' });
  return home;
}

/** The structured refusal doctor writes to stderr under --json. */
function refusal(err: string): { code: string; message: string; suggestion: string } {
  const start = err.indexOf('{');
  if (start < 0) return { code: '(no refusal on stderr)', message: err.trim(), suggestion: '' };
  return JSON.parse(err.slice(start, err.lastIndexOf('}') + 1));
}

/** `--only engine_db_checks` and an unknown name both refuse as unknown checks, and neither names the note. */
async function expectNotAName(home: string): Promise<void> {
  const only = await cli(home, ['doctor', '--only', NOTE, '--json']);
  const onlyRefusal = refusal(only.err);
  expect({ code: only.code, refusal: onlyRefusal.code, message: onlyRefusal.message, listsNote: onlyRefusal.suggestion.includes(NOTE) })
    .toEqual({ code: 2, refusal: 'invalid_params', message: `Unknown doctor check: ${NOTE}`, listsNote: false });
  const unknown = await cli(home, ['doctor', '--only', 'nope_example', '--json']);
  const unknownRefusal = refusal(unknown.err);
  expect({ code: unknown.code, refusal: unknownRefusal.code, listsConnection: unknownRefusal.suggestion.includes('connection'), listsNote: unknownRefusal.suggestion.includes(NOTE) })
    .toEqual({ code: 2, refusal: 'invalid_params', listsConnection: true, listsNote: false });
}

describe('C1 carry: engine_db_checks is not a doctor check name', () => {
  test('the registry lists the note where the run reports it, but the --only and ops vocabularies do not', () => {
    const connection = DOCTOR_CHECK_REGISTRY.find((e) => e.name === 'connection');
    expect(connection?.emits).toContain(NOTE);
    expect({ only: doctorCheckNames().has(NOTE), ops: opsCheckNames().has(NOTE), connection: doctorCheckNames().has('connection') })
      .toEqual({ only: false, ops: false, connection: true });
  });

  test('MCP run_doctor: an unknown name refuses without listing the note, and the note itself is unknown', async () => {
    const ctx = { remote: true, transport: 'stdio' } as never;
    for (const only of [['nope_example'], [NOTE]]) {
      const error = await runRemoteDoctorTier(ctx, { only }).then(() => null, (e: { code?: string; message?: string }) => e);
      expect({ only, code: error?.code, unknown: error?.message?.startsWith(`run_doctor: unknown check ${only[0]}.`), listsNote: error?.message?.includes(NOTE) })
        .toEqual({ only, code: 'invalid_params', unknown: true, listsNote: only[0] === NOTE });
      expect(error?.message?.split('Valid names: ')[1]?.includes(NOTE)).toBe(false);
    }
  });

  test('a PGLite brain: --only engine_db_checks refuses as master does, and a budget-expired ops run names no note', async () => {
    const home = await freshBrain(['--pglite', '--db-only']);
    await expectNotAName(home);
    const ops = await cli(home, ['doctor', '--tier', 'ops', '--budget-ms', '1', '--json']);
    const report = JSON.parse(ops.out) as { checks: Array<{ name: string }> };
    expect({ code: ops.code, note: report.checks.filter((c) => c.name === NOTE) }).toEqual({ code: 0, note: [] });
  }, 120_000);

  withAddon('a Rust brain: no full-report entry manufactures engine_db_checks', async () => {
    const home = await freshBrain(['--rust']);
    await expectNotAName(home);
    const full = await cli(home, ['doctor', '--json']);
    const report = JSON.parse(full.out) as { checks: Array<{ name: string; status: string; details?: Record<string, unknown> }> };
    expect(report.checks.filter((c) => c.name === NOTE)).toEqual([]);
    // Native capability limits belong to their real checks, never to a synthetic global placeholder.
    expect(report.checks.filter((c) => c.name === 'unscoped_multi_user_token').map(c => ({ status: c.status, reason: c.details?.reason })))
      .toEqual([{ status: 'warn', reason: 'engine_capability_missing' }]);
  }, 120_000);
});
