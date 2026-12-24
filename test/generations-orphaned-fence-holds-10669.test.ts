/**
 * #10669: pre-v0.60.620.0 (#7774) page purges left behind fact_fence / take_fence holds
 * whose pages no longer exist (neither live nor soft-deleted) and whose facts/takes are gone.
 * Doctor generation_held counts them separately (without offering restore-section/retire-rows),
 * and `gbrain repair generations --kind fact_fence|take_fence --mode cleanup --held` previews
 * and drops only verified orphaned holds under preview hash + lock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { generationHeldCheck } from '../src/commands/doctor/checks/generations.ts';
import { generationsRepair, generationsSelectionRefusal } from '../src/core/generations/repair.ts';
import { runRepair } from '../src/core/repair/core.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { fenceHoldEntries, listFenceHolds } from '../src/core/generations/fence.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { extractTakes } from '../src/core/cycle/extract-takes.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const backends = testBackends();

for (const kind of backends) {
  describe(`#10669 orphaned fence holds after pre-v0.60.620.0 purge (${kind})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    const ctx = (): OperationContext => ({ engine, remote: false, transport: 'cli', sourceId: 'default', config: {} as never,
      logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext);

    beforeAll(async () => {
      if (kind === 'pglite') {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        close = pg.close;
      }
    }, 120_000);

    beforeEach(async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('DELETE FROM derived_generation_items');
      await engine.executeRaw('DELETE FROM derived_generations');
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw('DELETE FROM op_checkpoints');
    });

    afterAll(async () => {
      if (kind === 'pglite') await engine.disconnect();
      await close?.();
    });

    const seedHold = async (genKind: 'fact_fence' | 'take_fence', slug: string, reason: 'no_proof' | 'fence_absent' = 'no_proof', holdId = `hold-${genKind}-${slug}`) => {
      await engine.executeRaw(
        `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, operation_id, hold_id, item_set_hash, held_reason, held_context, attempts)
         VALUES ('default', $1, $2, 0, 'held', $3, $3, 'h', $4, '{"read":"absent","writer":"deleted_page","rows":1}'::jsonb, 1)`,
        [genKind, `page:${slug}`, holdId, reason],
      );
    };

    test('generationsSelectionRefusal permits --mode cleanup --held for fence and page-origin kinds and rejects non-page-origin kinds', () => {
      expect(generationsSelectionRefusal({ kind: 'fact_fence', mode: 'cleanup', held: true })).toBeNull();
      expect(generationsSelectionRefusal({ kind: 'take_fence', mode: 'cleanup', held: true })).toBeNull();
      expect(generationsSelectionRefusal({ kind: 'atom', mode: 'cleanup', held: true })).toBeNull();
      expect(generationsSelectionRefusal({ kind: 'chronicle_event', mode: 'cleanup', held: true })).toBeNull();
      expect(generationsSelectionRefusal({ kind: 'synthesis', mode: 'cleanup', held: true })).not.toBeNull();
      expect(generationsSelectionRefusal({ kind: 'consolidation', mode: 'cleanup', held: true })).not.toBeNull();
    });

    test('doctor separates orphaned purged-page fence holds and preview/apply cleanup drops only verified orphans', async () => {
      await seedHold('fact_fence', 'notes/purged-fact-page');
      await seedHold('take_fence', 'notes/purged-take-page');

      const orphanOnly = await generationHeldCheck(engine, ['default']);
      expect(orphanOnly.status).toBe('warn');
      expect(orphanOnly.message).not.toContain('restore the section or retire its rows');
      expect(orphanOnly.details?.orphaned_fence_holds).toBe(2);
      expect(orphanOnly.fix?.argv).toEqual([
        'gbrain', 'repair', 'generations', '--kind', 'fact_fence', '--mode', 'cleanup', '--source', 'default', '--held', '--json',
      ]);

      await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/live-page', 'note', 'Live', 'Body.')");
      await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth, deleted_at) VALUES ('default', 'notes/soft-deleted', 'note', 'Deleted', 'Body.', now())");
      await engine.executeRaw("INSERT INTO facts (source_id, source_markdown_slug, fact, source) VALUES ('default', 'notes/purged-with-fact', 'Active fact', 'test')");
      await seedHold('fact_fence', 'notes/live-page', 'fence_absent');
      await seedHold('fact_fence', 'notes/soft-deleted', 'no_proof');
      await seedHold('fact_fence', 'notes/purged-with-fact', 'no_proof');

      const mixed = await generationHeldCheck(engine, ['default']);
      expect(mixed.status).toBe('warn');
      expect(mixed.details?.orphaned_fence_holds).toBe(2);
      expect((mixed.details?.fence_holds as Array<{ slug: string }>).map(f => f.slug).sort()).toEqual([
        'notes/live-page', 'notes/purged-with-fact', 'notes/soft-deleted',
      ]);

      const scope = { brain_id: 'test-brain', source_ids: ['default'], source_names: { default: 'default' } };
      const preview = await runRepair(ctx(), generationsRepair, scope, { apply: false, explicit: true, generations: { kind: 'fact_fence', mode: 'cleanup', held: true } });
      expect(preview.listing?.map(l => l.item)).toEqual(['default:notes/purged-fact-page']);
      expect(preview.listing?.[0]?.class).toBe('orphaned_fence_hold');
      expect(preview.preview_hash).toBeTruthy();

      await engine.executeRaw("INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ('default', 'notes/purged-fact-page', 'note', 'Reborn', 'Body.')");
      const blocked = await runRepair(ctx(), generationsRepair, scope, {
        apply: true, explicit: true, expect: preview.preview_hash,
        generations: { kind: 'fact_fence', mode: 'cleanup', held: true },
      });
      expect(blocked.outcome_items?.[0]).toMatchObject({ item: 'default:notes/purged-fact-page', outcome: 'changed_since_preview' });
      await engine.executeRaw("DELETE FROM pages WHERE source_id='default' AND slug='notes/purged-fact-page'");

      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const preview2 = await runRepair(ctx(), generationsRepair, scope, { apply: false, explicit: true, generations: { kind: 'fact_fence', mode: 'cleanup', held: true } });
      const appliedFact = await runRepair(ctx(), generationsRepair, scope, {
        apply: true, explicit: true, expect: preview2.preview_hash,
        generations: { kind: 'fact_fence', mode: 'cleanup', held: true },
      });
      expect(appliedFact.outcome_items).toEqual([expect.objectContaining({ item: 'default:notes/purged-fact-page', outcome: 'dropped' })]);

      const previewTake = await runRepair(ctx(), generationsRepair, scope, { apply: false, explicit: true, generations: { kind: 'take_fence', mode: 'cleanup', held: true } });
      expect(previewTake.listing?.map(l => l.item)).toEqual(['default:notes/purged-take-page']);
      const appliedTake = await runRepair(ctx(), generationsRepair, scope, {
        apply: true, explicit: true, expect: previewTake.preview_hash,
        generations: { kind: 'take_fence', mode: 'cleanup', held: true },
      });
      expect(appliedTake.outcome_items).toEqual([expect.objectContaining({ item: 'default:notes/purged-take-page', outcome: 'dropped' })]);

      const remaining = await engine.executeRaw<{ owner_key: string }>("SELECT owner_key FROM derived_generations WHERE state='held' ORDER BY owner_key");
      expect(remaining.map(r => r.owner_key)).toEqual(['page:notes/live-page', 'page:notes/purged-with-fact', 'page:notes/soft-deleted']);
      const afterCheck = await generationHeldCheck(engine, ['default']);
      expect(afterCheck.details?.orphaned_fence_holds ?? 0).toBe(0);
    }, 120_000);

    const PLAIN = '# Alice Example\n\nNo section here.\n';
    const FACTS = '# Alice Example\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Alice Example founded acme-example. | fact | 1.0 | world | medium | 2026-01-01 |  | test |  |\n<!--- gbrain:facts:end -->\n';
    const TAKES = '# Alice Example\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 1 | Acme will ship in June | bet | people/bob-example | 0.7 | 2026-01 | test |\n<!--- gbrain:takes:end -->\n';
    const extract = (genKind: 'fact_fence' | 'take_fence', slug: string) => genKind === 'fact_fence'
      ? runExtractFacts(engine, { slugs: [slug] }) : extractTakes(engine, { source: 'db', slugs: [slug] });
    const put = (slug: string, body: string) => maintenanceTransaction(engine, tx => tx.putPage(slug, { type: 'person', title: slug, compiled_truth: body, frontmatter: {} }, { sourceId: 'default' }));
    const rows = (genKind: 'fact_fence' | 'take_fence') => genKind === 'fact_fence'
      ? engine.executeRaw('SELECT id, fact AS text, expired_at IS NULL AS active, source_markdown_slug FROM facts ORDER BY id')
      : engine.executeRaw('SELECT id, claim AS text, active FROM takes ORDER BY id');
    const renameOntoPurged = async (genKind: 'fact_fence' | 'take_fence', reason: 'no_proof' | 'fence_absent', body: string) => {
      await put('people/alice-old', body);
      await extract(genKind, 'people/alice-old');
      await seedHold(genKind, 'people/alice-new', reason);
      expect(await renamePageOntoSlug(engine, { sourceId: 'default', oldSlug: 'people/alice-old', newSlug: 'people/alice-new', to: 'people/alice-new.md' })).toBe('renamed');
    };

    for (const [genKind, body] of [['fact_fence', FACTS], ['take_fence', TAKES]] as const) for (const reason of ['fence_absent', 'no_proof'] as const) {
      test(`a purged page's held ${genKind} (${reason}) asks nothing about the page renamed onto its name, and the next extraction clears it`, async () => {
        await renameOntoPurged(genKind, reason, body);
        const before = await rows(genKind);
        expect(before).toHaveLength(1);
        expect(before[0]).toMatchObject({ active: true });
        expect(await listFenceHolds(engine, ['default'], 'people/alice-new')).toHaveLength(1);

        expect(await fenceHoldEntries(engine, ['default'], { slug: 'people/alice-new' })).toEqual([]);
        expect(await generationHeldCheck(engine, ['default'])).toMatchObject({ status: 'ok', details: { count: 0, answered_fence_holds: 1 } });

        await extract(genKind, 'people/alice-new');
        expect(await listFenceHolds(engine, ['default'], 'people/alice-new')).toEqual([]);
        expect(await rows(genKind)).toEqual(before);
      }, 120_000);

      test(`a purged page's held ${genKind} (${reason}) under a renamed page without that section is offered for cleanup, not for a decision`, async () => {
        await renameOntoPurged(genKind, reason, PLAIN);
        expect(await fenceHoldEntries(engine, ['default'], { slug: 'people/alice-new' })).toEqual([]);
        const check = await generationHeldCheck(engine, ['default']);
        expect(check.details?.orphaned_fence_holds).toBe(1);
        expect(check.details?.fence_holds).toBeUndefined();

        const scope = { brain_id: 'test-brain', source_ids: ['default'], source_names: { default: 'default' } };
        const generations = { kind: genKind, mode: 'cleanup' as const, held: true };
        const preview = await runRepair(ctx(), generationsRepair, scope, { apply: false, explicit: true, generations });
        const applied = await runRepair(ctx(), generationsRepair, scope, { apply: true, explicit: true, expect: preview.preview_hash, generations });
        expect(applied.outcome_items).toEqual([expect.objectContaining({ item: 'default:people/alice-new', outcome: 'dropped' })]);
        expect(await generationHeldCheck(engine, ['default'])).toMatchObject({ status: 'ok' });
      }, 120_000);
    }

    test("a purged page's hold whose section could not be read asks nothing about the page renamed onto its name", async () => {
      await renameOntoPurged('fact_fence', 'no_proof', FACTS);
      await engine.executeRaw(`UPDATE derived_generations SET held_context = held_context || '{"read":"unread"}'::jsonb WHERE state = 'held'`);
      expect(await fenceHoldEntries(engine, ['default'], { slug: 'people/alice-new' })).toEqual([]);
      expect(await generationHeldCheck(engine, ['default'])).toMatchObject({ status: 'ok', details: { count: 0, answered_fence_holds: 1 } });
      expect(await rows('fact_fence')).toMatchObject([{ active: true }]);
    }, 120_000);

    for (const [genKind, body, lost] of [['fact_fence', FACTS, PLAIN], ['take_fence', TAKES, `# Alice Example\n\n\`\`\`\n${TAKES}\`\`\`\n`]] as const) {
      test(`a renamed page that really lost its ${genKind} section still asks, and its hold can't be cleaned up, also once the section is back`, async () => {
        await put('people/alice-old', body);
        await extract(genKind, 'people/alice-old');
        expect(await renamePageOntoSlug(engine, { sourceId: 'default', oldSlug: 'people/alice-old', newSlug: 'people/alice-new', to: 'people/alice-new.md' })).toBe('renamed');
        await put('people/alice-new', lost);
        await extract(genKind, 'people/alice-new');
        expect(await rows(genKind)).toMatchObject([{ active: true }]);

        expect(await fenceHoldEntries(engine, ['default'], { slug: 'people/alice-new' })).toMatchObject([{ kind: genKind, reason: 'fence_absent', read: 'absent', rows: 1 }]);
        const check = await generationHeldCheck(engine, ['default']);
        expect(check.message).toContain('whether to restore the section or retire its rows');
        expect(check.details?.orphaned_fence_holds).toBeUndefined();

        await put('people/alice-new', body);
        const scope = { brain_id: 'test-brain', source_ids: ['default'], source_names: { default: 'default' } };
        const preview = await runRepair(ctx(), generationsRepair, scope, { apply: false, explicit: true, generations: { kind: genKind, mode: 'cleanup', held: true } });
        expect(preview.listing ?? []).toEqual([]);
        expect(await listFenceHolds(engine, ['default'], 'people/alice-new')).toHaveLength(1);
      }, 120_000);
    }
  });
}
