import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { patternsPageDerivation } from '../src/core/cycle/dream-taint.ts';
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
          for (const pid of [wrongPatId, wrongPersonId, explicitPatId, synthId, atomId]) {
            await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id=$1`, [pid]);
            await engine.executeRaw(
              `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
               SELECT 'pages', id::text, source_id, 'page purge', deleted_at FROM pages WHERE id=$1
               ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
              [pid],
            );
          }
          await engine.executeRaw(
            `UPDATE facts SET expired_at = (SELECT deleted_at FROM pages WHERE id=$1) WHERE id=$2`,
            [wrongPersonId, claireFactId],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'facts', $2::text, 'default', 'page purge', deleted_at FROM pages WHERE id=$1
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [wrongPersonId, String(claireFactId)],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             VALUES ('pages', $1::text, 'default', 'page purge', now() - interval '100 hours')
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason=EXCLUDED.reason, marked_at=EXCLUDED.marked_at`,
            [String(stuckId)],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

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

describe('#13501 patternsPageDerivation narrows derivation_inputs to cited reflections while keeping conservative prompt trust', () => {
  test('records only cited reflections when present and falls back fail-closed to all submitted inputs when uncited', () => {
    const submitted = Array.from({ length: 20 }, (_, i) => ({
      slug: `wiki/personal/reflections/r${String(i + 1).padStart(2, '0')}`,
      taint: {
        table: 'pages' as const,
        id: i + 1,
        tier: (i === 19 ? 'external_untrusted' : 'agent_written') as 'external_untrusted' | 'agent_written',
      },
    }));

    const citedText = 'Recurring pattern backed by [[wiki/personal/reflections/r03]] and [[wiki/personal/reflections/r07|reflection 7]].';
    const narrowed = patternsPageDerivation(submitted, citedText);
    expect(narrowed.inputs.map(i => i.id)).toEqual([3, 7]);
    // Prompt-level trust remains conservatively lowered by submitted[19] (external_untrusted).
    expect(narrowed.trust.tier).toBe('external_untrusted');

    const uncited = patternsPageDerivation(submitted, 'A pattern page without any reflection links.');
    expect(uncited.inputs).toHaveLength(20);
    expect(uncited.trust.tier).toBe('external_untrusted');
  });
});
