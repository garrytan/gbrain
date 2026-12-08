/**
 * Postgres twin of test/shadow-follow-no-delay.test.ts, at pools of 1 and 4: the follower never delays a primary call (scenarios in
 * test/helpers/shadow-follow-no-delay-scenarios.ts). Needs DATABASE_URL; the copy check also needs the addon `bun run rust:build` writes
 * and skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { hasDatabase } from './helpers.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { defineNoDelayScenarios } from '../helpers/shadow-follow-no-delay-scenarios.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

let addon: RustAddon;

for (const poolSize of [1, 4]) {
  (hasDatabase() ? describe : describe.skip)(`Postgres pool of ${poolSize}`, () => {
    let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
    let engine: PostgresEngine;
    let close: () => Promise<void>;
    const closers: Array<() => Promise<void>> = [];
    const dirs: string[] = [];
    beforeAll(async () => {
      template = await persistencePostgresTemplate(process.env.DATABASE_URL!, poolSize);
      if (HAVE_ADDON && !addon) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    }, 120_000);
    afterAll(async () => { await template.dispose(); });
    beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
    afterEach(async () => {
      await close();
      for (const done of closers.splice(0)) await done();
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    defineNoDelayScenarios({
      primary: () => engine,
      twin: async () => { const clone = await template.clone(); closers.push(clone.close); return clone.engine; },
      callOrderKept: poolSize === 1,
      addon: HAVE_ADDON ? () => addon : null, kind: 'postgres',
      tempDir: () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-follow-no-delay-pg-')); dirs.push(dir); return dir; },
    });
  });
}
