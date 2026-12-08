/**
 * The `sync.admission` dating record on a Rust brain.
 *
 *  - Contract: `writeSyncAdmission` stores the value and its `set_at`; `readSyncAdmissionSetting` then answers that same
 *    `set_at`, on PGLite and Rust alike. A value changed after the stamp (config written without a new stamp) dates
 *    nothing: `set_at` is null.
 *  - Regression: the Rust `readSyncAdmissionSettingRow` answered `row_value: null, set_at: null` always, though
 *    `writeSyncAdmissionStamp` stores the record, so `config get sync.admission` printed `set_at unknown` and
 *    `syncAdmissionStatus` judged every pass and request against no cutoff.
 *  - Arms: PGLite always; Rust when the addon is built (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an error).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { readSyncAdmissionSetting, SYNC_ADMISSION_KEY, writeSyncAdmission } from '../src/core/persistence/sync-admission.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 60_000);
afterAll(() => pglite.disconnect());

type Arm = { name: 'pglite' | 'rust'; skip: boolean; run: <T>(fn: (engine: BrainEngine) => Promise<T>) => Promise<T> };
const ARMS: Arm[] = [
  { name: 'pglite', skip: false, run: (fn) => fn(pglite) },
  {
    name: 'rust', skip: !HAVE_ADDON, run: async (fn) => {
      const brain = await openRustBrain();
      try { return await fn(brain.engine as unknown as BrainEngine); } finally { await brain.engine.disconnect(); removeBrainDir(brain.dir); }
    },
  },
];

describe('sync.admission keeps the set_at its write stamped', () => {
  for (const arm of ARMS) {
    test.skipIf(arm.skip)(`${arm.name}: a read after the write answers the stamped set_at`, async () => {
      const seen = await arm.run(async (engine) => {
        const setAt = await writeSyncAdmission(engine, 'imports_only');
        const after = await readSyncAdmissionSetting(engine);
        // A value written without a new stamp is not dated by the old one.
        await engine.setConfig(SYNC_ADMISSION_KEY, 'classify_only');
        const changed = await readSyncAdmissionSetting(engine);
        await engine.unsetConfig(SYNC_ADMISSION_KEY);
        return { setAt, after, changed };
      });
      expect(typeof seen.setAt).toBe('string');
      expect(seen.after).toMatchObject({ value: 'imports_only', stored: 'imports_only', set_at: seen.setAt });
      expect(seen.changed).toMatchObject({ value: 'classify_only', stored: 'classify_only', set_at: null });
    }, 60_000);
  }
});
