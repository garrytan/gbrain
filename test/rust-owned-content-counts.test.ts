/**
 * Contract-first count regression for listOwnedContentRows. Real journal writers seed an isolated, in-memory SQL
 * brain (and, only when explicitly requested, a fresh Rust brain); no fake sourceWorkCounts or native/store shim.
 * The SQL oracle is independent of engine-sql/owned-content.ts: four separate FILTER counts, pinned to explicit
 * intermediate answers. Native errors are collected until the final comparison, so a missing binding cannot prevent
 * the remaining request/effect fixture states from being built. This is deliberately red on the missing native bridge.
 * No configured database, filesystem content, background consumer, or addon is needed for the SQL-only test.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { createSource } from './engine-parity/harness.ts';
import { seedHostBinding, seedSourceBinding, seedWorktree } from './engine-parity/persistence-fixtures.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';

const HOST = '00000000-0000-4000-8000-0000000000c1';
type Counts = { pending: number; recovering: number };
type Step = { label: string; expected: Counts; actual: Counts | { error: string } };

/** Independent SQL oracle: do not call the migrated reader to calculate its own expected answer. */
async function sqlCounts(engine: BrainEngine, incarnation: string): Promise<Counts> {
  const [row] = await engine.executeRaw<{ rq: number; rr: number; eq: number; er: number }>(`SELECT
    (SELECT count(*) FILTER (WHERE state=ANY(ARRAY['queued','running']) AND recovery IS NULL)::int
      FROM persistence_requests WHERE source_id=$1 AND source_incarnation=$2::uuid) AS rq,
    (SELECT count(*) FILTER (WHERE state='recovering' OR recovery IS NOT NULL)::int
      FROM persistence_requests WHERE source_id=$1 AND source_incarnation=$2::uuid) AS rr,
    (SELECT count(*) FILTER (WHERE kind='withdrawal-mirror' AND state=ANY(ARRAY['queued','running']) AND recovery IS NULL)::int
      FROM persistence_effects WHERE source_id=$1 AND source_incarnation=$2::uuid) AS eq,
    (SELECT count(*) FILTER (WHERE recovery IS NOT NULL)::int
      FROM persistence_effects WHERE source_id=$1 AND source_incarnation=$2::uuid) AS er`, ['notes', incarnation]);
  if (!row) throw new Error('count oracle returned no row');
  return { pending: row.rq + row.eq, recovering: row.rr + row.er };
}

async function countMatrix(engine: BrainEngine, backend: 'pglite' | 'rust'): Promise<Step[]> {
  await createSource(engine, backend, 'notes', {}, '/var/tmp/owned-count-notes');
  await createSource(engine, backend, 'other', {}, '/var/tmp/owned-count-other');
  const incarnation = (await engine.readSourceState('notes'))!.incarnation;
  const other = (await engine.readSourceState('other'))!.incarnation;
  const old = randomUUID();
  const worktree = await seedWorktree(engine, HOST);
  await seedHostBinding(engine, worktree, HOST, '/var/tmp/owned-count-root');
  await seedSourceBinding(engine, 'notes', incarnation, worktree, 'content');
  await engine.setConfig(`shared_skills.content.v1.notes.${incarnation}`, 'receipt');
  await (await engine.writerReleaseStore()).setBrainEnabled(true);
  const steps: Step[] = [];
  const check = async (label: string, pending: number, recovering: number) => {
    const expected = { pending, recovering };
    if (backend === 'pglite') expect({ label, counts: await sqlCounts(engine, incarnation) }).toEqual({ label, counts: expected });
    const actual = await engine.listOwnedContentRows(['notes'], false).then(rows => {
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: 'notes', incarnation, owner_root: '/var/tmp/owned-count-root', relative_path: 'content' });
      return { pending: rows[0]!.pending, recovering: rows[0]!.recovering };
    }, (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
    steps.push({ label, expected, actual });
  };
  type RequestState = 'queued' | 'deferred' | 'running' | 'recovering' | 'committed' | 'failed' | 'cancelled';
  const request = async (state: RequestState, recovery = false, sourceId = 'notes', sourceIncarnation = incarnation) => {
    const { id } = await engine.insertWriteRequest({
      principalKind: 'local_cli', principalId: 'count-fixture', requestId: randomUUID(), operation: 'put_page', sourceId,
      sourceIncarnation, pageId: null, slug: `notes/${randomUUID()}`, worktreeId: null, topologyGeneration: null,
      digest: 'count-fixture', intent: {}, authority: {}, intentBytes: 0, terminalReservation: 0, targetKind: 'page',
      protocolVersion: 1, admitterVersion: 'count-fixture', admitterHostId: null, counterKeys: [], clientRequestId: null,
      state: state === 'deferred' ? 'deferred' : 'queued', deferredRefreshId: null,
    });
    if (state === 'running' || state === 'recovering') {
      const token = randomUUID();
      await engine.stampWriteClaim(id, token, 60_000, '{}');
      if (state === 'recovering') await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await (await tx.publicationJournalStore()).markRecovering(id, token, 'fixture');
      });
    } else if (state === 'committed' || state === 'failed' || state === 'cancelled') {
      await engine.completeWriteRow({ id, state, outcome: null, errorCode: null, errorMessage: null,
        consumerVersion: 'count-fixture', consumerHostId: null, errorDetail: null, resultBytes: 0,
        counterKeys: [], intentBytes: 0, retainedBytes: 0, terminalReservation: 0, probePurges: false });
    }
    if (recovery) await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      // Presence, not JSON truthiness, is the SQL predicate. A false JSON value is still non-NULL.
      await (await tx.publicationJournalStore()).growRecoveryStaging('persistence_requests', id, false, 0);
    });
    return id;
  };
  const effect = async (kind: string, state: 'queued' | 'running' | 'committed' | 'failed', recovery = false,
    sourceId = 'notes', sourceIncarnation = incarnation) => {
    // Parent source deliberately stays notes: filtering effects by parent source instead of their own is wrong.
    const id = await request('committed');
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.insertPublicationEffects({ requestId: id, revision: null, sourceId, sourceIncarnation, worktreeId: null,
        effects: [{ kind, data: { parked: [] } }] });
    });
    const rows = await engine.listRetryTrackedEffects<{ id: string | number; kind: string }>(id, false, []);
    expect(rows).toHaveLength(1);
    const effectId = rows[0]!.id;
    if (state !== 'queued') await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      const token = randomUUID();
      expect(await tx.stampEffectClaim({ id: effectId, token, ownerJson: '{}' })).not.toBeNull();
      if (state === 'committed') await tx.completeEffectRow({ id: effectId, token, outcomeJson: '{}' });
      if (state === 'failed') await tx.failEffectRow({ id: effectId, token, reason: 'fixture' });
    });
    if (recovery) await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await (await tx.publicationJournalStore()).growRecoveryStaging('persistence_effects', effectId, false, 0);
    });
  };
  await check('empty positive owner binding', 0, 0);
  await request('queued'); await request('running');
  await check('queued and running requests', 2, 0);
  await request('deferred'); await request('committed'); await request('failed'); await request('cancelled');
  await check('deferred and terminal requests excluded without recovery', 2, 0);
  await request('recovering');
  await check('recovering request with NULL record', 2, 1);
  await request('queued', true); await request('running', true); await request('failed', true);
  await request('recovering', true); await request('committed', true);
  await check('record-bearing requests counted once, including recovering and terminal', 2, 6);
  await effect('withdrawal-mirror', 'queued'); await effect('withdrawal-mirror', 'running');
  await check('queued and running withdrawal mirrors', 4, 6);
  await effect('withdrawal-mirror', 'committed'); await effect('withdrawal-mirror', 'failed');
  await effect('git', 'queued'); await effect('embedding', 'running');
  await check('terminal mirrors and other pending effect kinds excluded', 4, 6);
  await effect('withdrawal-mirror', 'queued', true); await effect('git', 'committed', true); await effect('embedding', 'failed', true);
  await effect('git', 'queued', true); await effect('embedding', 'running', true);
  await check('all effect kinds and terminal states recover, never pending twice', 4, 11);
  for (const [source, inc] of [['notes', old], ['other', other]] as const) {
    await request('queued', false, source, inc); await request('failed', true, source, inc);
    await effect('withdrawal-mirror', 'queued', false, source, inc); await effect('git', 'failed', true, source, inc);
  }
  await check('stale incarnation and other source work excluded independently', 4, 11);
  // A limited diagnostics listing is not an exact count. >1000 qualifying records must all contribute.
  for (let n = 0; n < 1001; n++) {
    await request('queued');
    await effect('withdrawal-mirror', 'queued');
  }
  await check('whole request AND effect relations, not bounded diagnostic listings', 2006, 11);
  return steps;
}

test('owned-content typed SQL counts match independent request/effect semantics at every step', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' });
  try {
    await engine.initSchema();
    const steps = await countMatrix(engine, 'pglite');
    expect(steps).toHaveLength(10);
    expect(steps.map(({ label, actual }) => ({ label, counts: actual })))
      .toEqual(steps.map(({ label, expected }) => ({ label, counts: expected })));
  } finally { await engine.disconnect(); }
}, 120_000);

// Explicit opt-in: a missing requested addon fails in openRustBrain; no installed/shared-addon fallback added here.
// Plain test, not parityTest: engine_capability_missing and ordinary TypeErrors must FAIL, never count as a stop.
// Native acceptance needs this test run with a source-matching fresh addon, not just a SQL-only green receipt.
test.skipIf(!rustArmRequested())('owned-content Rust typed counts match the independently SQL-verified matrix', async () => {
  if (!process.env.GBRAIN_TEST_RUST_ENGINE_ADDON) throw new Error('count regression requires an explicit fresh GBRAIN_TEST_RUST_ENGINE_ADDON');
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: process.env.GBRAIN_TEST_RUST_ENGINE_ADDON } });
  console.log(`[owned count fixture] native engineBuild=${addon.engineBuild}`);
  const { engine, dir } = await openRustBrain();
  try {
    const steps = await countMatrix(engine as unknown as BrainEngine, 'rust');
    expect(steps).toHaveLength(10);
    expect(steps.map(({ label, actual }) => ({ label, counts: actual })))
      .toEqual(steps.map(({ label, expected }) => ({ label, counts: expected })));
  } finally {
    try { await engine.disconnect(); }
    finally {
      removeBrainDir(dir);
      expect(existsSync(dir)).toBe(false);
      console.log('[owned count fixture] own native brain removed');
    }
  }
}, 120_000);
