/**
 * Postgres twin of test/shadow-folder-rules-restart.test.ts (scenarios in test/helpers/shadow-folder-rules-restart-scenarios.ts): a child the
 * serving process starts asks a Postgres primary whether it holds a folder rule or a pending prefix, so a rule whose mark could not be written
 * is not forgotten when the process that wrote it exits. Needs DATABASE_URL and the addon `bun run rust:build` writes (skipped without it;
 * GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error).
 */
import { afterAll, afterEach, beforeAll, beforeEach, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { hasDatabase } from './helpers.ts';
import { describeWithDatabase } from '../helpers/seed-evidence.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { cleanScenarioDirs, expectCountReadsThePrimary, expectNoRowsServes, expectRestartedProcessRefuses } from '../helpers/shadow-folder-rules-restart-scenarios.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
const d = describeWithDatabase(hasDatabase());
const withAddon = test.skipIf(!HAVE_ADDON);

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;
let addon: RustAddon;

d('a child started by a new serving process, on a Postgres primary', () => {
  beforeAll(async () => {
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => { await close(); cleanScenarioDirs(); });

  test('the count reads the rows of both tables', async () => { await expectCountReadsThePrimary(engine); }, 60_000);
  withAddon('refuses a read with no caller after the process that wrote a rule with no mark exits (folder_rules_unseeded)', async () => { await expectRestartedProcessRefuses(engine, addon, 'postgres'); }, 60_000);
  withAddon('serves it when the primary holds no folder rule', async () => { await expectNoRowsServes(engine, addon, 'postgres'); }, 60_000);
});
