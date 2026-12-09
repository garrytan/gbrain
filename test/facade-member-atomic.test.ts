/** Multi-statement facade writes retain their first write when a later one fails. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { RelationshipStateRow } from '../src/core/link-relationships.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openRustBrain, removeBrainDir, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

type Backend = 'pglite' | 'postgres' | 'rust';
type Opened = { engine: BrainEngine; close: () => Promise<void> };

function injectSecondStatement(engine: BrainEngine, marker: string, position = 2) {
  let seen = 0;
  const prototype = Object.getPrototypeOf(engine) as { executeRaw: BrainEngine['executeRaw'] };
  Object.defineProperty(engine, 'executeRaw', { configurable: true, value: function(this: BrainEngine, sql: string, params?: unknown[]) {
    if (++seen === position && sql.includes(marker)) return Promise.reject(new Error(`injected later statement: ${marker}`));
    return prototype.executeRaw.call(this, sql, params);
  } });
  return () => { delete (engine as unknown as { executeRaw?: unknown }).executeRaw; };
}

function state(from: number, to: number): RelationshipStateRow {
  return {
    from_page_id: from, to_page_id: to, link_type: 'works_at', scope: 'all', source_id: 'default', semantics: 'state',
    valid_ranges: '{[2026-01-01,)}', status_now: 'live', first_start: '2026-01-01', last_start: '2026-01-01', last_end: null,
    undated_present: 0, undated_past: 0, disputed: false, recorded_at: '2026-01-01T00:00:00.000Z', retired_at: null,
    evidence_hash: 'a'.repeat(64),
  };
}

async function addRelationship(engine: BrainEngine, from: string, to: string) {
  const sourceId = 'default';
  expect(await engine.addLinksBatch([{ from_slug: from, to_slug: to, link_type: 'works_at', context: 'atomic', link_source: 'markdown',
    origin_slug: from, origin_field: 'body', from_source_id: sourceId, to_source_id: sourceId, origin_source_id: sourceId }])).toBe(1);
  expect(await engine.writeManualLinkTransitions({ from, to, linkType: 'works_at', sourceId }, [{ kind: 'start', occurred_on: '2026-01-01' }])).toMatchObject({ inserted: 1 });
}

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])] as Backend[]) {
  describe(`facade multi-statement atomicity (${backend})`, () => {
    let opened: Opened;
    beforeAll(async () => {
      if (backend === 'pglite') {
        const engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        opened = { engine, close: () => engine.disconnect() };
      } else if (backend === 'postgres') {
        opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      } else {
        const rust: RustBrainDir = await openRustBrain();
        opened = { engine: rust.engine as unknown as BrainEngine, close: async () => { await rust.engine.disconnect(); removeBrainDir(rust.dir); } };
      }
    }, 120_000);
    afterAll(async () => { await opened?.close(); });

    test('recordHeldGenerationRow retains an existing held row when its replacement has invalid JSON', async () => {
      const { engine } = opened;
      const page = await engine.putPage('atomic/held', { type: 'note', title: 'Held', compiled_truth: 'body' });
      await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'held atomic control', kind: 'take', holder: 'fixture' }]);
      const key = { sourceId: 'default', kind: 'take_fence', ownerKey: 'page:atomic/held' };
      const held = { holdId: 'held-original', runId: null, inputPin: null, inputSize: null, setHash: 'set', reason: 'fence_absent', context: '{}', proposal: null, proposalBytes: 0 };
      await engine.recordHeldGenerationRow(key, held);
      await expect(engine.recordHeldGenerationRow(key, { ...held, holdId: 'held-invalid', context: '{' })).rejects.toThrow();
      expect(await engine.listHeldFenceTakeRows({ ...key, pageId: page.id })).toHaveLength(1);
    });

    test('writeLinkRelationshipState rolls back its upsert when its later removal fails', async () => {
      const { engine } = opened;
      const from = await engine.putPage('atomic/state-from', { type: 'note', title: 'From', compiled_truth: 'body' });
      const to = await engine.putPage('atomic/state-to', { type: 'note', title: 'To', compiled_truth: 'body' });
      await addRelationship(engine, from.slug, to.slug);
      const write = { upserts: [state(from.id, to.id)], removals: [{ from_page_id: from.id, to_page_id: to.id, link_type: 'works_at', scope: 'world' as const }], changed: 1 };
      if (backend === 'rust') {
        await expect(engine.writeLinkRelationshipState({ ...write, upserts: [...write.upserts, state(999999, to.id)] })).rejects.toThrow();
      } else {
        const restore = injectSecondStatement(engine, 'DELETE FROM link_relationships');
        try { await expect(engine.writeLinkRelationshipState(write)).rejects.toThrow('injected later statement'); } finally { restore(); }
      }
      expect(await engine.staleLinkRelationshipKeys(10)).toContainEqual({ from_page_id: from.id, to_page_id: to.id, link_type: 'works_at' });
    });

    test('moveTwinRelationships retains the twin relationship when its later transition move fails', async () => {
      const { engine } = opened;
      const twin = await engine.putPage('atomic/twin', { type: 'note', title: 'Twin', compiled_truth: 'body' });
      const survivor = await engine.putPage('atomic/survivor', { type: 'note', title: 'Survivor', compiled_truth: 'body' });
      const target = await engine.putPage('atomic/target', { type: 'note', title: 'Target', compiled_truth: 'body' });
      await addRelationship(engine, twin.slug, target.slug);
      if (backend === 'rust') {
        expect(await engine.moveTwinRelationships({ twinId: twin.id, survivorId: survivor.id })).toMatchObject({ linksMoved: [expect.any(Number)], transitionsMoved: 1 });
        expect(await engine.linkRelationshipKeysForPages([survivor.id])).toContainEqual({ from_page_id: survivor.id, to_page_id: target.id, link_type: 'works_at' });
      } else {
        const restore = injectSecondStatement(engine, 'UPDATE link_transitions', 6);
        try { await expect(engine.moveTwinRelationships({ twinId: twin.id, survivorId: survivor.id })).rejects.toThrow('injected later statement'); } finally { restore(); }
        expect(await engine.linkRelationshipKeysForPages([twin.id])).toContainEqual({ from_page_id: twin.id, to_page_id: target.id, link_type: 'works_at' });
        expect(await engine.linkRelationshipKeysForPages([survivor.id])).toEqual([]);
      }
    });
  });
}
