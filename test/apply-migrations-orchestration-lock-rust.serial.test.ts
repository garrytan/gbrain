/**
 * #5693 on a Rust brain: one `gbrain apply-migrations` runner orchestrates the brain at a time, and the lock it holds
 * never makes it the brain's owner.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the orchestration lock of a Rust brain is a native kernel lock on a file beside the store, keyed by the
 *    canonical store path, as on PGLite. A lock held through an open Rust engine makes the runner the store's owner, so
 *    a `gbrain` child that a migration runs synchronously (v0.11.0's smoke) cannot open the brain: it waits on an owner
 *    that is blocked in the spawn and fails with owner_unavailable.
 * 2. Fails when: a second runner does not refuse with migrations_running and the holder's host and pid, a killed holder
 *    is not taken over, or a synchronous `gbrain` child of the holder cannot open the brain.
 * 3. Existing coverage: test/apply-migrations-orchestration-lock.test.ts (PGLite) and
 *    test/e2e/apply-migrations-orchestration-lock.test.ts (Postgres); no test runs the lock on a Rust brain.
 * 4. Seams: the real runApplyMigrations in a child process per runner, with a stubbed migration list
 *    (test/helpers/apply-migrations-lock-driver.ts), on a temp GBRAIN_HOME. It needs the addon `bun run rust:build`
 *    writes; it skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { collect, makeHome, spawnDriver, waitFor, writeDriver } from './helpers/apply-migrations-lock-driver.ts';

const ROOT = resolve(import.meta.dir, '..');
const TARGET = detectAddonTarget();
const ADDON = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  || (TARGET ? join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET}.node`) : '');
const HAVE_ADDON = !!ADDON && existsSync(ADDON);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${ADDON || 'no addon target'} does not exist; run bun run rust:build`);
}
const ENV = { GBRAIN_RUST_ENGINE_ADDON: ADDON, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', TZ: 'UTC' };
const logOf = (home: string) => readFileSync(join(home, 'orchestrator.log'), 'utf8');
const started = (home: string) => existsSync(join(home, 'orchestrator.log')) && logOf(home).includes('start');

describe.skipIf(!HAVE_ADDON)('apply-migrations orchestration lock (Rust)', () => {
  test('a second runner refuses with migrations_running naming host and pid while the holder\'s orchestrator opens the brain', async () => {
    const home = makeHome({ engine: 'rust' });
    try {
      const first = spawnDriver(home, writeDriver(home, { holdMs: 4_000, openDatastore: true }), ENV);
      await waitFor(() => started(home), 90_000);
      const second = await collect(spawnDriver(home, writeDriver(home, { holdMs: 0, openDatastore: false }), ENV));
      const firstResult = await collect(first);
      const log = logOf(home);
      expect({
        first: firstResult.code, starts: log.match(/^start /gm)?.length ?? 0, holderOpened: log.includes(`opened ${first.pid}`),
        second: second.code, running: second.stderr.includes('another apply-migrations is running'),
        pid: second.stderr.includes(`pid ${first.pid}`), host: second.stderr.includes(`host ${hostname()}`),
      }, `first:\n${firstResult.stderr}${firstResult.stdout}\nsecond:\n${second.stderr}${second.stdout}`).toEqual({
        first: 0, starts: 1, holderOpened: true, second: 75, running: true, pid: true, host: true,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 240_000);

  test('a holder that was killed is taken over and the next run proceeds', async () => {
    const home = makeHome({ engine: 'rust' });
    try {
      const first = spawnDriver(home, writeDriver(home, { holdMs: 120_000, openDatastore: false }), ENV);
      await waitFor(() => started(home), 90_000);
      first.kill('SIGKILL');
      await first.exited;
      const next = await collect(spawnDriver(home, writeDriver(home, { holdMs: 0, openDatastore: false }), ENV));
      expect({ next: next.code, ends: logOf(home).match(/^end /gm)?.length ?? 0 }, next.stderr + next.stdout)
        .toEqual({ next: 0, ends: 1 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 240_000);

  test('a synchronous gbrain child of the holder opens the brain as its owner, with no owner_unavailable', async () => {
    const home = makeHome({ engine: 'rust' });
    try {
      const run = await collect(spawnDriver(home, writeDriver(home, { holdMs: 0, openDatastore: false, childCli: ['sources', 'list', '--json'] }), ENV));
      const log = logOf(home);
      const child = log.split('\n').find(line => line.startsWith('child-')) ?? '';
      expect({ code: run.code, childOk: child.startsWith('child-ok '), ownerUnavailable: /owner_unavailable/.test(child) },
        `${child}\n${run.stderr}${run.stdout}`).toEqual({ code: 0, childOk: true, ownerUnavailable: false });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 240_000);
});
