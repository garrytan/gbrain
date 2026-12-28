import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimCoalescedGitEffects } from '../src/core/persistence/effect-journal.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { readHeldConcepts } from '../src/core/persistence/concept-rebuild.ts';
import { writerVersionCheck } from '../src/commands/doctor/checks/writer-version.ts';
import { extractorFactsRepair } from '../src/core/repair/extractor-facts.ts';
import { createReadinessCache, probedReadiness } from '../src/core/readiness.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const HOST = '00000000-0000-4000-8000-000000000001';
const WORKTREE = '00000000-0000-4000-8000-000000000002';
const scope = { brain_id: 'part5-rule409', source_ids: ['default'] };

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

for (const backend of testBackends()) describe(`Rule409 reachable SQL behavior (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      return;
    }
    engine = new PGLiteEngine();
    close = () => engine.disconnect();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => { await close?.(); });

  test('real SQL caller paths preserve their empty-database master behavior', async () => {
    await sqlAssertions(engine);
  }, 60_000);
});
