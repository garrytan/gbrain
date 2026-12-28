import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { derivedRowsFrom, hideDerivedRows, recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { packCompactHeldDerivedPages, readRederiveHeldPages, unpackCompactHeldDerivedPages } from '../src/core/engine-sql/derived-purge-filter.ts';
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


    test('explicit --purge hides every derived page (zero text matcher), holds non-restatements out of 72h expiry, emits Condition 1 plain receipt with preview-first delete and single-slug restore commands', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'wiki/personal/reflections/r-secret', 'Confidential reflection mentioning project-nebula secret budget 42M.', {
          title: 'Secret Reflection',
        });
        await put(ctx, 'wiki/personal/reflections/r-live', 'Public reflection about daily running habits and marathon prep.', {
          title: 'Live Reflection',
        });
        await put(ctx, 'wiki/personal/patterns/pat-unrelated', 'Pattern summarizing running habits from [[wiki/personal/reflections/r-live]] with zero mention of the other note.', {
          type: 'concept', title: 'Running Pattern', extraFrontmatter: 'dream_generated: true',
        });
        await put(ctx, 'people/alice-derived', 'Hand-edited profile for Alice referencing [[wiki/personal/reflections/r-live]].', {
          type: 'person', title: 'Alice Derived',
        });
        await put(ctx, 'atoms/secret-atom', 'Restated atom from project-nebula secret budget 42M.', {
          type: 'atom', title: 'Secret Atom',
        });

        const secretId = await pageIdOf(engine, 'wiki/personal/reflections/r-secret');
        const liveId = await pageIdOf(engine, 'wiki/personal/reflections/r-live');
        const patId = await pageIdOf(engine, 'wiki/personal/patterns/pat-unrelated');
        const aliceId = await pageIdOf(engine, 'people/alice-derived');
        const atomId = await pageIdOf(engine, 'atoms/secret-atom');

        await recordDerivationInputs(engine, { table: 'pages', id: patId, sourceId: 'default' }, [
          { table: 'pages', id: secretId },
          { table: 'pages', id: liveId },
        ]);
        await recordDerivationInputs(engine, { table: 'pages', id: aliceId, sourceId: 'default' }, [
          { table: 'pages', id: secretId },
          { table: 'pages', id: liveId },
        ]);
        await recordDerivationInputs(engine, { table: 'pages', id: atomId, sourceId: 'default' }, [
          { table: 'pages', id: secretId },
        ]);
        await settleManagedGitEffects(engine);

        const snap = await engine.readPageSnapshot('wiki/personal/reflections/r-secret', { sourceId: 'default' });
        const result = await operationsByName.delete_page.handler(ctx, {
          slug: 'wiki/personal/reflections/r-secret',
          expected_revision: snap!.revision,
          purge: true,
          request_id: randomUUID(),
        }) as Record<string, unknown>;
        await settleManagedGitEffects(engine);

        // Hide-and-hold: EVERY derived page is hidden on explicit --purge (no text matcher spares pat-unrelated or alice-derived).
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/pat-unrelated')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'people/alice-derived')).toBe(false);
        expect(await isVisibleViaGetPage(ctx, 'atoms/secret-atom')).toBe(false);

        // Condition 1: plain receipt names every held non-restatement page, states nobody can read them,
        // states automatic 72h purges will not delete them, and gives exact preview-first delete + restore commands.
        const receipt = result.receipt as {
          hidden_derived_pages?: {
            summary: string;
            readable: boolean;
            auto_deleted_after_72h: boolean;
            count: number;
            pages: Array<{
              source_id: string;
              slug: string;
              type: string;
              soft_deleted: boolean;
              delete_preview_command: string;
              delete_command: string;
              restore_preview_command: string;
              restore_apply_command: string;
            }>;
          };
          residuals: Array<{ store: string; status: string; remaining?: number }>;
          stores: Array<{ store: string; status: string; remaining?: number }>;
          next: string[];
        };
        expect(receipt.hidden_derived_pages).toBeDefined();
        const notice = receipt.hidden_derived_pages!;
        expect(notice.readable).toBe(false);
        expect(notice.auto_deleted_after_72h).toBe(false);
        expect(notice.count).toBe(2);
        expect(notice.summary).toMatch(/may still hold purged text/i);
        expect(notice.summary).toMatch(/Nobody can read them/i);
        expect(notice.summary).toMatch(/72h/i);
        expect(notice.pages.map(p => p.slug)).toEqual(['people/alice-derived', 'wiki/personal/patterns/pat-unrelated']);
        for (const p of notice.pages) {
          expect(p.soft_deleted).toBe(true);
          expect(p.delete_preview_command).toBe(`gbrain delete ${p.slug} --purge --source-id ${p.source_id} --dry-run`);
          expect(p.delete_command).toBe(`gbrain delete ${p.slug} --purge --source-id ${p.source_id} --expected-revision <expected_revision>`);
          expect(p.restore_preview_command).toBe(`gbrain repair hidden-derived-pages --source ${p.source_id} --slug ${p.slug}`);
          expect(p.restore_apply_command).toBe(`gbrain repair hidden-derived-pages --source ${p.source_id} --slug ${p.slug} --apply --expect <preview_hash>`);
        }
        expect(receipt.residuals.some(r => r.store === 'hidden_derived_pages' && r.status === 'retained_inactive' && r.remaining === 2)).toBe(true);
        expect(receipt.stores.some(s => s.store === 'hidden_derived_pages' && s.status === 'retained_inactive' && s.remaining === 2)).toBe(true);
        expect(receipt.next.some(n => n.includes('gbrain delete people/alice-derived --purge --source-id default --dry-run'))).toBe(true);
        expect(receipt.next.some(n => n.includes('gbrain repair hidden-derived-pages --source default --slug wiki/personal/patterns/pat-unrelated'))).toBe(true);

        // Age all hidden derived pages past 72h: restatement atom expires automatically, while both non-restatements stay held!
        await ageTombstone(engine, 'wiki/personal/patterns/pat-unrelated', 100);
        await ageTombstone(engine, 'people/alice-derived', 100);
        await ageTombstone(engine, 'atoms/secret-atom', 100);
        const autoExpired = await runAutomaticPurge(engine);
        expect(autoExpired).toContain('atoms/secret-atom');
        expect(autoExpired).not.toContain('wiki/personal/patterns/pat-unrelated');
        expect(autoExpired).not.toContain('people/alice-derived');

        // Bulk repair without --slug MUST keep explicit-purge-hidden pages held.
        const scope = await resolveRepairScope(engine, 'default');
        const bulkPreview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
        expect(bulkPreview.residuals?.restorable).toBe(0);
        expect(bulkPreview.residuals?.explicit_purge_held).toBe(2);

        // Preview-first permanent delete of people/alice-derived: --dry-run changes nothing and names the revision, then --purge with that revision removes it for good.
        const dryDel = await operationsByName.delete_page.handler({ ...ctx, dryRun: true }, {
          slug: 'people/alice-derived',
          purge: true,
        }) as Record<string, unknown>;
        expect(dryDel).toMatchObject({ dry_run: true, action: 'purge_page', slug: 'people/alice-derived', source_id: 'default' });
        const [aliceBefore] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE id = $1`, [aliceId]);
        expect(aliceBefore!.n).toBe(1);
        await operationsByName.delete_page.handler(ctx, {
          slug: 'people/alice-derived',
          purge: true,
          expected_revision: dryDel.expected_revision as string,
          request_id: randomUUID(),
        });
        await settleManagedGitEffects(engine);
        const [aliceAfter] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE id = $1`, [aliceId]);
        expect(aliceAfter!.n).toBe(0);

        // Preview-first single-slug restore of wiki/personal/patterns/pat-unrelated:
        const singlePreview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: false,
          explicit: true,
          slugs: ['wiki/personal/patterns/pat-unrelated'],
        });
        expect(singlePreview.preview_hash).toBeTruthy();
        expect(singlePreview.residuals?.restorable).toBe(1);
        expect(singlePreview.warnings?.some(w => /explicit privacy purge/i.test(w))).toBe(true);
        // Preview must not have restored the page yet.
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/pat-unrelated')).toBe(false);
        // Applying the preview hash without matching --slug MUST refuse.
        await expect(runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: true,
          explicit: true,
          expect: singlePreview.preview_hash,
        })).rejects.toThrow(/preview/i);
        // Applying with the exact previewed --slug and --expect restores the page.
        const restored = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: true,
          explicit: true,
          slugs: ['wiki/personal/patterns/pat-unrelated'],
          expect: singlePreview.preview_hash,
        });
        expect(restored.applied).toBe(1);
        expect(await isVisibleViaGetPage(ctx, 'wiki/personal/patterns/pat-unrelated')).toBe(true);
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



describe('#13501 Condition 2: hidden derived pages are unreadable on every read surface (pglite + postgres)', () => {
  for (const backend of testBackends()) {
    const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

    async function setupHiddenSameAndCrossSource(engine: BrainEngine, ctx: OperationContext): Promise<{
      sameSlug: string;
      sameId: number;
      crossSlug: string;
      crossId: number;
      crossSource: string;
      secretToken: string;
    }> {
      const secretToken = 'zephyr-citadel-9941';
      const crossSource = 'secondary';
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      try {
        await engine.executeRaw(
          `INSERT INTO sources(id, name, local_path) VALUES ($1, 'Secondary', '/tmp/secondary-13501') ON CONFLICT (id) DO NOTHING`,
          [crossSource],
        );
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }

      await put(ctx, 'wiki/personal/reflections/priv-origin', `Origin note holding ${secretToken}.`, {
        title: 'Private Origin',
      });
      await put(ctx, 'wiki/personal/reflections/hidden-same', `Derived reflection echoing ${secretToken} and morning habits.`, {
        type: 'note', title: 'Hidden Same Source', extraFrontmatter: 'valid_from: 2026-01-01',
      });
      const sameSnap1 = await engine.readPageSnapshot('wiki/personal/reflections/hidden-same', { sourceId: 'default' });
      // Create a retained page_version so get_versions and as_of have real version history to guard.
      await submitPageMutation(ctx, {
        operation: 'put_page',
        params: {
          slug: 'wiki/personal/reflections/hidden-same',
          expected_revision: sameSnap1!.revision,
          request_id: randomUUID(),
          content: `---\ntitle: Hidden Same Source v2\ntype: note\nvisibility: world\nvalid_from: 2026-02-01\n---\nUpdated derived reflection echoing ${secretToken}.\n`,
        },
      });
      const originId = await pageIdOf(engine, 'wiki/personal/reflections/priv-origin');
      const sameId = await pageIdOf(engine, 'wiki/personal/reflections/hidden-same');

      // Also insert a cross-source derived page (deleted_at stays NULL when default purges, hidden via needs_rederive mark!).
      const crossSlug = 'wiki/personal/reflections/hidden-cross';
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      let crossId = 0;
      try {
        const [cRow] = await engine.executeRaw<{ id: number | string }>(
          `INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash)
           VALUES ($1, $2, 'note', 'Hidden Cross Source', $3, '', $4::text::jsonb, md5($3))
           RETURNING id`,
          [
            crossSource,
            crossSlug,
            `Cross-source derived note echoing ${secretToken} with enough text to pass extraction thresholds and keyword search.`,
            JSON.stringify({ visibility: 'world', valid_from: '2026-01-15', concepts: ['secret-concept'] }),
          ],
        );
        crossId = Number(cRow!.id);
        await engine.executeRaw(
          `INSERT INTO content_chunks(page_id, chunk_index, chunk_text) VALUES ($1, 0, $2)`,
          [crossId, `Cross-source derived note echoing ${secretToken}.`],
        );
        await engine.executeRaw(
          `INSERT INTO page_versions(page_id, title, type, compiled_truth, timeline, frontmatter, tags)
           VALUES ($1, 'Hidden Cross Source v1', 'note', $2, '', $3::text::jsonb, '[]'::jsonb)`,
          [crossId, `Cross-source v1 ${secretToken}.`, JSON.stringify({ visibility: 'world', valid_from: '2026-01-01' })],
        );
        await recordDerivationInputs(engine, { table: 'pages', id: sameId, sourceId: 'default' }, [{ table: 'pages', id: originId }]);
        await recordDerivationInputs(engine, { table: 'pages', id: crossId, sourceId: crossSource }, [{ table: 'pages', id: originId }]);
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
      await settleManagedGitEffects(engine);

      const originSnap = await engine.readPageSnapshot('wiki/personal/reflections/priv-origin', { sourceId: 'default' });
      await operationsByName.delete_page.handler(ctx, {
        slug: 'wiki/personal/reflections/priv-origin',
        expected_revision: originSnap!.revision,
        purge: true,
        request_id: randomUUID(),
      });
      await settleManagedGitEffects(engine);

      // Verify setup: same-source page is soft-deleted + marked; cross-source page has deleted_at IS NULL + marked.
      const [check] = await engine.executeRaw<{ same_del: boolean; cross_del: boolean; marks: number }>(
        `SELECT (SELECT deleted_at IS NOT NULL FROM pages WHERE id=$1) AS same_del,
                (SELECT deleted_at IS NOT NULL FROM pages WHERE id=$2) AS cross_del,
                (SELECT count(*)::int FROM needs_rederive WHERE derived_table='pages' AND derived_id = ANY($3::text[])) AS marks`,
        [sameId, crossId, [String(sameId), String(crossId)]],
      );
      expect(check!.same_del).toBe(true);
      expect(check!.cross_del).toBe(false);
      expect(check!.marks).toBe(2);

      return { sameSlug: 'wiki/personal/reflections/hidden-same', sameId, crossSlug, crossId, crossSource, secretToken };
    }

    test(`[${backend}] Surface 1 (owner's agent): get_page, list_pages, get_versions, and get_page(as_of) hide both same-source and cross-source hidden pages for local owner and remote agent`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const { sameSlug, crossSlug, crossSource } = await setupHiddenSameAndCrossSource(engine, ctx);
        const callers: Array<{ label: string; c: OperationContext }> = [
          { label: 'local-owner', c: { ...ctx, remote: false } },
          { label: 'remote-agent', c: { ...ctx, remote: true, sourceId: '__all__' } },
        ];
        for (const { c } of callers) {
          // get_page
          await expect(operationsByName.get_page.handler(c, { slug: sameSlug, source_id: 'default' })).rejects.toThrow();
          await expect(operationsByName.get_page.handler(c, { slug: crossSlug, source_id: crossSource })).rejects.toThrow();
          // get_page(as_of)
          await expect(operationsByName.get_page.handler(c, { slug: sameSlug, source_id: 'default', as_of: '2026-02-15' })).rejects.toThrow();
          await expect(operationsByName.get_page.handler(c, { slug: crossSlug, source_id: crossSource, as_of: '2026-02-15' })).rejects.toThrow();
          // list_pages
          const listed = await operationsByName.list_pages.handler(c, { source_id: '__all__', limit: 100 }) as Array<{ slug: string }>;
          expect(listed.map(p => p.slug)).not.toContain(sameSlug);
          expect(listed.map(p => p.slug)).not.toContain(crossSlug);
          // get_versions
          const vSame = await operationsByName.get_versions.handler(c, { slug: sameSlug, include_body: true }) as unknown[];
          const vCross = await operationsByName.get_versions.handler(c, { slug: crossSlug, include_body: true }) as unknown[];
          expect(vSame).toHaveLength(0);
          expect(vCross).toHaveLength(0);
        }
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] Surface 2 (include_deleted): get_page and list_pages with include_deleted: true still hide hidden derived pages for both local owner and remote agent`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const { sameSlug, crossSlug, crossSource } = await setupHiddenSameAndCrossSource(engine, ctx);
        const callers: OperationContext[] = [
          { ...ctx, remote: false },
          { ...ctx, remote: true, sourceId: '__all__' },
        ];
        for (const c of callers) {
          await expect(operationsByName.get_page.handler(c, { slug: sameSlug, source_id: 'default', include_deleted: true })).rejects.toThrow();
          await expect(operationsByName.get_page.handler(c, { slug: crossSlug, source_id: crossSource, include_deleted: true })).rejects.toThrow();
          const listed = await operationsByName.list_pages.handler(c, { source_id: '__all__', include_deleted: true, limit: 100 }) as Array<{ slug: string }>;
          expect(listed.map(p => p.slug)).not.toContain(sameSlug);
          expect(listed.map(p => p.slug)).not.toContain(crossSlug);
        }
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] Surface 3 (search): keyword search, query, and recall hide both same-source and cross-source hidden derived pages`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const { sameSlug, crossSlug, crossSource, secretToken } = await setupHiddenSameAndCrossSource(engine, ctx);
        for (const c of [{ ...ctx, remote: false }, { ...ctx, remote: true, sourceId: '__all__' }]) {
          const searchRes = await operationsByName.search.handler(c, { query: secretToken, source_id: '__all__', match: 'keyword' }) as { results?: Array<{ slug: string }> };
          const searchSlugs = (searchRes.results ?? []).map(r => r.slug);
          expect(searchSlugs).not.toContain(sameSlug);
          expect(searchSlugs).not.toContain(crossSlug);

          const queryRes = await operationsByName.query.handler(c, { query: secretToken, source_id: '__all__' }) as { results?: Array<{ slug: string }> };
          const querySlugs = (queryRes.results ?? []).map(r => r.slug);
          expect(querySlugs).not.toContain(sameSlug);
          expect(querySlugs).not.toContain(crossSlug);
        }
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] Surface 4 (exports): listExportPageKeys and readExportPageRows exclude both same-source and cross-source hidden derived pages`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const { sameSlug, sameId, crossSlug, crossId } = await setupHiddenSameAndCrossSource(engine, ctx);
        const { listExportPageKeys, readExportPageRows } = await import('../src/core/engine-sql/export-reads.ts');
        const keys = await listExportPageKeys(engine, { afterId: '0', sourceId: null, type: null, slugPrefix: null });
        expect(keys.map(k => k.slug)).not.toContain(sameSlug);
        expect(keys.map(k => k.slug)).not.toContain(crossSlug);
        const rows = await readExportPageRows(engine, [String(sameId), String(crossId)]);
        expect(rows).toHaveLength(0);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] Surface 5 (model steps): think/gather anchor, cycle/patterns, cycle/synthesize-concepts, cycle/propose-takes, cycle/extract-atoms, and cycle/extract-takes exclude hidden derived pages`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        const { sameSlug, crossSlug, crossSource, secretToken } = await setupHiddenSameAndCrossSource(engine, ctx);

        // Also seed a cross-source hidden atom (deleted_at IS NULL + needs_rederive) to verify synthesize-concepts skips it.
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          const [aRow] = await engine.executeRaw<{ id: number | string }>(
            `INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash)
             VALUES ($1, 'atoms/hidden-cross-atom', 'atom', 'Hidden Cross Atom', $2, '', $3::text::jsonb, md5($2))
             RETURNING id`,
            [crossSource, `Hidden atom echoing ${secretToken}.`, JSON.stringify({ visibility: 'world', concepts: ['secret-concept'] })],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) VALUES ('pages', $1::text, $2, 'explicit page purge')`,
            [String(aRow!.id), crossSource],
          );
          // Add a takes fence to the cross-source hidden page to verify extract-takes skips it.
          await engine.executeRaw(
            `UPDATE pages SET compiled_truth = compiled_truth || E'\n<!-- gbrain:takes:begin -->\n| # | kind | holder | weight | claim |\n| 1 | take | world | 0.8 | Hidden take ${secretToken} |\n<!-- gbrain:takes:end -->\n'
              WHERE source_id = $1 AND slug = $2`,
            [crossSource, crossSlug],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        // 1. think/gather anchor hydration (no date bounds)
        const { runGather } = await import('../src/core/think/gather.ts');
        const gatheredSame = await runGather(engine, { question: secretToken, anchor: sameSlug, sourceId: 'default', remote: false });
        expect(gatheredSame.pages.map(p => p.slug)).not.toContain(sameSlug);
        expect(gatheredSame.warnings).toContain('ANCHOR_PAGE_NOT_FOUND');
        const gatheredCross = await runGather(engine, { question: secretToken, anchor: crossSlug, sourceId: crossSource, remote: false });
        expect(gatheredCross.pages.map(p => p.slug)).not.toContain(crossSlug);
        expect(gatheredCross.warnings).toContain('ANCHOR_PAGE_NOT_FOUND');

        // 2. cycle/patterns reflection gather
        const { __testing: patternsTesting } = await import('../src/core/cycle/patterns.ts');
        const reflDefault = await patternsTesting.gatherReflections(engine, 30, 'wiki/personal/reflections', 'default');
        const reflCross = await patternsTesting.gatherReflections(engine, 30, 'wiki/personal/reflections', crossSource);
        expect(reflDefault.map(r => r.slug)).not.toContain(sameSlug);
        expect(reflCross.map(r => r.slug)).not.toContain(crossSlug);

        // 3. cycle/synthesize-concepts atom scan
        const { runPhaseSynthesizeConcepts } = await import('../src/core/cycle/synthesize-concepts.ts');
        const synthCross = await runPhaseSynthesizeConcepts(engine, { sourceId: crossSource, dryRun: true });
        expect(JSON.stringify(synthCross)).not.toContain('secret-concept');

        // 4. cycle/propose-takes candidate scan
        const { runPhaseProposeTakes } = await import('../src/core/cycle/propose-takes.ts');
        const seenByProposeTakes: string[] = [];
        await runPhaseProposeTakes({ ...ctx, sourceId: crossSource }, {
          dryRun: true,
          extractor: async (input) => {
            seenByProposeTakes.push(input.pagePath);
            return [];
          },
        });
        expect(seenByProposeTakes).not.toContain(crossSlug);

        // 5. cycle/extract-atoms page discovery
        const { discoverExtractablePages } = await import('../src/core/cycle/extract-atoms.ts');
        const atomInputsDefault = await discoverExtractablePages(engine, 'default', [sameSlug]);
        const atomInputsCross = await discoverExtractablePages(engine, crossSource, [crossSlug]);
        expect(atomInputsDefault.map(p => p.slug)).not.toContain(sameSlug);
        expect(atomInputsCross.map(p => p.slug)).not.toContain(crossSlug);

        // 6. cycle/extract-takes DB scan
        const { extractTakesFromDb } = await import('../src/core/cycle/extract-takes.ts');
        const takesCross = await extractTakesFromDb(engine, { sourceId: crossSource, slugs: [crossSlug], dryRun: true });
        expect(takesCross.pagesWithTakes).toBe(0);
        expect(takesCross.takesUpserted).toBe(0);

        // 7. cycle/chronicle automatic discovery & candidates(): extracts a live meeting, skips a mark-only hidden meeting
        const { runPhaseChronicle } = await import('../src/core/cycle/chronicle.ts');
        const today = new Date().toISOString().slice(0, 10);
        const meetingBody = 'Alice and Bob reviewed the launch plan and agreed on the next steps for the beta. '.repeat(3);
        await engine.setConfig('chronicle.auto_settle_seconds', '0');
        await engine.setConfig('chronicle.activated_at', new Date(Date.now() - 60_000).toISOString());
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.putPage('meetings/live-chronicle', {
            type: 'meeting', title: 'Live Chronicle', compiled_truth: meetingBody, frontmatter: { date: today },
          }, { sourceId: crossSource });
          await engine.putPage('meetings/hidden-chronicle', {
            type: 'meeting', title: 'Hidden Chronicle', compiled_truth: `${meetingBody} ${secretToken}`, frontmatter: { date: today },
          }, { sourceId: crossSource });
          const [hiddenMeet] = await engine.executeRaw<{ id: number }>(
            `SELECT id FROM pages WHERE source_id=$1 AND slug='meetings/hidden-chronicle'`, [crossSource],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             VALUES ('pages', $1::text, $2, 'explicit page purge', now()) ON CONFLICT DO NOTHING`,
            [String(hiddenMeet!.id), crossSource],
          );
          const judgedSlugs: string[] = [];
          await runPhaseChronicle(engine, {
            judge: async (input: { slug?: string }) => {
              if (input?.slug) judgedSlugs.push(input.slug);
              return { events: [] };
            },
          });
          const rows = await engine.executeRaw<{ slug: string }>(
            `SELECT slug FROM chronicle_page_state WHERE source_id=$1 ORDER BY slug`, [crossSource],
          );
          expect(rows.map(r => r.slug)).toContain('meetings/live-chronicle');
          expect(rows.map(r => r.slug)).not.toContain('meetings/hidden-chronicle');
          expect(judgedSlugs).not.toContain('meetings/hidden-chronicle');
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }
      }, { databaseUrl });
    }, 300_000);
  }
});

describe('#13501 legacy hold and repair fail-closed regression tests (pglite + postgres)', () => {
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


    test(`[${backend}] p2/red-team#1 & p2/outside-voice#3: purge_fact pages expire at 72h while explicit-purge non-restatement pages stay held`, async () => {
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
        const dryPurge = await submitPurgeFactMutation(ctx, { id: factId, dry_run: true }) as { confirm_token: string; expected_revision: string };
        await submitPurgeFactMutation(ctx, { id: factId, confirm: dryPurge.confirm_token, expected_revision: dryPurge.expected_revision, reason: 'user request', request_id: randomUUID() });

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

    test('Pass 8 regression: bounded derivation walk includes seen.size in SQL LIMIT so already-visited rows never hide an unvisited descendant with truncated=false', async () => {
      await managedBrain(async ({ engine }) => {
        // Build a graph where root 1 has 10 children (2..11), children cross-link to already-seen
        // nodes 2..11 (creating 10 already-seen candidates at depth 2), and node 2 also feeds 9999.
        // With limit=10: depth 1 fills rows.length=10, seen.size=11. At depth 2, limit-rows.length+1 = 1,
        // which without +seen.size fetches ONLY already-seen row '2' and returns truncated=false, missing 9999!
        // With limit=11: depth 1 fills rows.length=10, seen.size=11. At depth 2, limit-rows.length+1 = 2,
        // which without +seen.size fetches only '10','11' (already seen) and misses '9999' with truncated=false!
        const edges: Array<[string, string]> = [];
        for (let i = 2; i <= 11; i++) edges.push([String(i), '1']);
        for (let i = 2; i <= 11; i++) edges.push([String(i), '3']);
        edges.push(['9999', '2']);
        for (const [derivedId, inputId] of edges) {
          await engine.executeRaw(
            `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
             VALUES ('pages', $1, 'pages', $2, 'default') ON CONFLICT DO NOTHING`,
            [derivedId, inputId],
          );
        }
        const atCap = await derivedRowsFrom(engine, [{ table: 'pages', id: '1' }], { limit: 10 });
        expect(atCap.truncated).toBe(true);
        const withRoom = await derivedRowsFrom(engine, [{ table: 'pages', id: '1' }], { limit: 11 });
        expect(withRoom.truncated).toBe(false);
        expect(withRoom.rows.map(r => r.id)).toContain('9999');
      }, { databaseUrl });
    }, 300_000);

    test('Pass 8 regression: explicit page purge hold survives later purge_fact and restore replay marks, while fact-only hides still expire at 72h', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/source-a', 'Source A content.');
        await put(ctx, 'people/held-mixed', 'Person derived from Source A and a fact.');
        await put(ctx, 'people/fact-only', 'Person derived only from a purged fact.');
        const srcAId = await pageIdOf(engine, 'notes/source-a');
        const heldMixedId = await pageIdOf(engine, 'people/held-mixed');
        const factOnlyId = await pageIdOf(engine, 'people/fact-only');
        await recordDerivationInputs(engine, { table: 'pages', id: heldMixedId, sourceId: 'default' }, [{ table: 'pages', id: srcAId }]);

        // 1. Explicitly purge Source A -> people/held-mixed is hidden & held.
        const snap = await engine.readPageSnapshot('notes/source-a', { sourceId: 'default' });
        await operationsByName.delete_page.handler(ctx, {
          slug: 'notes/source-a',
          expected_revision: snap!.revision,
          purge: true,
          request_id: randomUUID(),
        });
        await settleManagedGitEffects(engine);
        expect(await readRederiveHeldPages(engine)).toContain(heldMixedId);

        // 2. Later purge_fact and restore replay re-mark the same held page, and purge_fact hides fact-only page.
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await hideDerivedRows(engine, [{ table: 'pages', id: String(heldMixedId), depth: 1 }], {
            sourceId: 'default', requestId: randomUUID(), reason: 'purge:deadbeef',
          });
          await hideDerivedRows(engine, [{ table: 'pages', id: String(heldMixedId), depth: 1 }], {
            sourceId: 'default', requestId: randomUUID(), reason: 'restore replay',
          });
          await hideDerivedRows(engine, [{ table: 'pages', id: String(factOnlyId), depth: 1 }], {
            sourceId: 'default', requestId: randomUUID(), reason: 'purge:cafebabe',
          });
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        // Held page MUST stay held past 72h; fact-only page MUST expire automatically past 72h.
        const heldNow = await readRederiveHeldPages(engine);
        expect(heldNow).toContain(heldMixedId);
        expect(heldNow).not.toContain(factOnlyId);

        await ageTombstone(engine, 'people/held-mixed', 100);
        await ageTombstone(engine, 'people/fact-only', 100);
        const expired = await runAutomaticPurge(engine);
        expect(expired).not.toContain('people/held-mixed');
        expect(expired).toContain('people/fact-only');

        // Single-slug preview/restore MUST still find the held page.
        const scope = await resolveRepairScope(engine, 'default');
        const preview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: false,
          explicit: true,
          slugs: ['people/held-mixed'],
        });
        expect(preview.residuals?.restorable).toBe(1);
      }, { databaseUrl });
    }, 300_000);

    test('Pass 8 regression: already soft-deleted derived page is excluded from explicit purge held receipt notice', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/source-pre', 'Source note before purge.');
        await put(ctx, 'people/live-derived', 'Live derived person page.', { type: 'person' });
        await put(ctx, 'people/already-deleted-derived', 'Already deleted derived person page.', { type: 'person' });
        const srcId = await pageIdOf(engine, 'notes/source-pre');
        const liveId = await pageIdOf(engine, 'people/live-derived');
        const alreadyDelId = await pageIdOf(engine, 'people/already-deleted-derived');
        await recordDerivationInputs(engine, { table: 'pages', id: liveId, sourceId: 'default' }, [{ table: 'pages', id: srcId }]);
        await recordDerivationInputs(engine, { table: 'pages', id: alreadyDelId, sourceId: 'default' }, [{ table: 'pages', id: srcId }]);

        // User soft-deletes people/already-deleted-derived earlier (24h ago).
        await softDelete(engine, ctx, 'people/already-deleted-derived');
        await ageTombstone(engine, 'people/already-deleted-derived', 24);

        const snap = await engine.readPageSnapshot('notes/source-pre', { sourceId: 'default' });
        const result = await operationsByName.delete_page.handler(ctx, {
          slug: 'notes/source-pre',
          expected_revision: snap!.revision,
          purge: true,
          request_id: randomUUID(),
        }) as {
          purge: {
            hidden_derived_pages?: { count: number; pages: Array<{ slug: string }> };
          };
        };
        await settleManagedGitEffects(engine);

        // Only people/live-derived was hidden by this purge; already-deleted page must NOT be falsely described as held.
        expect(result.purge.hidden_derived_pages?.count).toBe(1);
        expect(result.purge.hidden_derived_pages?.pages.map(p => p.slug)).toEqual(['people/live-derived']);
        const held = await readRederiveHeldPages(engine);
        expect(held).toContain(liveId);
        expect(held).not.toContain(alreadyDelId);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p3/outside-voice#5: explicit purge hides a page made only from a timeline entry of the purged page`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/tl-source', 'Nothing about it in the text.\n\n<!-- timeline -->\n- **2026-03-04** | walk — The apricot compass was found under the bridge.');
        await put(ctx, 'notes/tl-other', 'Another live note about carpentry.');
        await put(ctx, 'answers/tl-copy', 'See [[notes/tl-other]]. The apricot compass was found under the bridge.', { type: 'answer' });
        const copyId = await pageIdOf(engine, 'answers/tl-copy');
        const [entry] = await engine.executeRaw<{ id: number | string }>('SELECT id FROM timeline_entries WHERE page_id=$1', [await pageIdOf(engine, 'notes/tl-source')]);
        expect(entry).toBeDefined();
        await recordDerivationInputs(engine, { table: 'pages', id: copyId, sourceId: 'default' }, [
          { table: 'timeline_entries', id: Number(entry!.id) },
          { table: 'pages', id: await pageIdOf(engine, 'notes/tl-other') },
        ]);
        await settleManagedGitEffects(engine);
        expect(await isVisibleViaGetPage(ctx, 'answers/tl-copy')).toBe(true);

        const snap = await engine.readPageSnapshot('notes/tl-source', { sourceId: 'default' });
        const result = await operationsByName.delete_page.handler(ctx, {
          slug: 'notes/tl-source', expected_revision: snap!.revision, purge: true, request_id: randomUUID(),
        }) as { purge: { hidden_derived_pages?: { pages: Array<{ slug: string }> } } };
        await settleManagedGitEffects(engine);

        expect(await isVisibleViaGetPage(ctx, 'answers/tl-copy')).toBe(false);
        expect(result.purge.hidden_derived_pages?.pages.map(p => p.slug)).toEqual(['answers/tl-copy']);
        expect(await readRederiveHeldPages(engine)).toContain(copyId);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] p1/outside-voice#4: explicit purge hides two pages made from the purged one, whichever of them was made from the other`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/order-live', 'A live note that stays.');
        const liveId = await pageIdOf(engine, 'notes/order-live');
        for (const childFirst of [false, true]) {
          const name = (part: string) => `notes/order-${childFirst ? 'child' : 'parent'}-first-${part}`;
          for (const part of ['root', 'one', 'two']) await put(ctx, name(part), `Page ${part}.`);
          const [root, one, two] = [await pageIdOf(engine, name('root')), await pageIdOf(engine, name('one')), await pageIdOf(engine, name('two'))];
          expect(one).toBeLessThan(two);
          const [parent, child] = childFirst ? [two, one] : [one, two];
          await recordDerivationInputs(engine, { table: 'pages', id: parent, sourceId: 'default' }, [{ table: 'pages', id: root }]);
          await recordDerivationInputs(engine, { table: 'pages', id: child, sourceId: 'default' }, [
            { table: 'pages', id: root }, { table: 'pages', id: parent }, { table: 'pages', id: liveId },
          ]);
          await settleManagedGitEffects(engine);
          const snap = await engine.readPageSnapshot(name('root'), { sourceId: 'default' });
          await operationsByName.delete_page.handler(ctx, { slug: name('root'), expected_revision: snap!.revision, purge: true, request_id: randomUUID() });
          await settleManagedGitEffects(engine);
          expect(await isVisibleViaGetPage(ctx, name('one'))).toBe(false);
          expect(await isVisibleViaGetPage(ctx, name('two'))).toBe(false);
        }
        expect(await isVisibleViaGetPage(ctx, 'notes/order-live')).toBe(true);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] Pass 11 regression: explicit purge with 360 derived standalone pages stays under 128 KiB reservation and returns full Condition 1 receipt`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/fanout-root', 'Private source with many derived notes.');
        const rootId = await pageIdOf(engine, 'notes/fanout-root');
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          const count = 360;
          const slugs: string[] = [];
          for (let i = 1; i <= count; i++) slugs.push(`notes/fanout-derived-${String(i).padStart(4, '0')}`);
          const inserted = await engine.executeRaw<{ id: number }>(
            `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter)
             SELECT 'default', s, 'note', s, 'Derived note body.', '{}'::jsonb
               FROM unnest($1::text[]) AS s
             RETURNING id`,
            [slugs],
          );
          expect(inserted.length).toBe(count);
          await engine.executeRaw(
            `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
             SELECT 'pages', id::text, 'pages', $2::text, 'default' FROM unnest($1::int[]) AS id`,
            [inserted.map(r => r.id), rootId],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const snap = await engine.readPageSnapshot('notes/fanout-root', { sourceId: 'default' });
        const requestId = randomUUID();
        const result = await operationsByName.delete_page.handler(ctx, {
          slug: 'notes/fanout-root',
          expected_revision: snap!.revision,
          purge: true,
          request_id: requestId,
        }) as {
          status: string;
          purge: {
            hidden_derived_pages?: {
              count: number;
              readable: boolean;
              auto_deleted_after_72h: boolean;
              summary: string;
              pages: Array<{ slug: string; delete_preview_command: string; restore_preview_command: string }>;
            };
          };
        };
        await settleManagedGitEffects(engine);

        expect(result.status).toBe('purged');
        expect(result.purge.hidden_derived_pages?.count).toBe(360);
        expect(result.purge.hidden_derived_pages?.readable).toBe(false);
        expect(result.purge.hidden_derived_pages?.auto_deleted_after_72h).toBe(false);
        expect(result.purge.hidden_derived_pages?.pages.length).toBe(360);
        expect(result.purge.hidden_derived_pages?.pages[0]?.delete_preview_command).toContain('--dry-run');
        expect(result.purge.hidden_derived_pages?.pages[0]?.restore_preview_command).toContain('gbrain repair hidden-derived-pages');

        const [stored] = await engine.executeRaw<{ bytes: number; has_compact: boolean }>(
          `SELECT octet_length(outcome::text) AS bytes, (outcome->'purge' ? 'hidden_derived_pages_compact') AS has_compact
             FROM persistence_requests WHERE request_id = $1::uuid`,
          [requestId],
        );
        expect(stored?.has_compact).toBe(true);
        expect(Number(stored?.bytes ?? 0)).toBeLessThan(64 * 1024);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] Pass 11 regression: legacy pre-upgrade page purge hold survives later purge_fact, restore replay, and cross-source trust lowering`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'people/legacy-held', 'Pre-upgrade hidden page.');
        await put(ctx, 'people/explicit-held', 'New-format explicit purge hidden page.');
        const legacyId = await pageIdOf(engine, 'people/legacy-held');
        const explicitId = await pageIdOf(engine, 'people/explicit-held');

        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          await engine.executeRaw(
            `UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = ANY($1::int[])`,
            [[legacyId, explicitId]],
          );
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason, marked_at)
             SELECT 'pages', p.id::text, 'default',
                    CASE WHEN p.id = $1 THEN 'page purge' ELSE 'explicit page purge' END,
                    p.deleted_at
               FROM pages p WHERE p.id = ANY($2::int[])`,
            [legacyId, [legacyId, explicitId]],
          );
          // Later fact purge and restore replay marks must NOT downgrade legacy 'page purge' or 'explicit page purge'.
          await hideDerivedRows(engine, [
            { table: 'pages', id: String(legacyId), depth: 1 },
            { table: 'pages', id: String(explicitId), depth: 1 },
          ], { sourceId: 'default', requestId: randomUUID(), reason: 'purge:deadbeef' });
          await hideDerivedRows(engine, [
            { table: 'pages', id: String(legacyId), depth: 1 },
            { table: 'pages', id: String(explicitId), depth: 1 },
          ], { sourceId: 'default', requestId: randomUUID(), reason: 'restore replay' });
          // Trust lowering ON CONFLICT path (input_lowered) must also preserve both page-purge holds.
          const { PRESERVE_PAGE_HOLD_REASON_SQL, KEEP_HIDDEN_AT } = await import('../src/core/facts/derivation-inputs.ts');
          await engine.executeRaw(
            `INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason)
             SELECT 'pages', id::text, 'default', 'input_lowered' FROM unnest($1::int[]) AS id
             ON CONFLICT (derived_table, derived_id) DO UPDATE SET reason = ${PRESERVE_PAGE_HOLD_REASON_SQL}, marked_at = ${KEEP_HIDDEN_AT}`,
            [[legacyId, explicitId]],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const reasons = await engine.executeRaw<{ id: string; reason: string }>(
          `SELECT derived_id AS id, reason FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = ANY($1::text[])`,
          [[String(legacyId), String(explicitId)]],
        );
        expect(reasons.find(r => r.id === String(legacyId))?.reason).toBe('page purge');
        expect(reasons.find(r => r.id === String(explicitId))?.reason).toBe('explicit page purge');

        const held = await readRederiveHeldPages(engine);
        expect(held).toContain(legacyId);
        expect(held).toContain(explicitId);

        const expired = await runAutomaticPurge(engine);
        expect(expired).not.toContain('people/legacy-held');
        expect(expired).not.toContain('people/explicit-held');
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] Pass 12 regression: get_write_request hydrates compact purge receipt, omitted>0 stays enumerable read-only via repair without bulk-restoring explicit holds`, async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/fanout900-root', 'Private source with 900 derived notes.');
        const rootId = await pageIdOf(engine, 'notes/fanout900-root');
        const count = 900;
        const slugs: string[] = [];
        for (let i = 1; i <= count; i++) slugs.push(`notes/fanout900-derived-${String(i).padStart(4, '0')}`);

        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          const inserted = await engine.executeRaw<{ id: number }>(
            `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter)
             SELECT 'default', s, 'note', s, 'Derived note body.', '{}'::jsonb
               FROM unnest($1::text[]) AS s
             RETURNING id`,
            [slugs],
          );
          expect(inserted.length).toBe(count);
          await engine.executeRaw(
            `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
             SELECT 'pages', id::text, 'pages', $2::text, 'default' FROM unnest($1::int[]) AS id`,
            [inserted.map(r => r.id), rootId],
          );
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        const snap = await engine.readPageSnapshot('notes/fanout900-root', { sourceId: 'default' });
        const requestId = randomUUID();
        const result = await operationsByName.delete_page.handler(ctx, {
          slug: 'notes/fanout900-root',
          expected_revision: snap!.revision,
          purge: true,
          request_id: requestId,
        }) as {
          status: string;
          purge: {
            hidden_derived_pages?: { count: number; pages: Array<{ slug: string }>; omitted?: number };
            hidden_derived_pages_compact?: unknown;
          };
        };
        await settleManagedGitEffects(engine);

        expect(result.status).toBe('purged');
        expect(result.purge.hidden_derived_pages?.count).toBe(count);
        expect(result.purge.hidden_derived_pages?.pages.length).toBe(count);
        expect(result.purge.hidden_derived_pages?.omitted).toBeUndefined();
        expect(result.purge.hidden_derived_pages_compact).toBeUndefined();

        const polled = await operationsByName.get_write_request.handler(ctx, { request_id: requestId }) as {
          state: string;
          outcome?: {
            purge?: {
              hidden_derived_pages?: {
                count: number;
                readable: boolean;
                auto_deleted_after_72h: boolean;
                summary: string;
                pages: Array<{ slug: string; delete_preview_command: string; restore_preview_command: string }>;
                omitted?: number;
              };
              hidden_derived_pages_compact?: unknown;
            };
          };
        };
        expect(polled.state).toBe('committed');
        expect(polled.outcome?.purge?.hidden_derived_pages_compact).toBeUndefined();
        const hydrated = polled.outcome?.purge?.hidden_derived_pages;
        expect(hydrated?.count).toBe(count);
        expect(hydrated?.readable).toBe(false);
        expect(hydrated?.auto_deleted_after_72h).toBe(false);
        expect((hydrated?.omitted ?? 0)).toBeGreaterThan(0);
        expect(hydrated!.pages.length + hydrated!.omitted!).toBe(count);
        expect(hydrated?.summary).toContain('gbrain repair hidden-derived-pages');
        expect(hydrated?.pages[0]?.delete_preview_command).toContain('--dry-run');

        const scope = await resolveRepairScope(engine, 'default');
        const bulkPreview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, { apply: false, explicit: true });
        expect(bulkPreview.residuals?.restorable).toBe(0);
        expect(bulkPreview.residuals?.explicit_purge_held).toBe(count);
        const heldList = (bulkPreview.details as {
          explicit_purge_held_pages?: Array<{ slug: string; delete_preview_command: string; restore_preview_command: string }>;
        } | undefined)?.explicit_purge_held_pages ?? [];
        expect(heldList.length).toBe(count);
        const lastOmittedSlug = slugs[slugs.length - 1]!;
        expect(heldList.some(h => h.slug === lastOmittedSlug)).toBe(true);
        const rendered = hiddenDerivedPagesRepair.render?.(bulkPreview.details ?? {}, { diff: false }) ?? [];
        expect(rendered.some(line => line.includes('NOT included in bulk --apply'))).toBe(true);
        expect(rendered.some(line => line.includes(lastOmittedSlug))).toBe(true);

        const bulkApply = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: true,
          explicit: true,
          expect: bulkPreview.preview_hash,
        });
        expect(bulkApply.applied).toBe(0);
        expect(await isVisibleViaGetPage(ctx, lastOmittedSlug)).toBe(false);

        const singlePreview = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: false,
          explicit: true,
          slugs: [lastOmittedSlug],
        });
        expect(singlePreview.residuals?.restorable).toBe(1);
        const singleApply = await runRepair(ctx, hiddenDerivedPagesRepair, scope, {
          apply: true,
          explicit: true,
          slugs: [lastOmittedSlug],
          expect: singlePreview.preview_hash,
        });
        expect(singleApply.applied).toBe(1);
        expect(await isVisibleViaGetPage(ctx, lastOmittedSlug)).toBe(true);
      }, { databaseUrl });
    }, 300_000);

    test(`[${backend}] Pass 12 regression: oversized single-item type (143 KB) and item-0 compact cap never abort delete_page --purge with queue_capacity`, async () => {
      const tight = packCompactHeldDerivedPages([{
        id: 1,
        source_id: 'default',
        slug: 'notes/long-slug-exceeding-tiny-budget',
        type: 'x'.repeat(143_000),
        soft_deleted: true,
        delete_preview_command: '',
        delete_command: '',
        restore_preview_command: '',
        restore_apply_command: '',
      }], 80);
      expect(tight).toEqual({ count: 1, pages: [], omitted: 1 });
      const unpackedTight = unpackCompactHeldDerivedPages(tight);
      expect(unpackedTight?.count).toBe(1);
      expect(unpackedTight?.pages.length).toBe(0);
      expect(unpackedTight?.omitted).toBe(1);
      expect(unpackedTight?.summary).not.toContain('()');
      expect(unpackedTight?.summary).toContain('gbrain repair hidden-derived-pages');

      await managedBrain(async ({ engine, ctx }) => {
        await put(ctx, 'notes/huge-type-root', 'Private source with oversized-type derived pages.');
        const rootId = await pageIdOf(engine, 'notes/huge-type-root');
        const hugeType = 't'.repeat(143_000);
        const astralBoundaryType = `${'t'.repeat(63)}𐐀tail`;
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: 'notes/huge-type-derived',
            request_id: randomUUID(),
            content: `---\ntitle: Huge Type Derived\ntype: ${hugeType}\nvisibility: world\n---\nDerived note with huge type.\n`,
          },
        });
        await submitPageMutation(ctx, {
          operation: 'put_page',
          params: {
            slug: 'notes/astral-type-derived',
            request_id: randomUUID(),
            content: `---\ntitle: Astral Type Derived\ntype: ${astralBoundaryType}\nvisibility: world\n---\nDerived note with astral surrogate boundary type.\n`,
          },
        });
        const hugeId = await pageIdOf(engine, 'notes/huge-type-derived');
        const astralId = await pageIdOf(engine, 'notes/astral-type-derived');
        const [storedTypes] = await engine.executeRaw<{ huge_len: number; astral_val: string }>(
          `SELECT (SELECT length(type) FROM pages WHERE id = $1::int) AS huge_len,
                  (SELECT type FROM pages WHERE id = $2::int) AS astral_val`,
          [hugeId, astralId],
        );
        expect(Number(storedTypes?.huge_len ?? 0)).toBe(143_000);
        expect(storedTypes?.astral_val).toBe(astralBoundaryType);

        await recordDerivationInputs(engine, { table: 'pages', id: String(hugeId), sourceId: 'default' }, [
          { table: 'pages', id: String(rootId) },
        ]);
        await recordDerivationInputs(engine, { table: 'pages', id: String(astralId), sourceId: 'default' }, [
          { table: 'pages', id: String(rootId) },
        ]);

        const snap = await engine.readPageSnapshot('notes/huge-type-root', { sourceId: 'default' });
        const requestId = randomUUID();
        const result = await operationsByName.delete_page.handler(ctx, {
          slug: 'notes/huge-type-root',
          expected_revision: snap!.revision,
          purge: true,
          request_id: requestId,
        }) as { status: string; purge: { hidden_derived_pages?: { count: number; pages: Array<{ slug: string }> } } };
        await settleManagedGitEffects(engine);

        expect(result.status).toBe('purged');
        expect(result.purge.hidden_derived_pages?.count).toBe(2);
        expect(result.purge.hidden_derived_pages?.pages.map(p => p.slug)).toEqual([
          'notes/astral-type-derived',
          'notes/huge-type-derived',
        ]);

        const [stored] = await engine.executeRaw<{ bytes: number }>(
          `SELECT octet_length(outcome::text) AS bytes FROM persistence_requests WHERE request_id = $1::uuid`,
          [requestId],
        );
        expect(Number(stored?.bytes ?? 0)).toBeLessThan(64 * 1024);

        const polled = await operationsByName.get_write_request.handler(ctx, { request_id: requestId }) as {
          outcome?: { purge?: { hidden_derived_pages?: { count: number; pages: Array<{ slug: string; type: string }> } } };
        };
        expect(polled.outcome?.purge?.hidden_derived_pages?.count).toBe(2);
        const astralPolled = polled.outcome?.purge?.hidden_derived_pages?.pages.find(p => p.slug === 'notes/astral-type-derived');
        const hugePolled = polled.outcome?.purge?.hidden_derived_pages?.pages.find(p => p.slug === 'notes/huge-type-derived');
        expect(astralPolled?.type).toBe(`${'t'.repeat(63)}𐐀`);
        expect([...(hugePolled?.type ?? '')].length).toBe(64);
      }, { databaseUrl });
    }, 300_000);
  }
});
