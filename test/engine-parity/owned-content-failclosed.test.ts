/**
 * Accepted interim boundary, not positive Rust parity: SQL returns populated owned-content rows; Rust refuses them
 * explicitly until recovery presence and the composite snapshot are exact. Real writers and real engines only.
 * Separate backend tests ensure a reference failure never prevents the requested native arm from running.
 */
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { createSource, archiveSource, parityArms } from './harness.ts';
import { seedHostBinding, seedSourceBinding, seedWorktree } from './persistence-fixtures.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { loadRustArmAddon, openRustBrain, removeBrainDir, rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const HOST = '00000000-0000-4000-8000-0000000000c1';
const { parityTest } = parityArms(testBackends());
type Backend = 'pglite' | 'postgres' | 'rust';
const backends: Backend[] = ['pglite', ...(process.env.DATABASE_URL ? ['postgres' as const] : []),
  ...(rustArmRequested() ? ['rust' as const] : [])];

async function withEngine(backend: Backend, run: (engine: BrainEngine) => Promise<void>) {
  if (backend === 'postgres') {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4, { collation: 'en_US' });
    try { await run(pg.engine); } finally { await pg.close(); }
  } else if (backend === 'rust') {
    if (!process.env.GBRAIN_TEST_RUST_ENGINE_ADDON) throw new Error('an explicit source-matching test addon is required');
    const addon = await loadRustArmAddon();
    expect(addon.engineBuild).toMatch(/^[a-f0-9]{64}$/);
    console.log(`[owned-content failclosed] engineBuild=${addon.engineBuild}`);
    const { engine, dir } = await openRustBrain();
    try { await run(engine); }
    finally { try { await engine.disconnect(); } finally { removeBrainDir(dir); expect(existsSync(dir)).toBe(false); } }
  } else {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' });
    try { await engine.initSchema(); await run(engine); } finally { await engine.disconnect(); }
  }
}

async function own(engine: BrainEngine, backend: Backend, id: string) {
  await createSource(engine, backend, id, {}, `/var/tmp/owned-failclosed-${id}`);
  const incarnation = (await engine.readSourceState(id))!.incarnation;
  const worktreeId = await seedWorktree(engine, HOST);
  await seedHostBinding(engine, worktreeId, HOST, `/var/tmp/owned-failclosed-root-${id}`);
  await seedSourceBinding(engine, id, incarnation, worktreeId, `content/${id}`);
  await engine.setConfig(`shared_skills.content.v1.${id}.${incarnation}`, 'receipt');
  return incarnation;
}

async function request(engine: BrainEngine, incarnation: string) {
  await engine.insertWriteRequest({ principalKind: 'local_cli', principalId: 'owned-failclosed', requestId: randomUUID(),
    operation: 'put_page', sourceId: 'notes', sourceIncarnation: incarnation, pageId: null, slug: `notes/${randomUUID()}`,
    worktreeId: null, topologyGeneration: null, digest: 'fixture', intent: {}, authority: {}, intentBytes: 0,
    terminalReservation: 0, targetKind: 'page', protocolVersion: 1, admitterVersion: 'fixture', admitterHostId: null,
    counterKeys: [], clientRequestId: null, state: 'queued', deferredRefreshId: null });
}

// This all-arm case covers the safe empty result. The detailed fixture below
// separately proves that populated owned-content reads refuse rather than
// inventing a coherent recovery snapshot on Rust.
parityTest(
  'owned-content known-empty reads agree across all engine arms',
  { methods: ['listOwnedContentRows'] },
  async (engine) => {
    await (await engine.writerReleaseStore()).setBrainEnabled(true);
    return engine.listOwnedContentRows(null, false);
  },
);

async function populated(engine: BrainEngine, backend: Backend, sourceIds: readonly string[] | null, inherited: boolean) {
  // Owner: part 5 recovery owner. Remove after exact NULL/JSON-null recovery and snapshot parity.
  // Engineering-only pin expires end of December 15, 2026 PST; it is not positive parity.
  const pin = JSON.parse(readFileSync(new URL('../fixtures/rust-loss-pins/owned-content.json', import.meta.url), 'utf8'));
  expect(pin.owner).toBe('part 5 recovery owner');
  expect(Date.now()).toBeLessThanOrEqual(Date.parse(pin.expiresAt));
  if (backend === 'rust') {
    let error: unknown;
    try { await engine.listOwnedContentRows(sourceIds, inherited); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: 'engine_capability_missing', reason: 'persistence_journal' });
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('the native reader must refuse');
    expect(error.message).toContain('listOwnedContentRows');
    expect(error.message).toContain('exact recovery presence');
    expect(error.message).toContain('coherent source/receipt/owner/work snapshot');
    expect(error).toMatchObject({ detail: expect.stringContaining('outcome=none written=nothing') });
  } else {
    const rows = await engine.listOwnedContentRows(sourceIds, inherited);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'notes', owner_root: '/var/tmp/owned-failclosed-root-notes',
      relative_path: 'content/notes', pending: 2, recovering: 0, receipt: 'receipt' });
  }
}

for (const backend of backends) {
  test(`owned-content proven-empty cases remain empty (${backend})`, async () => {
    await withEngine(backend, async engine => {
      await (await engine.writerReleaseStore()).setBrainEnabled(true);
      // No selected local path. The source-row scan proves these, without mixing receipt/owner snapshots.
      expect(await engine.listOwnedContentRows(null, false)).toEqual([]);
      await (await engine.writerReleaseStore()).setBrainEnabled(false);
      await createSource(engine, backend, 'no-path');
      await createSource(engine, backend, 'archived', {}, '/var/tmp/owned-failclosed-archived');
      await archiveSource(engine, backend, 'archived');
      await (await engine.writerReleaseStore()).setBrainEnabled(true);
      for (const ids of [null, [], ['unknown'], ['no-path'], ['archived'], ['archived', 'no-path']] as const) {
        expect(await engine.listOwnedContentRows(ids, false)).toEqual([]);
        expect(await engine.listOwnedContentRows(ids, true)).toEqual([]);
      }
      await (await engine.writerReleaseStore()).setBrainEnabled(false);
      await own(engine, backend, 'notes');
      await (await engine.writerReleaseStore()).setBrainEnabled(true);
      // Real matching data elsewhere cannot turn an excluded scope into a refusal or leak a row.
      for (const ids of [[], ['unknown'], ['no-path'], ['archived']] as const)
        expect(await engine.listOwnedContentRows(ids, true)).toEqual([]);
      await (await engine.writerReleaseStore()).setBrainEnabled(false);
      expect(await engine.listOwnedContentRows(['notes'], false)).toEqual([]);
      expect(await engine.listOwnedContentRows(null, false)).toEqual([]);
    });
  }, 120_000);

  test(`owned-content potentially qualifying source never invents an absence proof (${backend})`, async () => {
    await withEngine(backend, async engine => {
      await createSource(engine, backend, 'notes', {}, '/var/tmp/owned-failclosed-bare');
      await (await engine.writerReleaseStore()).setBrainEnabled(true);
      // The SQL statement proves there is no binding. Separate native reads would not prove one coherent absence.
      expect(await engine.readContentReceiptBinding('notes')).toBeNull();
      if (backend === 'rust') await populated(engine, backend, ['notes'], false);
      else expect(await engine.listOwnedContentRows(['notes'], false)).toEqual([]);
    });
  }, 120_000);

  test(`owned-content populated read is SQL rows or an explicit Rust refusal (${backend})`, async () => {
    await withEngine(backend, async engine => {
      const incarnation = await own(engine, backend, 'notes');
      await request(engine, incarnation); await request(engine, incarnation);
      await (await engine.writerReleaseStore()).setBrainEnabled(true);
      // Independent typed binding is populated on the native arm too: [] would hide real owned content.
      expect(await engine.readContentReceiptBinding('notes')).toMatchObject({ incarnation, value: 'receipt',
        worktree_root: '/var/tmp/owned-failclosed-root-notes', relative_path: 'content/notes', owner_host_id: HOST });
      await populated(engine, backend, null, false);
      await populated(engine, backend, ['notes', 'notes'], false);
      await (await engine.writerReleaseStore()).setBrainEnabled(false);
      expect(await engine.listOwnedContentRows(null, false)).toEqual([]);
      await populated(engine, backend, ['notes'], true);
      // The read/refusal changed no durable receipt or pending request state.
      expect(await engine.readContentReceiptBinding('notes')).toMatchObject({ incarnation, value: 'receipt' });
      if (backend === 'rust') {
        await engine.disconnect();
        await expect(engine.listOwnedContentRows([], false)).rejects.toMatchObject({ code: 'engine_closed' });
      }
    });
  }, 120_000);
}
