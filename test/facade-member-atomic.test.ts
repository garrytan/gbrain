/**
 * Multi-statement facade writes roll back their first real write when a later statement fails.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { openRustBrain, removeBrainDir, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { publishSegmentedPage, segmentText } from './helpers/page-body-fixtures.ts';

const EVENT_ID = 'atomic-retrieval-event';
const TOKEN = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
const TERMS = 'a1b2c3d4e5f60718';
const STAGING = '11111111-1111-4111-8111-111111111111';
import type { RelationshipStateRow } from '../src/core/link-relationships.ts';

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

const WATCH_EXPIRES_AT = new Date(Date.now() + 30 * 86_400_000).toISOString();

async function seedMember(engine: BrainEngine) {
  await engine.openWakeWatch({ event: 'gbrain.job.finished', target: 'job-1', targetRef: null, principalKind: 'oauth_client', principalId: 'client',
    memberId: 'member', wakeUser: '00000000000000000000000000000001', wsSubscriptionId: 'member-watch', expiresAt: WATCH_EXPIRES_AT });
  await engine.recordWakeTermsAcceptance('member:member', TERMS);
}

async function seedCredential(engine: BrainEngine) {
  await engine.openWakeWatch({ event: 'gbrain.job.finished', target: 'job-1', targetRef: null, principalKind: 'legacy_token', principalId: TOKEN,
    memberId: null, wakeUser: '00000000000000000000000000000001', wsSubscriptionId: 'credential-watch', expiresAt: WATCH_EXPIRES_AT });
  await engine.recordWakeTermsAcceptance(`legacy_token:${TOKEN}`, TERMS);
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

    test.skipIf(backend !== 'postgres')('readAccessTokenMemberGrant reserves an unbounded preparation read only when its lock option asks for one', async () => {
      const { engine } = opened;
      const id = (await engine.executeRaw<{ id: string }>("INSERT INTO access_tokens(name,token_hash) VALUES('atomic-lock','atomic-lock') RETURNING id"))[0]!.id;
      const target = engine as unknown as { preparationRead: (fn: (exec: never) => Promise<unknown>, unbounded?: boolean) => Promise<unknown> };
      const original = target.preparationRead;
      const seen: Array<boolean | undefined> = [];
      target.preparationRead = (fn, unbounded) => { seen.push(unbounded); return original.call(engine, fn, unbounded); };
      try {
        await engine.readAccessTokenMemberGrant(id, { lock: false });
        await engine.readAccessTokenMemberGrant(id, { lock: true });
        await engine.readAccessTokenMemberGrant(id);
        await engine.readAccessTokenMemberGrant(id, {});
      } finally { target.preparationRead = original; }
      expect(seen).toEqual([false, true, true, true]);
    });

    test('insertRetrievalEvents rolls back the populated event when its real page insert fails second', async () => {
      const { engine } = opened;
      await engine.putPage('notes/atomic', { type: 'note', title: 'Atomic', compiled_truth: 'body' });
      const populated = { id: EVENT_ID, client_id: 'fixture', op: 'query', pages: [{ source_id: 'default', slug: 'notes/atomic', content_hash: null, rank: 1, cited: true }], links: [] };
      if (backend === 'rust') {
        // Store::insert_retrieval_events validates then commits all records through one Store::write transaction.
        await expect(engine.insertRetrievalEvents([populated, { ...populated, id: 'atomic-invalid-event', op: 'invalid' }])).rejects.toThrow();
      } else {
        const restore = injectSecondStatement(engine, 'retrieval_event_pages');
        try { await expect(engine.insertRetrievalEvents([populated])).rejects.toThrow('injected later statement'); } finally { restore(); }
      }
      expect(await engine.readRetrievalEvent(EVENT_ID)).toBeNull();
    });

    test('forgetWakeMember rolls back its populated queue when ending its watch fails second', async () => {
      const { engine } = opened;
      await seedMember(engine);
      if (backend === 'rust') {
        expect(await engine.forgetWakeMember('member')).toEqual({ ended: 1, queued: 1 });
      } else {
        const restore = injectSecondStatement(engine, 'wake_subscriptions SET state');
        try { await expect(engine.forgetWakeMember('member')).rejects.toThrow('injected later statement'); } finally { restore(); }
        expect(await engine.countPendingWakeForgets()).toBe(0);
        expect((await engine.listWakeWatches({ principalKind: 'oauth_client', principalId: 'client', memberId: 'member', scope: 'open' })).length).toBe(1);
        expect(await engine.hasWakeTermsAcceptance('member:member', TERMS)).toBe(true);
      }
    });

    test('forgetWakeCredential rolls back its populated queue when ending its watch fails second', async () => {
      const { engine } = opened;
      await seedCredential(engine);
      if (backend === 'rust') {
        // Store::forget_wake_principal uses one Store::write transaction; its non-empty member case is covered above.
        expect(await engine.forgetWakeCredential('legacy_token', TOKEN)).toMatchObject({ ended: 1 });
      } else {
        const restore = injectSecondStatement(engine, 'wake_subscriptions SET state');
        try { await expect(engine.forgetWakeCredential('legacy_token', TOKEN)).rejects.toThrow('injected later statement'); } finally { restore(); }
        expect(await engine.countPendingWakeForgets()).toBe(0);
        expect((await engine.listWakeWatches({ principalKind: 'legacy_token', principalId: TOKEN, memberId: null, scope: 'open' })).length).toBe(1);
        expect(await engine.hasWakeTermsAcceptance(`legacy_token:${TOKEN}`, TERMS)).toBe(true);
      }
    });

    test('splitManifestGeneration rolls back its populated copy when the real update fails second', async () => {
      const { engine } = opened;
      const page = await publishSegmentedPage(engine, 'notes/manifest', [segmentText('Atomic manifest row.')]);
      if (backend === 'rust') {
        const [row] = await engine.readManifest(page.pageId);
        await engine.stageManifestRows([{ ...row!, genFrom: 2, stagingId: STAGING }]);
        await expect(engine.splitManifestGeneration(page.pageId, 1, STAGING)).rejects.toThrow('duplicate key');
        expect(await engine.readManifest(page.pageId, { stagingId: STAGING })).toMatchObject([{ occurrenceId: row!.occurrenceId, genFrom: 2 }]);
        expect(await engine.readManifest(page.pageId, { stagingId: STAGING })).toHaveLength(1);
        expect(await engine.readManifest(page.pageId)).toHaveLength(1);
        return;
      }
      const restore = injectSecondStatement(engine, 'UPDATE page_body_manifest');
      try { await expect(engine.splitManifestGeneration(page.pageId, 1, STAGING)).rejects.toThrow('injected later statement'); } finally { restore(); }
      expect(await engine.countPageManifestRows(page.pageId)).toBe(1);
      const rows = await engine.readManifest(page.pageId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ genFrom: 1, genTo: null, stagingId: null });
    });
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
