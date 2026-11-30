/**
 * PGLite: the follower never delays a primary call (scenarios in test/helpers/shadow-follow-no-delay-scenarios.ts). Postgres twin, at pools
 * of 1 and 4: test/e2e/shadow-follow-no-delay.test.ts. The copy check needs the addon `bun run rust:build` writes and skips without it
 * (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 */
import { afterAll, afterEach, beforeAll, beforeEach } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { defineNoDelayScenarios } from './helpers/shadow-follow-no-delay-scenarios.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

let primary: PGLiteEngine;
let twin: PGLiteEngine;
let addon: RustAddon;
const dirs: string[] = [];

beforeAll(async () => {
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
  twin = new PGLiteEngine();
  await twin.connect({});
  await twin.initSchema();
  if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
}, 120_000);
afterAll(async () => { await primary.disconnect(); await twin.disconnect(); });
beforeEach(async () => { await resetPgliteState(primary); await resetPgliteState(twin); });
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

defineNoDelayScenarios({
  primary: () => primary, twin: async () => twin, callOrderKept: true, addon: HAVE_ADDON ? () => addon : null, kind: 'pglite',
  tempDir: () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-follow-no-delay-')); dirs.push(dir); return dir; },
});
