/**
 * Postgres twin of test/shadow-write-compare.test.ts: the capture reader's after-commit comparison (lane-owner ruling EMBER-pgcapture-plan:2143-PST; no preimage read, no held statement), the scratch replay with the real addon, the counts that
 * must never be comparable and the promise that the pilot never changes a primary write (scenarios in
 * test/helpers/shadow-write-compare-scenarios.ts), from a real Postgres primary. Needs DATABASE_URL and the addon
 * `bun run rust:build` writes for the replay scenarios; skips without a database (a missing addon skips only the replay,
 * and GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 * GBRAIN_TEST_REQUIRE_RUST_ADDON=1, set by the Rust engine workflow's shadow-follow-pg lane that runs this file, makes a
 * missing addon or database an error too.
 *
 * The last block runs the real `gbrain serve` over MCP stdio with write sampling on, sends a burst of page writes, then
 * closes the session the way an MCP client does (stdin ends, SIGTERM 2 s later).
 * 1. Protects: every write sample the serving process owed the shadow child reaches the child before the serving process
 *    exits, so the write tally books none as `uncomparable/pipe_unflushed` or `capability_missing/pipe_unflushed_nonqualifying`.
 * 2. Regression it catches: a child that saves its tally once per sample falls behind a burst, the samples pile up in the
 *    serving process's pipe buffer, and the process exits before the pipe drains; or an exit drain that gives up early.
 * 3. Existing coverage drives the supervisor and the child with fakes or in process; none runs a serve session whose exit
 *    races a backlog in a real pipe.
 * 4. No production seam: it uses only the CLI, the MCP SDK client and the status JSON.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { hasDatabase } from './helpers.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { decodeValue } from '../../src/shadow/codec.ts';
import { writeGeneration } from '../../src/shadow/attach.ts';
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import { installCaptureHooks } from '../../src/shadow/capture-hooks.ts';
import { closeCaptureReader, closeCaptureReaders } from '../../src/shadow/pg-capture.ts';
import { createWriteComparer } from '../../src/shadow/write-compare-child.ts';
import { MAX_PRE_LINKS, STATE_COLUMNS, WRITE_SAMPLE_FORMAT, type WriteEvent } from '../../src/shadow/write-compare.ts';
import { fillSeedFixture } from '../helpers/shadow-seed-fixture.ts';
import { page, settle, tallyOn, until } from '../helpers/shadow-write-compare-scenarios.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { defineFenceNegatives, defineWriteCompareScenarios } from '../helpers/shadow-write-compare-scenarios.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { manifestIsRunningBuild } from '../helpers/shadow-epoch-running.ts';
import { keylessBrainEnv } from '../helpers/provider-env.ts';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// The child opens its epoch with the real build inputs, read with the addon override inside `withEnv`; the status read after it runs outside
// that env. This file is not about the running-build comparison (test/shadow-epoch-running-build.test.ts pins it), so the manifest counts as current.
manifestIsRunningBuild();

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;
let addon: RustAddon | undefined;
const dirs: string[] = [];

// The Rust engine workflow's shadow-follow-pg lane runs this file with GBRAIN_TEST_REQUIRE_RUST_ADDON=1: a missing addon or database fails the file at load instead of skipping it.
if (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' && !HAVE_ADDON) {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${BUILT} does not exist; run bun run rust:build`);
}
if (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' && !hasDatabase()) {
  throw new Error('GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but no test database is set; set DATABASE_URL (and GBRAIN_TEST_ALLOW_DATABASE_URL=1)');
}

const ROOT = join(import.meta.dir, '..', '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const PAGES = 60;
const BURST_PAGES = 250;
const BURST_IN_FLIGHT = 4;
/** Every sample the child has settled: compared, differing, uncomparable (any reason) or capability_missing. */
const totalOf = (w: Record<string, any>): number => (w.comparable ?? 0) + (w.unexplained_difference ?? 0) + (w.uncomparable ?? 0) + (w.capability_missing ?? 0);

(hasDatabase() && HAVE_ADDON ? describe : describe.skip)('write samples across an MCP stdio serve exit on Postgres', () => {
  let home = '';
  let env: Record<string, string> = {};
  let database = '';
  let admin: ReturnType<typeof postgres> | undefined;
  const cli = (args: string[]) => spawnSync('bun', ['--no-env-file', CLI, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000 });
  const status = (): Record<string, any> => {
    const r = cli(['engine', 'shadow', 'status', '--json']);
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout);
  };

  beforeAll(async () => {
    const base = process.env.DATABASE_URL!;
    assertSafeE2eDatabaseUrl(base);
    database = `gbrain_test_serve_drain_${randomUUID().replace(/-/g, '')}`;
    admin = postgres(base, { max: 1, prepare: false });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    const url = new URL(base); url.pathname = `/${database}`;
    home = mkdtempSync(join(tmpdir(), 'gbrain-serve-drain-'));
    env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_RUST_ENGINE_ADDON: BUILT });
    const init = cli(['init', '--url', url.toString(), '--no-embedding', '--non-interactive', '--db-only']);
    expect(init.status).toBe(0);
    expect(cli(['engine', 'shadow', 'seed']).status).toBe(0);
    const plan = cli(['engine', 'shadow', 'start', '--plan', '--write-sample-rate', '1']);
    const hash = /plan_hash:?\s+(\S+)/.exec(plan.stdout + plan.stderr)?.[1];
    expect(hash).toBeTruthy();
    expect(cli(['engine', 'shadow', 'start', '--yes', '--expect', hash!, '--write-sample-rate', '1']).status).toBe(0);
  }, 300_000);

  afterAll(async () => {
    if (home) cli(['engine', 'shadow', 'stop', '--delete']);
    if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {}); await admin.end(); }
    if (home) rmSync(home, { recursive: true, force: true });
  }, 120_000);

  test('a burst of page writes then a client close loses no owed write sample', async () => {
    const dir = String(status().directory);
    const log = openSync(join(home, 'serve.log'), 'a');
    const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', CLI, 'serve'], cwd: ROOT, env, stderr: log });
    const client = new Client({ name: 'gbrain-serve-drain-test', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(transport);
      for (let i = 0; i < PAGES; i++) {
        const content = `---\ntitle: Drain ${i}\ntype: concept\ntags: [drain]\n---\n\n# Drain ${i}\n\nA placeholder page. See [[drain/page-${(i + 1) % PAGES}]].\n\n## Timeline\n\n- **2026-03-01** | placeholder event ${i}\n`;
        const r = await client.callTool({ name: 'put_page', arguments: { slug: `drain/page-${i}`, content } }) as { isError?: boolean };
        expect(r.isError ?? false).toBe(false);
      }
    } finally {
      await client.close().catch(() => {}); // ends stdin, then SIGTERM after 2 s and SIGKILL after 2 s more: what an MCP client does
      closeSync(log);
    }
    // The child settles the session's owed file at the end of its input and removes it.
    const owedLeft = () => readdirSync(dir).filter((f) => f.startsWith('write-owed.') || f.startsWith('write-pending.'));
    const until = Date.now() + 120_000;
    while (owedLeft().length && Date.now() < until) await Bun.sleep(500);
    const w = status().write_comparisons as Record<string, any>;
    const lost = {
      pipe_unflushed: w.uncomparable_by_reason?.pipe_unflushed ?? 0,
      pipe_unflushed_nonqualifying: w.capability_missing_by_family?.pipe_unflushed_nonqualifying ?? 0,
      line_unreadable: w.uncomparable_by_reason?.line_unreadable ?? 0,
      child_exit_deadline: w.uncomparable_by_reason?.child_exit_deadline ?? 0,
    };
    expect(lost).toEqual({ pipe_unflushed: 0, pipe_unflushed_nonqualifying: 0, line_unreadable: 0, child_exit_deadline: 0 });
    expect(owedLeft()).toEqual([]);
    // The serve process samples through the capture the real `shadow start` installed (lane-owner ruling EMBER-pgcapture-plan:2143-PST): every page write reaches the
    // tally with whatever verdict the capture gives it, and none is booked postgres_sampling_off or in_transaction (a PGLite booking).
    expect(totalOf(w)).toBeGreaterThanOrEqual(PAGES);
    expect(w.uncomparable_by_reason?.postgres_sampling_off ?? 0).toBe(0);
    expect(w.uncomparable_by_reason?.in_transaction ?? 0).toBe(0);
  }, 300_000);

  // A longer burst with several page writes in flight at once: about 40 write samples per put_page, so some 10,000 samples reach the child
  // (a 1,000-page run of the same burst took about a minute on 8 cores and lost none; that run is too slow for this file's E2E time cap).
  test('a longer burst of concurrent page writes then a client close loses no owed write sample', async () => {
    const dir = String(status().directory);
    const before = status().write_comparisons as Record<string, any>;
    const log = openSync(join(home, 'serve-burst.log'), 'a');
    const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', CLI, 'serve'], cwd: ROOT, env, stderr: log });
    const client = new Client({ name: 'gbrain-serve-burst-test', version: '1.0.0' }, { capabilities: {} });
    let next = 0;
    const writer = async () => {
      for (let i = next++; i < BURST_PAGES; i = next++) {
        const content = `---\ntitle: Burst ${i}\ntype: concept\ntags: [burst]\n---\n\n# Burst ${i}\n\nA placeholder page. See [[burst/page-${(i + 1) % BURST_PAGES}]].\n\n## Timeline\n\n- **2026-03-02** | placeholder event ${i}\n`;
        const r = await client.callTool({ name: 'put_page', arguments: { slug: `burst/page-${i}`, content } }) as { isError?: boolean };
        expect(r.isError ?? false).toBe(false);
      }
    };
    try {
      await client.connect(transport);
      await Promise.all(Array.from({ length: BURST_IN_FLIGHT }, writer));
    } finally {
      await client.close().catch(() => {}); // ends stdin, then SIGTERM after 2 s and SIGKILL after 2 s more: what an MCP client does
      closeSync(log);
    }
    const owedLeft = () => readdirSync(dir).filter((f) => f.startsWith('write-owed.') || f.startsWith('write-pending.'));
    const until = Date.now() + 120_000;
    while (owedLeft().length && Date.now() < until) await Bun.sleep(500);
    const w = status().write_comparisons as Record<string, any>;
    const lost = {
      pipe_unflushed: w.uncomparable_by_reason?.pipe_unflushed ?? 0,
      pipe_unflushed_nonqualifying: w.capability_missing_by_family?.pipe_unflushed_nonqualifying ?? 0,
      line_unreadable: w.uncomparable_by_reason?.line_unreadable ?? 0,
      child_exit_deadline: w.uncomparable_by_reason?.child_exit_deadline ?? 0,
    };
    expect(lost).toEqual({ pipe_unflushed: 0, pipe_unflushed_nonqualifying: 0, line_unreadable: 0, child_exit_deadline: 0 });
    expect(owedLeft()).toEqual([]);
    expect(totalOf(w) - totalOf(before)).toBeGreaterThanOrEqual(BURST_PAGES); // every page write reached the tally, with whatever verdict the capture gave it (about 40 samples per put_page, so far more than one each)
  }, 300_000);
});
