/**
 * The `gbrain backup` command on a Rust brain: create and restore through the CLI, the one JSON envelope and the
 * non-TTY stderr of a refusal, and `verify-store`. Serial: it sets GBRAIN_HOME and the addon path.
 * Needs the addon (`bun run rust:build`); GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBackupCli } from '../src/commands/backup.ts';
import { _resetCliOptionsForTest } from '../src/core/cli-options.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { brainDir, forgeArchive, makeHome, queueWrite, seedBrain } from './helpers/rust-backup-fixture.ts';

const TARGET = detectAddonTarget();
const OVERRIDE = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON;
const BUILT = OVERRIDE ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (OVERRIDE !== undefined || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`Required Rust test addon ${BUILT} is unavailable; check GBRAIN_TEST_RUST_ENGINE_ADDON or run bun run rust:build`);
}

/** Runs the CLI with stdout (console.log and fd 1) and stderr captured. */
async function cli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const out: string[] = []; const err: string[] = [];
  const realWriteSync = fs.writeSync;
  const fdSpy = spyOn(fs, 'writeSync').mockImplementation(((fd: number, buf: Buffer, off = 0, len?: number) => {
    if (fd !== 1) return (realWriteSync as (...a: unknown[]) => number)(fd, buf, off, len);
    const end = len === undefined ? buf.length : off + len;
    out.push(Buffer.from(buf).subarray(off, end).toString('utf8'));
    return end - off;
  }) as never);
  const log = console.log; const origStderr = process.stderr.write;
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ') + '\n'); };
  (process.stderr as { write: unknown }).write = (chunk: unknown) => { err.push(String(chunk)); return true; };
  try {
    const result = await runBackupCli(args, async () => { throw new Error('backup create and restore never connect through the thunk'); });
    return { exitCode: result.exitCode, stdout: out.join(''), stderr: err.join('') };
  } finally { console.log = log; (process.stderr as { write: unknown }).write = origStderr; fdSpy.mockRestore(); }
}

let temporary: string;
let addon: RustAddon;
const saved = { home: process.env.GBRAIN_HOME, addon: process.env.GBRAIN_RUST_ENGINE_ADDON };
beforeAll(async () => {
  temporary = mkdtempSync(join(tmpdir(), 'gbrain-rust-cli-'));
  if (HAVE_ADDON) { process.env.GBRAIN_RUST_ENGINE_ADDON = BUILT; addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } }); }
});
afterEach(() => { _resetCliOptionsForTest(); });
afterAll(() => {
  for (const [key, value] of [['GBRAIN_HOME', saved.home], ['GBRAIN_RUST_ENGINE_ADDON', saved.addon]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(temporary, { recursive: true, force: true });
});

(HAVE_ADDON ? describe : describe.skip)('gbrain backup on a Rust brain', () => {
  test('create then restore: human output names the brain id change and how to set access up again; --json is one document', async () => {
    const root = join(temporary, 'home'); makeHome(root); await seedBrain(addon, root);
    process.env.GBRAIN_HOME = root;
    const archive = join(temporary, 'a.gbrain-backup');
    const created = await cli(['create', '--output', archive, '--json']);
    expect(created.exitCode).toBe(0);
    expect(JSON.parse(created.stdout.trim())).toMatchObject({ ok: true, archive, restore_blockers: [], manifest: { kind: 'gbrain-rust', format_version: 1 } });
    const human = await cli(['restore', archive, '--into', join(temporary, 'r1')]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain('Restored memory:');
    expect(human.stdout).toContain('1 unfinished jobs quarantined');
    expect(human.stdout).toContain('gbrain auth register-client');
    expect(human.stdout).not.toContain('Revoked by this restore');
    expect(human.stdout).toContain('Brain id changed by this restore:');
    const json = await cli(['restore', archive, '--into', join(temporary, 'r2'), '--json']);
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout.trim())).toMatchObject({ ok: true, quarantined_jobs: 1 });
    const again = await cli(['restore', archive, '--into', join(temporary, 'r2'), '--json']);
    expect(again.exitCode).toBe(1);
    expect(JSON.parse(again.stdout.trim())).toMatchObject({ ok: false, reason: 'restore_target_exists' });
  }, 120_000);

  test('a refused restore: exit 1, a stable code, reason and docs in one JSON envelope, and a human stderr a person can act on', async () => {
    const root = join(temporary, 'busy'); makeHome(root); await seedBrain(addon, root, queueWrite);
    const archive = join(temporary, 'busy.gbrain-backup');
    await forgeArchive(addon, root, archive);
    const json = await cli(['restore', archive, '--into', join(temporary, 'busy-1'), '--json']);
    expect(json.exitCode).toBe(1);
    const doc = JSON.parse(json.stdout.trim());
    expect(doc).toMatchObject({ ok: false, code: 'restore_step_unsupported', reason: 'restore_step_unsupported', refusal_reason: 'pending_requests' });
    expect(doc.docs).toEndWith('docs/guides/troubleshooting.md#restore-step-unsupported');
    expect(doc.message).toContain('Nothing was published');
    expect(doc.fix.argv).toEqual(['gbrain', 'backup', 'create', '--output', '<NEW_ARCHIVE>']);
    expect(json.stdout.trim().split('\n')).toHaveLength(1);
    const text = await cli(['restore', archive, '--into', join(temporary, 'busy-2')]);
    expect(text.exitCode).toBe(1);
    expect(text.stderr).toContain('Error [restore_step_unsupported]');
    expect(text.stderr).toContain('restore_target_exists');
    expect(text.stderr).toContain('give --into a new, absent folder');
    expect(text.stdout).toBe('');
  }, 60_000);

  test('verify-store: ok on a stopped brain copy, exit 1 on a directory it cannot read, usage error on a missing argument', async () => {
    const root = join(temporary, 'vs'); makeHome(root); await seedBrain(addon, root);
    const ok = await cli(['verify-store', brainDir(root), '--json']);
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout.trim())).toMatchObject({ ok: true, verdict: 'ok', dir: brainDir(root) });
    const human = await cli(['verify-store', brainDir(root)]);
    expect(human.stdout).toContain(': OK');
    expect(human.stdout).toContain('keyword index:');
    expect(human.stdout).toContain('no file in it changed');
    const empty = join(temporary, 'empty'); fs.mkdirSync(empty);
    const bad = await cli(['verify-store', empty, '--json']);
    expect(bad.exitCode).toBe(1);
    expect(JSON.parse(bad.stdout.trim())).toMatchObject({ ok: false });
    const usage = await cli(['verify-store']);
    expect(usage.exitCode).toBe(2);
    expect(usage.stderr).toContain('gbrain backup verify-store /absolute/copied/brain.rust');
  }, 60_000);
});

/** A malformed call is a caller mistake (exit 2, usage and an example); none of these reach the store, so they run without the addon. */
describe('gbrain backup usage errors', () => {
  test('create and restore without what they need exit 2 with the usage line, before any file is touched', async () => {
    const target = join(temporary, 'usage-never-created');
    const noOutput = await cli(['create']);
    expect(noOutput.exitCode).toBe(2);
    expect(noOutput.stderr).toContain('gbrain backup create --output /absolute/private/path/archive.gbrain-backup');
    const noInto = await cli(['restore', join(temporary, 'usage-a.gbrain-backup')]);
    expect(noInto.exitCode).toBe(2);
    expect(noInto.stderr).toContain('gbrain backup restore ARCHIVE --into /absolute/new-root');
    const extra = await cli(['create', '--output', join(temporary, 'usage-a.gbrain-backup'), '--into', target]);
    expect(extra.exitCode).toBe(2);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(temporary, 'usage-a.gbrain-backup'))).toBe(false);
  });

  test('an unknown option, a missing value and a relative purge mirror are usage errors, and --json gives one invalid_params document', async () => {
    const unknown = await cli(['create', '--output', join(temporary, 'usage-b.gbrain-backup'), '--bogus']);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain('Unknown backup option: --bogus.');
    const missing = await cli(['restore', join(temporary, 'usage-a.gbrain-backup'), '--into']);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain('Missing value for --into.');
    const relative = await cli(['restore', join(temporary, 'usage-a.gbrain-backup'), '--into', join(temporary, 'usage-r'), '--purge-mirror', 'purge-events.jsonl', '--json']);
    expect(relative.exitCode).toBe(2);
    expect(JSON.parse(relative.stdout.trim())).toMatchObject({ ok: false, reason: 'invalid_params' });
    expect(existsSync(join(temporary, 'usage-r'))).toBe(false);
  });

  test('verify-store takes exactly one directory: none, two, or an option are usage errors', async () => {
    for (const args of [['verify-store'], ['verify-store', '/a', '/b'], ['verify-store', '--bogus']]) {
      const result = await cli(args);
      expect([args, result.exitCode]).toEqual([args, 2]);
      expect(result.stderr).toContain('gbrain backup verify-store /absolute/copied/brain.rust');
    }
  });
});
