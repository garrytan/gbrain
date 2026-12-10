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

(hasDatabase() ? describe : describe.skip)('write comparisons on Postgres', () => {
  beforeAll(async () => {
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 120_000);
  afterAll(async () => { await template.dispose(); });
  // Every clone carries the write capture, as `gbrain engine shadow start` installs it (capture-hooks.ts).
  beforeEach(async () => { ({ engine, close } = await template.clone()); await installCaptureHooks(engine as unknown as BrainEngine, mkdtempSync(join(tmpdir(), 'gbrain-capture-'))); }, 60_000);
  afterEach(async () => {
    await closeCaptureReaders();
    await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  defineWriteCompareScenarios({
    primary: () => engine, reset: async () => {}, kind: 'postgres',
    tempDir: () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-compare-pg-')); dirs.push(dir); return dir; },
    ...(HAVE_ADDON ? { addon: () => addon!, addonPath: BUILT } : {}),
  });
  defineFenceNegatives({
    primary: () => engine, reset: async () => {}, kind: 'postgres',
    tempDir: () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-compare-pg-')); dirs.push(dir); return dir; },
    ...(HAVE_ADDON ? { addon: () => addon!, addonPath: BUILT } : {}),
  });
});
