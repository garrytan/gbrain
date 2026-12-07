/**
 * A folder rule written while the shadow directory took no mark is not forgotten when the serving process that wrote it exits: the next
 * process's child asks the primary, the one durable record of the rule, whether it holds any folder rule or pending prefix when it starts, and
 * holds its read lines until it has the answer. Rows, a count that fails or one that takes too long tell the child (`folder_rules`); none
 * lets it serve (`folder_rules_clear`).
 *
 * Authoring gate (docs/TESTING.md): (1) protects "a child started after a lost mark still refuses what a folder rule restricts".
 * (2) Fails when a child starts without asking the primary, when its read lines are replayed before the answer, when a count that fails
 * or is not complete reads as none, or when no rows still tell the child to hold rules.
 * (3) The mark's own cases are in test/shadow-folder-rules-written.test.ts and test/shadow-folder-rules-unwritable.test.ts.
 * (4) No production seam beyond the harness's `checksFolderRules` (the supervisor's env flag passed through): the real Rust engine on a store
 * seeded from the primary, the rig's in-process child. The Postgres twin is test/e2e/shadow-folder-rules-restart.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import * as child from '../src/shadow/child.ts';
import { writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { SEED } from './helpers/shadow-stable-harness.ts';
import { ShadowFollower } from '../src/shadow/follower.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { cleanScenarioDirs, expectCountReadsThePrimary, expectNoRowsServes, expectRestartedProcessRefuses } from './helpers/shadow-folder-rules-restart-scenarios.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
const withAddon = test.skipIf(!HAVE_ADDON);

let primary: PGLiteEngine;
let addon: RustAddon;
beforeAll(async () => {
  primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema();
  if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
});
afterAll(async () => { await primary.disconnect(); cleanScenarioDirs(); });
beforeEach(async () => { await resetPgliteState(primary); });

describe('the count of the primary\'s folder rules', () => {
  test('is yes for a row in either table, no for none, and yes for a source that cannot be read', async () => { await expectCountReadsThePrimary(primary); });
});

describe('a child started by a new serving process', () => {
  withAddon('refuses a read with no caller when the primary holds a rule whose mark could not be written by the process that wrote it (folder_rules_unseeded)', async () => {
    await expectRestartedProcessRefuses(primary, addon, 'pglite');
  }, 60_000);

  withAddon('serves it when the primary holds no folder rule, and is told no folder_rules line', async () => {
    await expectNoRowsServes(primary, addon, 'pglite');
  }, 60_000);

  test('is told folder_rules when the count takes longer than the follower waits', async () => {
    const lines: string[] = [];
    const slow = { pauseMs: 0, read: () => new Promise<never>(() => undefined), close: async () => undefined };
    const f = new ShadowFollower({ reads: slow as never, rpc: (async () => ({})) as never, folderRulesCountMs: 20, send: (line) => { lines.push(line); return true; } });
    f.folderRulesAtChildStart();
    await new Promise((resolve) => setTimeout(resolve, 100));
    f.close();
    expect(lines.map((l) => JSON.parse(l).t)).toEqual(['folder_rules']);
  });

  test('is told folder_rules_clear, once, when the primary holds none', async () => {
    const lines: string[] = [];
    const reads = openReadSource(primary, { pauseMs: 0 });
    const f = new ShadowFollower({ reads, rpc: (async () => ({})) as never, send: (line) => { lines.push(line); return true; } });
    try {
      f.folderRulesAtChildStart();
      for (let i = 0; i < 100 && lines.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(lines.map((l) => JSON.parse(l).t)).toEqual(['folder_rules_clear']);
    } finally { f.close(); await reads.close(); }
  });

  describe('the child holds its read lines for the answer', () => {
    const seeded = (): string => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-folder-rules-hold-'));
      writeSeedRecord(dir, { ...SEED, unseeded_gap_rows: { access_rules: 0, access_pending_coverage: 0 } } as unknown as SeedRecord);
      return dir;
    };
    const settled = async (p: Promise<void>): Promise<boolean> => Promise.race([p.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 40))]);

    test('until folder_rules_clear: then it serves', async () => {
      const dir = seeded();
      try {
        const run = {};
        const held = child.readsHeld(run, true, 5_000);
        expect(await settled(held)).toBe(false);
        child.heardFolderRules(dir, SEED.seed_id, () => null, run, false);
        expect(await settled(held)).toBe(true);
        expect(child.folderRulesOf(dir, SEED.seed_id, run)()).toBe(false);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    test('until folder_rules: then it refuses', async () => {
      const dir = seeded();
      try {
        const run = {};
        const held = child.readsHeld(run, true, 5_000);
        child.heardFolderRules(dir, SEED.seed_id, () => null, run, true);
        expect(await settled(held)).toBe(true);
        expect(child.folderRulesOf(dir, SEED.seed_id, run)()).toBe(true);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    test('and an answer that never comes counts as folder rules held, after the wait', async () => {
      const dir = seeded();
      try {
        const run = {};
        await child.readsHeld(run, true, 50);
        expect(child.folderRulesOf(dir, SEED.seed_id, run)()).toBe(true);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    test('a child whose serving process counts nothing (no follower) waits for nothing', async () => {
      expect(await settled(child.readsHeld({}, false, 5_000))).toBe(true);
    });
  });
});
