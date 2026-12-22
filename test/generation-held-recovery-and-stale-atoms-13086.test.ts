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
import { generationsPreviewArgv, generationsSelectionRefusal, managedReleasable, type GenerationsSelection } from '../src/core/generations/repair.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import type { ChronicleJudgeResult } from '../src/core/chronicle/extract-events.ts';
import { CHRONICLE_EVENT_INTENT, ownedEventHashes, prepareChronicleMutation } from '../src/core/chronicle/publish.ts';
import { GENERATION_ACTIVATE_INTENT, planManagedGeneration, prepareGenerationActivation } from '../src/core/generations/managed.ts';
import { publishGeneration } from '../src/core/generations/publish.ts';
import { chronicleEventAdapter } from '../src/core/generations/adapters/chronicle-events.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { markdownItem } from '../src/core/generations/adapters/page.ts';
import { publishExtractedFacts } from '../src/core/generations/adapters/extracted-facts.ts';
import { managedAtomSession, publishManagedAtomGeneration, readAtomOrigin } from '../src/core/persistence/atom-maintenance.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { maintenancePreflight } from '../src/core/persistence/prepared-maintenance.ts';
import { declareDurablePersistence } from '../src/core/persistence/protocol.ts';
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

        // Managed & unmanaged release-held refusal parity for all non-self-contained kinds (fact_fence, take_fence, dream_summary, think_synthesis, drift_report, synthesis, consolidation)
        for (const k of ['dream_summary', 'think_synthesis', 'drift_report'] as const) {
          await seedHeldRow(engine, { kind: k, ownerKey: 'page:notes/live-page', holdId: `h-${k}-rel`, proposal: [{ ['key']: 'notes/live-page', content: '{}', identityHash: 's1' }] });
        }
        await seedHeldRow(engine, { kind: 'synthesis', ownerKey: 'subject:s1', holdId: 'h-syn-rel', proposal: [{ ['key']: 'concepts/c1', content: '{}', identityHash: 's2' }] });
        await seedHeldRow(engine, { kind: 'consolidation', ownerKey: 'entity:e1:cluster:1', holdId: 'h-con-rel', proposal: [{ ['key']: 'fact:1', content: '{}', identityHash: 's3' }] });
        for (const fk of ['fact_fence', 'take_fence'] as const) {
          await seedHeldRow(engine, { kind: fk, ownerKey: 'page:notes/live-page', holdId: `h-${fk}-rel`, reason: 'no_proof', proposal: null });
        }
        // Create a real held extracted_facts generation (4 -> 1 shrink) and verify managed refuses while unmanaged releases end-to-end
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        const efInput = { pin: 'ef-pin-v1', size: 100 };
        await publishExtractedFacts(engine, {
          sourceId: 'default', slug: 'notes/live-page', writer: 'conversation', coverage: 'whole_body', input: efInput,
          facts: [
            { fact: 'Fact alpha from live page', visibility: 'world' },
            { fact: 'Fact beta from live page', visibility: 'world' },
            { fact: 'Fact gamma from live page', visibility: 'world' },
            { fact: 'Fact delta from live page', visibility: 'world' },
          ],
        });
        const efHeld = await publishExtractedFacts(engine, {
          sourceId: 'default', slug: 'notes/live-page', writer: 'conversation', coverage: 'whole_body', input: { pin: 'ef-pin-v2', size: 100 },
          facts: [{ fact: 'Fact epsilon kept after shrink', visibility: 'world' }],
        });
        expect(efHeld.state).toBe('held');

        expect(managedReleasable('atom', 'source_slug:')).toBe(false);
        expect(managedReleasable('chronicle_event', 'depth:')).toBe(false);
        expect(generationsPreviewArgv({ kind: 'atom', ownerKey: 'source_slug:notes/x' }, 'cleanup', { held: true })).toContain('--held');

        // Re-enable managed to verify managed refuses extracted_facts + all non-self-contained kinds on both preview and --apply, leaving held rows intact
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        for (const k of ['extracted_facts', 'dream_summary', 'think_synthesis', 'drift_report', 'fact_fence', 'take_fence', 'synthesis', 'consolidation'] as const) {
          const prev = await runGenRepair(engine, { kind: k, mode: 'release-held', held: true });
          expect(prev.listing?.[0]?.class).toBe('refused');
          const applied = await runGenRepair(engine, { kind: k, mode: 'release-held', held: true }, prev.preview_hash!);
          expect(applied.outcome_items?.[0]?.outcome).toBe('refused');
          const stillHeld = await engine.executeRaw<{ id: number }>("SELECT id FROM derived_generations WHERE kind=$1 AND state='held'", [k]);
          expect(stillHeld.length).toBeGreaterThan(0);
        }
        // Unmanaged: still refuses non-self-contained kinds (incl. synthesis & consolidation) on preview + --apply and leaves held rows untouched, while releasing extracted_facts end-to-end!
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        for (const k of ['dream_summary', 'think_synthesis', 'drift_report', 'fact_fence', 'take_fence', 'synthesis', 'consolidation'] as const) {
          const prev = await runGenRepair(engine, { kind: k, mode: 'release-held', held: true });
          expect(prev.listing?.[0]?.class).toBe('refused');
          const applied = await runGenRepair(engine, { kind: k, mode: 'release-held', held: true }, prev.preview_hash!);
          expect(applied.outcome_items?.[0]?.outcome).toBe('refused');
          const stillHeld = await engine.executeRaw<{ id: number }>("SELECT id FROM derived_generations WHERE kind=$1 AND state='held'", [k]);
          expect(stillHeld.length).toBeGreaterThan(0);
        }
        const synAfter = await engine.executeRaw<{ hold_id: string }>("SELECT hold_id FROM derived_generations WHERE kind IN ('synthesis','consolidation') AND state='held' ORDER BY kind");
        expect(synAfter.map(r => r.hold_id)).toEqual(['h-con-rel', 'h-syn-rel']);

        const efPrev = await runGenRepair(engine, { kind: 'extracted_facts', mode: 'release-held', held: true });
        expect(efPrev.listing?.[0]?.class).toBe('release-held');
        const efApplied = await runGenRepair(engine, { kind: 'extracted_facts', mode: 'release-held', held: true }, efPrev.preview_hash!);
        expect(efApplied.outcome_items).toEqual([expect.objectContaining({ outcome: 'released' })]);
        expect(await engine.executeRaw("SELECT id FROM derived_generations WHERE kind='extracted_facts' AND state='held'")).toEqual([]);
        const liveEf = await engine.executeRaw<{ fact: string }>("SELECT fact FROM facts WHERE source_id='default' AND source_markdown_slug='notes/live-page' AND expired_at IS NULL");
        expect(liveEf.map(f => f.fact)).toEqual(['Fact epsilon kept after shrink']);

        // p3/specialist-batched#3: unmanaged partial extracted_facts release-held keeps prior live facts unexpired
        await publishExtractedFacts(engine, {
          sourceId: 'default', slug: 'notes/live-page', writer: 'conversation', coverage: 'whole_body', input: { pin: 'ef-pin-v3', size: 100 },
          facts: [
            { fact: 'Fact one live baseline', visibility: 'world' },
            { fact: 'Fact two live baseline', visibility: 'world' },
            { fact: 'Fact three live baseline', visibility: 'world' },
            { fact: 'Fact four live baseline', visibility: 'world' },
          ],
        });
        const efPartialHeld = await publishExtractedFacts(engine, {
          sourceId: 'default', slug: 'notes/live-page', writer: 'conversation', coverage: 'whole_body', input: { pin: 'ef-pin-v4', size: 100 },
          facts: [{ fact: 'Fact five appended partial', visibility: 'world' }],
        });
        expect(efPartialHeld.state).toBe('held');
        await engine.executeRaw(
          `UPDATE derived_generations SET held_context = held_context || '{"partial":true}'::jsonb WHERE kind='extracted_facts' AND state='held'`,
        );
        const efPartPrev = await runGenRepair(engine, { kind: 'extracted_facts', mode: 'release-held', held: true });
        expect(efPartPrev.listing?.[0]?.class).toBe('release-held');
        const efPartApplied = await runGenRepair(engine, { kind: 'extracted_facts', mode: 'release-held', held: true }, efPartPrev.preview_hash!);
        expect(efPartApplied.outcome_items).toEqual([expect.objectContaining({ outcome: 'released' })]);
        expect(await engine.executeRaw("SELECT id FROM derived_generations WHERE kind='extracted_facts' AND state='held'")).toEqual([]);
        const livePartialEf = await engine.executeRaw<{ fact: string }>(
          "SELECT fact FROM facts WHERE source_id='default' AND source_markdown_slug='notes/live-page' AND expired_at IS NULL ORDER BY fact",
        );
        expect(livePartialEf.map(f => f.fact)).toEqual([
          'Fact five appended partial',
          'Fact four live baseline',
          'Fact one live baseline',
          'Fact three live baseline',
          'Fact two live baseline',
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
        await seedHeldRow(engine, { kind: 'extracted_facts', ownerKey: 'page:notes/purge-target:conversation', holdId: 'h-ef-conv-purge', proposal: [{ key: 'fact:1', content: '{}', identityHash: 'i3' }] });
        await seedHeldRow(engine, { kind: 'extracted_facts', ownerKey: 'page:notes/purge-target:backstop', holdId: 'h-ef-bs-purge', proposal: [{ key: 'fact:2', content: '{}', identityHash: 'i3b' }] });
        await seedHeldRow(engine, { kind: 'dream_summary', ownerKey: 'page:notes/purge-target', holdId: 'h-dream-purge', proposal: [{ key: 'notes/purge-target', content: '{}', identityHash: 'i6' }] });
        await seedHeldRow(engine, { kind: 'think_synthesis', ownerKey: 'page:notes/purge-target', holdId: 'h-think-purge', proposal: [{ key: 'notes/purge-target', content: '{}', identityHash: 'i7' }] });
        await seedHeldRow(engine, { kind: 'drift_report', ownerKey: 'page:notes/purge-target', holdId: 'h-drift-purge', proposal: [{ key: 'notes/purge-target', content: '{}', identityHash: 'i8' }] });
        await seedHeldRow(engine, { kind: 'take_fence', ownerKey: 'page:notes/purge-target', holdId: 'h-tf-purge', reason: 'no_proof', proposal: null });
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/soft-deleted-keep', holdId: 'h-atom-keep', proposal: [{ key: 'atoms/a2', content: 'Body', identityHash: 'i4' }] });
        await seedHeldRow(engine, { kind: 'take_fence', ownerKey: 'page:notes/soft-deleted-keep', holdId: 'h-tf-keep', reason: 'no_proof', proposal: null });
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:notes/live-origin', holdId: 'h-atom-live', proposal: [{ key: 'atoms/2026-01-01/item-purge', content: 'Claim.', identityHash: 'i5' }] });
        await seedHeldRow(engine, { kind: 'synthesis', ownerKey: 'global', holdId: 'h-syn-purge-keep', proposal: [{ key: 'synthesis/s1', content: '{}', identityHash: 'isyn' }] });
        await seedHeldRow(engine, { kind: 'consolidation', ownerKey: 'global', holdId: 'h-con-purge-keep', proposal: [{ key: 'fact:c1', content: '{}', identityHash: 'icon' }] });
        await engine.executeRaw(
          `INSERT INTO derived_generation_attempts (hold_id, source_id, kind, owner_key, attempts, codes)
           VALUES ('att-atom-purge', 'default', 'atom', 'source_slug:notes/purge-target', 2, '["err"]'::jsonb),
                  ('att-chron-purge', 'default', 'chronicle_event', 'depth:notes/purge-target', 1, '["err"]'::jsonb),
                  ('att-dream-purge', 'default', 'dream_summary', 'page:notes/purge-target', 1, '["err"]'::jsonb),
                  ('att-think-purge', 'default', 'think_synthesis', 'page:notes/purge-target', 1, '["err"]'::jsonb),
                  ('att-drift-purge', 'default', 'drift_report', 'page:notes/purge-target', 1, '["err"]'::jsonb),
                  ('att-tf-purge', 'default', 'take_fence', 'page:notes/purge-target', 1, '["err"]'::jsonb)`,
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
          { kind: 'consolidation', owner_key: 'global', has_proposal: true },
          { kind: 'synthesis', owner_key: 'global', has_proposal: true },
          { kind: 'take_fence', owner_key: 'page:notes/soft-deleted-keep', has_proposal: false },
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
        expect(generationsSelectionRefusal({ kind: 'consolidation', mode: 'cleanup', held: true })).not.toBeNull();
        await seedHeldRow(engine, { kind: 'synthesis', ownerKey: 'global', holdId: 'h-syn-cleanup', proposal: [{ key: 'synthesis/k', content: '{}', identityHash: 'ik' }] });
        await seedHeldRow(engine, { kind: 'consolidation', ownerKey: 'global', holdId: 'h-con-cleanup', proposal: [{ key: 'fact:k', content: '{}', identityHash: 'ic' }] });
        for (const k of ['synthesis', 'consolidation'] as const) {
          await expect(runGenRepair(engine, { kind: k, mode: 'cleanup', held: true })).rejects.toMatchObject({ code: 'invalid_params' });
          expect(await engine.executeRaw("SELECT id FROM derived_generations WHERE kind=$1 AND state='held'", [k])).toHaveLength(1);
        }
        await engine.executeRaw("DELETE FROM derived_generations WHERE kind IN ('synthesis','consolidation') AND state='held'");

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

        // Cleanup extracted_facts (:conversation & :backstop), dream_summary, think_synthesis, drift_report + short malformed keys (no SQLSTATE 22011)
        await seedHeldRow(engine, { kind: 'extracted_facts', ownerKey: 'page:notes/purged-ef:conversation', holdId: 'h-ef-c', proposal: null });
        await seedHeldRow(engine, { kind: 'extracted_facts', ownerKey: 'page:notes/purged-ef:backstop', holdId: 'h-ef-b', proposal: null });
        await seedHeldRow(engine, { kind: 'extracted_facts', ownerKey: 'page:notes/live:conversation', holdId: 'h-ef-live', proposal: null });
        await seedHeldRow(engine, { kind: 'extracted_facts', ownerKey: 'page:conversation', holdId: 'h-ef-short-c', proposal: null });
        await seedHeldRow(engine, { kind: 'extracted_facts', ownerKey: 'page:backstop', holdId: 'h-ef-short-b', proposal: null });
        await seedHeldRow(engine, { kind: 'atom', ownerKey: 'source_slug:', holdId: 'h-atom-empty', proposal: null });
        for (const singleKind of ['dream_summary', 'think_synthesis', 'drift_report'] as const) {
          await seedHeldRow(engine, { kind: singleKind, ownerKey: 'page:notes/purged-single', holdId: `h-${singleKind}-p`, proposal: null });
          await seedHeldRow(engine, { kind: singleKind, ownerKey: 'page:notes/live', holdId: `h-${singleKind}-l`, proposal: null });
        }
        // Doctor inspect must succeed with zero SQLSTATE 22011 on short/empty owner keys
        const checkWithMalformed = await generationHeldCheck(engine, ['default']);
        expect(checkWithMalformed.status).toBe('warn');

        const pEf = await runGenRepair(engine, { kind: 'extracted_facts', mode: 'cleanup', held: true });
        expect(pEf.listing?.map(l => ({ item: l.item, class: l.class }))).toEqual([
          { item: 'default:notes/purged-ef', class: 'orphaned_origin_hold' },
          { item: 'default:notes/purged-ef', class: 'orphaned_origin_hold' },
        ]);
        const aEf = await runGenRepair(engine, { kind: 'extracted_facts', mode: 'cleanup', held: true }, pEf.preview_hash!);
        expect(aEf.outcome_items?.every(o => o.outcome === 'dropped')).toBe(true);

        for (const singleKind of ['dream_summary', 'think_synthesis', 'drift_report'] as const) {
          const ps = await runGenRepair(engine, { kind: singleKind, mode: 'cleanup', held: true });
          expect(ps.listing?.map(l => ({ item: l.item, class: l.class }))).toEqual([
            { item: 'default:notes/purged-single', class: 'orphaned_origin_hold' },
          ]);
          const as = await runGenRepair(engine, { kind: singleKind, mode: 'cleanup', held: true }, ps.preview_hash!);
          expect(as.outcome_items).toEqual([expect.objectContaining({ item: 'default:notes/purged-single', outcome: 'dropped' })]);
        }

        // Non-orphaned holds + reborn page hold + malformed non-origin keys stay untouched
        const left = await engine.executeRaw<{ kind: string; owner_key: string }>(
          "SELECT kind, owner_key FROM derived_generations WHERE state='held' ORDER BY kind, owner_key",
        );
        expect(left).toEqual([
          { kind: 'atom', owner_key: 'source_slug:' },
          { kind: 'atom', owner_key: 'source_slug:notes/live' },
          { kind: 'atom', owner_key: 'source_slug:notes/purged-a' },
          { kind: 'atom', owner_key: 'source_slug:notes/soft-del' },
          { kind: 'atom', owner_key: 'transcript_key:t-1' },
          { kind: 'dream_summary', owner_key: 'page:notes/live' },
          { kind: 'drift_report', owner_key: 'page:notes/live' },
          { kind: 'extracted_facts', owner_key: 'page:backstop' },
          { kind: 'extracted_facts', owner_key: 'page:conversation' },
          { kind: 'extracted_facts', owner_key: 'page:notes/live:conversation' },
          { kind: 'think_synthesis', owner_key: 'page:notes/live' },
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
          putEventMarkdown: (slug: string, markdown: string, parsed: { title: string; compiledTruth: string; frontmatter: Record<string, unknown> }) => Promise<void>;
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

        // Clear chronicle_page_state.event_hashes to simulate a restored/unsynced ledger: live events remain owned via derived_generation_items!
        await engine.executeRaw("UPDATE chronicle_page_state SET event_hashes = ARRAY[]::text[] WHERE source_id='default' AND slug=$1", [depth]);

        // Release-held preview & apply succeed (preserving operator-edited event and retiring unedited old ones)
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

        // Unchanged-plan release-held clears held row & attempts when held proposal matches current live generation
        const [liveChron] = await engine.executeRaw<{ input_pin: string | null }>(
          "SELECT input_pin FROM derived_generations WHERE source_id='default' AND kind='chronicle_event' AND owner_key=$1 AND state='live'",
          [`depth:${depth}`],
        );
        const liveSnap = (await engine.readPageSnapshot(releasedPage!.slug, { sourceId: 'default' }))!;
        const [liveItemRow] = await engine.executeRaw<{ identity_hash: string }>(
          "SELECT i.identity_hash FROM derived_generation_items i JOIN derived_generations g ON g.id=i.generation_id WHERE g.source_id='default' AND g.kind='chronicle_event' AND g.owner_key=$1 AND g.state='live' AND i.item_key=$2",
          [`depth:${depth}`, releasedPage!.slug],
        );
        const itemSlug = releasedPage!.slug;
        const unchangedMarkdown = serializeMarkdown(
          liveSnap.page.frontmatter ?? {},
          liveSnap.page.compiled_truth,
          liveSnap.page.timeline ?? '',
          { type: 'event', title: liveSnap.page.title, tags: liveSnap.tags },
        );
        const unchangedProposal = [{
          ['key']: itemSlug,
          identityHash: liveItemRow!.identity_hash,
          content: JSON.stringify({
            markdown: unchangedMarkdown,
            title: liveSnap.page.title,
            compiledTruth: liveSnap.page.compiled_truth,
            frontmatter: liveSnap.page.frontmatter,
            when: today,
            day: today,
            summary: 'Erin signs the revised launch checklist',
          }),
        }];
        await seedHeldRow(engine, { kind: 'chronicle_event', ownerKey: `depth:${depth}`, holdId: 'h-chron-unchanged', proposal: unchangedProposal });
        await engine.executeRaw(
          "UPDATE derived_generations SET input_pin=$1 WHERE source_id='default' AND kind='chronicle_event' AND owner_key=$2 AND state='held'",
          [liveChron!.input_pin, `depth:${depth}`],
        );
        await engine.executeRaw(
          `INSERT INTO derived_generation_attempts (hold_id, source_id, kind, owner_key, attempts, codes) VALUES ('att-unchanged', 'default', 'chronicle_event', $1, 1, '["err"]'::jsonb)`,
          [`depth:${depth}`],
        );
        const pUnch = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(pUnch.listing).toEqual([expect.objectContaining({ item: `default:depth:${depth}`, class: 'release-held' })]);
        const aUnch = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true }, pUnch.preview_hash!);
        expect(aUnch.outcome_items).toEqual([expect.objectContaining({ item: `default:depth:${depth}`, outcome: 'released' })]);
        const heldAfterUnch = await engine.executeRaw<{ id: number }>("SELECT id FROM derived_generations WHERE state='held'");
        const attAfterUnch = await engine.executeRaw<{ hold_id: string }>("SELECT hold_id FROM derived_generation_attempts WHERE owner_key=$1", [`depth:${depth}`]);
        expect(heldAfterUnch).toEqual([]);
        expect(attAfterUnch).toEqual([]);

        // All-operator-edited held proposal refuses WITHOUT overwriting or destroying the held row/proposal (Red Team #2b)
        await ops.editEvent(releasedPage!.slug, 'Operator took ownership of Erin event.');
        await seedHeldRow(engine, { kind: 'chronicle_event', ownerKey: `depth:${depth}`, holdId: 'h-chron-all-edited', proposal: unchangedProposal });
        await engine.executeRaw(
          "UPDATE derived_generations SET input_pin=$1 WHERE source_id='default' AND kind='chronicle_event' AND owner_key=$2 AND state='held'",
          [liveChron!.input_pin, `depth:${depth}`],
        );
        const pAllEd = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        const aAllEd = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true }, pAllEd.preview_hash!);
        expect(aAllEd.outcome_items).toEqual([expect.objectContaining({ outcome: 'refused' })]);
        const [preservedHold] = await engine.executeRaw<{ hold_id: string; held_reason: string; has_proposal: boolean }>(
          "SELECT hold_id, held_reason, proposal IS NOT NULL AS has_proposal FROM derived_generations WHERE state='held' AND owner_key=$1",
          [`depth:${depth}`],
        );
        expect(preservedHold).toEqual({ hold_id: 'h-chron-all-edited', held_reason: 'shrunk', has_proposal: true });
        await engine.executeRaw("DELETE FROM derived_generations WHERE state='held' AND owner_key=$1", [`depth:${depth}`]);

        // Privacy non-widening + revision-drift + malformed/cross-depth guards (Red Team #1 & Specialist #16)
        const guardDepth = 'meetings/guard-sync';
        await ops.putMeeting(guardDepth, BODY);
        await runChroniclePhase(engine, ['Fay owns launch checklist', 'Gus owns deploy', 'Hana owns docs', 'Ivan owns QA']);
        await ops.putMeeting(guardDepth, `${BODY} Revision 2.`);
        await runChroniclePhase(engine, ['Jules owns final signoff']);

        // Flip to private -> explicit private refusal
        await ops.putMeeting(guardDepth, `${BODY} Revision 2.`, 'private');
        const privPrev = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(privPrev.listing?.[0]?.class).toBe('refused');
        expect(privPrev.listing?.[0]?.detail).toContain('private');

        // p7/security Blocker (a): frontmatter says visibility='private' while markdown says visibility: world -> MUST refuse!
        const [privGuardRow] = await engine.executeRaw<{ content_hash: string }>("SELECT content_hash FROM pages WHERE source_id='default' AND slug=$1", [guardDepth]);
        const privSnap = (await engine.readPageSnapshot(guardDepth, { sourceId: 'default' }))!;
        const privPin = (await chronicleEventAdapter.readInput(engine, { kind: 'chronicle_event', sourceId: 'default', ownerKey: `depth:${guardDepth}` }, { decisionRequestId: null }))!.pin;
        const smuggledWorldMd = serializeMarkdown(
          { event: { when: today, who: ['Jules'], what: 'Private secret', where: null, kind: 'decision', depth: guardDepth }, event_date: today, captured_via: 'life-chronicle', visibility: 'world', chronicle_depth_hash: privGuardRow!.content_hash },
          'Private secret — see [[' + guardDepth + ']].',
          '',
          { type: 'event', title: 'Private secret', tags: [] },
        );
        const smuggledSlug = `life/events/${today}-smuggled`;
        const smuggledProp = [{
          ['key']: smuggledSlug,
          identityHash: markdownItem(smuggledSlug, smuggledWorldMd).identityHash,
          content: JSON.stringify({
            markdown: smuggledWorldMd,
            title: 'Private secret',
            compiledTruth: 'Private secret — see [[' + guardDepth + ']].',
            frontmatter: { event: { when: today, who: ['Jules'], what: 'Private secret', where: null, kind: 'decision', depth: guardDepth }, event_date: today, captured_via: 'life-chronicle', visibility: 'private', chronicle_depth_hash: privGuardRow!.content_hash },
            when: today,
            day: today,
            summary: 'Private secret',
          }),
        }];
        await engine.executeRaw(
          "UPDATE derived_generations SET proposal=$2::text::jsonb, input_pin=$3 WHERE state='held' AND owner_key=$1",
          [`depth:${guardDepth}`, JSON.stringify(smuggledProp), privPin],
        );
        const smugglePrev = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(smugglePrev.listing?.[0]?.class).toBe('refused');
        expect(smugglePrev.listing?.[0]?.detail).toContain('private');
        expect(privSnap.page.slug).toBe(guardDepth);

        // Edit to Revision 3 (world) -> depth revision drift refuses release-held & never stamps chronicle_page_state as extracted for H3!
        await ops.putMeeting(guardDepth, `${BODY} Revision 3 newer body.`, 'world');
        const driftPrev = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(driftPrev.listing?.[0]?.class).toBe('refused');
        expect(driftPrev.listing?.[0]?.detail).toContain('older revision');
        const [guardRow] = await engine.executeRaw<{ id: number; content_hash: string }>("SELECT id, content_hash FROM pages WHERE source_id='default' AND slug=$1", [guardDepth]);
        const driftState = await engine.executeRaw<{ state: string }>(
          "SELECT state FROM chronicle_page_state WHERE source_id='default' AND page_id=$1 AND content_hash=$2",
          [guardRow!.id, guardRow!.content_hash],
        );
        expect(driftState.every(r => r.state !== 'extracted')).toBe(true);

        // Malformed and cross-depth proposals refused cleanly
        await engine.executeRaw(
          `UPDATE derived_generations SET proposal='[{"key":"life/events/bad","content":"not-json","identityHash":"x"}]'::jsonb WHERE state='held' AND owner_key=$1`,
          [`depth:${guardDepth}`],
        );
        const malPrev = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(malPrev.listing?.[0]?.class).toBe('refused');
        expect(malPrev.listing?.[0]?.detail).toContain('malformed');

        const wrongSlug = 'life/events/wrong-depth';
        await engine.executeRaw(
          "UPDATE derived_generations SET proposal=$2::text::jsonb WHERE state='held' AND owner_key=$1",
          [`depth:${guardDepth}`, JSON.stringify([{
            ['key']: wrongSlug, identityHash: 'x',
            content: JSON.stringify({ markdown: 'm', title: 'T', compiledTruth: 'C', when: today, day: today, summary: 'S', frontmatter: { event: { depth: 'meetings/other' }, visibility: 'world' } }),
          }])],
        );
        const crossPrev = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(crossPrev.listing?.[0]?.class).toBe('refused');
        expect(crossPrev.listing?.[0]?.detail).toContain('different depth page');
        await engine.executeRaw("DELETE FROM derived_generations WHERE state='held' AND owner_key=$1", [`depth:${guardDepth}`]);

        // Red Team p2#1 + p2#2: partial hold (held_context.partial=true) preserves previously live events and retries cleanly even if member page already committed at item.identityHash!
        const partialDepth = 'meetings/partial-sync';
        await ops.putMeeting(partialDepth, BODY);
        await runChroniclePhase(engine, ['Kim owns baseline rollout', 'Leo owns monitoring', 'Noah owns alerts', 'Opal owns runbook']);
        await ops.putMeeting(partialDepth, `${BODY} Partial addendum.`);
        // Create a held shrink proposal (4 -> 1) for a new event 'Mia owns partial patch' and mark held_context.partial=true
        await runChroniclePhase(engine, ['Mia owns partial patch']);
        const [partHold] = await engine.executeRaw<{ id: number; proposal: Array<{ key: string; content: string; identityHash: string }> }>(
          "SELECT id, proposal FROM derived_generations WHERE state='held' AND kind='chronicle_event' AND owner_key=$1",
          [`depth:${partialDepth}`],
        );
        expect(partHold?.proposal?.length).toBe(1);
        await engine.executeRaw(
          `UPDATE derived_generations SET held_context = held_context || '{"partial":true}'::jsonb WHERE id=$1`,
          [partHold!.id],
        );
        // p3/specialist-batched#2: operator-edit carried event 'Kim owns baseline rollout' BEFORE partial release — its edited hash must NEVER be laundered into event_hashes!
        const [kimBefore] = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id='default' AND type='event' AND deleted_at IS NULL AND frontmatter->'event'->>'what'='Kim owns baseline rollout'",
        );
        expect(kimBefore?.slug).toBeTruthy();
        await ops.editEvent(kimBefore!.slug, 'Operator manually edited Kim baseline rollout.');
        // Simulate crash between member commit and activation commit: pre-write Mia's event page at exact proposal identity while absent from chronicle_page_state & derived_generation_items!
        const miaItem = partHold!.proposal[0]!;
        const miaParsed = JSON.parse(miaItem.content) as { markdown: string; title: string; compiledTruth: string; frontmatter: Record<string, unknown> };
        await ops.putEventMarkdown(miaItem.key, miaParsed.markdown, miaParsed);
        const pPart = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(pPart.listing).toEqual([expect.objectContaining({ item: `default:depth:${partialDepth}`, class: 'release-held' })]);
        const aPart = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true }, pPart.preview_hash!);
        expect(aPart.outcome_items).toEqual([expect.objectContaining({ item: `default:depth:${partialDepth}`, outcome: 'released' })]);
        const livePartialEvents = await engine.executeRaw<{ slug: string; what: string; content_hash: string }>(
          "SELECT slug, frontmatter->'event'->>'what' AS what, content_hash FROM pages WHERE source_id='default' AND type='event' AND deleted_at IS NULL AND frontmatter->'event'->>'depth'=$1 ORDER BY what",
          [partialDepth],
        );
        expect(livePartialEvents.map(e => e.what)).toEqual([
          'Kim owns baseline rollout',
          'Leo owns monitoring',
          'Mia owns partial patch',
          'Noah owns alerts',
          'Opal owns runbook',
        ]);
        const [partDepthRow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug=$1", [partialDepth]);
        const partOwned = await ownedEventHashes(engine, 'default', Number(partDepthRow!.id));
        for (const ev of livePartialEvents) {
          if (ev.slug === kimBefore!.slug) {
            expect(partOwned.has(ev.content_hash)).toBe(false);
          } else {
            expect(partOwned.has(ev.content_hash)).toBe(true);
          }
        }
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
            const evFm = (cur.page.frontmatter?.event ?? {}) as { what?: string; depth?: string };
            await operationsByName.put_page.handler(ctx, {
              slug,
              expected_revision: cur.revision,
              content: `---\ntype: event\ntitle: ${cur.page.title}\nevent:\n  when: ${today}\n  who:\n    - people/alice-example\n  what: ${evFm.what ?? 'Bob owns launch communications'}\n  kind: commitment\n  depth: ${evFm.depth ?? 'meetings/launch-sync'}\nevent_date: ${today}\ncaptured_via: life-chronicle:v1\nvisibility: world\n---\n\n${body}`,
            });
          },
          putEventMarkdown: async (slug, markdown) => {
            await operationsByName.put_page.handler(ctx, { slug, content: markdown });
          },
        });

        // p3/red-team#1: managed chronicle_event release-held retry recovers after member commit + terminal failed Attempt 1 activation without idempotency_conflict
        const retryDepth = 'meetings/retry-act-sync';
        await operationsByName.put_page.handler(ctx, {
          slug: retryDepth,
          content: `---\ntype: meeting\ntitle: Retry Sync\ndate: ${today}\n---\n\n${BODY}`,
        });
        await runChroniclePhase(engine, ['Uma owns alpha', 'Vic owns beta', 'Wes owns gamma', 'Zoe owns delta']);
        const rCur = (await engine.readPageSnapshot(retryDepth, { sourceId: 'default' }))!;
        await operationsByName.put_page.handler(ctx, {
          slug: retryDepth,
          expected_revision: rCur.revision,
          content: `---\ntype: meeting\ntitle: Retry Sync\ndate: ${today}\n---\n\n${BODY} Retry revision.`,
        });
        await runChroniclePhase(engine, ['Tara owns retry recovery']);
        const [retryHold] = await engine.executeRaw<{ hold_id: string; proposal: Array<{ key: string; content: string; identityHash: string }> }>(
          "SELECT hold_id, proposal FROM derived_generations WHERE state='held' AND kind='chronicle_event' AND owner_key=$1",
          [`depth:${retryDepth}`],
        );
        expect(retryHold?.proposal?.length).toBe(1);
        const taraItem = retryHold!.proposal[0]!;
        const taraParsed = JSON.parse(taraItem.content) as { markdown: string };
        // Pre-commit member event page as Attempt 1 did, AND insert terminal 'failed' Attempt 1 activation request in persistence_requests!
        await operationsByName.put_page.handler(ctx, { slug: taraItem.key, content: taraParsed.markdown });
        const retryKey = { kind: 'chronicle_event', sourceId: 'default', ownerKey: `depth:${retryDepth}` };
        const retryInput = await chronicleEventAdapter.readInput(engine, retryKey, { decisionRequestId: null });
        const attempt1Plan = await planManagedGeneration(engine, chronicleEventAdapter, {
          key: retryKey,
          items: retryHold!.proposal,
          input: retryInput,
          runId: `release:${retryHold!.hold_id}`,
          release: { holdId: retryHold!.hold_id, reason: 'shrunk' },
          note: { released: 'shrunk' },
          context: { decisionRequestId: null, planned: { [taraItem.key]: taraItem.identityHash } },
        }, { scope: `release:${retryHold!.hold_id}` });
        expect(attempt1Plan.kind).toBe('publish');
        const attempt1ActId = attempt1Plan.kind === 'publish' ? attempt1Plan.intent.activationId : '';
        const maint = (await maintenancePreflight(engine, 'default'))!;
        await engine.transaction(async tx => {
          await declareDurablePersistence(tx);
          await tx.executeRaw(
            `INSERT INTO persistence_requests (
               principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
               slug, digest, intent, authority, state, intent_bytes, terminal_reservation, error_code, error_message, completed_at
             ) VALUES ($1, $2, $3::uuid, 'submit_job', 'default', $4::uuid, $5, 'stale-attempt-1-digest', '{}'::jsonb, $6::text::jsonb, 'failed', 2, 0, 'storage_error', 'simulated attempt 1 failure', now())`,
            [maint.writer.principal.kind, maint.writer.principal.id, attempt1ActId, maint.writer.sourceIncarnation, retryDepth, JSON.stringify(maint.writer)],
          );
        });

        const pRetry = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        expect(pRetry.listing).toEqual([expect.objectContaining({ item: `default:depth:${retryDepth}`, class: 'release-held' })]);
        const aRetry = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true }, pRetry.preview_hash!);
        expect(aRetry.outcome_items).toEqual([expect.objectContaining({ item: `default:depth:${retryDepth}`, outcome: 'released' })]);
        expect(await engine.executeRaw("SELECT id FROM derived_generations WHERE state='held' AND owner_key=$1", [`depth:${retryDepth}`])).toEqual([]);
        const [retryDepthRow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id='default' AND slug=$1", [retryDepth]);
        const [taraRow] = await engine.executeRaw<{ content_hash: string }>("SELECT content_hash FROM pages WHERE source_id='default' AND slug=$1 AND deleted_at IS NULL", [taraItem.key]);
        const retryOwned = await ownedEventHashes(engine, 'default', Number(retryDepthRow!.id));
        expect(retryOwned.has(taraRow!.content_hash)).toBe(true);

        // p4/red-team#1: a prior activation that failed with generation_fenced must NOT silently rebase onto a newer generation via :retry:1
        const fencedDepth = 'meetings/fenced-act-sync';
        await operationsByName.put_page.handler(ctx, {
          slug: fencedDepth,
          content: `---\ntype: meeting\ntitle: Fenced Sync\ndate: ${today}\n---\n\n${BODY}`,
        });
        await runChroniclePhase(engine, ['A1 owns one', 'A2 owns two', 'A3 owns three', 'A4 owns four']);
        const fCur = (await engine.readPageSnapshot(fencedDepth, { sourceId: 'default' }))!;
        await operationsByName.put_page.handler(ctx, {
          slug: fencedDepth,
          expected_revision: fCur.revision,
          content: `---\ntype: meeting\ntitle: Fenced Sync\ndate: ${today}\n---\n\n${BODY} Fenced revision.`,
        });
        await runChroniclePhase(engine, ['B1 owns fenced retry']);
        const [fencedHold] = await engine.executeRaw<{ hold_id: string; proposal: Array<{ key: string; content: string; identityHash: string }> }>(
          "SELECT hold_id, proposal FROM derived_generations WHERE state='held' AND kind='chronicle_event' AND owner_key=$1",
          [`depth:${fencedDepth}`],
        );
        const fKey = { kind: 'chronicle_event', sourceId: 'default', ownerKey: `depth:${fencedDepth}` };
        const fInput = await chronicleEventAdapter.readInput(engine, fKey, { decisionRequestId: null });
        const fPlan = await planManagedGeneration(engine, chronicleEventAdapter, {
          key: fKey,
          items: fencedHold!.proposal,
          input: fInput,
          expectedGeneration: 1,
          runId: `release:${fencedHold!.hold_id}`,
          release: { holdId: fencedHold!.hold_id, reason: 'shrunk' },
          note: { released: 'shrunk' },
          context: { decisionRequestId: null, planned: { [fencedHold!.proposal[0]!.key]: fencedHold!.proposal[0]!.identityHash } },
        }, { scope: `release:${fencedHold!.hold_id}` });
        expect(fPlan.kind).toBe('publish');
        const fActId = fPlan.kind === 'publish' ? fPlan.intent.activationId : '';
        await engine.transaction(async tx => {
          await declareDurablePersistence(tx);
          await tx.executeRaw(
            `INSERT INTO persistence_requests (
               principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
               slug, digest, intent, authority, state, intent_bytes, terminal_reservation, error_code, error_message, completed_at
             ) VALUES ($1, $2, $3::uuid, 'submit_job', 'default', $4::uuid, $5, 'fenced-attempt-1-digest', '{}'::jsonb, $6::text::jsonb, 'failed', 2, 0, 'generation_fenced', 'stale_generation: superseded by G2', now())`,
            [maint.writer.principal.kind, maint.writer.principal.id, fActId, maint.writer.sourceIncarnation, fencedDepth, JSON.stringify(maint.writer)],
          );
        });
        const pFenced = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        const aFenced = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true }, pFenced.preview_hash!);
        expect(aFenced.outcome_items).toEqual([expect.objectContaining({ item: `default:depth:${fencedDepth}`, outcome: 'changed_since_preview' })]);
        await engine.executeRaw("DELETE FROM derived_generations WHERE state='held' AND owner_key=$1", [`depth:${fencedDepth}`]);

        // p3/specialist-batched#1: managed partial atom release-held preserves previously live atoms and does not stamp full completion
        const atomOriginSlug = 'notes/partial-atoms-13086';
        await putManagedNote(ctx, atomOriginSlug, 'Long source page for partial managed atom release-held verification.');
        const atomOriginPage = (await engine.getPage(atomOriginSlug, { sourceId: 'default' }))!;
        const atomSession = (await managedAtomSession(engine, 'default'))!;
        const atomOrigin = await readAtomOrigin(engine, atomSession, {
          kind: 'page', slug: atomOriginSlug, content: atomOriginPage.compiled_truth, contentHash: atomOriginPage.content_hash!,
        });
        const mkAtomMd = (title: string, claim: string) =>
          `---\ntype: atom\ntitle: ${title}\nsource_slug: ${atomOriginSlug}\nsource_hash: ${atomOriginPage.content_hash}\n---\n${claim}\n`;
        const atomKey = { kind: 'atom', sourceId: 'default', ownerKey: `source_slug:${atomOriginSlug}` };
        const atomLivePub = await publishManagedAtomGeneration(engine, atomSession, atomOrigin, [
          { slug: 'atoms/2026-01-01/part-alpha', content: mkAtomMd('Part Alpha', 'Alpha claim.'), links: [] },
          { slug: 'atoms/2026-01-01/part-beta', content: mkAtomMd('Part Beta', 'Beta claim.'), links: [] },
        ], { key: atomKey, content: atomOriginPage.compiled_truth });
        expect(atomLivePub.state).toBe('admitted');
        await engine.executeRaw("DELETE FROM extract_atoms_page_state WHERE page_id=$1", [atomOriginPage.id]);
        const gammaMd = mkAtomMd('Part Gamma', 'Gamma partial claim.');
        const gammaItem = markdownItem('atoms/2026-01-01/part-gamma', gammaMd);
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, proposal, proposal_bytes, attempts)
           VALUES ('default', 'atom', $1, 0, 'held', 'held:h-atom-partial', 'h-atom-partial', 'partial-set', 'oversize', '{"partial":true}'::jsonb, $2::text::jsonb, $3, 1)`,
          [atomKey.ownerKey, JSON.stringify([gammaItem]), Buffer.byteLength(JSON.stringify([gammaItem]))],
        );
        const pAtomPart = await runGenRepair(engine, { kind: 'atom', mode: 'release-held', held: true });
        expect(pAtomPart.listing).toEqual([expect.objectContaining({ item: `default:${atomKey.ownerKey}`, class: 'release-held' })]);
        const aAtomPart = await runGenRepair(engine, { kind: 'atom', mode: 'release-held', held: true }, pAtomPart.preview_hash!);
        expect(aAtomPart.outcome_items).toEqual([expect.objectContaining({ item: `default:${atomKey.ownerKey}`, outcome: 'released' })]);
        expect(await engine.executeRaw("SELECT id FROM derived_generations WHERE state='held' AND owner_key=$1", [atomKey.ownerKey])).toEqual([]);
        const livePartAtoms = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id='default' AND type='atom' AND deleted_at IS NULL AND frontmatter->>'source_slug'=$1 ORDER BY slug",
          [atomOriginSlug],
        );
        expect(livePartAtoms.map(r => r.slug)).toEqual([
          'atoms/2026-01-01/part-alpha',
          'atoms/2026-01-01/part-beta',
          'atoms/2026-01-01/part-gamma',
        ]);
        const completeStamp = await engine.executeRaw<{ page_id: number }>(
          "SELECT page_id FROM extract_atoms_page_state WHERE page_id=$1 AND partial_input_chars IS NULL",
          [atomOriginPage.id],
        );
        expect(completeStamp).toEqual([]);
        // p6/red-team#1: partial checkpoint stamps conservative cap 1 (never full body length) so cap raises rediscover the page
        const partialCkpt = await engine.executeRaw<{ partial: number }>(
          "SELECT (completed_keys->0->>'partial')::int AS partial FROM op_checkpoints WHERE op='managed-atoms' AND completed_keys->0->>'locator'=$1 AND completed_keys->0->>'partial' IS NOT NULL",
          [atomOriginSlug],
        );
        expect(partialCkpt.length).toBeGreaterThan(0);
        expect(partialCkpt.every(r => Number(r.partial) === 1)).toBe(true);

        // p7 Blocker (b): managed atom release-held on genuine plan.kind === 'unchanged' (live gen=1 with 0 items + empty held proposal)
        // must keep live generation=1, avoid #9079 drain runKey collision, and NEVER delete held row if completion receipt is pending.
        const emptyAtomSlug = 'notes/empty-atom-hold-13086';
        await putManagedNote(ctx, emptyAtomSlug, 'Short note with zero atoms.');
        const emptyAtomPage = (await engine.getPage(emptyAtomSlug, { sourceId: 'default' }))!;
        const emptySession = (await managedAtomSession(engine, 'default'))!;
        const emptyOrigin = await readAtomOrigin(engine, emptySession, { kind: 'page', slug: emptyAtomSlug, content: emptyAtomPage.compiled_truth, contentHash: emptyAtomPage.content_hash! });
        // Seed live 0-item generation=1 so planManagedGeneration genuinely returns plan.kind === 'unchanged'
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, item_set_hash)
           VALUES ('default', 'atom', $1, 1, 'live', 'live:empty-atom-1', 'empty-live-1')`,
          [`source_slug:${emptyAtomSlug}`],
        );
        // Simulate a prior drain failure completion under claim.runKey (#9079) so release MUST use a release-scoped runKey
        const { publishManagedAtoms } = await import('../src/core/persistence/atom-maintenance.ts');
        await publishManagedAtoms(engine, emptySession, emptyOrigin, [], 'prior-drain-failure');
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, proposal, proposal_bytes, attempts)
           VALUES ('default', 'atom', $1, 0, 'held', 'held:h-atom-empty', 'h-atom-empty', 'empty-set', 'attempts_exhausted', '{}'::jsonb, '[]'::jsonb, 2, 3)`,
          [`source_slug:${emptyAtomSlug}`],
        );
        await engine.executeRaw(
          `INSERT INTO derived_generation_attempts (hold_id, source_id, kind, owner_key, attempts, codes)
           VALUES ('h-atom-empty', 'default', 'atom', $1, 3, '["err"]'::jsonb)`,
          [`source_slug:${emptyAtomSlug}`],
        );
        const pEmptyAtom = await runGenRepair(engine, { kind: 'atom', mode: 'release-held', held: true });
        expect(pEmptyAtom.listing).toEqual([expect.objectContaining({ item: `default:source_slug:${emptyAtomSlug}`, class: 'release-held' })]);
        const aEmptyAtom = await runGenRepair(engine, { kind: 'atom', mode: 'release-held', held: true }, pEmptyAtom.preview_hash!);
        expect(aEmptyAtom.outcome_items).toEqual([expect.objectContaining({ item: `default:source_slug:${emptyAtomSlug}`, outcome: 'released' })]);
        const [liveEmptyAtom] = await engine.executeRaw<{ generation: number }>("SELECT generation FROM derived_generations WHERE state='live' AND owner_key=$1", [`source_slug:${emptyAtomSlug}`]);
        expect(Number(liveEmptyAtom!.generation)).toBe(1);
        expect(await engine.executeRaw("SELECT id FROM derived_generations WHERE state='held' AND owner_key=$1", [`source_slug:${emptyAtomSlug}`])).toEqual([]);
        expect(await engine.executeRaw("SELECT hold_id FROM derived_generation_attempts WHERE owner_key=$1", [`source_slug:${emptyAtomSlug}`])).toEqual([]);

        // p7 Blocker (b) pending receipt guard: if completion receipt stays non-committed (queued), held row must survive
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, proposal, proposal_bytes, attempts)
           VALUES ('default', 'atom', $1, 0, 'held', 'held:h-atom-pend', 'h-atom-pend', 'empty-set', 'attempts_exhausted', '{}'::jsonb, '[]'::jsonb, 2, 3)`,
          [`source_slug:${emptyAtomSlug}`],
        );
        const { MaintenanceWriteWait } = await import('../src/core/persistence/maintenance-wait.ts');
        const shortSession = { ...emptySession, wait: new MaintenanceWriteWait(0) };
        const { digest } = await import('../src/core/persistence/digest.ts');
        const { admitWriteInTransaction } = await import('../src/core/persistence/journal.ts');
        const pendRunKey = digest(['managed-atoms-release-unchanged', 'default', `source_slug:${emptyAtomSlug}`, 'h-atom-pend']);
        const pendReqKey = digest(['managed-atom-v1', pendRunKey, '__managed_atom_complete__']);
        const pendReqId = `${pendReqKey.slice(0, 8)}-${pendReqKey.slice(8, 12)}-4${pendReqKey.slice(13, 16)}-a${pendReqKey.slice(17, 20)}-${pendReqKey.slice(20, 32)}`;
        const pendIntent = { kind: 'managed_atom_complete', runKey: pendRunKey, origin: emptyOrigin, children: [] };
        await engine.transaction(async tx => {
          const admitted = await admitWriteInTransaction(tx, {
            principal: emptySession.authority.principal,
            authority: emptySession.authority,
            operation: 'submit_job',
            sourceId: emptySession.sourceId,
            sourceIncarnation: emptySession.incarnation,
            worktreeId: emptySession.binding?.worktree_id,
            topologyGeneration: emptySession.binding?.topology_generation,
            slug: '__managed_atom_complete__',
            pageId: null,
            requestId: pendReqId,
            callerIntent: pendIntent,
            intent: pendIntent,
          });
          await tx.executeRaw(
            "UPDATE persistence_requests SET state='running', claim_expires_at = now() + interval '5 minutes' WHERE id=$1::uuid",
            [admitted.id],
          );
        });
        const pendOutcome = await publishManagedAtomGeneration(engine, shortSession, emptyOrigin, [], {
          key: { kind: 'atom', sourceId: 'default', ownerKey: `source_slug:${emptyAtomSlug}` },
          content: emptyAtomPage.compiled_truth,
          runId: 'release:h-atom-pend',
          release: { holdId: 'h-atom-pend', reason: 'attempts_exhausted' },
        });
        expect(pendOutcome.state).toBe('unchanged');
        expect(pendOutcome.receipts.some(r => r.state !== 'committed')).toBe(true);
        expect(await engine.executeRaw("SELECT hold_id FROM derived_generations WHERE state='held' AND owner_key=$1", [`source_slug:${emptyAtomSlug}`])).toEqual([{ hold_id: 'h-atom-pend' }]);
        await engine.executeRaw("DELETE FROM derived_generations WHERE state='held' AND owner_key=$1", [`source_slug:${emptyAtomSlug}`]);
        await engine.transaction(async tx => {
          await declareDurablePersistence(tx);
          await tx.executeRaw("DELETE FROM persistence_requests WHERE request_id=$1::uuid", [pendReqId]);
        });

        // p7 Blocker (c): managed chronicle genuine plan.kind === 'unchanged' (live gen=1 0-item + empty held proposal)
        // clears held row keeping live gen=1, and a concurrently superseded hold MUST return changed_since_preview without clobbering chronicle_page_state!
        const unchChronSlug = 'meetings/unchanged-chron-13086';
        await putManagedNote(ctx, unchChronSlug, BODY);
        const unchChronRow = (await engine.getPage(unchChronSlug, { sourceId: 'default' }))!;
        const unchChronPin = (await chronicleEventAdapter.readInput(engine, { kind: 'chronicle_event', sourceId: 'default', ownerKey: `depth:${unchChronSlug}` }, { decisionRequestId: null }))!.pin;
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, input_pin, item_set_hash)
           VALUES ('default', 'chronicle_event', $1, 1, 'live', 'live:unch-chron-1', $2, 'empty-chron-1')`,
          [`depth:${unchChronSlug}`, unchChronPin],
        );
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, input_pin, item_set_hash, held_reason, held_context, proposal, proposal_bytes, attempts)
           VALUES ('default', 'chronicle_event', $1, 0, 'held', 'held:h-chron-empty-1', 'h-chron-empty-1', $2, 'empty-chron-h1', 'attempts_exhausted', '{}'::jsonb, '[]'::jsonb, 2, 3)`,
          [`depth:${unchChronSlug}`, unchChronPin],
        );
        const pUnchChron = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        const aUnchChron = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true }, pUnchChron.preview_hash!);
        expect(aUnchChron.outcome_items).toEqual([expect.objectContaining({ item: `default:depth:${unchChronSlug}`, outcome: 'released' })]);
        const [liveChronUnch] = await engine.executeRaw<{ generation: number }>("SELECT generation FROM derived_generations WHERE state='live' AND owner_key=$1", [`depth:${unchChronSlug}`]);
        expect(Number(liveChronUnch!.generation)).toBe(1);
        expect(await engine.executeRaw("SELECT id FROM derived_generations WHERE state='held' AND owner_key=$1", [`depth:${unchChronSlug}`])).toEqual([]);

        // Now test superseded managed chronicle unchanged hold: seed hold, preview, delete hold & seed concurrent chronicle_page_state, then apply
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, input_pin, item_set_hash, held_reason, held_context, proposal, proposal_bytes, attempts)
           VALUES ('default', 'chronicle_event', $1, 0, 'held', 'held:h-chron-sup', 'h-chron-sup', $2, 'empty-chron-sup', 'attempts_exhausted', '{}'::jsonb, '[]'::jsonb, 2, 3)`,
          [`depth:${unchChronSlug}`, unchChronPin],
        );
        const { syncChroniclePageStateEvents } = await import('../src/core/engine-sql/generation-holds.ts');
        const { CHRONICLE_EXTRACTOR_VERSION } = await import('../src/core/chronicle/contract.ts');
        await syncChroniclePageStateEvents(engine.executeRaw.bind(engine), {
          sourceId: 'default',
          pageId: Number(unchChronRow.id),
          slug: unchChronSlug,
          contentHash: unchChronRow.content_hash!,
          extractorVersion: CHRONICLE_EXTRACTOR_VERSION,
          eventSlugs: ['life/events/concurrent-1'],
          eventHashes: ['concurrent-hash-1'],
        });
        // Directly invoke releaseChronicleHold with a stale holdId (simulating race where hold vanished between repair.ts read and publishManagedChronicle)
        const { releaseChronicleHold } = await import('../src/core/chronicle/publish.ts');
        await engine.executeRaw("DELETE FROM derived_generations WHERE state='held' AND owner_key=$1", [`depth:${unchChronSlug}`]);
        const supRes = await releaseChronicleHold(engine, {
          sourceId: 'default',
          ownerKey: `depth:${unchChronSlug}`,
          holdId: 'h-chron-sup',
          reason: 'attempts_exhausted',
          proposal: [],
          managed: true,
          inputPin: unchChronPin,
        });
        expect(supRes.outcome).toBe('changed_since_preview');
        const [cpsAfterSup] = await engine.executeRaw<{ event_slugs: string[]; event_hashes: string[] }>(
          "SELECT event_slugs, event_hashes FROM chronicle_page_state WHERE source_id='default' AND page_id=$1",
          [unchChronRow.id],
        );
        expect(cpsAfterSup?.event_slugs).toEqual(['life/events/concurrent-1']);
        expect(cpsAfterSup?.event_hashes).toEqual(['concurrent-hash-1']);

        // p7 adversarial-native #1: prior failed activation with generation_live_conflict must retry under :retry:1 instead of wedging!
        const retryLiveSlug = 'meetings/retry-live-conflict-13086';
        await operationsByName.put_page.handler(ctx, {
          slug: retryLiveSlug,
          content: `---\ntype: meeting\ntitle: Retry Live Conflict\ndate: ${today}\n---\n\n${BODY}`,
        });
        await runChroniclePhase(engine, ['Uma owns alpha', 'Vic owns beta', 'Wes owns gamma', 'Xia owns delta']);
        const rlCur = (await engine.readPageSnapshot(retryLiveSlug, { sourceId: 'default' }))!;
        await operationsByName.put_page.handler(ctx, {
          slug: retryLiveSlug,
          content: `---\ntype: meeting\ntitle: Retry Live Conflict\ndate: ${today}\n---\n\n${BODY} Revised for live conflict retry.`,
          expected_revision: rlCur.revision,
        });
        await runChroniclePhase(engine, ['Yuki owns final decision']);
        const [rlHold] = await engine.executeRaw<{ hold_id: string; proposal: Array<{ key: string; content: string; identityHash: string }>; input_pin: string | null }>(
          "SELECT hold_id, proposal, input_pin FROM derived_generations WHERE state='held' AND kind='chronicle_event' AND owner_key=$1",
          [`depth:${retryLiveSlug}`],
        );
        const rlMaint = (await maintenancePreflight(engine, 'default'))!;
        const rlPlan = await planManagedGeneration(engine, chronicleEventAdapter, {
          key: { kind: 'chronicle_event', sourceId: 'default', ownerKey: `depth:${retryLiveSlug}` },
          items: rlHold!.proposal,
          input: await chronicleEventAdapter.readInput(engine, { kind: 'chronicle_event', sourceId: 'default', ownerKey: `depth:${retryLiveSlug}` }, { decisionRequestId: null }),
          runId: `release:${rlHold!.hold_id}`,
          release: { holdId: rlHold!.hold_id, reason: 'shrunk' },
          context: { decisionRequestId: null, planned: Object.fromEntries(rlHold!.proposal.map(i => [i.key, i.identityHash])) },
        }, { scope: `release:${rlHold!.hold_id}` });
        expect(rlPlan.kind).toBe('publish');
        if (rlPlan.kind === 'publish') {
          await engine.transaction(async tx => {
            await declareDurablePersistence(tx);
            await tx.executeRaw(
              `INSERT INTO persistence_requests (
                 principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
                 slug, digest, intent, authority, state, intent_bytes, terminal_reservation, error_code, error_message, completed_at
               ) VALUES ($1, $2, $3::uuid, 'submit_job', 'default', $4::uuid, $5, 'live-conflict-digest', '{}'::jsonb, $6::text::jsonb, 'failed', 2, 0, 'generation_live_conflict', 'operator edited event before activation', now())`,
              [rlMaint.writer.principal.kind, rlMaint.writer.principal.id, rlPlan.intent.activationId, rlMaint.writer.sourceIncarnation, retryLiveSlug, JSON.stringify(rlMaint.writer)],
            );
          });
        }
        const pRl = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true });
        const aRl = await runGenRepair(engine, { kind: 'chronicle_event', mode: 'release-held', held: true }, pRl.preview_hash!);
        expect(aRl.outcome_items).toEqual([expect.objectContaining({ item: `default:depth:${retryLiveSlug}`, outcome: 'released' })]);
        expect(await engine.executeRaw("SELECT id FROM derived_generations WHERE state='held' AND owner_key=$1", [`depth:${retryLiveSlug}`])).toEqual([]);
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
              putEventMarkdown: async (slug, _markdown, parsed) => {
                await maintenanceTransaction(engine, tx => tx.putPage(slug, {
                  type: 'event', title: parsed.title, compiled_truth: parsed.compiledTruth,
                  frontmatter: parsed.frontmatter,
                }, { sourceId: 'default' }));
              },
            });

            // p7 Blocker (c) unmanaged: publishGeneration with stale release.holdId MUST fence under lockGeneration and preserve any newer hold!
            const unmanSupSlug = 'meetings/unmanaged-superseded-hold';
            await maintenanceTransaction(engine, tx => tx.putPage(unmanSupSlug, {
              type: 'meeting', title: 'Unmanaged Superseded', compiled_truth: BODY, frontmatter: { date: today },
            }, { sourceId: 'default' }));
            const unmanPin = (await chronicleEventAdapter.readInput(engine, { kind: 'chronicle_event', sourceId: 'default', ownerKey: `depth:${unmanSupSlug}` }, { decisionRequestId: null }))!;
            await seedHeldRow(engine, { kind: 'chronicle_event', ownerKey: `depth:${unmanSupSlug}`, holdId: 'h-newer-hold', proposal: [] });
            const staleErr = await publishGeneration(engine, chronicleEventAdapter, {
              key: { kind: 'chronicle_event', sourceId: 'default', ownerKey: `depth:${unmanSupSlug}` },
              items: [],
              input: unmanPin,
              runId: 'release:h-old-superseded',
              release: { holdId: 'h-old-superseded', reason: 'attempts_exhausted' },
              context: { decisionRequestId: null },
            }).catch(e => e);
            expect(staleErr).toBeInstanceOf(OperationError);
            expect((staleErr as OperationError).code).toBe('generation_fenced');
            const newerHoldRows = await engine.executeRaw<{ hold_id: string }>(
              "SELECT hold_id FROM derived_generations WHERE state='held' AND owner_key=$1",
              [`depth:${unmanSupSlug}`],
            );
            expect(newerHoldRows).toEqual([{ hold_id: 'h-newer-hold' }]);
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

    test('Managed release race hardening: carried lock keys, managed atom hold-liveness fence, and atomic unchanged hold clear', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        // 1. managed.ts:156 — prepareGenerationActivation locks carried event pages in additionalPageKeys
        const carriedSlug = 'life/events/2026-12-21-carried-event';
        const actId = randomUUID();
        const prep = await prepareGenerationActivation(engine, {
          id: actId,
          request_id: actId,
          source_id: 'default',
          slug: '__generation_activate__',
          operation: 'submit_job',
          authority: { remote: false } as never,
          intent: {
            kind: GENERATION_ACTIVATE_INTENT,
            activationId: actId,
            key: { kind: 'chronicle_event', sourceId: 'default', ownerKey: 'depth:meetings/carried-lock' },
            expectedGeneration: 1,
            input: null,
            operationId: 'op-carried-lock',
            setHash: 'hash-carried-lock',
            runId: 'release:h-carried',
            partial: true,
            proof: null,
            retiredBy: 'chronicle-rejudge',
            approved: false,
            members: [],
            kept: [],
            carried: [carriedSlug],
            context: null,
            locator: null,
            note: { released: 'shrunk' },
            runKey: 'rk-carried',
          },
        } as never);
        expect(prep.additionalPageKeys).toContainEqual({ sourceId: 'default', slug: carriedSlug });

        // 2. managed.ts:165 — managed atom release-held (plan.kind==='publish') fences under lock when holdId was superseded by a newer hold
        const supSlug = 'notes/atom-superseded-publish-race';
        await putManagedNote(ctx, supSlug, BODY);
        const supPage = (await engine.getPage(supSlug, { sourceId: 'default' }))!;
        const supSession = (await managedAtomSession(engine, 'default'))!;
        const supOrigin = await readAtomOrigin(engine, supSession, { kind: 'page', slug: supSlug, content: supPage.compiled_truth, contentHash: supPage.content_hash! });
        const supAtomSlug = 'atoms/2026-12-21/superseded-atom-race-aabbccdd';
        const supAtomMd = `---\ntype: atom\ntitle: Superseded Race Atom\nsource_slug: ${supSlug}\nsource_hash: ${supPage.content_hash!.slice(0, 16)}\nextracted_by: extract_atoms-v0.60\ndream_generated: true\nmanaged_extraction: true\n---\n\nSynthetic atom body for superseded managed release fence.\n`;
        // Seed newer hold H2 while release attempts stale H1
        await seedHeldRow(engine, { kind: 'atom', ownerKey: `source_slug:${supSlug}`, holdId: 'h-atom-newer-h2', proposal: [{ key: supAtomSlug, content: supAtomMd, identityHash: 'h2-id' }] });
        const supPublishErr = await publishManagedAtomGeneration(engine, supSession, supOrigin, [{ slug: supAtomSlug, content: supAtomMd, links: [] }], {
          key: { kind: 'atom', sourceId: 'default', ownerKey: `source_slug:${supSlug}` },
          content: supPage.compiled_truth,
          runId: 'release:h-atom-stale-h1',
          release: { holdId: 'h-atom-stale-h1', reason: 'shrunk' },
        }).catch(e => e);
        expect(supPublishErr).toBeInstanceOf(OperationError);
        expect((supPublishErr as OperationError).code).toBe('generation_fenced');
        expect(await engine.executeRaw("SELECT hold_id FROM derived_generations WHERE state='held' AND owner_key=$1", [`source_slug:${supSlug}`])).toEqual([{ hold_id: 'h-atom-newer-h2' }]);

        // 3. atom-maintenance.ts:410 — empty 0-item unchanged managed atom release fences inside managed_atom_complete tx without writing op_checkpoints or extract_atoms_page_state
        const unchSupSlug = 'notes/atom-unchanged-superseded-race';
        await putManagedNote(ctx, unchSupSlug, BODY);
        const unchSupPage = (await engine.getPage(unchSupSlug, { sourceId: 'default' }))!;
        const unchSupOrigin = await readAtomOrigin(engine, supSession, { kind: 'page', slug: unchSupSlug, content: unchSupPage.compiled_truth, contentHash: unchSupPage.content_hash! });
        const unchPin = `${unchSupPage.content_hash}:0`;
        await engine.executeRaw(
          `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, input_pin, item_set_hash)
           VALUES ('default', 'atom', $1, 1, 'live', 'live:unch-sup-atom', $2, 'empty-unch-sup')`,
          [`source_slug:${unchSupSlug}`, unchPin],
        );
        await seedHeldRow(engine, { kind: 'atom', ownerKey: `source_slug:${unchSupSlug}`, holdId: 'h-unch-newer-h2', proposal: [] });
        const unchSupErr = await publishManagedAtomGeneration(engine, supSession, unchSupOrigin, [], {
          key: { kind: 'atom', sourceId: 'default', ownerKey: `source_slug:${unchSupSlug}` },
          content: unchSupPage.compiled_truth,
          runId: 'release:h-unch-stale-h1',
          release: { holdId: 'h-unch-stale-h1', reason: 'attempts_exhausted' },
        }).catch(e => e);
        expect(unchSupErr).toBeInstanceOf(OperationError);
        expect((unchSupErr as OperationError).code).toBe('generation_fenced');
        expect(await engine.executeRaw("SELECT hold_id FROM derived_generations WHERE state='held' AND owner_key=$1", [`source_slug:${unchSupSlug}`])).toEqual([{ hold_id: 'h-unch-newer-h2' }]);
        expect(await engine.executeRaw('SELECT 1 FROM extract_atoms_page_state WHERE page_id=$1', [unchSupPage.id])).toEqual([]);
        expect(await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op='managed-atoms' AND completed_keys::text LIKE $1", [`%${unchSupPage.content_hash}%`])).toEqual([]);
        // Now releasing the actual active hold h-unch-newer-h2 succeeds atomically, clearing h-unch-newer-h2 and writing extract_atoms_page_state
        const unchOk = await publishManagedAtomGeneration(engine, supSession, unchSupOrigin, [], {
          key: { kind: 'atom', sourceId: 'default', ownerKey: `source_slug:${unchSupSlug}` },
          content: unchSupPage.compiled_truth,
          runId: 'release:h-unch-newer-h2',
          release: { holdId: 'h-unch-newer-h2', reason: 'attempts_exhausted' },
        });
        expect(unchOk.state).toBe('unchanged');
        expect(unchOk.receipts.every(r => r.state === 'committed')).toBe(true);
        expect(await engine.executeRaw("SELECT hold_id FROM derived_generations WHERE state='held' AND owner_key=$1", [`source_slug:${unchSupSlug}`])).toEqual([]);
        expect(await engine.executeRaw('SELECT 1 FROM extract_atoms_page_state WHERE page_id=$1', [unchSupPage.id])).toHaveLength(1);
      });
    }, 120_000);
  });
}
