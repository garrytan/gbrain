import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { replayPurges, type PurgeMirrorLine } from '../src/core/belief/purge-mirror.ts';
import { derivedRowsFrom, recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { resolveRepairScope, runRepair } from '../src/core/repair/core.ts';
import { hiddenDerivedPagesRepair } from '../src/core/repair/hidden-derived-pages.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

async function put(
  ctx: OperationContext,
  slug: string,
  body: string,
  opts: { type?: string; title?: string; extraFrontmatter?: string } = {},
): Promise<void> {
  const type = opts.type ?? 'note';
  const title = opts.title ?? slug;
  const extra = opts.extraFrontmatter ? `${opts.extraFrontmatter.trim()}\n` : '';
  await submitPageMutation(ctx, {
    operation: 'put_page',
    params: {
      slug,
      request_id: randomUUID(),
      content: `---\ntitle: ${title}\ntype: ${type}\nvisibility: world\n${extra}---\n${body}\n`,
    },
  });
}

async function softDelete(engine: BrainEngine, ctx: OperationContext, slug: string): Promise<void> {
  const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  expect(snap).not.toBeNull();
  await submitPageMutation(ctx, {
    operation: 'delete_page',
    params: { slug, expected_revision: snap!.revision, request_id: randomUUID() },
  });
}

async function ageTombstone(engine: BrainEngine, slug: string, hours = 100): Promise<void> {
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  try {
    await engine.executeRaw(
      `UPDATE needs_rederive n SET marked_at = n.marked_at - ($2 || ' hours')::interval FROM pages p
        WHERE n.derived_table='pages' AND n.derived_id=p.id::text AND p.source_id='default' AND p.slug=$1`,
      [slug, String(hours)],
    );
    await engine.executeRaw(
      `UPDATE pages SET deleted_at = deleted_at - ($2 || ' hours')::interval WHERE source_id='default' AND slug=$1`,
      [slug, String(hours)],
    );
  } finally {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  }
}

async function seedFact(
  engine: BrainEngine,
  slug: string,
  factText: string,
  inputs: Array<{ table: string; id: number }>,
): Promise<number> {
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  try {
    const [row] = await engine.executeRaw<{ id: number | string }>(
      `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, visibility, source)
       VALUES ('default', $1, $1, $2, 'world', 'test')
       RETURNING id`,
      [slug, factText],
    );
    const id = Number(row!.id);
    if (inputs.length) {
      await recordDerivationInputs(engine, { table: 'facts', id, sourceId: 'default' }, inputs);
    }
    return id;
  } finally {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  }
}

async function runAutomaticPurge(engine: BrainEngine, opts: { unmanaged?: boolean } = {}): Promise<string[]> {
  await disposePersistenceConsumer(engine);
  if (opts.unmanaged) await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  try {
    return (await purgeDeletedPagesCoordinated(engine, 72, { automatic: true })).slugs;
  } finally {
    if (opts.unmanaged) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await disposePersistenceConsumer(engine);
  }
}

async function pageIdOf(engine: BrainEngine, slug: string): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number | string }>(
    `SELECT id FROM pages WHERE source_id='default' AND slug=$1`,
    [slug],
  );
  expect(row).toBeDefined();
  return Number(row!.id);
}

async function isVisibleViaGetPage(ctx: OperationContext, slug: string): Promise<boolean> {
  try {
    const res = await operationsByName.get_page.handler(ctx, { slug, source_id: 'default' }) as Record<string, unknown>;
    return Boolean(res && res.slug === slug && !res.error);
  } catch {
    return false;
  }
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`#13501 derived-page purge cascade protection and recovery (${backend})`, () => {
    test('automatic retention purge spares dream pattern pages, hand-edited entity pages, and multi-input answers while still hiding atoms, direct derived facts, and synthesized concepts', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const reflSlugs = Array.from({ length: 10 }, (_, i) => `wiki/personal/reflections/r${String(i + 1).padStart(2, '0')}`);
        for (const [i, slug] of reflSlugs.entries()) {
          await put(ctx, slug, `Reflection ${i + 1} discussing morning routines and engineering focus topic-${i + 1}.`, {
            title: `Reflection ${i + 1}`,
          });
        }
        const reflIds = await Promise.all(reflSlugs.map(s => pageIdOf(engine, s)));
        const allReflInputs = reflIds.map(id => ({ table: 'pages', id }));

        const patternSlugs = [
          'wiki/personal/patterns/p01-cites-r01',
          'wiki/personal/patterns/p02-other-only',
          'wiki/personal/patterns/p03-other-only',
          'wiki/personal/patterns/p04-other-only',
          'wiki/personal/patterns/p05-other-only',
          'wiki/personal/patterns/p06-other-only',
        ];
        await put(ctx, patternSlugs[0]!, `Recurring motif evidenced by [[${reflSlugs[0]}]] and [[${reflSlugs[1]}]].`, {
          type: 'concept',
          title: 'Pattern One',
          extraFrontmatter: 'dream_generated: true',
        });
        for (let i = 1; i < patternSlugs.length; i++) {
          const a = reflSlugs[2 + ((i - 1) % 4)]!;
          const b = reflSlugs[6 + ((i - 1) % 4)]!;
          await put(ctx, patternSlugs[i]!, `Recurring focus on craftsmanship evidenced by [[${a}]] and [[${b}]].`, {
            type: 'concept',
            title: `Pattern ${i + 1}`,
            extraFrontmatter: 'dream_generated: true',
          });
        }
        for (const slug of patternSlugs) {
          const pid = await pageIdOf(engine, slug);
          await recordDerivationInputs(engine, { table: 'pages', id: pid, sourceId: 'default' }, allReflInputs);
        }

        await put(ctx, 'notes/meeting-1', 'Kickoff meeting with Alice about roadmap milestones.', { title: 'Meeting One' });
        const meeting1Id = await pageIdOf(engine, 'notes/meeting-1');
        await put(ctx, 'people/alice-example', 'Alice leads platform engineering and enjoys sailing on weekends.', {
          type: 'person',
          title: 'Alice Example',
        });
        const aliceId = await pageIdOf(engine, 'people/alice-example');
        await recordDerivationInputs(engine, { table: 'pages', id: aliceId, sourceId: 'default' }, [{ table: 'pages', id: meeting1Id }]);
        const aliceOwnFactId = await seedFact(
          engine,
          'people/alice-example',
          'Alice enjoys sailing on weekends',
          [{ table: 'pages', id: aliceId }],
        );

        await put(ctx, 'notes/meeting-2', 'Follow-up meeting covering deployment cadence.', { title: 'Meeting Two' });
        const meeting2Id = await pageIdOf(engine, 'notes/meeting-2');
        await put(ctx, 'answers/q1', 'Summary combining [[notes/meeting-1]] and [[notes/meeting-2]].', {
          type: 'note',
          title: 'Saved Answer Q1',
        });
        const answerId = await pageIdOf(engine, 'answers/q1');
        await recordDerivationInputs(engine, { table: 'pages', id: answerId, sourceId: 'default' }, [
          { table: 'pages', id: meeting1Id },
          { table: 'pages', id: meeting2Id },
        ]);

        await put(ctx, 'atoms/meeting-1-restatement', 'Atom restating the kickoff meeting notes.', {
          type: 'atom',
          title: 'Meeting One Atom',
        });
        const atomId = await pageIdOf(engine, 'atoms/meeting-1-restatement');
        await recordDerivationInputs(engine, { table: 'pages', id: atomId, sourceId: 'default' }, [{ table: 'pages', id: meeting1Id }]);

        await put(ctx, 'people/bob-example', 'Bob oversees release readiness.', { type: 'person', title: 'Bob Example' });
        const bobDerivedFactId = await seedFact(
          engine,
          'people/bob-example',
          'Bob attended kickoff meeting one',
          [{ table: 'pages', id: meeting1Id }],
        );

        await put(ctx, 'atoms/concept-a0', 'Storage atom zero.', { type: 'atom', title: 'Storage Atom Zero' });
        await put(ctx, 'atoms/concept-a1', 'Storage atom one.', { type: 'atom', title: 'Storage Atom One' });
        const ca0 = await pageIdOf(engine, 'atoms/concept-a0');
        const ca1 = await pageIdOf(engine, 'atoms/concept-a1');
        await put(ctx, 'concepts/synth-storage', 'Synthesized concept over storage atoms.', {
          type: 'concept',
          title: 'Synth Storage',
          extraFrontmatter: 'synthesized_by: synthesize_concepts/v1',
        });
        const synthConceptId = await pageIdOf(engine, 'concepts/synth-storage');
        await recordDerivationInputs(engine, { table: 'pages', id: synthConceptId, sourceId: 'default' }, [
          { table: 'pages', id: ca0 },
          { table: 'pages', id: ca1 },
        ]);

        await settleManagedGitEffects(engine);

        await softDelete(engine, ctx, reflSlugs[0]!);
        await softDelete(engine, ctx, 'notes/meeting-1');
        await softDelete(engine, ctx, 'atoms/concept-a0');
        await ageTombstone(engine, reflSlugs[0]!);
        await ageTombstone(engine, 'notes/meeting-1');
        await ageTombstone(engine, 'atoms/concept-a0');

        const purged = await runAutomaticPurge(engine);
        expect(purged.sort()).toEqual(['atoms/concept-a0', 'notes/meeting-1', reflSlugs[0]!].sort());

        for (const slug of patternSlugs) {
          expect(await isVisibleViaGetPage(ctx, slug)).toBe(true);
        }
        expect(await isVisibleViaGetPage(ctx, 'people/alice-example')).toBe(true);
        expect(await isVisibleViaGetPage(ctx, 'answers/q1')).toBe(true);
        const [aliceFactState] = await engine.executeRaw<{ expired_at: string | null }>(
          `SELECT expired_at::text AS expired_at FROM facts WHERE id=$1`,
          [aliceOwnFactId],
        );
        expect(aliceFactState?.expired_at).toBeNull();

        expect(await isVisibleViaGetPage(ctx, 'atoms/meeting-1-restatement')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'concepts/synth-storage')).toBe(false);
        const [bobFactState] = await engine.executeRaw<{ expired_at: string | null }>(
          `SELECT expired_at::text AS expired_at FROM facts WHERE id=$1`,
          [bobDerivedFactId],
        );
        expect(bobFactState?.expired_at).not.toBeNull();
      }, { databaseUrl });
    }, 300_000);

    test('explicit --purge hides derived pages carrying or citing the purged input (and fail-closed uncited/single-input pages), while sparing unrelated multi-input pattern pages', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const reflSlugs = Array.from({ length: 8 }, (_, i) => `wiki/personal/reflections/e${String(i + 1).padStart(2, '0')}`);
        await put(
          ctx,
          reflSlugs[0]!,
          'Private journal note: the secret cobalt lantern transfer succeeded on Tuesday afternoon.',
          { title: 'Cobalt Lantern Journal' },
        );
        for (let i = 1; i < reflSlugs.length; i++) {
          await put(ctx, reflSlugs[i]!, `Reflection ${i + 1} about running trails and espresso dialing.`, {
            title: `Trail Reflection ${i + 1}`,
          });
        }
        const reflIds = await Promise.all(reflSlugs.map(s => pageIdOf(engine, s)));
        const allInputs = reflIds.map(id => ({ table: 'pages', id }));

        await put(ctx, 'wiki/personal/patterns/exp-cites-e01', `Pattern citing [[${reflSlugs[0]}]] and [[${reflSlugs[1]}]].`, {
          type: 'concept', title: 'Exp Cites E01', extraFrontmatter: 'dream_generated: true',
        });
        await put(
          ctx,
          'wiki/personal/patterns/exp-quotes-e01',
          `Pattern grounded in [[${reflSlugs[1]}]] and [[${reflSlugs[2]}]]: notes that the secret cobalt lantern transfer succeeded during the week.`,
          { type: 'concept', title: 'Exp Quotes E01', extraFrontmatter: 'dream_generated: true' },
        );
        await put(ctx, 'wiki/personal/patterns/exp-uncited', 'A pattern summary with no wikilinks or source references at all.', {
          type: 'concept', title: 'Exp Uncited', extraFrontmatter: 'dream_generated: true',
        });
        await put(ctx, 'wiki/personal/patterns/exp-unrelated-1', `Endurance habit evidenced by [[${reflSlugs[3]}]] and [[${reflSlugs[4]}]].`, {
          type: 'concept', title: 'Exp Unrelated 1', extraFrontmatter: 'dream_generated: true',
        });
        await put(ctx, 'wiki/personal/patterns/exp-unrelated-2', `Coffee ritual evidenced by [[${reflSlugs[5]}]] and [[${reflSlugs[6]}]].`, {
          type: 'concept', title: 'Exp Unrelated 2', extraFrontmatter: 'dream_generated: true',
        });
        for (const slug of [
          'wiki/personal/patterns/exp-cites-e01',
          'wiki/personal/patterns/exp-quotes-e01',
          'wiki/personal/patterns/exp-uncited',
          'wiki/personal/patterns/exp-unrelated-1',
          'wiki/personal/patterns/exp-unrelated-2',
        ]) {
          await recordDerivationInputs(engine, { table: 'pages', id: await pageIdOf(engine, slug), sourceId: 'default' }, allInputs);
        }

        await put(ctx, 'people/solo-contact', 'Contact mentioned during the cobalt lantern session.', {
          type: 'person', title: 'Solo Contact',
        });
        await recordDerivationInputs(
          engine,
          { table: 'pages', id: await pageIdOf(engine, 'people/solo-contact'), sourceId: 'default' },
          [{ table: 'pages', id: reflIds[0]! }],
        );

        await settleManagedGitEffects(engine);

        const snap = await engine.readPageSnapshot(reflSlugs[0]!, { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: reflSlugs[0]!, expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
        });
        await settleManagedGitEffects(engine);

        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/exp-cites-e01')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/exp-quotes-e01')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/exp-uncited')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'people/solo-contact')).toBe(false);

        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/exp-unrelated-1')).toBe(true);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/exp-unrelated-2')).toBe(true);
      }, { databaseUrl });
    }, 300_000);

    test('already-hidden non-restatement pages are held out of automatic 72h expiry and can be recovered with preview counts first via gbrain repair hidden-derived-pages without resurfacing explicitly purged content', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'wiki/personal/reflections/live-1', 'Live reflection one about writing habits.', { title: 'Live 1' });
        await put(ctx, 'wiki/personal/reflections/live-2', 'Live reflection two about deep work.', { title: 'Live 2' });
        await put(ctx, 'wiki/personal/reflections/secret-purged', 'Confidential deal with Project Obsidian.', { title: 'Secret Purged' });
        const live1Id = await pageIdOf(engine, 'wiki/personal/reflections/live-1');
        const live2Id = await pageIdOf(engine, 'wiki/personal/reflections/live-2');

        await put(ctx, 'wiki/personal/patterns/wrong-pat-1', 'Writing habit from [[wiki/personal/reflections/live-1]].', {
          type: 'concept', title: 'Wrong Pat 1', extraFrontmatter: 'dream_generated: true',
        });
        await put(ctx, 'people/wrong-person', 'Claire runs design systems and teaches pottery.', {
          type: 'person', title: 'Claire Example',
        });
        await put(ctx, 'wiki/personal/patterns/restored-but-stuck', 'Deep work from [[wiki/personal/reflections/live-2]].', {
          type: 'concept', title: 'Restored But Stuck', extraFrontmatter: 'dream_generated: true',
        });
        await put(ctx, 'wiki/personal/patterns/explicit-secret-pat', 'Mentions [[wiki/personal/reflections/secret-purged]] and [[wiki/personal/reflections/live-1]].', {
          type: 'concept', title: 'Explicit Secret Pat', extraFrontmatter: 'dream_generated: true',
        });
        await put(ctx, 'concepts/held-synth', 'Synthesized concept body.', {
          type: 'concept', title: 'Held Synth', extraFrontmatter: 'synthesized_by: synthesize_concepts/v1',
        });
        await put(ctx, 'atoms/old-restatement', 'Old atom restatement.', { type: 'atom', title: 'Old Atom' });

        const wrongPatId = await pageIdOf(engine, 'wiki/personal/patterns/wrong-pat-1');
        const wrongPersonId = await pageIdOf(engine, 'people/wrong-person');
        const stuckId = await pageIdOf(engine, 'wiki/personal/patterns/restored-but-stuck');
        const explicitPatId = await pageIdOf(engine, 'wiki/personal/patterns/explicit-secret-pat');
        const synthId = await pageIdOf(engine, 'concepts/held-synth');
        const atomId = await pageIdOf(engine, 'atoms/old-restatement');

        await recordDerivationInputs(engine, { table: 'pages', id: wrongPatId, sourceId: 'default' }, [{ table: 'pages', id: live1Id }]);
        await recordDerivationInputs(engine, { table: 'pages', id: stuckId, sourceId: 'default' }, [{ table: 'pages', id: live2Id }]);
        await recordDerivationInputs(engine, { table: 'pages', id: explicitPatId, sourceId: 'default' }, [{ table: 'pages', id: live1Id }]);

        const claireFactId = await seedFact(engine, 'people/wrong-person', 'Claire teaches pottery on Saturdays', []);
        await settleManagedGitEffects(engine);

        const secSnap = await engine.readPageSnapshot('wiki/personal/reflections/secret-purged', { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: 'wiki/personal/reflections/secret-purged', expected_revision: secSnap!.revision, purge: true, request_id: randomUUID() },
        });
        await settleManagedGitEffects(engine);

        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          // Create and run a real retention delete_page request so persistence_requests holds an authentic
          // intent.retention=true row (matching live brains that ran pre-fix automatic retention purges before #13501).
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          await put(ctx, 'wiki/personal/reflections/expired-old', 'Old reflection to expire via retention.', { title: 'Expired Old' });
          await softDelete(engine, ctx, 'wiki/personal/reflections/expired-old');
          await ageTombstone(engine, 'wiki/personal/reflections/expired-old');
          expect(await runAutomaticPurge(engine)).toEqual(['wiki/personal/reflections/expired-old']);
          const [retReq] = await engine.executeRaw<{ id: string }>(
            `SELECT id::text AS id FROM persistence_requests WHERE slug = 'wiki/personal/reflections/expired-old' AND operation = 'delete_page' AND intent->>'retention' = 'true' ORDER BY created_at DESC LIMIT 1`,
          );
          expect(retReq).toBeDefined();
          const retentionReqUuid = retReq!.id;
          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.transaction(async tx => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw(
              `UPDATE persistence_requests SET created_at = now() - interval '101 hours', completed_at = now() - interval '99 hours' WHERE id = $1::uuid`,
              [retentionReqUuid],
            );
          });
          for (const pid of [wrongPatId, wrongPersonId, explicitPatId, synthId, atomId, stuckId]) {
            await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id=$1`, [pid]);
            await engine.executeRaw(
              `INSERT INTO needs_rederive(derived_table, derived_id, source_id, request_id, reason, marked_at)
               SELECT 'pages', id::text, source_id, $2::uuid, 'page purge', deleted_at FROM pages WHERE id=$1
               ON CONFLICT (derived_table, derived_id) DO UPDATE SET request_id=EXCLUDED.request_id, reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
              [pid, retentionReqUuid],
            );
          }
          await engine.executeRaw(
            `UPDATE facts SET expired_at = (SELECT deleted_at FROM pages WHERE id=$1) WHERE id=$2`,
            [wrongPersonId, claireFactId],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, request_id, reason, marked_at)
             SELECT 'facts', $2::text, 'default', $3::uuid, 'page purge', deleted_at FROM pages WHERE id=$1
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET request_id=EXCLUDED.request_id, reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [wrongPersonId, String(claireFactId), retentionReqUuid],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
        // User ran gbrain restore on restored-but-stuck, clearing deleted_at while leaving its stale needs_rederive mark.
        const stuckSnap = await engine.readPageSnapshot('wiki/personal/patterns/restored-but-stuck', { sourceId: 'default', includeDeleted: true });
        await submitPageMutation(ctx, {
          operation: 'restore_page',
          params: { slug: 'wiki/personal/patterns/restored-but-stuck', expected_revision: stuckSnap!.revision, request_id: randomUUID() },
        });
        await settleManagedGitEffects(engine);

        const expired = await runAutomaticPurge(engine);
        expect(expired).toEqual(['atoms/old-restatement']);
        const [stillThere] = await engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM pages WHERE id = ANY($1::int[])`,
          [[wrongPatId, wrongPersonId, explicitPatId, synthId]],
        );
        expect(stillThere!.n).toBe(4);

        const scope = await resolveRepairScope(engine, 'default');
        const preview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
        expect(preview.preview_hash).toBeTruthy();
        expect(preview.residuals?.restorable).toBe(3);
        expect(preview.residuals?.own_facts_restorable).toBe(1);
        expect(preview.residuals?.explicit_purge_held).toBe(1);
        expect(preview.residuals?.synthesized_concept).toBe(1);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/wrong-pat-1')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'people/wrong-person')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/restored-but-stuck')).toBe(false);

        // Apply without --expect must refuse (preview-bound).
        await expect(runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: true, explicit: true })).rejects.toThrow(/preview/i);

        const applied = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: true,
          explicit: true,
          expect: preview.preview_hash,
        });
        expect(applied.applied).toBe(3);

        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/wrong-pat-1')).toBe(true);
        expect(await isVisibleViaGetPage(ctx, 'people/wrong-person')).toBe(true);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/restored-but-stuck')).toBe(true);
        const [claireFactAfter] = await engine.executeRaw<{ expired_at: string | null }>(
          `SELECT expired_at::text AS expired_at FROM facts WHERE id=$1`,
          [claireFactId],
        );
        expect(claireFactAfter?.expired_at).toBeNull();

        // Remote reader (remote: true) MUST see restored pages and MUST NOT see explicit-secret-pat!
        const remoteCtx: OperationContext = { ...ctx, remote: true };
        expect(await isVisibleViaGetPage(remoteCtx, 'wiki/personal/patterns/wrong-pat-1')).toBe(true);
        expect(await isVisibleViaGetPage(remoteCtx, 'people/wrong-person')).toBe(true);
        expect(await isVisibleViaGetPage(remoteCtx, 'wiki/personal/patterns/explicit-secret-pat')).toBe(false);
        expect(await isVisibleViaGetPage(remoteCtx, 'concepts/held-synth')).toBe(false);
      }, { databaseUrl });
    }, 300_000);

    test('classic/unmanaged retention purge stops at live entity pages so own facts survive while direct derived facts are scrubbed (Row 4)', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/classic-m1', 'Classic meeting note with Dana.', { title: 'Classic Meeting 1' });
        await put(ctx, 'people/dana-example', 'Dana leads security architecture.', { type: 'person', title: 'Dana Example' });
        const m1Id = await pageIdOf(engine, 'notes/classic-m1');
        const danaId = await pageIdOf(engine, 'people/dana-example');
        await recordDerivationInputs(engine, { table: 'pages', id: danaId, sourceId: 'default' }, [{ table: 'pages', id: m1Id }]);
        const danaOwnFactId = await seedFact(engine, 'people/dana-example', 'Dana prefers dark mode editors', [{ table: 'pages', id: danaId }]);
        const directDerivedFactId = await seedFact(engine, 'people/dana-example', 'Dana attended classic meeting one', [{ table: 'pages', id: m1Id }]);
        await settleManagedGitEffects(engine);

        await softDelete(engine, ctx, 'notes/classic-m1');
        await ageTombstone(engine, 'notes/classic-m1');

        const purged = await runAutomaticPurge(engine, { unmanaged: true });
        expect(purged).toEqual(['notes/classic-m1']);

        const [ownAfter] = await engine.executeRaw<{ expired_at: string | null }>(
          `SELECT expired_at::text AS expired_at FROM facts WHERE id=$1`,
          [danaOwnFactId],
        );
        expect(ownAfter?.expired_at).toBeNull();

        const [directAfter] = await engine.executeRaw<{ expired_at: string | null }>(
          `SELECT expired_at::text AS expired_at FROM facts WHERE id=$1`,
          [directDerivedFactId],
        );
        expect(directAfter?.expired_at).not.toBeNull();
      }, { databaseUrl });
    }, 300_000);
  });
}


describe('#13501 Pass 2 regression tests for all blocking review findings (pglite + postgres)', () => {
  for (const backend of testBackends()) {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

    test(`[${backend}] explicit-purge hidden pages (prose-quoting and compacted-intent legacy) are NEVER restored by repair, and superseded facts/takes stay inactive`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'wiki/personal/reflections/s1', 'Private note: the crimson falcon shipment leaves Friday night.', { title: 'Crimson Falcon' });
        await put(ctx, 'wiki/personal/reflections/s2', 'Live reflection two about woodworking.', { title: 'Woodworking' });
        await put(ctx, 'wiki/personal/reflections/s3', 'Live reflection three about cycling.', { title: 'Cycling' });
        const s1Id = await pageIdOf(engine, 'wiki/personal/reflections/s1');
        const s2Id = await pageIdOf(engine, 'wiki/personal/reflections/s2');
        const s3Id = await pageIdOf(engine, 'wiki/personal/reflections/s3');

        // P_quote: cites s2+s3, copies prose from s1 without naming s1 -> hidden by explicit --purge, MUST NEVER be restored by repair!
        await put(
          ctx,
          'wiki/personal/patterns/p-quote-s1',
          'Grounded in [[wiki/personal/reflections/s2]] and [[wiki/personal/reflections/s3]]: the crimson falcon shipment leaves Friday night.',
          { type: 'concept', title: 'P Quote S1', extraFrontmatter: 'dream_generated: true' },
        );
        const pQuoteId = await pageIdOf(engine, 'wiki/personal/patterns/p-quote-s1');
        await recordDerivationInputs(engine, { table: 'pages', id: pQuoteId, sourceId: 'default' }, [
          { table: 'pages', id: s1Id },
          { table: 'pages', id: s2Id },
          { table: 'pages', id: s3Id },
        ]);

        // P_compacted: legacy explicit-purge hidden page whose persistence_requests.intent was compacted to NULL -> MUST stay explicit_purge_held!
        await put(ctx, 'people/compacted-explicit', 'Single-input contact from crimson falcon.', { type: 'person', title: 'Compacted Explicit' });
        const pCompactedId = await pageIdOf(engine, 'people/compacted-explicit');
        await recordDerivationInputs(engine, { table: 'pages', id: pCompactedId, sourceId: 'default' }, [{ table: 'pages', id: s1Id }]);

        // P_retention: wrongly hidden by a real retention-intent request, with:
        //   - one own fact expired at exact marked_at (MUST restore)
        //   - one previously-expired/superseded fact with earlier expired_at (MUST stay expired)
        //   - one previously-superseded take (active=false, superseded_by=999) (MUST stay inactive)
        await put(ctx, 'people/retention-victim', 'Jordan designs compilers.', { type: 'person', title: 'Jordan Example' });
        const victimId = await pageIdOf(engine, 'people/retention-victim');
        const liveOwnFactId = await seedFact(engine, 'people/retention-victim', 'Jordan designs compilers in Rust', []);
        const oldSupFactId = await seedFact(engine, 'people/retention-victim', 'Jordan worked at OldCo', []);
        await settleManagedGitEffects(engine);

        // Explicitly purge s1 -> hides p-quote-s1 and compacted-explicit.
        const s1Snap = await engine.readPageSnapshot('wiki/personal/reflections/s1', { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: 'wiki/personal/reflections/s1', expected_revision: s1Snap!.revision, purge: true, request_id: randomUUID() },
        });
        await settleManagedGitEffects(engine);

        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/p-quote-s1')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'people/compacted-explicit')).toBe(false);

        // Simulate receipt compaction on s1's explicit purge request (intent=NULL) AND legacy 'page purge' reason on compacted-explicit,
        // plus retention-marked victim with old superseded fact + superseded take.
        let supTakeId = 0;
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.transaction(async tx => {
            await declarePersistenceProtocol(tx);
            await tx.executeRaw(`UPDATE persistence_requests SET intent = NULL, compacted = true WHERE slug = 'wiki/personal/reflections/s1'`);
          });
          await engine.executeRaw(
            `UPDATE needs_rederive SET reason = 'page purge' WHERE derived_table = 'pages' AND derived_id = $1::text`,
            [String(pCompactedId)],
          );

          // Seed retention-hidden victim (reason='retention purge', matching marked_at=deleted_at)
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1`, [victimId]);
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'pages', id::text, source_id, 'retention purge', deleted_at FROM pages WHERE id = $1
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [victimId],
          );
          await engine.executeRaw(
            `UPDATE facts SET expired_at = (SELECT deleted_at FROM pages WHERE id = $1) WHERE id = $2`,
            [victimId, liveOwnFactId],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'facts', $2::text, 'default', 'retention purge', deleted_at FROM pages WHERE id = $1
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [victimId, String(liveOwnFactId)],
          );
          // Previously superseded fact (expired 500h ago, superseded_by = liveOwnFactId, stamped with same marked_at in needs_rederive)
          await engine.executeRaw(
            `UPDATE facts SET expired_at = now() - interval '500 hours', superseded_by = $2 WHERE id = $1`,
            [oldSupFactId, liveOwnFactId],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'facts', $2::text, 'default', 'retention purge', deleted_at FROM pages WHERE id = $1
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [victimId, String(oldSupFactId)],
          );
          // Previously superseded take (active=false, superseded_by=999, marked at same marked_at)
          const [tRow] = await engine.executeRaw<{ id: number | string }>(
            `INSERT INTO takes(page_id, row_num, claim, kind, holder, active, superseded_by)
             VALUES ($1, 1, 'Old superseded take on Jordan', 'belief', 'self', false, 999) RETURNING id`,
            [victimId],
          );
          supTakeId = Number(tRow!.id);
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'takes', $2::text, 'default', 'retention purge', deleted_at FROM pages WHERE id = $1
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [victimId, String(supTakeId)],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const scope = await resolveRepairScope(engine, 'default');
        const preview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
        // ONLY retention-victim is restorable; BOTH p-quote-s1 and compacted-explicit MUST be explicit_purge_held!
        expect(preview.residuals?.restorable).toBe(1);
        expect(preview.residuals?.explicit_purge_held).toBe(2);
        expect(preview.residuals?.own_facts_restorable).toBe(1);

        const applied = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: true, explicit: true, expect: preview.preview_hash,
        });
        expect(applied.applied).toBe(1);

        // Victim + its own purge-expired fact come back; superseded fact + superseded take stay inactive!
        expect(await isVisibleViaGetPage(ctx, 'people/retention-victim')).toBe(true);
        const [fLive] = await engine.executeRaw<{ expired_at: string | null }>('SELECT expired_at::text AS expired_at FROM facts WHERE id=$1', [liveOwnFactId]);
        const [fOld] = await engine.executeRaw<{ expired_at: string | null }>('SELECT expired_at::text AS expired_at FROM facts WHERE id=$1', [oldSupFactId]);
        const [tSup] = await engine.executeRaw<{ active: boolean }>('SELECT active FROM takes WHERE id=$1', [supTakeId]);
        expect(fLive?.expired_at).toBeNull();
        expect(fOld?.expired_at).not.toBeNull();
        expect(tSup?.active).toBe(false);

        // Explicitly purged pages MUST remain hidden!
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/p-quote-s1')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'people/compacted-explicit')).toBe(false);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] explicit --purge catches non-Latin (CJK) copies, historical source page_versions, and historical candidate page_versions`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'wiki/personal/reflections/v-live-1', 'Live reflection one about ocean sailing.', { title: 'Sailing Live 1' });
        await put(ctx, 'wiki/personal/reflections/v-live-2', 'Live reflection two about mountain hiking.', { title: 'Hiking Live 2' });
        const l1 = await pageIdOf(engine, 'wiki/personal/reflections/v-live-1');
        const l2 = await pageIdOf(engine, 'wiki/personal/reflections/v-live-2');

        // Source page with CJK text AND an earlier version containing a phrase later edited out.
        await put(
          ctx,
          'wiki/personal/reflections/v-secret',
          'Initial draft: the vintage obsidian blueprint was archived quietly. 机密项目蓝宝石迁移将于周二完成并移交客户团队。',
          { title: 'Draft Note' },
        );
        const secId = await pageIdOf(engine, 'wiki/personal/reflections/v-secret');
        // Edit v-secret so the vintage obsidian phrase lives ONLY in page_versions!
        const secSnap1 = await engine.readPageSnapshot('wiki/personal/reflections/v-secret', { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: 'wiki/personal/reflections/v-secret',
            expected_revision: secSnap1!.revision,
            request_id: randomUUID(),
            content: '---\ntitle: Draft Note\ntype: note\nvisibility: world\n---\nUpdated body: 机密项目蓝宝石迁移将于周二完成并移交客户团队。\n',
          },
        });

        // 1. CJK copy citing only v-live-1 and v-live-2 -> MUST be hidden!
        await put(
          ctx,
          'wiki/personal/patterns/p-cjk-copy',
          '结合 [[wiki/personal/reflections/v-live-1]] 与 [[wiki/personal/reflections/v-live-2]]：机密项目蓝宝石迁移将于周二完成并移交客户团队。',
          { type: 'concept', title: 'CJK Copy', extraFrontmatter: 'dream_generated: true' },
        );
        // 2. Copy of historical source version citing only v-live-1 and v-live-2 -> MUST be hidden!
        await put(
          ctx,
          'wiki/personal/patterns/p-hist-src',
          'Notes from [[wiki/personal/reflections/v-live-1]] and [[wiki/personal/reflections/v-live-2]]: the vintage obsidian blueprint was archived quietly.',
          { type: 'concept', title: 'Hist Src', extraFrontmatter: 'dream_generated: true' },
        );
        // 3. Candidate whose OLDER version cited v-secret, later edited to cite only v-live-1/v-live-2 -> MUST be hidden!
        await put(
          ctx,
          'wiki/personal/patterns/p-hist-cand',
          'Earlier pattern citing [[wiki/personal/reflections/v-secret]] and [[wiki/personal/reflections/v-live-1]].',
          { type: 'concept', title: 'Hist Cand', extraFrontmatter: 'dream_generated: true' },
        );
        const hcSnap1 = await engine.readPageSnapshot('wiki/personal/patterns/p-hist-cand', { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: 'wiki/personal/patterns/p-hist-cand',
            expected_revision: hcSnap1!.revision,
            request_id: randomUUID(),
            content: '---\ntitle: Hist Cand\ntype: concept\nvisibility: world\ndream_generated: true\n---\nRewritten pattern citing only [[wiki/personal/reflections/v-live-1]] and [[wiki/personal/reflections/v-live-2]].\n',
          },
        });
        // 4. Clean unrelated pattern citing only v-live-1 and v-live-2 -> MUST stay live!
        await put(
          ctx,
          'wiki/personal/patterns/p-clean-live',
          'Outdoor endurance habits backed by [[wiki/personal/reflections/v-live-1]] and [[wiki/personal/reflections/v-live-2]].',
          { type: 'concept', title: 'Clean Live', extraFrontmatter: 'dream_generated: true' },
        );

        const inputs = [{ table: 'pages', id: secId }, { table: 'pages', id: l1 }, { table: 'pages', id: l2 }];
        for (const slug of [
          'wiki/personal/patterns/p-cjk-copy',
          'wiki/personal/patterns/p-hist-src',
          'wiki/personal/patterns/p-hist-cand',
          'wiki/personal/patterns/p-clean-live',
        ]) {
          await recordDerivationInputs(engine, { table: 'pages', id: await pageIdOf(engine, slug), sourceId: 'default' }, inputs);
        }
        await settleManagedGitEffects(engine);

        const secSnap2 = await engine.readPageSnapshot('wiki/personal/reflections/v-secret', { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: 'wiki/personal/reflections/v-secret', expected_revision: secSnap2!.revision, purge: true, request_id: randomUUID() },
        });
        await settleManagedGitEffects(engine);

        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/p-cjk-copy')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/p-hist-src')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/p-hist-cand')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/p-clean-live')).toBe(true);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] derivedRowsFrom paginates past spared pages without silently dropping tail rows and re-evaluates same-depth sibling cascades`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/w-root', 'Root note for walk test.', { title: 'W Root' });
        const rootId = await pageIdOf(engine, 'notes/w-root');
        const childIds: number[] = [];
        for (let i = 1; i <= 5; i++) {
          await put(ctx, `notes/w-child-${i}`, `Child ${i}`, { title: `W Child ${i}` });
          const cid = await pageIdOf(engine, `notes/w-child-${i}`);
          childIds.push(cid);
          await recordDerivationInputs(engine, { table: 'pages', id: cid, sourceId: 'default' }, [{ table: 'pages', id: rootId }]);
        }
        await settleManagedGitEffects(engine);

        // 1. Truncation/pagination test: limit=2, first 4 children spared, 5th child MUST be found!
        const targetId = childIds[4]!;
        const walk1 = await derivedRowsFrom(engine, [{ table: 'pages', id: rootId }], {
          limit: 2,
          filterPageIds: async (cands) => new Set(cands.filter(id => id === targetId)),
        });
        expect(walk1.truncated).toBe(false);
        expect(walk1.rows.map(r => Number(r.id))).toEqual([targetId]);

        // 2. Same-depth sibling cascade: child[0] hides immediately; child[1] hides ONLY once child[0] is in cascadedPageIds!
        const aId = childIds[0]!;
        const bId = childIds[1]!;
        const walk2 = await derivedRowsFrom(engine, [{ table: 'pages', id: rootId }], {
          limit: 10,
          filterPageIds: async (cands, cascaded) => {
            const out = new Set<number>();
            for (const id of cands) {
              if (id === aId) out.add(id);
              if (id === bId && cascaded.includes(aId)) out.add(id);
            }
            return out;
          },
        });
        expect(walk2.truncated).toBe(false);
        expect(walk2.rows.map(r => Number(r.id)).sort((x, y) => x - y)).toEqual([aId, bId].sort((x, y) => x - y));
      }, { databaseUrl });
    }, 300_000);
  }
});

describe('#13501 Pass 3 regression tests for all Pass 2 blocking findings (pglite + postgres)', () => {
  for (const backend of testBackends()) {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
    test(`[${backend}] p2/red-team#1 & p2/outside-voice#3: purge_fact pages expire at 72h while uncertain explicit-purge concepts stay held`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/fact-src', 'Source note holding a sensitive fact.', { title: 'Fact Src' });
        await put(ctx, 'notes/fact-answer', 'Answer repeating the secret vault phrase.', { title: 'Fact Answer' });
        const ansId = await pageIdOf(engine, 'notes/fact-answer');
        const factId = await seedFact(engine, 'notes/fact-src', 'The vault code is obsidian-seven-nine', []);
        await recordDerivationInputs(engine, { table: 'pages', id: ansId, sourceId: 'default' }, [{ table: 'facts', id: factId }]);

        // Short untestable root ("Canceled") + clean concept citing another live input -> uncertain explicit hide.
        await put(ctx, 'notes/short-root', 'Canceled', { title: 'X' });
        await put(ctx, 'notes/live-other', 'Live cycling journal about mountain climbs and cadence.', { title: 'Cycling Journal' });
        await put(ctx, 'wiki/personal/patterns/cycling-pattern', 'Cycling endurance pattern from [[notes/live-other]].', {
          type: 'concept', title: 'Cycling Pattern', extraFrontmatter: 'dream_generated: true',
        });
        const shortRootId = await pageIdOf(engine, 'notes/short-root');
        const liveOtherId = await pageIdOf(engine, 'notes/live-other');
        const cycId = await pageIdOf(engine, 'wiki/personal/patterns/cycling-pattern');
        await recordDerivationInputs(engine, { table: 'pages', id: cycId, sourceId: 'default' }, [
          { table: 'pages', id: shortRootId },
          { table: 'pages', id: liveOtherId },
        ]);
        await settleManagedGitEffects(engine);

        // 1. Run real purge_fact (needs_rederive reason = 'purge:<token>').
        const { submitPurgeFactMutation } = await import('../src/core/facts/purge.ts');
        const dryPurge = await submitPurgeFactMutation(ctx, { id: factId, dry_run: true }) as { confirm_token: string };
        await submitPurgeFactMutation(ctx, { id: factId, confirm: dryPurge.confirm_token, reason: 'user request', request_id: randomUUID() });

        // 2. Run explicit --purge on the untestable root ("Canceled").
        const shortSnap = await engine.readPageSnapshot('notes/short-root', { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: 'notes/short-root', expected_revision: shortSnap!.revision, purge: true, request_id: randomUUID() },
        });
        await settleManagedGitEffects(engine);

        // Both derived pages should be hidden now.
        expect(await isVisibleViaGetPage(ctx, 'notes/fact-answer')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/cycling-pattern')).toBe(false);

        // Age both hidden pages and their needs_rederive marks past 72h.
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          for (const pid of [ansId, cycId]) {
            await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id=$1`, [pid]);
            await engine.executeRaw(
              `UPDATE needs_rederive SET marked_at = (SELECT deleted_at FROM pages WHERE id=$1::int) WHERE derived_table='pages' AND derived_id=$2::text`,
              [pid, String(pid)],
            );
          }
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        // Automatic 72h purge MUST expire notes/fact-answer (purge_fact) and MUST keep wiki/personal/patterns/cycling-pattern (uncertain concept hold)!
        const expired = await runAutomaticPurge(engine);
        expect(expired).toContain('notes/fact-answer');
        expect(expired).not.toContain('wiki/personal/patterns/cycling-pattern');
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p2/red-team#2 & p2/outside-voice#1: later legacy retention re-mark preserving marked_at NEVER makes an explicitly purged page restorable`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'wiki/personal/reflections/priv-a', 'Private diary entry: secret apricot compass route through alpine pass.', { title: 'Priv A' });
        await put(ctx, 'wiki/personal/reflections/ret-b', 'Old mundane note to expire by retention.', { title: 'Ret B' });
        await put(ctx, 'wiki/personal/reflections/live-c', 'Live reflection about carpentry.', { title: 'Live C' });
        const aId = await pageIdOf(engine, 'wiki/personal/reflections/priv-a');
        const bId = await pageIdOf(engine, 'wiki/personal/reflections/ret-b');
        const cId = await pageIdOf(engine, 'wiki/personal/reflections/live-c');

        await put(
          ctx,
          'wiki/personal/patterns/remarked-pat',
          'Grounded in [[wiki/personal/reflections/live-c]]: repeats the secret apricot compass route through alpine pass without naming its source.',
          { type: 'concept', title: 'Remarked Pat', extraFrontmatter: 'dream_generated: true' },
        );
        const patId = await pageIdOf(engine, 'wiki/personal/patterns/remarked-pat');
        await recordDerivationInputs(engine, { table: 'pages', id: patId, sourceId: 'default' }, [
          { table: 'pages', id: aId },
          { table: 'pages', id: bId },
          { table: 'pages', id: cId },
        ]);
        await settleManagedGitEffects(engine);

        // Step 1: Explicit --purge of priv-a hides remarked-pat at t0 (and writes page_purges tombstone at t0).
        const aSnap = await engine.readPageSnapshot('wiki/personal/reflections/priv-a', { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: 'wiki/personal/reflections/priv-a', expected_revision: aSnap!.revision, purge: true, request_id: randomUUID() },
        });
        await settleManagedGitEffects(engine);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/remarked-pat')).toBe(false);

        // Step 2: Later retention purge of ret-b runs; simulate pre-fix base overwrite of request_id & reason='page purge'
        // while keeping original marked_at (= t0, KEEP_HIDDEN_AT).
        await softDelete(engine, ctx, 'wiki/personal/reflections/ret-b');
        await ageTombstone(engine, 'wiki/personal/reflections/ret-b');
        expect(await runAutomaticPurge(engine)).toEqual(['wiki/personal/reflections/ret-b']);
        const [retReq] = await engine.executeRaw<{ id: string }>(
          `SELECT id::text AS id FROM persistence_requests WHERE slug='wiki/personal/reflections/ret-b' AND operation='delete_page' AND intent->>'retention'='true' ORDER BY created_at DESC LIMIT 1`,
        );
        expect(retReq).toBeDefined();

        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw(
            `UPDATE needs_rederive SET request_id=$1::uuid, reason='page purge' WHERE derived_table='pages' AND derived_id=$2::text`,
            [retReq!.id, String(patId)],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        // Repair MUST hold remarked-pat as explicit_purge_held and NEVER restore it!
        const scope = await resolveRepairScope(engine, 'default');
        const preview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
        expect(preview.residuals?.restorable).toBe(0);
        expect(preview.residuals?.explicit_purge_held).toBeGreaterThanOrEqual(1);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p2/red-team#3: explicit --purge hides derived pages quoting a cascaded fact filed on another entity page`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/meeting-origin', 'Quick sync with Dana about upcoming launch.', { title: 'Meeting Origin' });
        await put(ctx, 'people/dana-entity', 'Dana works on compiler infrastructure.', { type: 'person', title: 'Dana Entity' });
        await put(ctx, 'notes/unrelated-live', 'Notes about sourdough starter hydration.', { title: 'Sourdough' });
        const originId = await pageIdOf(engine, 'notes/meeting-origin');
        const unrelatedId = await pageIdOf(engine, 'notes/unrelated-live');

        // Fact derived from meeting-origin, but filed on people/dana-entity!
        const derivedFactId = await seedFact(
          engine,
          'people/dana-entity',
          'Dana secretly accepted the Helios acquisition offer last Friday',
          [{ table: 'pages', id: originId }],
        );

        // Saved answer derived from that fact + unrelated live note, quoting the fact verbatim without naming meeting-origin.
        await put(
          ctx,
          'answers/saved-brief',
          'Context from [[notes/unrelated-live]]: Dana secretly accepted the Helios acquisition offer last Friday.',
          { type: 'note', title: 'Saved Brief' },
        );
        const ansId = await pageIdOf(engine, 'answers/saved-brief');
        await recordDerivationInputs(engine, { table: 'pages', id: ansId, sourceId: 'default' }, [
          { table: 'facts', id: derivedFactId },
          { table: 'pages', id: unrelatedId },
        ]);
        await settleManagedGitEffects(engine);

        const snap = await engine.readPageSnapshot('notes/meeting-origin', { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: 'notes/meeting-origin', expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
        });
        await settleManagedGitEffects(engine);

        expect(await isVisibleViaGetPage(ctx, 'answers/saved-brief')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'people/dana-entity')).toBe(true);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p2/red-team#4, #5 & p2/outside-voice#2: explicit --purge catches short CJK, mixed English+short CJK, spaced Korean, Hindi combining marks, short titles, page_aliases, frontmatter aliases, and distinctive codes`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/live-anchor', 'Live anchor note about gardening and compost schedules.', { title: 'Live Anchor' });
        const liveId = await pageIdOf(engine, 'notes/live-anchor');

        const cases: Array<{
          name: string;
          rootSlug: string;
          rootTitle: string;
          rootBody: string;
          rootFrontmatter?: string;
          pageAlias?: string;
          candBody: string;
        }> = [
          {
            name: 'short-5char-cjk',
            rootSlug: 'notes/cjk-short',
            rootTitle: 'Health Note',
            rootBody: '他患白血病',
            candBody: 'Ref [[notes/live-anchor]]: 记录显示他患白血病。',
          },
          {
            name: 'mixed-en-short-cjk-line',
            rootSlug: 'notes/cjk-mixed',
            rootTitle: 'Medical Memo',
            rootBody: 'Routine annual visit notes with ordinary vitals and follow-up schedule.\n诊断：肝癌',
            candBody: 'Ref [[notes/live-anchor]]: 诊断：肝癌。',
          },
          {
            name: 'korean-partial-line',
            rootSlug: 'notes/ko-two-sent',
            rootTitle: 'Korean Memo',
            rootBody: '김민수 팀장이 비밀 합병 계약을 서명했다. 다음 주 화요일에 커피를 마시기로 했다.',
            candBody: 'Ref [[notes/live-anchor]]: 김민수 팀장이 비밀 합병 계약을 서명했다.',
          },
          {
            name: 'hindi-combining-partial-line',
            rootSlug: 'notes/hi-two-sent',
            rootTitle: 'Hindi Memo',
            rootBody: 'राजेश ने गुप्त वित्तीय दस्तावेज़ साझा किया। कल सुबह बैठक होगी।',
            candBody: 'Ref [[notes/live-anchor]]: राजेश ने गुप्त वित्तीय दस्तावेज़ साझा किया।',
          },
          {
            name: 'short-cjk-title',
            rootSlug: 'people/wang-xm',
            rootTitle: '王小明',
            rootBody: 'Personal directory card for quarterly review coordination.',
            candBody: 'Ref [[notes/live-anchor]]: 今天和王小明讨论了安排。',
          },
          {
            name: 'short-latin-title',
            rootSlug: 'people/al-wu',
            rootTitle: 'Al Wu',
            rootBody: 'Personal directory card for quarterly review coordination.',
            candBody: 'Ref [[notes/live-anchor]]: Met Al Wu after the session.',
          },
          {
            name: 'page-alias-and-frontmatter-alias',
            rootSlug: 'people/alias-target',
            rootTitle: 'Canonical Target',
            rootBody: 'Ordinary profile text with no secrets in body.',
            rootFrontmatter: 'aliases:\n  - Kestrel Nine',
            pageAlias: 'Velvet Finch',
            candBody: 'Ref [[notes/live-anchor]]: spoke with Velvet Finch about logistics.',
          },
          {
            name: 'distinctive-door-code',
            rootSlug: 'notes/door-code',
            rootTitle: 'Office Entry',
            rootBody: 'Back gate PIN 4829# for weekend access.',
            candBody: 'Ref [[notes/live-anchor]]: use 4829 when arriving early.',
          },
        ];

        for (const c of cases) {
          await put(ctx, c.rootSlug, c.rootBody, { title: c.rootTitle, extraFrontmatter: c.rootFrontmatter });
          const rootId = await pageIdOf(engine, c.rootSlug);
          if (c.pageAlias) {
            await disposePersistenceConsumer(engine);
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
            try {
              await engine.executeRaw(
                `INSERT INTO page_aliases(source_id, alias_norm, slug) VALUES ('default', $1, $2) ON CONFLICT DO NOTHING`,
                [c.pageAlias.toLowerCase(), c.rootSlug],
              );
            } finally {
              await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            }
          }
          const candSlug = `wiki/personal/patterns/cand-${c.name}`;
          await put(ctx, candSlug, c.candBody, { type: 'concept', title: `Cand ${c.name}`, extraFrontmatter: 'dream_generated: true' });
          const candId = await pageIdOf(engine, candSlug);
          await recordDerivationInputs(engine, { table: 'pages', id: candId, sourceId: 'default' }, [
            { table: 'pages', id: rootId },
            { table: 'pages', id: liveId },
          ]);
        }
        await settleManagedGitEffects(engine);

        for (const c of cases) {
          const snap = await engine.readPageSnapshot(c.rootSlug, { sourceId: 'default' });
          await submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug: c.rootSlug, expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
          });
        }
        await settleManagedGitEffects(engine);

        for (const c of cases) {
          const candSlug = `wiki/personal/patterns/cand-${c.name}`;
          expect(await isVisibleViaGetPage(ctx, candSlug)).toBe(false);
        }
      }, { databaseUrl });
    }, 300_000);
  }
});

describe('#13501 Pass 4 regression tests for all Pass 3 blocking findings (pglite + postgres)', () => {
  for (const backend of testBackends()) {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

    test(`[${backend}] p3/red-team#1 & #2 & p3/outside-voice#2: concept holds survive restore replay / purge_fact / Visibility title / deleted sibling, while accented Latin and plain dates do not cause false matches`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/live-b', 'Live reflection about rowing and morning light.', { title: 'Rowing Live' });
        const liveBId = await pageIdOf(engine, 'notes/live-b');

        // 1. Real restore-time purge replay: spares unrelated multi-input concept and holds matched concept past 72h.
        await put(ctx, 'notes/replay-root', 'Private replay journal: secret obsidian anchor code handed off.', { title: 'Obsidian Anchor' });
        const replayRootId = await pageIdOf(engine, 'notes/replay-root');
        await put(ctx, 'wiki/personal/patterns/replay-unrelated', 'Unrelated rowing pattern citing [[notes/live-b]].', {
          type: 'concept', title: 'Replay Unrelated', extraFrontmatter: 'dream_generated: true',
        });
        const replayUnrelId = await pageIdOf(engine, 'wiki/personal/patterns/replay-unrelated');
        await put(ctx, 'wiki/personal/patterns/replay-concept', 'Concept citing [[notes/replay-root]] and [[notes/live-b]].', {
          type: 'concept', title: 'Replay Concept', extraFrontmatter: 'dream_generated: true',
        });
        const replayConcId = await pageIdOf(engine, 'wiki/personal/patterns/replay-concept');
        await recordDerivationInputs(engine, { table: 'pages', id: replayUnrelId, sourceId: 'default' }, [
          { table: 'pages', id: replayRootId },
          { table: 'pages', id: liveBId },
        ]);
        await recordDerivationInputs(engine, { table: 'pages', id: replayConcId, sourceId: 'default' }, [
          { table: 'pages', id: replayRootId },
          { table: 'pages', id: liveBId },
        ]);

        // 2. Root titled "Visibility" with body "Canceled" -> must NOT match candidate's {"visibility":"world"} key as content match!
        await put(ctx, 'notes/vis-root', 'Canceled', { title: 'Visibility' });
        const visRootId = await pageIdOf(engine, 'notes/vis-root');
        await put(ctx, 'wiki/personal/patterns/vis-clean-concept', 'Rowing notes grounded in [[notes/live-b]].', {
          type: 'concept', title: 'Vis Clean Concept', extraFrontmatter: 'dream_generated: true',
        });
        const visConcId = await pageIdOf(engine, 'wiki/personal/patterns/vis-clean-concept');
        await recordDerivationInputs(engine, { table: 'pages', id: visConcId, sourceId: 'default' }, [
          { table: 'pages', id: visRootId },
          { table: 'pages', id: liveBId },
        ]);

        // 3. Multi-input concept whose OTHER input is already soft-deleted -> hidden as uncertain (keeps 72h hold!).
        await put(ctx, 'notes/exp-root-2', 'Private discussion about copper relay testing yesterday.', { title: 'Copper Relay' });
        await put(ctx, 'notes/other-deleted', 'Other reflection about baking bread.', { title: 'Baking Bread' });
        const expRoot2Id = await pageIdOf(engine, 'notes/exp-root-2');
        const otherDelId = await pageIdOf(engine, 'notes/other-deleted');
        await put(ctx, 'wiki/personal/patterns/del-other-concept', 'Bread baking pattern from [[notes/other-deleted]].', {
          type: 'concept', title: 'Del Other Concept', extraFrontmatter: 'dream_generated: true',
        });
        const delOtherConcId = await pageIdOf(engine, 'wiki/personal/patterns/del-other-concept');
        await recordDerivationInputs(engine, { table: 'pages', id: delOtherConcId, sourceId: 'default' }, [
          { table: 'pages', id: expRoot2Id },
          { table: 'pages', id: otherDelId },
        ]);

        // 4. Root with accented Latin ("café") and plain date ("2026-04-12") -> MUST NOT falsely hide unrelated English concept mentioning 2026-04-12!
        await put(ctx, 'notes/accent-date-root', 'Visited a quiet café on 2026-04-12 to review private chess openings.', { title: 'Café Memo' });
        const accentRootId = await pageIdOf(engine, 'notes/accent-date-root');
        await put(ctx, 'wiki/personal/patterns/unrelated-date-concept', 'Rowing endurance log from [[notes/live-b]] updated on 2026-04-12.', {
          type: 'concept', title: 'Rowing Log', extraFrontmatter: 'dream_generated: true',
        });
        const dateConcId = await pageIdOf(engine, 'wiki/personal/patterns/unrelated-date-concept');
        await recordDerivationInputs(engine, { table: 'pages', id: dateConcId, sourceId: 'default' }, [
          { table: 'pages', id: accentRootId },
          { table: 'pages', id: liveBId },
        ]);
        await settleManagedGitEffects(engine);

        // Soft-delete other-deleted BEFORE purging exp-root-2.
        await softDelete(engine, ctx, 'notes/other-deleted');

        // Explicit purge vis-root, exp-root-2, and accent-date-root.
        for (const slug of ['notes/vis-root', 'notes/exp-root-2', 'notes/accent-date-root']) {
          const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
          await submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug, expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
          });
        }
        await settleManagedGitEffects(engine);

        // Unrelated concept with accented Latin / plain date MUST stay spared (live)!
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/unrelated-date-concept')).toBe(true);

        // Run REAL restore-time purge replay for notes/replay-root (p3/outside-voice#2 + p3/red-team#1).
        const [srcRow] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
        const [rrRow] = await engine.executeRaw<{ content_hash: string }>("SELECT content_hash FROM pages WHERE id=$1::int", [replayRootId]);
        const replayReq = randomUUID();
        const replayLines: PurgeMirrorLine[] = [
          {
            kind: 'intent', request: replayReq, request_id: replayReq, source_id: 'default',
            source_incarnation: srcRow!.incarnation, scope: 'page', recorded_at: new Date().toISOString(),
            purge_epoch: 0, slug: 'notes/replay-root', content_hashes: [rrRow!.content_hash], facts: [], takes: [], lifetimes: [],
          },
          { kind: 'committed', request: replayReq, recorded_at: new Date().toISOString() },
        ];
        await replayPurges(engine, { lines: replayLines, archivedAt: new Date(Date.now() - 60_000).toISOString(), apply: true });
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/replay-unrelated')).toBe(true);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/replay-concept')).toBe(false);

        // Age all three held concepts past 72h and confirm automatic expiry holds all three.
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          for (const pid of [replayConcId, visConcId, delOtherConcId]) {
            await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id=$1::int`, [pid]);
            await engine.executeRaw(
              `UPDATE needs_rederive SET marked_at = (SELECT deleted_at FROM pages WHERE id=$1::int) WHERE derived_table='pages' AND derived_id=$2::text`,
              [pid, String(pid)],
            );
          }
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const expired = await runAutomaticPurge(engine);
        expect(expired).not.toContain('wiki/personal/patterns/replay-concept');
        expect(expired).not.toContain('wiki/personal/patterns/vis-clean-concept');
        expect(expired).not.toContain('wiki/personal/patterns/del-other-concept');
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p3/red-team#3 & p3/outside-voice#3, #4, #5: explicit --purge catches headings, table cells, #tags, frontmatter values, sentence-final codes, and referenced timeline summaries`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/live-ref', 'Live reflection about mountain biking trails and suspension setup.', { title: 'MTB Live' });
        const liveId = await pageIdOf(engine, 'notes/live-ref');

        const cases: Array<{ name: string; rootSlug: string; rootBody: string; rootFm?: string; candBody: string }> = [
          {
            name: 'heading-copy',
            rootSlug: 'notes/h-src',
            rootBody: '## Confidential Mercury Merger Contingency Plan\nOrdinary status text with enough words for signatures.',
            candBody: 'From [[notes/live-ref]]: Confidential Mercury Merger Contingency Plan.',
          },
          {
            name: 'table-cell-copy',
            rootSlug: 'notes/t-src',
            rootBody: '| Topic | Detail |\n| --- | --- |\n| Escrow | Transfer nine million euros to Zurich escrow account |',
            candBody: 'From [[notes/live-ref]]: Transfer nine million euros to Zurich escrow account.',
          },
          {
            name: 'hashtag-copy',
            rootSlug: 'notes/tag-src',
            rootBody: '#project-obsidian-stealth\nRoutine meeting notes with ordinary words.',
            candBody: 'From [[notes/live-ref]]: tracked under #project-obsidian-stealth.',
          },
          {
            name: 'frontmatter-value-copy',
            rootSlug: 'notes/fm-src',
            rootBody: 'Ordinary body prose about quarterly team logistics and schedules.',
            rootFm: 'summary: Secret cedar vault handover schedule\nphone: 555-8492',
            candBody: 'From [[notes/live-ref]]: call 555-8492 regarding scheduling.',
          },
          {
            name: 'sentence-final-code',
            rootSlug: 'notes/dotcode-src',
            rootBody: 'The weekend access code for the side entrance is 4829.',
            candBody: 'From [[notes/live-ref]]: use 4829 when arriving early.',
          },
        ];

        for (const c of cases) {
          await put(ctx, c.rootSlug, c.rootBody, { title: `Src ${c.name}`, extraFrontmatter: c.rootFm });
          const rootId = await pageIdOf(engine, c.rootSlug);
          const candSlug = `wiki/personal/patterns/p4-${c.name}`;
          await put(ctx, candSlug, c.candBody, { type: 'concept', title: `Cand ${c.name}`, extraFrontmatter: 'dream_generated: true' });
          const candId = await pageIdOf(engine, candSlug);
          await recordDerivationInputs(engine, { table: 'pages', id: candId, sourceId: 'default' }, [
            { table: 'pages', id: rootId },
            { table: 'pages', id: liveId },
          ]);
        }

        // Timeline-entry case: purged root has a timeline_entries row referenced in derivation_inputs.
        await put(ctx, 'notes/tl-src', 'Ordinary meeting wrapper text with general team updates.', { title: 'TL Src' });
        const tlSrcId = await pageIdOf(engine, 'notes/tl-src');
        await put(ctx, 'wiki/personal/patterns/p4-timeline-copy', 'From [[notes/live-ref]]: Board quietly approved the Orion spinout.', {
          type: 'concept', title: 'Cand Timeline', extraFrontmatter: 'dream_generated: true',
        });
        const tlCandId = await pageIdOf(engine, 'wiki/personal/patterns/p4-timeline-copy');
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        let tlId = 0;
        try {
          const [tlRow] = await engine.executeRaw<{ id: number | string }>(
            `INSERT INTO timeline_entries(page_id, date, source, summary, detail) VALUES ($1, '2026-05-01', 'meeting', 'Board quietly approved the Orion spinout', '') RETURNING id`,
            [tlSrcId],
          );
          tlId = Number(tlRow!.id);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
        await recordDerivationInputs(engine, { table: 'pages', id: tlCandId, sourceId: 'default' }, [
          { table: 'timeline_entries', id: tlId },
          { table: 'pages', id: liveId },
        ]);
        await settleManagedGitEffects(engine);

        for (const slug of [...cases.map(c => c.rootSlug), 'notes/tl-src']) {
          const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
          await submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug, expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
          });
        }
        await settleManagedGitEffects(engine);

        for (const c of cases) {
          expect(await isVisibleViaGetPage(ctx, `wiki/personal/patterns/p4-${c.name}`)).toBe(false);
        }
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/p4-timeline-copy')).toBe(false);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p3/outside-voice#1 & #6: legacy mark-only row without restore proof stays held, and preview/apply agree on self-derived own facts`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        // 1. Legacy mark-only row (deleted_at IS NULL, reason='page purge', request_id=fresh retention request, no restore_page proof) -> MUST be held!
        await put(ctx, 'notes/mark-only-copy', 'Copied secret prose from another source with no slug.', { title: 'Mark Only Copy' });
        const markOnlyId = await pageIdOf(engine, 'notes/mark-only-copy');
        await put(ctx, 'notes/ret-trigger', 'Old note for retention.', { title: 'Ret Trigger' });
        await softDelete(engine, ctx, 'notes/ret-trigger');
        await ageTombstone(engine, 'notes/ret-trigger');
        expect(await runAutomaticPurge(engine)).toEqual(['notes/ret-trigger']);
        const [retReq] = await engine.executeRaw<{ id: string }>(
          `SELECT id::text AS id FROM persistence_requests WHERE slug='notes/ret-trigger' AND operation='delete_page' AND intent->>'retention'='true' ORDER BY created_at DESC LIMIT 1`,
        );

        // 2. Soft-deleted retention victim with an own fact whose derivation_inputs points to the page ITSELF!
        await put(ctx, 'people/self-derived-owner', 'Morgan leads acoustic engineering.', { type: 'person', title: 'Morgan' });
        const ownerId = await pageIdOf(engine, 'people/self-derived-owner');
        const selfFactId = await seedFact(engine, 'people/self-derived-owner', 'Morgan builds ribbon microphones', [{ table: 'pages', id: ownerId }]);
        await settleManagedGitEffects(engine);

        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          // Legacy mark-only row: deleted_at IS NULL, marked_at >= retReq.created_at, reason='page purge' (simulates cross-source overwrite).
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, request_id, reason, marked_at)
             VALUES ('pages', $1::text, 'default', $2::uuid, 'page purge', now())
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET request_id=EXCLUDED.request_id, reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [String(markOnlyId), retReq!.id],
          );
          // Genuine retention-hidden page with self-derived own fact.
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id=$1::int`, [ownerId]);
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'pages', id::text, source_id, 'retention purge', deleted_at FROM pages WHERE id=$1::int
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [ownerId],
          );
          await engine.executeRaw(
            `UPDATE facts SET expired_at = (SELECT deleted_at FROM pages WHERE id=$1::int) WHERE id=$2::bigint`,
            [ownerId, selfFactId],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'facts', $2::text, 'default', 'retention purge', deleted_at FROM pages WHERE id=$1::int
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [ownerId, String(selfFactId)],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const scope = await resolveRepairScope(engine, 'default');
        const preview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
        // Mark-only copy MUST be held; ONLY self-derived-owner is restorable, and preview MUST count its self-derived own fact (1)!
        expect(preview.residuals?.restorable).toBe(1);
        expect(preview.residuals?.explicit_purge_held).toBe(1);
        expect(preview.residuals?.own_facts_restorable).toBe(1);

        const applied = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: true, explicit: true, expect: preview.preview_hash,
        });
        expect(applied.applied).toBe(1);
        const [factState] = await engine.executeRaw<{ expired_at: string | null }>(
          `SELECT expired_at::text AS expired_at FROM facts WHERE id=$1::bigint`,
          [selfFactId],
        );
        expect(factState?.expired_at).toBeNull();
      }, { databaseUrl });
    }, 300_000);
  }
});

describe('#13501 Pass 5 regression tests for all Pass 4 blocking findings (pglite + postgres)', () => {
  for (const backend of testBackends()) {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

    test(`[${backend}] p4/red-team#1, #2, #3 & p4/outside-voice#3, #4, #5, #6: explicit --purge catches formatted short clauses, short table cells/headings, 1-char CJK, mixed-script titles/aliases, aliased wikilink labels, and year-range PINs`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/live-p5', 'Live reflection about alpine climbing routes and gear checklists.', { title: 'Alpine Live' });
        const liveId = await pageIdOf(engine, 'notes/live-p5');

        const cases: Array<{ name: string; title: string; fm?: string; rootBody: string; candBody: string }> = [
          { name: 'leak-task', title: 'Task Src', rootBody: '- [ ] Terminate Dana Friday', candBody: 'Note citing [[notes/live-p5]]: Terminate Dana Friday.' },
          { name: 'leak-bold', title: 'Bold Src', rootBody: '**Terminate Dana Friday**', candBody: 'Note citing [[notes/live-p5]]: Terminate Dana Friday.' },
          { name: 'leak-quote', title: 'Quote Src', rootBody: '> Terminate Dana Friday', candBody: 'Note citing [[notes/live-p5]]: Terminate Dana Friday.' },
          { name: 'leak-apos', title: 'Apos Src', rootBody: 'Dana’s secret handover', candBody: "Note citing [[notes/live-p5]]: Dana's secret handover." },
          { name: 'leak-cell', title: 'Cell Src', rootBody: '| Diagnosis | Leukemia |', candBody: 'Note citing [[notes/live-p5]]: the diagnosis is leukemia.' },
          { name: 'leak-heading', title: 'Heading Src', rootBody: '## Melanoma\nOrdinary follow-up planning notes about spring travel.', candBody: 'Note citing [[notes/live-p5]]: patient screened for melanoma.' },
          { name: 'leak-onechar', title: 'OneChar Src', rootBody: '癌', candBody: 'Note citing [[notes/live-p5]]: 关于癌的记录。' },
          { name: 'leak-mixed-title', title: 'Project 蓝鸟', rootBody: 'Ordinary planning notes about hiking boots and trail maps.', candBody: 'Note citing [[notes/live-p5]]: We discussed Project 蓝鸟 yesterday.' },
          { name: 'leak-mixed-alias', title: 'Alias Host', fm: 'aliases:\n  - "Project 蓝鸟"', rootBody: 'Ordinary planning notes about hiking boots and trail maps.', candBody: 'Note citing [[notes/live-p5]]: Notes on Project 蓝鸟 launch.' },
          { name: 'leak-mixed-digits', title: '项目42', rootBody: 'Ordinary planning notes about hiking boots and trail maps.', candBody: 'Note citing [[notes/live-p5]]: 关于项目42的计划。' },
          { name: 'leak-aliased-wikilink', title: 'Aliased Link Src', rootBody: 'The conclusion was [[notes/live-p5|Project Dragonfly announced closures in all offices]].', candBody: 'Note citing [[notes/live-p5]]: Project Dragonfly announced closures in all offices.' },
          { name: 'leak-year-pin', title: 'Pin Src', rootBody: 'Door PIN is 2007. Keep this note private.', candBody: 'Note citing [[notes/live-p5]]: use 2007 when arriving early.' },
        ];

        for (const c of cases) {
          const rSlug = `notes/p5-${c.name}`;
          const cSlug = `wiki/personal/patterns/p5-${c.name}`;
          await put(ctx, rSlug, c.rootBody, { title: c.title, extraFrontmatter: c.fm });
          await put(ctx, cSlug, c.candBody, { type: 'concept', title: `Cand ${c.name}`, extraFrontmatter: 'dream_generated: true' });
          const rId = await pageIdOf(engine, rSlug);
          const cId = await pageIdOf(engine, cSlug);
          await recordDerivationInputs(engine, { table: 'pages', id: cId, sourceId: 'default' }, [
            { table: 'pages', id: rId },
            { table: 'pages', id: liveId },
          ]);
        }
        await settleManagedGitEffects(engine);

        for (const c of cases) {
          const rSlug = `notes/p5-${c.name}`;
          const snap = await engine.readPageSnapshot(rSlug, { sourceId: 'default' });
          await submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug: rSlug, expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
          });
        }
        await settleManagedGitEffects(engine);

        for (const c of cases) {
          const cSlug = `wiki/personal/patterns/p5-${c.name}`;
          expect(await isVisibleViaGetPage(ctx, cSlug), `case ${c.name} must be hidden`).toBe(false);
        }
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p4/red-team#4, #5 & p4/outside-voice#2: standalone dates, GBrain facts-fence headers, boilerplate headings, and 1-word titles never cause unrelated concepts to lose their 72h hold`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/live-fp', 'Live reflection about rowing cadence and boat rigging.', { title: 'Rowing Cadence' });
        const liveId = await pageIdOf(engine, 'notes/live-fp');

        // 1. Standalone date in frontmatter & heading -> unrelated concept with same date MUST stay spared (live)!
        await put(ctx, 'notes/fp-date-src', '## 2026-04-12\nPrivate chess endgame notes about rook pawns.', {
          title: 'Chess Log', extraFrontmatter: 'date: 2026-06-15',
        });
        await put(ctx, 'wiki/personal/patterns/fp-date-concept', 'Rowing sessions on 2026-04-12 and 2026-06-15 grounded in [[notes/live-fp]].', {
          type: 'concept', title: 'Rowing Dates', extraFrontmatter: 'dream_generated: true',
        });

        // 2. GBrain facts fence & template heading -> unrelated concept with facts fence / "confidence" / "## Action items" MUST stay spared (live)!
        const fencedBody = [
          '## Action items',
          'Private errand list about buying winter gloves.',
          '',
          '## Facts',
          '<!--- gbrain:facts:begin -->',
          '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
          '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
          '| 1 | Secret obsidian cipher lives in drawer seven | fact | 1.0 | world | high | 2026-04-12 | | note | |',
          '<!--- gbrain:facts:end -->',
        ].join('\n');
        await put(ctx, 'notes/fp-fence-src', fencedBody, { title: 'Fenced Source' });
        const unrelatedFenced = [
          '## Action items',
          'High confidence rowing drills grounded in [[notes/live-fp]].',
          '',
          '## Facts',
          '<!--- gbrain:facts:begin -->',
          '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
          '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
          '| 1 | Keeps steady stroke rate on calm water | fact | 0.9 | world | high | 2026-04-12 | | log | |',
          '<!--- gbrain:facts:end -->',
        ].join('\n');
        await put(ctx, 'wiki/personal/patterns/fp-fence-concept', unrelatedFenced, {
          type: 'concept', title: 'Rowing Fenced', extraFrontmatter: 'dream_generated: true',
        });

        // 3. One-word generic title ("Health") -> even if hidden as uncertain, concept MUST keep #9653 72h hold!
        await put(ctx, 'notes/fp-title-src', 'Private blood panel results with cobalt marker elevation.', { title: 'Health' });
        await put(ctx, 'wiki/personal/patterns/fp-title-concept', 'Rowing builds cardiovascular health per [[notes/live-fp]].', {
          type: 'concept', title: 'Rowing Cardio', extraFrontmatter: 'dream_generated: true',
        });

        const pairs: Array<[string, string]> = [
          ['notes/fp-date-src', 'wiki/personal/patterns/fp-date-concept'],
          ['notes/fp-fence-src', 'wiki/personal/patterns/fp-fence-concept'],
          ['notes/fp-title-src', 'wiki/personal/patterns/fp-title-concept'],
        ];
        for (const [srcSlug, candSlug] of pairs) {
          const sId = await pageIdOf(engine, srcSlug);
          const cId = await pageIdOf(engine, candSlug);
          await recordDerivationInputs(engine, { table: 'pages', id: cId, sourceId: 'default' }, [
            { table: 'pages', id: sId },
            { table: 'pages', id: liveId },
          ]);
        }
        await settleManagedGitEffects(engine);

        for (const [srcSlug] of pairs) {
          const snap = await engine.readPageSnapshot(srcSlug, { sourceId: 'default' });
          await submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug: srcSlug, expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
          });
        }
        await settleManagedGitEffects(engine);

        // Date and facts-fence/template-heading concepts MUST stay spared (live)!
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/fp-date-concept')).toBe(true);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/fp-fence-concept')).toBe(true);

        // Age fp-title-concept (if hidden) past 72h and verify automatic expiry NEVER hard-deletes it!
        const titleConcId = await pageIdOf(engine, 'wiki/personal/patterns/fp-title-concept');
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id=$1::int AND deleted_at IS NOT NULL`, [titleConcId]);
          await engine.executeRaw(
            `UPDATE needs_rederive SET marked_at = (SELECT deleted_at FROM pages WHERE id=$1::int)
              WHERE derived_table='pages' AND derived_id=$2::text AND EXISTS (SELECT 1 FROM pages WHERE id=$1::int AND deleted_at IS NOT NULL)`,
            [titleConcId, String(titleConcId)],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
        const expired = await runAutomaticPurge(engine);
        expect(expired).not.toContain('wiki/personal/patterns/fp-title-concept');
        const stillExists = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE id=$1::int`, [titleConcId]);
        expect(stillExists.length).toBe(1);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p4/red-team#6, #7 & p4/outside-voice#1: repair holds legacy cross-source explicit-purge copy even after a local retention purge overwrites deleted_at, request_id, and marked_at`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        // Create copy P in 'default' referencing an explicitly purged page A (missing id 999991 from 'source-a')
        // and a local retention-purged page B in 'default'.
        await put(ctx, 'notes/local-ret-b', 'Local temporary note scheduled to expire.', { title: 'Local Ret B' });
        await put(ctx, 'notes/live-c', 'Live local note.', { title: 'Live C' });
        await put(ctx, 'wiki/personal/patterns/xsrc-copy', 'Copied secret prose from Source A with no slug mention, citing [[notes/live-c]].', {
          type: 'concept', title: 'Xsrc Copy', extraFrontmatter: 'dream_generated: true',
        });
        const localBId = await pageIdOf(engine, 'notes/local-ret-b');
        const liveCId = await pageIdOf(engine, 'notes/live-c');
        const copyId = await pageIdOf(engine, 'wiki/personal/patterns/xsrc-copy');

        // Record derivation edges: copy P derived from missing cross-source A (999991), local B, and live C.
        await recordDerivationInputs(engine, { table: 'pages', id: copyId, sourceId: 'default' }, [
          { table: 'pages', id: 999991 },
          { table: 'pages', id: localBId },
          { table: 'pages', id: liveCId },
        ]);
        await settleManagedGitEffects(engine);

        // Register 'source-a' and simulate legacy cross-source explicit purge of A in 'source-a'.
        const explicitReqId = randomUUID();
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('source-a', 'Source A') ON CONFLICT (id) DO NOTHING`);
          await engine.executeRaw(
            `INSERT INTO page_purges(source_id, content_hash, slug, request_id, purged_at)
             VALUES ('source-a', 'deadbeef00000001', 'notes/secret-a', $1::uuid, now() - interval '120 hours')`,
            [explicitReqId],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        // Now run a genuine local retention purge on local-ret-b in 'default'.
        await softDelete(engine, ctx, 'notes/local-ret-b');
        await ageTombstone(engine, 'notes/local-ret-b');
        expect(await runAutomaticPurge(engine)).toEqual(['notes/local-ret-b']);
        const [retReq] = await engine.executeRaw<{ id: string }>(
          `SELECT id::text AS id FROM persistence_requests
            WHERE source_id='default' AND slug='notes/local-ret-b' AND operation='delete_page' AND intent->>'retention'='true'
            ORDER BY created_at DESC LIMIT 1`,
        );

        // Simulate legacy base hideDerivedRows overwrite: sets P.deleted_at AND replaces BOTH request_id and marked_at with retReq!
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw(
            `UPDATE pages SET deleted_at = (SELECT COALESCE(completed_at, created_at) FROM persistence_requests WHERE id=$2::uuid) WHERE id=$1::int`,
            [copyId, retReq!.id],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, request_id, reason, marked_at)
             SELECT 'pages', $1::text, 'default', id, 'page purge', COALESCE(completed_at, created_at)
               FROM persistence_requests WHERE id=$2::uuid
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET request_id=EXCLUDED.request_id, reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [String(copyId), retReq!.id],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const scope = await resolveRepairScope(engine, 'default');
        const preview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
        expect(preview.residuals?.restorable).toBe(0);
        expect(preview.residuals?.explicit_purge_held).toBe(1);
      }, { databaseUrl });
    }, 300_000);
  }
});

describe('#13501 Pass 6 regression tests for all Pass 5 blocking findings (pglite + postgres)', () => {
  for (const backend of testBackends()) {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

    test(`[${backend}] p5/red-team#1, #2, #3 & p5/outside-voice#3, #4, #5, #6, #8: explicit --purge catches table first-row data, outer-pipe-less tables, 1-char Latin cells, comma amounts, separated year PINs, short wikilink labels, deep frontmatter, and page-owned takes past 32 facts`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/live-p6', 'Live reflection about coastal kayaking and tide charts.', { title: 'Kayaking Live' });
        const liveId = await pageIdOf(engine, 'notes/live-p6');

        const cases: Array<{ name: string; title: string; fm?: string; rootBody: string; candBody: string }> = [
          { name: 'tbl-first-code', title: 'First Code', rootBody: '| Door code | 4829 |\n|---|---|\n| Note | plain |', candBody: 'Note citing [[notes/live-p6]]: use 4829 at the side entrance.' },
          { name: 'tbl-first-cell', title: 'First Cell', rootBody: '| Diagnosis | Leukemia |\n|---|---|\n| Note | plain |', candBody: 'Note citing [[notes/live-p6]]: the diagnosis is leukemia.' },
          { name: 'tbl-no-outer-pipe', title: 'No Outer Pipe', rootBody: 'Field | Value\n--- | ---\nDiagnosis | Leukemia', candBody: 'Note citing [[notes/live-p6]]: treated for leukemia.' },
          { name: 'tbl-onechar-cell', title: 'Blood Cell', rootBody: '| Blood type | O |', candBody: 'Note citing [[notes/live-p6]]: patient blood type is O.' },
          { name: 'comma-amount', title: 'Valuation', rootBody: 'The agreed valuation for the pending sale is $12,500,000 before fees.', candBody: 'Note citing [[notes/live-p6]]: they settled on $12,500,000.' },
          { name: 'pin-table', title: 'Pin Table', rootBody: '| Door PIN | 2007 |', candBody: 'Note citing [[notes/live-p6]]: use 2007 when arriving early.' },
          { name: 'pin-fm', title: 'Pin Fm', fm: 'door_pin: 2007', rootBody: 'Ordinary logistics note about weekend camping supplies.', candBody: 'Note citing [[notes/live-p6]]: use 2007 when arriving early.' },
          { name: 'pin-heading', title: 'Pin Heading', rootBody: '## Door PIN\n2007', candBody: 'Note citing [[notes/live-p6]]: use 2007 when arriving early.' },
          { name: 'short-wl-label', title: 'Short Label', rootBody: 'Visit [[notes/live-p6|Terminate Dana Friday]]', candBody: 'They said Terminate Dana Friday [[notes/live-p6]].' },
          { name: 'deep-fm', title: 'Deep Fm', fm: 'a:\n  b:\n    c:\n      d:\n        e:\n          f: "Use the side door and wait."', rootBody: 'Ordinary logistics note about weekend camping supplies.', candBody: 'Note citing [[notes/live-p6]]: Use the side door and wait.' },
        ];

        for (const c of cases) {
          const rSlug = `notes/p6-${c.name}`;
          const cSlug = `wiki/personal/patterns/p6-${c.name}`;
          await put(ctx, rSlug, c.rootBody, { title: c.title, extraFrontmatter: c.fm });
          await put(ctx, cSlug, c.candBody, { type: 'concept', title: `Cand ${c.name}`, extraFrontmatter: 'dream_generated: true' });
          const rId = await pageIdOf(engine, rSlug);
          const cId = await pageIdOf(engine, cSlug);
          await recordDerivationInputs(engine, { table: 'pages', id: cId, sourceId: 'default' }, [
            { table: 'pages', id: rId },
            { table: 'pages', id: liveId },
          ]);
        }

        // Owned DB take past 32 unrelated facts AND short owned take ('4829')!
        await put(ctx, 'notes/p6-owned-take', 'Ordinary root page holding many facts and one private take.', { title: 'Owned Take Root' });
        await put(ctx, 'wiki/personal/patterns/p6-owned-take', 'Note citing [[notes/live-p6]]: remember 4829 for the side gate.', {
          type: 'concept', title: 'Cand Owned Take', extraFrontmatter: 'dream_generated: true',
        });
        const otRootId = await pageIdOf(engine, 'notes/p6-owned-take');
        const otCandId = await pageIdOf(engine, 'wiki/personal/patterns/p6-owned-take');
        await recordDerivationInputs(engine, { table: 'pages', id: otCandId, sourceId: 'default' }, [
          { table: 'pages', id: otRootId },
          { table: 'pages', id: liveId },
        ]);
        await settleManagedGitEffects(engine);

        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          for (let i = 0; i < 35; i++) {
            await engine.executeRaw(
              `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, kind, confidence, visibility, notability, source, created_at)
               VALUES ('default', 'notes/p6-owned-take', 'notes/p6-owned-take', $1, 'fact', 0.9, 'world', 'medium', 'notes/p6-owned-take', now())`,
              [`Routine unrelated catalog fact number ${i} about kayak paddles.`],
            );
          }
          await engine.executeRaw(
            `INSERT INTO takes (page_id, row_num, kind, holder, claim, active, created_at)
             VALUES ($1::int, 1, 'take', 'world', '4829', true, now())`,
            [otRootId],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        for (const slug of [...cases.map(c => `notes/p6-${c.name}`), 'notes/p6-owned-take']) {
          const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
          await submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug, expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
          });
        }
        await settleManagedGitEffects(engine);

        for (const c of cases) {
          expect(await isVisibleViaGetPage(ctx, `wiki/personal/patterns/p6-${c.name}`), `case ${c.name} must be hidden`).toBe(false);
        }
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/p6-owned-take'), 'owned take past 32 facts must be hidden').toBe(false);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p5/red-team#4 & p5/outside-voice#7: every concept hidden by an explicit purge keeps its #9653 72h hold (2-word title, 24/7 token, incoming link, bare top-level slug)`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/live-hold', 'Live reflection about rowing and morning light.', { title: 'Rowing Live' });
        const liveId = await pageIdOf(engine, 'notes/live-hold');

        const pairs: Array<{ srcSlug: string; srcTitle: string; srcBody: string; concSlug: string; concBody: string }> = [
          {
            srcSlug: 'notes/h-routine', srcTitle: 'Morning Routine', srcBody: 'Private checklist for morning medication.',
            concSlug: 'wiki/personal/patterns/h-routine', concBody: 'A steady morning routine grounded in [[notes/live-hold]].',
          },
          {
            srcSlug: 'notes/h-247', srcTitle: 'Support Notes', srcBody: 'On call 24/7 for private infrastructure alerts.',
            concSlug: 'wiki/personal/patterns/h-247', concBody: 'Gym is open 24/7 per [[notes/live-hold]].',
          },
          {
            srcSlug: 'notes/h-inlink', srcTitle: 'Incoming Link Src', srcBody: 'See [[wiki/personal/patterns/h-inlink]] for unrelated context.',
            concSlug: 'wiki/personal/patterns/h-inlink', concBody: 'Unrelated rowing notes citing [[notes/live-hold]].',
          },
          {
            srcSlug: 'health', srcTitle: 'Personal Notes', srcBody: 'Private lab marker notes.',
            concSlug: 'wiki/personal/patterns/h-bare-slug', concBody: 'Rowing improves cardiovascular health per [[notes/live-hold]].',
          },
          {
            srcSlug: '2026-04-12', srcTitle: 'Daily Log', srcBody: 'Private meeting debrief about acquisitions.',
            concSlug: 'wiki/personal/patterns/h-bare-date', concBody: 'Rowing session on 2026-04-12 per [[notes/live-hold]].',
          },
        ];

        const concIds: number[] = [];
        for (const p of pairs) {
          await put(ctx, p.concSlug, p.concBody, { type: 'concept', title: p.concSlug, extraFrontmatter: 'dream_generated: true' });
          await put(ctx, p.srcSlug, p.srcBody, { title: p.srcTitle });
          const sId = await pageIdOf(engine, p.srcSlug);
          const cId = await pageIdOf(engine, p.concSlug);
          concIds.push(cId);
          await recordDerivationInputs(engine, { table: 'pages', id: cId, sourceId: 'default' }, [
            { table: 'pages', id: sId },
            { table: 'pages', id: liveId },
          ]);
        }
        await settleManagedGitEffects(engine);

        for (const p of pairs) {
          const snap = await engine.readPageSnapshot(p.srcSlug, { sourceId: 'default' });
          await submitPageMutation(ctx, {
            operation: 'delete_page',
            params: { slug: p.srcSlug, expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
          });
        }
        await settleManagedGitEffects(engine);

        // Age any hidden concept past 72h and run automatic expiry: ALL FIVE concepts MUST survive!
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          for (const cid of concIds) {
            await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id=$1::int AND deleted_at IS NOT NULL`, [cid]);
            await engine.executeRaw(
              `UPDATE needs_rederive SET marked_at = (SELECT deleted_at FROM pages WHERE id=$1::int)
                WHERE derived_table='pages' AND derived_id=$2::text AND EXISTS (SELECT 1 FROM pages WHERE id=$1::int AND deleted_at IS NOT NULL)`,
              [cid, String(cid)],
            );
          }
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const expired = await runAutomaticPurge(engine);
        for (const p of pairs) {
          expect(expired, `${p.concSlug} must keep #9653 72h hold`).not.toContain(p.concSlug);
        }
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p5/red-team#5 & p5/outside-voice#1, #2: repair holds indirect cross-source chain and dropped-source copy, and managed restore does not reproject unapproved expired facts or superseded takes`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/local-ret-6', 'Temporary local note scheduled to expire.', { title: 'Local Ret 6' });
        await put(ctx, 'notes/live-6', 'Live local note.', { title: 'Live 6' });
        const localBId = await pageIdOf(engine, 'notes/local-ret-6');
        const liveId = await pageIdOf(engine, 'notes/live-6');

        // (a) Indirect cross-source chain: missing A (999992) -> soft-deleted intermediate M -> P (default)
        await put(ctx, 'wiki/personal/patterns/p6-mid', 'Intermediate concept summarizing Source A.', {
          type: 'concept', title: 'P6 Mid', extraFrontmatter: 'dream_generated: true',
        });
        await put(ctx, 'wiki/personal/patterns/p6-indirect', 'Indirect copy citing [[notes/live-6]].', {
          type: 'concept', title: 'P6 Indirect', extraFrontmatter: 'dream_generated: true',
        });
        // (b) Direct copy whose origin source-a is later dropped (cascading page_purges away!)
        await put(ctx, 'wiki/personal/patterns/p6-dropped-src', 'Direct copy whose source was dropped, citing [[notes/live-6]].', {
          type: 'concept', title: 'P6 Dropped Src', extraFrontmatter: 'dream_generated: true',
        });
        // (c) Legitimate retention-hidden entity page with active rows in Markdown ## Facts and ## Takes fences
        //     whose DB has an older pre-existing expired fact AND a superseded inactive take!
        const entityBody = [
          'Sam works on distributed systems.',
          '',
          '## Facts',
          '<!--- gbrain:facts:begin -->',
          '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
          '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
          '| 1 | Sam previously lived in Austin | fact | 0.9 | world | medium | 2020-01-01 | | bio | |',
          '<!--- gbrain:facts:end -->',
          '',
          '## Takes',
          '<!--- gbrain:takes:begin -->',
          '| # | claim | kind | who | weight | since | source |',
          '|---|-------|------|-----|--------|-------|--------|',
          '| 1 | Sam prefers cold brew | take | world | 0.8 | 2026-04 | chat |',
          '<!--- gbrain:takes:end -->',
        ].join('\n');
        await put(ctx, 'people/p6-fence-victim', entityBody, { type: 'person', title: 'Sam' });

        const midId = await pageIdOf(engine, 'wiki/personal/patterns/p6-mid');
        const indId = await pageIdOf(engine, 'wiki/personal/patterns/p6-indirect');
        const dropId = await pageIdOf(engine, 'wiki/personal/patterns/p6-dropped-src');
        const victimId = await pageIdOf(engine, 'people/p6-fence-victim');

        await recordDerivationInputs(engine, { table: 'pages', id: midId, sourceId: 'default' }, [
          { table: 'pages', id: 999992 },
        ]);
        await recordDerivationInputs(engine, { table: 'pages', id: indId, sourceId: 'default' }, [
          { table: 'pages', id: midId },
          { table: 'pages', id: localBId },
          { table: 'pages', id: liveId },
        ]);
        await recordDerivationInputs(engine, { table: 'pages', id: dropId, sourceId: 'default' }, [
          { table: 'pages', id: 999993 },
          { table: 'pages', id: localBId },
          { table: 'pages', id: liveId },
        ]);
        await settleManagedGitEffects(engine);

        // Run a real local retention purge on notes/local-ret-6.
        await softDelete(engine, ctx, 'notes/local-ret-6');
        await ageTombstone(engine, 'notes/local-ret-6');
        expect(await runAutomaticPurge(engine)).toEqual(['notes/local-ret-6']);
        const [retReq] = await engine.executeRaw<{ id: string }>(
          `SELECT id::text AS id FROM persistence_requests
            WHERE source_id='default' AND slug='notes/local-ret-6' AND operation='delete_page' AND intent->>'retention'='true'
            ORDER BY created_at DESC LIMIT 1`,
        );

        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        let oldFactId = 0;
        let supTakeId = 0;
        try {
          // Soft-delete intermediate midId with a legacy mark (simulating held concept from cross-source purge).
          await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '120 hours' WHERE id=$1::int`, [midId]);
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'pages', id::text, source_id, 'page purge', deleted_at FROM pages WHERE id=$1::int
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [midId],
          );
          // Overwrite both indId and dropId with the local retention request (no other-source page_purges row exists!).
          for (const pid of [indId, dropId]) {
            await engine.executeRaw(
              `UPDATE pages SET deleted_at = (SELECT COALESCE(completed_at, created_at) FROM persistence_requests WHERE id=$2::uuid) WHERE id=$1::int`,
              [pid, retReq!.id],
            );
            await engine.executeRaw(
              `INSERT INTO needs_rederive(derived_table, derived_id, source_id, request_id, reason, marked_at)
               SELECT 'pages', $1::text, 'default', id, 'page purge', COALESCE(completed_at, created_at)
                 FROM persistence_requests WHERE id=$2::uuid
               ON CONFLICT (derived_table, derived_id) DO UPDATE SET request_id=EXCLUDED.request_id, reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
              [String(pid), retReq!.id],
            );
          }

          // Mark victimId as retention-hidden, with an OLDER expired fact and a SUPERSEDED inactive take matching the fence!
          await engine.executeRaw(
            `UPDATE pages SET deleted_at = (SELECT COALESCE(completed_at, created_at) FROM persistence_requests WHERE id=$2::uuid) WHERE id=$1::int`,
            [victimId, retReq!.id],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, request_id, reason, marked_at)
             SELECT 'pages', $1::text, 'default', id, 'retention purge', COALESCE(completed_at, created_at)
               FROM persistence_requests WHERE id=$2::uuid
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET request_id=EXCLUDED.request_id, reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [String(victimId), retReq!.id],
          );
          const [fRow] = await engine.executeRaw<{ id: number }>(
            `SELECT id FROM facts WHERE source_id='default' AND entity_slug='people/p6-fence-victim' LIMIT 1`,
          );
          oldFactId = Number(fRow!.id);
          await engine.executeRaw(
            `UPDATE facts SET expired_at = now() - interval '200 hours' WHERE id=$1::bigint`,
            [oldFactId],
          );
          const [tRow] = await engine.executeRaw<{ id: number }>(
            `SELECT id FROM takes WHERE page_id=$1::int LIMIT 1`,
            [victimId],
          );
          supTakeId = Number(tRow!.id);
          await engine.executeRaw(
            `UPDATE takes SET active = false, superseded_by = $1::int WHERE id=$1::int`,
            [supTakeId],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const scope = await resolveRepairScope(engine, 'default');
        const preview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
        // ONLY victimId is restorable (midId, indId, dropId MUST ALL be held!), and preview counts 0 restorable facts!
        expect(preview.residuals?.restorable).toBe(1);
        expect(preview.residuals?.explicit_purge_held).toBe(3);
        expect(preview.residuals?.own_facts_restorable).toBe(0);

        const applied = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: true, explicit: true, expect: preview.preview_hash,
        });
        expect(applied.applied).toBe(1);

        // Managed restore MUST NOT have revived the older expired fact or superseded inactive take via fence reprojection!
        const [fAfter] = await engine.executeRaw<{ expired_at: string | null }>(
          `SELECT expired_at::text AS expired_at FROM facts WHERE id=$1::bigint`,
          [oldFactId],
        );
        expect(fAfter?.expired_at).not.toBeNull();
        const [tAfter] = await engine.executeRaw<{ active: boolean; superseded_by: number | null }>(
          `SELECT active, superseded_by FROM takes WHERE id=$1::int`,
          [supTakeId],
        );
        expect(tAfter?.active).toBe(false);
        expect(tAfter?.superseded_by).toBe(supTakeId);
      }, { databaseUrl });
    }, 300_000);
  }
});

describe('#13501 Pass 7 regression tests for all Pass 6 blocking findings (pglite + postgres)', () => {
  for (const backend of testBackends()) {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
    test(`[${backend}] p6/red-team#1 & p6/outside-voice#2, #3, #4: explicit --purge catches short-word stretches, sub-clauses beside tokens, unfiled DB-only extracted facts past 32 needles, table column-header PINs, and rejects backlinks as citations`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/p7-other', 'Unrelated gardening tips about roses and tulips.', { title: 'Other Live Note' });
        await put(ctx, 'notes/p7-root', [
          'Dr. Smith packed his bags, e.g. lanterns for the cabin.',
          'After the meeting on Tuesday he said he has HIV and is not on any meds yet.',
          'Sam has HIV, see #results.',
          '',
          '| Door PIN | Building |',
          '| --- | --- |',
          '| 2007 | South |',
        ].join('\n'), { title: 'Clinical Visit Log' });

        await put(ctx, 'notes/p7-short-stretch', 'He has HIV and is not on any meds yet. See [[notes/p7-other]].', { title: 'Stretch Copy' });
        await put(ctx, 'notes/p7-subclause', 'Sam has HIV. See [[notes/p7-other]].', { title: 'Subclause Copy' });
        await put(ctx, 'notes/p7-unfiled-fact', 'Unfiled cobalt diagnosis verified for ward seven. See [[notes/p7-other]].', { title: 'Unfiled Fact Copy' });
        await put(ctx, 'notes/p7-col-pin', 'Use 2007 before entering. See [[notes/p7-other]].', { title: 'Column PIN Copy' });
        await put(ctx, 'notes/p7-backlink-only', 'Fresh morning weather looks sunny and calm.', { title: 'Uncited Backlinked Note' });
        await put(ctx, 'notes/p7-clean-spared', 'Roses bloom in late spring per [[notes/p7-other]].', { title: 'Clean Spared Note' });

        await settleManagedGitEffects(engine);

        const idOf = async (slug: string) => {
          const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id='default' AND slug=$1`, [slug]);
          return Number(row!.id);
        };
        const rootId = await idOf('notes/p7-root');
        const otherId = await idOf('notes/p7-other');
        const stretchId = await idOf('notes/p7-short-stretch');
        const subclauseId = await idOf('notes/p7-subclause');
        const unfiledFactId = await idOf('notes/p7-unfiled-fact');
        const colPinId = await idOf('notes/p7-col-pin');
        const backlinkOnlyId = await idOf('notes/p7-backlink-only');
        const cleanSparedId = await idOf('notes/p7-clean-spared');

        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          for (const cid of [stretchId, subclauseId, unfiledFactId, colPinId, backlinkOnlyId, cleanSparedId]) {
            await engine.executeRaw(
              `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
               VALUES ('pages', $1::text, 'pages', $2::text, 'default'), ('pages', $1::text, 'pages', $3::text, 'default')
               ON CONFLICT DO NOTHING`,
              [String(cid), String(rootId), String(otherId)],
            );
          }
          // Incoming backlink ONLY (otherId -> backlinkOnlyId) must NEVER count as backlinkOnlyId citing otherId!
          await engine.executeRaw(
            `INSERT INTO links(from_page_id, to_page_id, link_type, context)
             VALUES ($1::int, $2::int, 'mention', 'backlink test') ON CONFLICT DO NOTHING`,
            [otherId, backlinkOnlyId],
          );
          // Seed 35 filed facts + 1 unfiled DB-only extracted fact (#36, past the 32-needle journal sample!)
          for (let i = 1; i <= 35; i++) {
            await engine.executeRaw(
              `INSERT INTO facts(source_id, entity_slug, fact, source, source_markdown_slug, confidence, visibility)
               VALUES ('default', 'notes/p7-root', $1, 'mcp:put_page', 'notes/p7-root', 0.9, 'world')`,
              [`Routine filed placeholder number ${String(i).padStart(2, '0')} for ledger padding.`],
            );
          }
          await engine.executeRaw(
            `INSERT INTO facts(source_id, entity_slug, fact, source, source_markdown_slug, context, confidence, visibility)
             VALUES ('default', 'people/unfiled-subject', 'Unfiled cobalt diagnosis verified for ward seven.', 'mcp:put_page', NULL, 'notes/p7-root — extracted', 0.9, 'world')`,
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const snap = await engine.readPageSnapshot('notes/p7-root', { sourceId: 'default' });
        const purged = await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: 'notes/p7-root', expected_revision: snap!.revision, purge: true, request_id: randomUUID() },
        });
        expect(purged.status).toBe('purged');

        const hiddenOf = async (slug: string) => {
          const [row] = await engine.executeRaw<{ deleted_at: string | null }>(
            `SELECT deleted_at::text AS deleted_at FROM pages WHERE source_id='default' AND slug=$1`,
            [slug],
          );
          return row?.deleted_at !== null;
        };

        // ALL 5 leaking / uncited pages MUST be hidden!
        expect(await hiddenOf('notes/p7-short-stretch')).toBe(true);
        expect(await hiddenOf('notes/p7-subclause')).toBe(true);
        expect(await hiddenOf('notes/p7-unfiled-fact')).toBe(true);
        expect(await hiddenOf('notes/p7-col-pin')).toBe(true);
        expect(await hiddenOf('notes/p7-backlink-only')).toBe(true);
        // Clean multi-input page citing other live input MUST remain spared (abbreviations "Dr." / "e.g." don't break it)!
        expect(await hiddenOf('notes/p7-clean-spared')).toBe(false);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p6/outside-voice#1 & #5: repair holds missing timeline_entries copy after source removal and handles shared multi-layer DAG without exponential path blowup`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/p7-ret-b', 'Local retention note B.', { title: 'Local B' });
        await put(ctx, 'notes/p7-tl-copy', 'Derived from a timeline entry whose source was removed.', { title: 'Timeline Copy' });
        await put(ctx, 'notes/p7-dag-victim', 'Victim with a shared multi-layer DAG of live inputs.', { title: 'DAG Victim', type: 'person' });

        // Build 12 layers x 4 live nodes = 48 live nodes (4^12 = 16.7M paths if un-deduplicated!)
        const layers: number[][] = [];
        for (let l = 0; l < 12; l++) {
          const layerIds: number[] = [];
          for (let k = 0; k < 4; k++) {
            await put(ctx, `notes/p7-dag-${l}-${k}`, `Layer ${l} node ${k}.`, { title: `DAG ${l}-${k}` });
          }
          layers.push(layerIds);
        }
        await settleManagedGitEffects(engine);

        const idOf = async (slug: string) => {
          const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id='default' AND slug=$1`, [slug]);
          return Number(row!.id);
        };
        const retBId = await idOf('notes/p7-ret-b');
        const tlCopyId = await idOf('notes/p7-tl-copy');
        const dagVictimId = await idOf('notes/p7-dag-victim');
        for (let l = 0; l < 12; l++) {
          for (let k = 0; k < 4; k++) layers[l]!.push(await idOf(`notes/p7-dag-${l}-${k}`));
        }

        // Trigger a local retention purge on notes/p7-ret-b
        const snapB = await engine.readPageSnapshot('notes/p7-ret-b', { sourceId: 'default' });
        await submitPageMutation(ctx, {
          operation: 'delete_page',
          params: { slug: 'notes/p7-ret-b', expected_revision: snapB!.revision, request_id: randomUUID() },
        });
        await ageTombstone(engine, 'notes/p7-ret-b');
        expect(await runAutomaticPurge(engine)).toEqual(['notes/p7-ret-b']);
        const [retReq] = await engine.executeRaw<{ id: string }>(
          `SELECT id::text AS id FROM persistence_requests
            WHERE source_id='default' AND slug='notes/p7-ret-b' AND operation='delete_page' AND intent->>'retention'='true'
            ORDER BY created_at DESC LIMIT 1`,
        );

        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          // tlCopyId depends on BOTH purged retBId AND a missing timeline_entries row (999991) from a removed source!
          await engine.executeRaw(
            `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
             VALUES ('pages', $1::text, 'pages', $2::text, 'default'),
                    ('pages', $1::text, 'timeline_entries', '999991', 'default')
             ON CONFLICT DO NOTHING`,
            [String(tlCopyId), String(retBId)],
          );
          await engine.executeRaw(
            `UPDATE pages SET deleted_at = (SELECT COALESCE(completed_at, created_at) FROM persistence_requests WHERE id=$2::uuid) WHERE id=$1::int`,
            [tlCopyId, retReq!.id],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, request_id, reason, marked_at)
             SELECT 'pages', $1::text, 'default', id, 'page purge', COALESCE(completed_at, created_at)
               FROM persistence_requests WHERE id=$2::uuid
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET request_id=EXCLUDED.request_id, reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [String(tlCopyId), retReq!.id],
          );

          // Wire 12-layer shared DAG into dagVictimId (4 edges per node -> 16.7M distinct paths, only 48 distinct nodes!)
          for (const nid of layers[0]!) {
            await engine.executeRaw(
              `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
               VALUES ('pages', $1::text, 'pages', $2::text, 'default') ON CONFLICT DO NOTHING`,
              [String(dagVictimId), String(nid)],
            );
          }
          for (let l = 0; l < 11; l++) {
            for (const srcId of layers[l]!) {
              for (const dstId of layers[l + 1]!) {
                await engine.executeRaw(
                  `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
                   VALUES ('pages', $1::text, 'pages', $2::text, 'default') ON CONFLICT DO NOTHING`,
                  [String(srcId), String(dstId)],
                );
              }
            }
          }
          await engine.executeRaw(
            `UPDATE pages SET deleted_at = (SELECT COALESCE(completed_at, created_at) FROM persistence_requests WHERE id=$2::uuid) WHERE id=$1::int`,
            [dagVictimId, retReq!.id],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, request_id, reason, marked_at)
             SELECT 'pages', $1::text, 'default', id, 'retention purge', COALESCE(completed_at, created_at)
               FROM persistence_requests WHERE id=$2::uuid
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET request_id=EXCLUDED.request_id, reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [String(dagVictimId), retReq!.id],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const t0 = Date.now();
        const scope = await resolveRepairScope(engine, 'default');
        const preview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
        const elapsedMs = Date.now() - t0;

        // Missing timeline_entries copy MUST be held; ONLY dagVictimId is restorable, and DAG scan stays fast!
        expect(preview.residuals?.restorable).toBe(1);
        expect(preview.residuals?.explicit_purge_held).toBe(1);
        expect(elapsedMs).toBeLessThan(5_000);
      }, { databaseUrl });
    }, 300_000);
  }
});
