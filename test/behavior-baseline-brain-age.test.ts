/**
 * The behavior_changes notice's brain age on every engine (C1 P3 BASELINE-SWALLOW).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: with no recorded baseline and no upgrade history, `brainBaseline` calls a brain old (baseline `0`, so
 *    the notice shows) when its oldest source, archived sources included, predates the grace window, and fresh (the
 *    running VERSION) otherwise or with no source at all. A Rust brain answers exactly as PGLite and Postgres do: it
 *    reads its source records, because the Rust engine has no raw SQL.
 * 2. Fails when: the Rust engine's raw SQL refusal is swallowed again (every Rust brain then reads as fresh, and its
 *    first run records VERSION for good, so an old Rust brain never sees the notice), archived sources stop counting,
 *    or a brain with no source reads as old.
 * 3. Existing coverage: test/behavior-change-notice.test.ts pins the notice on PGLite and Postgres through
 *    `UPDATE sources SET created_at`; nothing ran the age read on the Rust engine.
 * 4. Seams: `now` moves the grace window instead of the stored creation time (the Rust store has no way to backdate a
 *    source); per-test GBRAIN_HOME with no upgrade-state.json; `persist: false` writes nothing. The Rust arm needs the
 *    addon `bun run rust:build` writes (it skips without it; GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an
 *    error). Postgres runs when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { FRESH_BRAIN_GRACE_MS, brainBaseline } from '../src/core/behavior-change-notice.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { VERSION } from '../src/version.ts';
import { archiveRustSource, createRustSource, openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

type Scenario = 'one source' | 'no source' | 'archived only' | 'active and archived';
const SCENARIOS: Scenario[] = ['one source', 'no source', 'archived only', 'active and archived'];

/** The source-table writes each scenario needs; the Rust store has no raw SQL, so its arm uses the store fixtures. */
async function arrange(engine: BrainEngine, scenario: Scenario): Promise<void> {
  const rust = engine.kind === 'rust';
  if (scenario === 'no source') {
    if (rust) for (const row of await engine.listSourceRecords()) await engine.deleteSourceRecord(row.id);
    else await engine.executeRaw('DELETE FROM sources');
  }
  if (scenario === 'archived only') {
    if (rust) for (const row of await engine.listSourceRecords()) await archiveRustSource(engine, row.id);
    else await engine.executeRaw('UPDATE sources SET archived = true');
  }
  if (scenario === 'active and archived') {
    if (rust) { await createRustSource(engine, 'older-archive', {}); await archiveRustSource(engine, 'older-archive'); }
    else await engine.executeRaw(`INSERT INTO sources (id, name, config, archived) VALUES ('older-archive', 'older-archive', '{}'::jsonb, true)`);
  }
}

/** The baseline a brain without a recorded one gets, judged at `now`; nothing is written. */
const baselineAt = (engine: BrainEngine, now: number) =>
  withEnv({ GBRAIN_HOME: mkdtempSync(join(tmpdir(), 'gbrain-brain-age-')) }, () => brainBaseline(engine, 'age', { persist: false, now }));

async function expectAge(engine: BrainEngine, scenario: Scenario): Promise<void> {
  const records = await engine.listSourceRecords();
  expect(records.length).toBe({ 'one source': 1, 'no source': 0, 'archived only': 1, 'active and archived': 2 }[scenario]);
  expect(records.filter(r => r.archived).length).toBe({ 'one source': 0, 'no source': 0, 'archived only': 1, 'active and archived': 1 }[scenario]);
  expect(await baselineAt(engine, Date.now())).toBe(VERSION);
  expect(await baselineAt(engine, Date.now() + 2 * FRESH_BRAIN_GRACE_MS)).toBe(scenario === 'no source' ? VERSION : '0');
}

const title = (scenario: Scenario) => `${scenario}: fresh inside the grace window, ${scenario === 'no source' ? 'and still fresh' : 'old'} once it has passed`;

for (const kind of testBackends()) {
  for (const scenario of SCENARIOS) {
    describe(`brain age for the behavior_changes notice (${kind})`, () => {
      let engine: BrainEngine;
      let close: () => Promise<void>;
      beforeAll(async () => {
        if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
        else {
          const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema();
          engine = pglite; close = () => pglite.disconnect();
        }
        await arrange(engine, scenario);
      }, 120_000);
      afterAll(async () => { await close(); });
      test(title(scenario), async () => { await expectAge(engine, scenario); });
    });
  }
}

for (const scenario of SCENARIOS) {
  describe('brain age for the behavior_changes notice (rust)', () => {
    let brain: RustBrainDir | null = null;
    beforeAll(async () => {
      if (!HAVE_ADDON) return;
      brain = await openRustBrain();
      await arrange(brain.engine as unknown as BrainEngine, scenario);
    }, 120_000);
    afterAll(async () => {
      if (!brain) return;
      await brain.engine.disconnect().catch(() => undefined);
      removeBrainDir(brain.dir);
    });
    test.skipIf(!HAVE_ADDON)(title(scenario), async () => { await expectAge(brain!.engine as unknown as BrainEngine, scenario); });
  });
}
