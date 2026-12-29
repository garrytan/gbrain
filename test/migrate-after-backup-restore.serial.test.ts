// `gbrain backup restore` leaves a hold in `autopilot-paused` until a person resumes automation, and `gbrain migrate`
// claims that same file while it copies. The hold of a finished restore must not read as another migration: a restored
// brain could then never move to Postgres.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { quiesceAutopilot } from '../src/commands/migrate-engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { autopilotPausedMarkerPath } from '../src/core/autopilot-paths.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { withEnv } from './helpers/with-env.ts';

const DATABASE_URL = process.env.DATABASE_URL;
let root: string;
let restored: string;

async function ok(home: string, args: string[], env: Record<string, string> = {}, code = 0) {
  const r = await runCli(args, { home, env, timeoutMs: 120_000 });
  expect({ args, exit: r.exitCode, output: r.exitCode === code ? '' : r.stdout + r.stderr }).toEqual({ args, exit: code, output: '' });
  return r.stdout;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-restore-move-'));
  chmodSync(root, 0o700);
  const laptop = join(root, 'laptop');
  restored = join(root, 'restored');
  await ok(laptop, ['init', '--pglite', '--no-embedding']);
  await ok(laptop, ['put', 'notes/kept', '--content', '---\ntype: note\ntitle: Kept\n---\n\nThe spare key is with alice-example.']);
  await ok(laptop, ['backup', 'create', '--output', join(root, 'one.gbrain-backup')]);
  await ok(laptop, ['backup', 'restore', join(root, 'one.gbrain-backup'), '--into', restored]);
}, 300_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

test('a migration may copy under the hold of a finished restore, and leaves it in place', async () => {
  await withEnv({ GBRAIN_HOME: restored, GBRAIN_MIGRATE_QUIESCE_SECONDS: '0' }, async () => {
    const hold = readFileSync(autopilotPausedMarkerPath(), 'utf8');
    expect(hold).toContain('backup restore');
    const resume = await quiesceAutopilot();
    expect(resume).not.toBeNull(); // null: "being moved to Postgres by another process"
    resume!();
    expect(readFileSync(autopilotPausedMarkerPath(), 'utf8')).toBe(hold);
    // Out of a shared database no folder lock keeps a second migration out, so there the hold still refuses.
    expect(await quiesceAutopilot({ kind: 'postgres' } as BrainEngine)).toBeNull();
  });
});

test.skipIf(!DATABASE_URL)('a restored brain moves to Postgres', async () => {
  assertSafeE2eDatabaseUrl(DATABASE_URL!);
  const database = `gbrain_test_restore_move_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(DATABASE_URL!, { max: 1, prepare: false });
  await admin.unsafe(`CREATE DATABASE ${database}`);
  try {
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${database}`;
    const env = { GBRAIN_TARGET_URL: url.toString() };
    const move = ['migrate', '--to', 'postgres', '--url-env', 'GBRAIN_TARGET_URL'];
    const plan = JSON.parse(await ok(restored, [...move, '--json'], env, 3));
    // Two at once: whoever has the brain's folder open keeps the other out before it copies anything.
    const database_path = join(restored, '.gbrain', 'brain.pglite');
    const first = await createEngine({ engine: 'pglite', database_path });
    await first.connect({ engine: 'pglite', database_path });
    const second = await runCli([...move, '--yes', '--expect', plan.plan_hash], { home: restored, env, timeoutMs: 120_000 });
    await first.disconnect();
    expect(second.stdout + second.stderr).toContain('source_writer_held');
    expect(second.exitCode).not.toBe(0);
    await ok(restored, [...move, '--yes', '--expect', plan.plan_hash], env);
    expect(JSON.parse(readFileSync(join(restored, '.gbrain', 'config.json'), 'utf8')).engine).toBe('postgres');
    expect(await ok(restored, ['get', 'notes/kept'])).toContain('The spare key is with alice-example.');
    expect(readFileSync(join(restored, '.gbrain', 'autopilot-paused'), 'utf8')).toContain('backup restore'); // still the person's to lift
  } finally {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.end();
  }
}, 300_000);
