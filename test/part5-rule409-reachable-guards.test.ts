import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { claimCoalescedGitEffects } from '../src/core/persistence/effect-journal.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { setEngineHostId } from '../src/core/persistence/identity.ts';
import { withEnv } from './helpers/with-env.ts';
import { readHeldConcepts } from '../src/core/persistence/concept-rebuild.ts';
import { writerVersionCheck } from '../src/commands/doctor/checks/writer-version.ts';
import { extractorFactsRepair } from '../src/core/repair/extractor-facts.ts';
import { createReadinessCache, probedReadiness } from '../src/core/readiness.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';
import { openRustBrain, removeBrainDir, rustArmRequested, type RustBrainDir } from './engine-parity/rust-arm.ts';

const requested = process.env.PART5_RULE409_REACHABLE_PRODUCT === '1';
if (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' && !requested) {
  throw new Error('Required reachable-product lane needs PART5_RULE409_REACHABLE_PRODUCT=1; refusing to skip');
}
const postgresUrl = requested ? requirePostgresTestDatabase() : null;
if (requested && !rustArmRequested()) throw new Error('PART5_RULE409_REACHABLE_PRODUCT=1 requires GBRAIN_TEST_RUST_ARM=1');

const HOST = '00000000-0000-4000-8000-000000000001';
const WORKTREE = '00000000-0000-4000-8000-000000000002';
const scope = { brain_id: 'part5-rule409', source_ids: ['default'] };
let pglite: PGLiteEngine;
let postgres: PostgresEngine;
let closePostgres: () => Promise<void>;
let rust: RustBrainDir;

async function sqlAssertions(engine: BrainEngine): Promise<void> {
  // A positive limit enters the real exported claim path; no matching worktree keeps SQL's result empty.
  expect(await claimCoalescedGitEffects(engine, HOST, WORKTREE, 1)).toEqual([]);
  expect(await runPersistenceEffects(engine, { engine: engine.kind } as never, { hostId: HOST, limit: 0 })).toBe(0);
  expect((await runPersistenceAdministration(engine, 'writer_status', {})).writer_versions).toEqual([]);
  expect(await writerVersionCheck(engine)).toMatchObject({ name: 'writer_version', status: 'ok' });
  expect(await extractorFactsRepair.plan(engine, scope, null, { apply: false })).toMatchObject({ items: [] });
  expect(await readHeldConcepts(engine, true)).toEqual({ held: [], kept: [] });
  const readiness = await probedReadiness(engine, { cache: createReadinessCache() });
  expect(readiness).toContainEqual(expect.objectContaining({ capability: 'worker', state: 'ok', reason: 'no_pending_jobs' }));
}

async function expectRefusal(run: () => Promise<unknown>, member: string): Promise<void> {
  await expect(run()).rejects.toMatchObject({
    code: 'engine_capability_missing', reason: 'raw_sql',
    detail: `member=${member} capability=raw_sql outcome=none written=nothing`,
  });
}

if (!requested) describe('Rule409 reachable SQL behavior smoke', () => {
  beforeAll(async () => {
    pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
  });

  afterAll(async () => { await pglite?.disconnect(); });

  test('real exported SQL caller paths execute on a fresh PGLite brain', async () => {
    await sqlAssertions(pglite);
  }, 60_000);
});

describe.skipIf(!requested)('Rule409 reachable historical boundaries', () => {
  beforeAll(async () => {
    pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    ({ engine: postgres, close: closePostgres } = await isolatedPersistencePostgres(postgresUrl!));
    rust = await openRustBrain();
  }, 120_000);

  afterAll(async () => {
    await pglite?.disconnect();
    await closePostgres?.();
    await rust?.engine.disconnect();
    if (rust) removeBrainDir(rust.dir);
  });

  test('real SQL caller paths preserve their empty-database master behavior', async () => {
    await sqlAssertions(pglite);
    await sqlAssertions(postgres);
  }, 60_000);

  test('real Rust caller paths name each first historical boundary before SQL or a swallowing catch', async () => {
    await expectRefusal(() => claimCoalescedGitEffects(rust.engine, HOST, WORKTREE, 1), 'claimCoalescedGitEffects');
    // The effect pass is served on Rust now (EMBER-journal-4-12, gate move): an empty pass resolves 0 like the SQL arms.
    expect(await runPersistenceEffects(rust.engine, { engine: 'pglite' } as never, { hostId: HOST, limit: 0 })).toBe(0);
    await expectRefusal(() => writerVersionCheck(rust.engine), 'recentWriterVersions');
    await expectRefusal(() => extractorFactsRepair.plan(rust.engine, scope, null, { apply: false }), 'recentWriterVersions');
    await expectRefusal(() => readHeldConcepts(rust.engine, true), 'readHeldConceptRows');
    expect((await probedReadiness(rust.engine, { cache: createReadinessCache() })).filter(e => e.capability !== 'facts_drain')).toEqual((await probedReadiness(pglite, { cache: createReadinessCache() })).filter(e => e.capability !== 'facts_drain'));
    // Writer status reads its versions through the typed listWriterVersions now (EMBER-journal-11). With no host identity
    // (an empty home, so no earlier test's host.json answers) an empty brain lists none; with one, the host consumer list
    // answers [] (listHostConsumerRows: the Rust store keeps no consumer rows) and the whole report resolves: an empty brain
    // has no worktree, so the owner-activity read (owner-activity.ts, still raw SQL) never runs. Last: the host id stays.
    await withEnv({ GBRAIN_HOME: mkdtempSync(join(tmpdir(), 'rule409-writer-status-')) }, async () =>
      expect(((await runPersistenceAdministration(rust.engine, 'writer_status', {})) as { writer_versions: unknown }).writer_versions).toEqual([]));
    setEngineHostId(rust.engine, HOST);
    const status = await runPersistenceAdministration(rust.engine, 'writer_status', {}) as { host: { consumers: unknown }; worktrees: unknown; writer_versions: unknown };
    expect({ consumers: status.host.consumers, worktrees: status.worktrees, versions: status.writer_versions }).toEqual({ consumers: [], worktrees: [], versions: [] });
  }, 60_000);
});
