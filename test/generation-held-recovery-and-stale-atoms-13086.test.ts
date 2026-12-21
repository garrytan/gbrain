/**
 * #13086 & #13092:
 *  1. Doctor `generation_held` truthfully reports `releasable` (checking retained proposal,
 *     managed support, `generations.max_items`, origin liveness, and privacy non-widening)
 *     and never prescribes `--mode release-held` when `releasable === 0`.
 *  2. Page purge deletes page-origin held generation rows (atom, chronicle_event, extracted_facts,
 *     single-page kinds) and matching attempt rows instead of leaving wedged `proposal = NULL`
 *     holds; already-wedged upgraded brains recover via `--mode cleanup --held` under preview
 *     hash + generation lock.
 *  3. Managed (and unmanaged) `chronicle_event` `--mode release-held` safely publishes held
 *     chronicle proposals via the coordinated database-only chronicle pipeline, enforces privacy
 *     non-widening and operator-edit protection, and syncs `chronicle_page_state`.
 *  4. `staleAtoms()` runs set-based O(N) SQL (plus indexed single-atom recheck using
 *     `pages_atom_source_hash_idx`) with transaction-local `SET LOCAL statement_timeout`
 *     honoring `GBRAIN_STATEMENT_TIMEOUT` / `withStatementDeadline` behind transaction poolers
 *     and emitting structured `repair_preview_timeout` on timeout.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { generationHeldCheck } from '../src/commands/doctor/checks/generations.ts';
import { generationsSelectionRefusal, type GenerationsSelection } from '../src/core/generations/repair.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import type { ChronicleJudgeResult } from '../src/core/chronicle/extract-events.ts';
import { CHRONICLE_EVENT_INTENT, ownedEventHashes, prepareChronicleMutation } from '../src/core/chronicle/publish.ts';
import { GENERATION_ACTIVATE_INTENT, prepareGenerationActivation } from '../src/core/generations/managed.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { managedPersistenceEnabled } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { createReadOnlyEngine } from '../src/core/read-only-engine.ts';
import { resolveRepairScope, type RepairResult } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { countRetirableStaleAtoms, staleAtoms, staleAtomsRepair } from '../src/core/repair/stale-atoms.ts';
import { withStatementDeadline } from '../src/core/statement-deadline.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { managedBrain } from './pathological/harness.ts';

const backends = testBackends();
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const today = new Date().toISOString().slice(0, 10);
const BODY = 'Alice and Bob reviewed the Q3 launch milestones and confirmed every deliverable for the beta release. '.repeat(3);
const ev = (what: string) => ({ when: today, who: ['people/alice-example'], what, kind: 'commitment' });

async function runGenRepair(engine: BrainEngine, selection: GenerationsSelection, expectHash?: string): Promise<RepairResult> {
  const scope = await resolveRepairScope(engine, 'default');
  return (await repairRunner(engine, { apply: expectHash !== undefined, noEmbed: true, logger: quiet })).run(
    'generations',
    scope,
    { explicit: true, sourceFlag: 'default', generations: selection, ...(expectHash ? { expect: expectHash } : {}) },
  );
}

async function seedHeldRow(
  engine: BrainEngine,
  row: {
    kind: string;
    ownerKey: string;
    reason?: string;
    holdId?: string;
    proposal?: unknown[] | null;
    inputPin?: string | null;
  },
): Promise<void> {
  const holdId = row.holdId ?? `hold-${row.kind}-${row.ownerKey.replace(/[^a-z0-9]/gi, '-')}`;
  const proposalJson = row.proposal === undefined ? '[]' : row.proposal === null ? null : JSON.stringify(row.proposal);
  await engine.executeRaw(
    `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, input_pin, item_set_hash, held_reason, held_context, proposal, proposal_bytes, attempts)
     VALUES ('default', $1, $2, 0, 'held', $3, $4, $5, 'set-hash', $6, '{}'::jsonb, $7::text::jsonb, $8, 1)`,
    [row.kind, row.ownerKey, `held:${holdId}`, holdId, row.inputPin ?? null, row.reason ?? 'shrunk', proposalJson, proposalJson ? Buffer.byteLength(proposalJson) : null],
  );
}

async function runChroniclePhase(engine: BrainEngine, events: string[]): Promise<void> {
  await engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=now()-interval '1 second', decided_at=now()-interval '1 hour' WHERE state='pending'");
  const answer: ChronicleJudgeResult = { events: events.map(ev) };
  await runPhaseChronicle(engine, { judge: async () => answer });
}

async function putManagedNote(ctx: OperationContext, slug: string, body = 'Body.'): Promise<void> {
  await submitPageMutation(ctx, {
    operation: 'put_page',
    params: { slug, source_id: 'default', request_id: randomUUID(), content: `---\ntype: note\ntitle: ${slug}\n---\n${body}\n` },
  });
}

async function softDeleteManaged(engine: BrainEngine, ctx: OperationContext, slug: string): Promise<void> {
  const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  await submitPageMutation(ctx, {
    operation: 'delete_page',
    params: { slug, source_id: 'default', request_id: randomUUID(), expected_revision: snap.revision },
  });
}

for (const backend of backends) {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL! : undefined;

  describe(`#13086/#13092 generation_held recovery & stale-atoms (${backend})`, () => {
    test('Root 1: doctor generation_held reports truthful releasable=0 and never prescribes release-held for unreleasable holds', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await engine.setConfig('generations.max_items', '8');
        await putManagedNote(ctx, 'notes/live-page');
        await putManagedNote(ctx, 'notes/soft-deleted');
        await softDeleteManaged(engine, ctx, 'notes/soft-deleted');

        // 1. Purged origin, proposal=NULL (exact #13086 wedged atom state)
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/purged-origin', reason: 'shrunk', proposal: null });
        // 2. Soft-deleted origin with proposal (not releasable, NOT orphaned because page row still exists)
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/soft-deleted', reason: 'shrunk', proposal: [{ key: 'atoms/a', content: 'x', identityHash: 'h1' }] });
        // 3. Managed transcript_key atom hold (not releasable on managed brains)
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'transcript_key:session-123', reason: 'shrunk', proposal: [{ key: 'atoms/t', content: 'x', identityHash: 'h2' }] });
        // 4. Oversize hold above max_items=8 on live page (not releasable until max_items raised)
        await seedHeldRow(engine, {
          kind: 'atom',
          ownerKey: 'source_slug:notes/live-page',
          reason: 'oversize',
          proposal: Array.from({ length: 9 }, (_, i) => ({ key: `atoms/o${i}`, content: String(i), identityHash: `o${i}` })),
        });

        const withOrphan = await generationHeldCheck(engine, ['default']);
        expect(withOrphan.status).toBe('warn');
        expect(withOrphan.details?.count).toBe(4);
        expect(withOrphan.details?.releasable).toBe(0);
        expect(withOrphan.details?.orphaned_origin_holds).toBe(1);
        expect((withOrphan.details?.by_reason as Array<{ releasable: boolean }>).every(r => r.releasable === false)).toBe(true);
        expect(withOrphan.fix?.argv).toEqual([
          'gbrain', 'repair', 'generations', '--kind', 'atom', '--mode', 'cleanup', '--source', 'default', '--held', '--json',
        ]);

        // Drop the purged-origin hold -> now 3 non-releasable, non-orphaned holds remain.
        await engine.executeRaw("DELETE FROM derived_generations WHERE owner_key = 'source_slug:notes/purged-origin'");
        const noReleasable = await generationHeldCheck(engine, ['default']);
        expect(noReleasable.status).toBe('warn');
        expect(noReleasable.details?.count).toBe(3);
        expect(noReleasable.details?.releasable).toBe(0);
        expect(noReleasable.fix?.argv).toBeUndefined();
        expect(noReleasable.message).not.toContain('--mode release-held');

        // Raise generations.max_items -> the oversize hold on live-page becomes truly releasable!
        await engine.setConfig('generations.max_items', '10');
        const nowReleasable = await generationHeldCheck(engine, ['default']);
        expect(nowReleasable.details?.releasable).toBe(1);
        expect(nowReleasable.fix?.argv).toEqual([
          'gbrain', 'repair', 'generations', '--kind', 'atom', '--mode', 'release-held', '--source', 'default', '--held', '--json',
        ]);
      }, { databaseUrl });
    }, 120_000);

    test('Root 2a: purging a page deletes its page-origin holds and attempt rows instead of leaving wedged proposal=NULL rows', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        for (const slug of ['notes/purge-target', 'notes/soft-deleted-keep', 'notes/live-origin']) {
          await putManagedNote(ctx, slug, `Body of ${slug}.`);
        }
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: 'atoms/2026-01-01/item-purge',
            source_id: 'default',
            request_id: randomUUID(),
            content: '---\ntype: atom\ntitle: Item\nsource_slug: notes/live-origin\nsource_hash: aaaa1111bbbb2222\n---\nClaim.\n',
          },
        });

        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/purge-target', holdId: 'h-atom-purge', proposal: [{ key: 'atoms/a1', content: 'Body', identityHash: 'i1' }] });
        await seedHeldRow(engine, { kind: 'chronicle_event', ownerKey: 'depth:notes/purge-target', holdId: 'h-chron-purge', proposal: [{ key: 'life/events/e1', content: '{}', identityHash: 'i2' }] });
        await seedHeldRow(engine, { kind: 'extracted_facts', ownerKey: 'page:notes/purge-target:conversation', holdId: 'h-ef-purge', proposal: [{ key: 'fact:1', content: '{}', identityHash: 'i3' }] });
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/soft-deleted-keep', holdId: 'h-atom-keep', proposal: [{ key: 'atoms/a2', content: 'Body', identityHash: 'i4' }] });
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/live-origin', holdId: 'h-atom-live', proposal: [{ key: 'atoms/2026-01-01/item-purge', content: 'Claim.', identityHash: 'i5' }] });
        await engine.executeRaw(
          `INSERT INTO derived_generation_attempts (hold_id, source_id, kind, owner_key, attempts, codes)
           VALUES ('att-atom-purge', 'default', 'atom', 'source_slug:notes/purge-target', 2, '["err"]'::jsonb),
                  ('att-chron-purge', 'default', 'chronicle_event', 'depth:notes/purge-target', 1, '["err"]'::jsonb)`,
        );

        for (const slug of ['notes/purge-target', 'notes/soft-deleted-keep', 'atoms/2026-01-01/item-purge']) {
          await softDeleteManaged(engine, ctx, slug);
        }
        for (const slug of ['notes/purge-target', 'atoms/2026-01-01/item-purge']) {
          const snap = (await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true }))!;
          await submitPageMutation(ctx, { operation: 'delete_page', params: { slug, source_id: 'default', purge: true, request_id: randomUUID(), expected_revision: snap.revision } });
        }

        const remaining = await engine.executeRaw<{ kind: string; owner_key: string; has_proposal: boolean }>(
          "SELECT kind, owner_key, proposal IS NOT NULL AS has_proposal FROM derived_generations WHERE state='held' ORDER BY kind, owner_key",
        );
        expect(remaining).toEqual([
          { kind: 'atom', owner_key: 'source_slug:notes/live-origin', has_proposal: false },
          { kind: 'atom', owner_key: 'source_slug:notes/soft-deleted-keep', has_proposal: true },
        ]);
        const attempts = await engine.executeRaw<{ hold_id: string }>('SELECT hold_id FROM derived_generation_attempts');
        expect(attempts).toEqual([]);

        // Live-origin hold had its proposal scrubbed by purging its item -> doctor must say releasable=0.
        const check = await generationHeldCheck(engine, ['default']);
        expect(check.details?.releasable).toBe(0);
        expect(check.details?.orphaned_origin_holds ?? 0).toBe(0);
      }, { databaseUrl });
    }, 120_000);

    test('Root 2b: already-wedged upgraded managed brain recovers purged-origin holds via --mode cleanup --held with lock re-verification', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        expect(generationsSelectionRefusal({ kind: 'atom', mode: 'cleanup', held: true })).toBeNull();
        expect(generationsSelectionRefusal({ kind: 'chronicle_event', mode: 'cleanup', held: true })).toBeNull();
        expect(generationsSelectionRefusal({ kind: 'synthesis', mode: 'cleanup', held: true })).not.toBeNull();

        await putManagedNote(ctx, 'notes/live');
        await putManagedNote(ctx, 'notes/soft-del');
        await softDeleteManaged(engine, ctx, 'notes/soft-del');

        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/purged-a', holdId: 'h-pa', proposal: null });
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/purged-b', holdId: 'h-pb', proposal: null });
        await seedHeldRow(engine, { kind: 'chronicle_event', ownerKey: 'depth:meetings/purged-m', holdId: 'h-pm', proposal: null });
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/soft-del', holdId: 'h-sd', proposal: null });
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/live', holdId: 'h-lv', proposal: [{ key: 'atoms/x', content: 'x', identityHash: 'x' }] });
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'transcript_key:t-1', holdId: 'h-tk', proposal: null });

        const previewAtom = await runGenRepair(engine, { kind: 'atom', mode: 'cleanup', held: true });
        expect(previewAtom.listing?.map(l => ({ item: l.item, class: l.class }))).toEqual([
          { item: 'default:notes/purged-a', class: 'orphaned_origin_hold' },
          { item: 'default:notes/purged-b', class: 'orphaned_origin_hold' },
        ]);

        // Reborn page between preview and apply must be rejected as changed_since_preview
        await putManagedNote(ctx, 'notes/purged-a', 'Reborn body.');
        const applied1 = await runGenRepair(engine, { kind: 'atom', mode: 'cleanup', held: true }, previewAtom.preview_hash!);
        expect(applied1.outcome_items).toEqual([
          expect.objectContaining({ item: 'default:notes/purged-a', outcome: 'changed_since_preview' }),
          expect.objectContaining({ item: 'default:notes/purged-b', outcome: 'dropped' }),
        ]);

        // Cleanup chronicle_event orphaned origin hold too
        const previewChron = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'cleanup', held: true });
        expect(previewChron.listing?.map(l => ({ item: l.item, class: l.class }))).toEqual([
          { item: 'default:meetings/purged-m', class: 'orphaned_origin_hold' },
        ]);
        const appliedChron = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'cleanup', held: true }, previewChron.preview_hash!);
        expect(appliedChron.outcome_items).toEqual([
          expect.objectContaining({ item: 'default:meetings/purged-m', outcome: 'dropped' }),
        ]);

        // Non-orphaned holds + reborn page hold stay untouched
        const left = await engine.executeRaw<{ owner_key: string }>("SELECT owner_key FROM derived_generations WHERE state='held' ORDER BY owner_key");
        expect(left.map(r => r.owner_key)).toEqual([
          'source_slug:notes/live',
          'source_slug:notes/purged-a',
          'source_slug:notes/soft-del',
          'transcript_key:t-1',
        ]);

        // List-only --since cleanup without --held must still refuse --apply for atom
        const sincePreview = await runGenRepair(engine, { kind: 'atom', mode: 'cleanup', since: '2026-01-01T00:00:00Z' });
        await expect(
          runGenRepair(engine, { kind: 'atom', mode: 'cleanup', since: '2026-01-01T00:00:00Z' }, sincePreview.preview_hash!),
        ).rejects.toMatchObject({ code: 'invalid_params' });
      }, { databaseUrl });
    }, 120_000);

    test('Root 3: managed and unmanaged chronicle_event release-held publishes, syncs chronicle_page_state, enforces privacy & operator-edit guards', async () => {
      const runScenario = async (
        engine: BrainEngine,
        ops: {
          putMeeting: (slug: string, body: string, vis?: 'world' | 'private') => Promise<void>;
          editEvent: (slug: string, body: string) => Promise<void>;
        },
      ) => {
        const depth = 'meetings/launch-sync';
        await ops.putMeeting(depth, BODY);
        await runChroniclePhase(engine, [
          'Alice committed to shipping beta builds',
          'Bob owns launch communications',
          'Carol books the venue',
          'Dan drafts the agenda',
        ]);
        // Edit depth page and shrink from 4 -> 1 (new event text) so it holds shrunk
        await ops.putMeeting(depth, `${BODY} Updated notes for v2.`);
        await runChroniclePhase(engine, ['Erin signs the revised launch checklist']);

        const checkBefore = await generationHeldCheck(engine, ['default']);
        expect(checkBefore.status).toBe('warn');
        expect(checkBefore.details?.releasable).toBe(1);
        expect(checkBefore.fix?.argv).toEqual([
          'gbrain', 'repair', 'generations', '--kind', 'chronicle_event', '--mode', 'release-held', '--source', 'default', '--held', '--json',
        ]);

        // Privacy non-widening check: flip depth page to private -> preview & doctor must refuse releasing world event!
        await ops.putMeeting(depth, `${BODY} Updated notes for v2.`, 'private');
        const checkPrivate = await generationHeldCheck(engine, ['default']);
        expect(checkPrivate.details?.releasable).toBe(0);
        const privPreview = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(privPreview.listing?.[0]?.class).toBe('refused');
        expect(privPreview.listing?.[0]?.detail).toContain('private');

        // Restore visibility to world -> preview & apply release-held succeed!
        await ops.putMeeting(depth, `${BODY} Updated notes for v2.`, 'world');
        const preview = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(preview.listing).toEqual([expect.objectContaining({ item: `default:depth:${depth}`, class: 'release-held' })]);

        // Operator-edit protection: operator edits one of the 4 existing events before release
        const [editedEvent] = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id='default' AND type='event' AND deleted_at IS NULL AND frontmatter->'event'->>'what' = 'Bob owns launch communications'",
        );
        await ops.editEvent(editedEvent!.slug, 'Operator hand-edited note.');

        const applied = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true }, preview.preview_hash!);
        expect(applied.outcome_items).toEqual([expect.objectContaining({ item: `default:depth:${depth}`, outcome: 'released' })]);

        // Doctor is now completely clean
        const checkAfter = await generationHeldCheck(engine, ['default']);
        expect(checkAfter.status).toBe('ok');
        expect(checkAfter.details?.count).toBe(0);

        // Released event is live with projection, 3 unedited old events retired, operator-edited event preserved live!
        const events = await engine.executeRaw<{ what: string; deleted: boolean; retired_by: string | null; projections: number; body: string }>(
          `SELECT p.frontmatter->'event'->>'what' AS what, p.deleted_at IS NOT NULL AS deleted, p.frontmatter->>'retired_by' AS retired_by,
                  p.compiled_truth AS body,
                  (SELECT count(*)::int FROM timeline_entries t WHERE t.event_page_id = p.id) AS projections
             FROM pages p WHERE p.source_id='default' AND p.type='event' ORDER BY what`,
        );
        expect(events).toEqual([
          { what: 'Alice committed to shipping beta builds', deleted: true, retired_by: 'life-chronicle', projections: 0, body: expect.any(String) },
          { what: 'Bob owns launch communications', deleted: false, retired_by: null, projections: 1, body: expect.stringContaining('Operator hand-edited note.') },
          { what: 'Carol books the venue', deleted: true, retired_by: 'life-chronicle', projections: 0, body: expect.any(String) },
          { what: 'Dan drafts the agenda', deleted: true, retired_by: 'life-chronicle', projections: 0, body: expect.any(String) },
          { what: 'Erin signs the revised launch checklist', deleted: false, retired_by: null, projections: 1, body: expect.any(String) },
        ]);

        // chronicle_page_state was synced with the released event's slug & hash so ownedEventHashes recognizes it!
        const [depthRow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug=$1", [depth]);
        const [releasedPage] = await engine.executeRaw<{ slug: string; content_hash: string }>(
          "SELECT slug, content_hash FROM pages WHERE source_id='default' AND type='event' AND deleted_at IS NULL AND frontmatter->'event'->>'what' = 'Erin signs the revised launch checklist'",
        );
        const owned = await ownedEventHashes(engine, 'default', Number(depthRow!.id));
        expect(owned.has(releasedPage!.content_hash)).toBe(true);
      };

      // Managed arm
      await managedBrain(async ({ engine, ctx }) => {
        expect(await managedPersistenceEnabled(engine)).toBe(true);
        await runScenario(engine, {
          putMeeting: async (slug, body, vis) => {
            const cur = await engine.readPageSnapshot(slug, { sourceId: 'default' });
            const visLine = vis ? `visibility: ${vis}\n` : '';
            await operationsByName.put_page.handler(ctx, {
              slug,
              content: `---\ntype: meeting\ntitle: Launch Sync\ndate: ${today}\n${visLine}---\n\n${body}`,
              ...(cur ? { expected_revision: cur.revision } : {}),
            });
          },
          editEvent: async (slug, body) => {
            const cur = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
            await operationsByName.put_page.handler(ctx, {
              slug,
              expected_revision: cur.revision,
              content: `---\ntype: event\ntitle: ${cur.page.title}\nevent:\n  when: ${today}\n  who:\n    - people/alice-example\n  what: Bob owns launch communications\n  kind: commitment\n  depth: meetings/launch-sync\nevent_date: ${today}\ncaptured_via: life-chronicle:v1\nvisibility: world\n---\n\n${body}`,
            });
          },
        });
      }, { databaseUrl });

      // Unmanaged arm
      const home = mkdtempSync(join(tmpdir(), 'gbrain-13086-unmanaged-'));
      try {
        await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          _resetWriteThroughCacheForTest();
          const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
          try {
            expect(await managedPersistenceEnabled(engine)).toBe(false);
            await engine.setConfig('chronicle.auto_settle_seconds', '0');
            await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
            await runScenario(engine, {
              putMeeting: async (slug, body, vis) => {
                await maintenanceTransaction(engine, tx => tx.putPage(slug, {
                  type: 'meeting', title: 'Launch Sync', compiled_truth: body,
                  frontmatter: { date: today, ...(vis ? { visibility: vis } : {}) },
                }, { sourceId: 'default' }));
              },
              editEvent: async (slug, body) => {
                const cur = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
                await maintenanceTransaction(engine, tx => tx.putPage(slug, {
                  type: 'event', title: cur.page.title, compiled_truth: body,
                  frontmatter: { ...(cur.page.frontmatter ?? {}) },
                }, { sourceId: 'default' }));
              },
            });
          } finally { await close(); }
        });
      } finally { rmSync(home, { recursive: true, force: true }); }
    }, 240_000);

    test('Coexistence (#13086 full flow): purged atom holds + live releasable chronicle hold clear cleanly to doctor status ok', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const depth = 'meetings/weekly-sync';
        await operationsByName.put_page.handler(ctx, {
          slug: depth,
          content: `---\ntype: meeting\ntitle: Weekly Sync\ndate: ${today}\n---\n\n${BODY}`,
        });
        await runChroniclePhase(engine, [
          'Alice committed to beta launch',
          'Bob owns docs rollout',
          'Carol owns QA signoff',
          'Dan owns telemetry check',
        ]);
        const cur = (await engine.readPageSnapshot(depth, { sourceId: 'default' }))!;
        await operationsByName.put_page.handler(ctx, {
          slug: depth,
          expected_revision: cur.revision,
          content: `---\ntype: meeting\ntitle: Weekly Sync\ndate: ${today}\n---\n\n${BODY} Follow-up revision.`,
        });
        await runChroniclePhase(engine, ['Erin finalized launch signoff']);

        // Seed 3 purged-origin atom holds (proposal=NULL) alongside the live releasable chronicle hold
        for (const n of ['one', 'two', 'three']) {
          await seedHeldRow(engine, { kind: 'atom', ownerKey: `source_slug:notes/purged-${n}`, holdId: `h-purged-${n}`, proposal: null });
        }

        const before = await generationHeldCheck(engine, ['default']);
        expect(before.status).toBe('warn');
        expect(before.details?.count).toBe(4);
        expect(before.details?.releasable).toBe(1);
        expect(before.details?.orphaned_origin_holds).toBe(3);
        expect(before.fix?.argv).toEqual([
          'gbrain', 'repair', 'generations', '--kind', 'chronicle_event', '--mode', 'release-held', '--source', 'default', '--held', '--json',
        ]);
        expect(before.message).toContain('--kind atom --mode cleanup --source default --held --json');

        // Step 1: release the live chronicle hold
        const pChron = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        const aChron = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true }, pChron.preview_hash!);
        expect(aChron.outcome_items).toEqual([expect.objectContaining({ outcome: 'released' })]);

        // Doctor now prescribes atom cleanup --held (releasable === 0, orphaned_origin_holds === 3)
        const mid = await generationHeldCheck(engine, ['default']);
        expect(mid.status).toBe('warn');
        expect(mid.details?.count).toBe(3);
        expect(mid.details?.releasable).toBe(0);
        expect(mid.details?.orphaned_origin_holds).toBe(3);
        expect(mid.fix?.argv).toEqual([
          'gbrain', 'repair', 'generations', '--kind', 'atom', '--mode', 'cleanup', '--source', 'default', '--held', '--json',
        ]);

        // Step 2: clean up the 3 purged-origin atom holds
        const pAtom = await runGenRepair(engine, { kind: 'atom', mode: 'cleanup', held: true });
        const aAtom = await runGenRepair(engine, { kind: 'atom', mode: 'cleanup', held: true }, pAtom.preview_hash!);
        expect(aAtom.outcome_items?.every(o => o.outcome === 'dropped')).toBe(true);

        // Doctor is now completely clean (0-hold golden shape!)
        const after = await generationHeldCheck(engine, ['default']);
        expect(after).toEqual({
          name: 'generation_held',
          status: 'ok',
          details: { count: 0, releasable: 0, by_reason: [], repair: 'generations', docs: 'docs/guides/repair.md#generations' },
          message: 'No derived generation is held.',
        });
      }, { databaseUrl });
    }, 180_000);

    describe('Root 4: staleAtoms() set-based O(N) scan + indexed single-atom parity + timeout handling', () => {
      let engine: BrainEngine;
      let close: (() => Promise<void>) | undefined;

      beforeAll(async () => {
        if (backend === 'pglite') {
          const lite = new PGLiteEngine();
          await lite.connect({});
          await lite.initSchema();
          engine = lite;
        } else {
          const pg = await isolatedPersistencePostgres(databaseUrl!);
          engine = pg.engine;
          close = pg.close;
        }
      }, 120_000);

      afterAll(async () => {
        if (backend === 'pglite') await engine.disconnect();
        await close?.();
      });

      test('set-based O(N) scan matches indexed single-atom recheck, enforces remote=true boundary, and surfaces repair_preview_timeout', async () => {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");

        await engine.executeRaw(`
          INSERT INTO pages (source_id, slug, type, title, compiled_truth, content_hash) VALUES
            ('default', 'notes/edited', 'note', 'Edited', 'New body', 'aaaa1111bbbb2222cccc3333dddd4444aaaa1111bbbb2222cccc3333dddd4444'),
            ('default', 'notes/zero-yield', 'note', 'Zero', 'Zero body', 'bbbb1111bbbb2222cccc3333dddd4444aaaa1111bbbb2222cccc3333dddd4444'),
            ('default', 'notes/renamed-new', 'note', 'Renamed', 'Renamed body', 'cccc1111bbbb2222cccc3333dddd4444aaaa1111bbbb2222cccc3333dddd4444'),
            ('default', 'notes/unmanaged', 'note', 'Unmanaged', 'Unmanaged body', 'dddd1111bbbb2222cccc3333dddd4444aaaa1111bbbb2222cccc3333dddd4444')
        `);
        await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, content_hash, deleted_at) VALUES ('default', 'notes/soft-gone', 'note', 'Gone', 'Body', 'eeee1111bbbb2222cccc3333dddd4444aaaa1111bbbb2222cccc3333dddd4444', now())");
        await engine.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', 'notes/renamed-old', 'notes/renamed-new', 'rename')");

        const pages = await engine.executeRaw<{ id: number; slug: string; content_hash: string }>(
          "SELECT id, slug, content_hash FROM pages WHERE source_id='default' AND type='note'",
        );
        const pageBySlug = new Map(pages.map(p => [p.slug, p]));
        for (const slug of ['notes/edited', 'notes/zero-yield', 'notes/renamed-new']) {
          const p = pageBySlug.get(slug)!;
          await engine.executeRaw(
            `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('managed-atoms', $1, $2::text::jsonb)`,
            [`fp-${slug}`, JSON.stringify([{ sourceId: 'default', incarnation, kind: 'page', pageId: String(p.id), contentHash: p.content_hash }])],
          );
        }

        await engine.executeRaw(`
          INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter) VALUES
            ('default', 'atoms/edited-stale', 'atom', 'A1', 'Old', '{"source_slug":"notes/edited","source_hash":"aaaa0000bbbb0000","managed_extraction":"true"}'::jsonb),
            ('default', 'atoms/edited-new-pending', 'atom', 'A2', 'New', '{"source_slug":"notes/edited","source_hash":"pending:aaaa1111bbbb2222","managed_extraction":"true"}'::jsonb),
            ('default', 'atoms/zero-yield-old', 'atom', 'A3', 'Old', '{"source_slug":"notes/zero-yield","source_hash":"aaaa0000bbbb0000","managed_extraction":"true"}'::jsonb),
            ('default', 'atoms/renamed-stale', 'atom', 'A4', 'Old', '{"source_slug":"notes/renamed-old","source_hash":"aaaa0000bbbb0000","managed_extraction":"true"}'::jsonb),
            ('default', 'atoms/renamed-replacement', 'atom', 'A5', 'New', '{"source_slug":"notes/renamed-new","source_hash":"cccc1111bbbb2222","managed_extraction":"true"}'::jsonb),
            ('default', 'atoms/unmanaged-stale', 'atom', 'A6', 'Old', '{"source_slug":"notes/unmanaged","source_hash":"aaaa0000bbbb0000"}'::jsonb),
            ('default', 'atoms/unmanaged-current', 'atom', 'A7', 'New', '{"source_slug":"notes/unmanaged","source_hash":"dddd1111bbbb2222"}'::jsonb),
            ('default', 'atoms/soft-gone-stale', 'atom', 'A8', 'Old', '{"source_slug":"notes/soft-gone","source_hash":"cccc1111dddd1111","managed_extraction":"true"}'::jsonb),
            ('default', 'atoms/purged-gone-stale', 'atom', 'A9', 'Old', '{"source_slug":"notes/purged","source_hash":"cccc1111dddd1111","managed_extraction":"true"}'::jsonb),
            ('default', 'atoms/imported-skip', 'atom', 'A10', 'Imp', '{"source_slug":"notes/purged","source_hash":"cccc1111dddd1111","imported_from":"export"}'::jsonb),
            ('default', 'atoms/file-bound-skip', 'atom', 'A11', 'File', '{"source_path":"transcripts/x.md","source_hash":"cccc1111dddd1111"}'::jsonb)
        `);

        const ro = createReadOnlyEngine(engine, 'read_only');
        const full = await staleAtoms(ro, ['default']);
        expect(full.map(a => ({ slug: a.slug, class: a.class, managed: a.managed }))).toEqual([
          { slug: 'atoms/soft-gone-stale', class: 'origin_gone', managed: true },
          { slug: 'atoms/purged-gone-stale', class: 'origin_gone', managed: true },
          { slug: 'atoms/edited-stale', class: 'origin_changed', managed: true },
          { slug: 'atoms/renamed-stale', class: 'origin_changed', managed: true },
          { slug: 'atoms/unmanaged-stale', class: 'origin_changed', managed: false },
        ]);
        expect(await countRetirableStaleAtoms(ro, ['default'])).toEqual({ origin_gone: 2, origin_changed: 3 });

        for (const row of full) {
          expect(await staleAtoms(ro, ['default'], row.id)).toEqual([row]);
        }
        const [zeroYieldAtom] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug='atoms/zero-yield-old'");
        expect(await staleAtoms(ro, ['default'], Number(zeroYieldAtom!.id))).toEqual([]);

        // Security trust boundary: remote=true callers are refused by both chronicle and generation-activation preparers
        await expect(
          prepareChronicleMutation(
            engine,
            {
              id: randomUUID(), request_id: randomUUID(), source_id: 'default', slug: 'life/events/remote-test',
              operation: 'put_page', authority: { remote: true } as never,
              intent: { kind: CHRONICLE_EVENT_INTENT, depth: { slug: 'meetings/sync', pageId: 1, revision: 'r1', contentHash: 'h', incarnation: 'i', visibility: 'world' }, decision_request_id: null, owned_hashes: [] },
            } as never,
            {} as never,
          ),
        ).rejects.toMatchObject({ code: 'invalid_params' });
        await expect(
          prepareGenerationActivation(
            engine,
            {
              id: randomUUID(), request_id: randomUUID(), source_id: 'default', slug: 'meetings/sync',
              operation: 'put_page', authority: { remote: true } as never,
              intent: { kind: GENERATION_ACTIVATE_INTENT, activationId: randomUUID(), key: { kind: 'chronicle_event', sourceId: 'default', ownerKey: 'depth:meetings/sync' } },
            } as never,
          ),
        ).rejects.toMatchObject({ code: 'permission_denied' });

        // Expired statement deadline surfaces structured repair_preview_timeout instead of raw internal_error
        const scope = { brain_id: 'test-brain', source_ids: ['default'], source_names: { default: 'default' } };
        const err = await withStatementDeadline(
          { startedAt: Date.now() - 10_000, deadlineAt: Date.now() - 1, expired: false },
          () => staleAtomsRepair.plan(ro, scope, null, { apply: false }),
        ).catch(e => e);
        expect(err).toBeInstanceOf(OperationError);
        expect((err as OperationError).code).toBe('repair_preview_timeout');
      }, 120_000);
    });
  });
}
