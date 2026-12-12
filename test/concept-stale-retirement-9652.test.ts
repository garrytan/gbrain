/**
 * #9652: synthesize_concepts retires stale generated concepts when fewer than 2 live atoms remain,
 * never touches human-authored concepts or curated sections, works on unmanaged & managed brains,
 * and retired concepts are restorable via `gbrain repair generations --kind concept --mode restore`.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { runPhaseSynthesizeConcepts } from '../src/core/cycle/synthesize-concepts.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { retireDerivedPages } from '../src/core/persistence/derived-retirement-hold.ts';
import { operationsByName } from '../src/core/operations.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

function atomMd(title: string, concepts: string[], body: string) {
  return `---\ntype: atom\ntitle: ${title}\nconcepts:\n${concepts.map(c => `  - ${c}`).join('\n')}\nvisibility: world\n---\n\n${body}\n`;
}

function humanConceptMd(title: string, body: string) {
  return `---\ntype: concept\ntitle: ${title}\nvisibility: world\n---\n\n${body}\n`;
}

async function openBackend(kind: 'pglite' | 'postgres'): Promise<{ engine: BrainEngine; close: () => Promise<void> }> {
  if (kind === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
  return isolatedSharedSkillsEngine();
}

async function restoreConceptGeneration(engine: BrainEngine, sourceId = 'default') {
  const scope = await resolveRepairScope(engine, sourceId);
  const generations = { kind: 'concept', mode: 'restore' as const, since: new Date(Date.now() - 86_400_000).toISOString() };
  const preview = await (await repairRunner(engine, { apply: false, logger: quiet })).run('generations', scope, { explicit: true, sourceFlag: sourceId, generations } as never);
  expect(preview.preview_hash).toBeTruthy();
  const applied = await (await repairRunner(engine, { apply: true, logger: quiet })).run('generations', scope,
    { explicit: true, sourceFlag: sourceId, expect: preview.preview_hash, yes: true, generations } as never);
  return applied.outcome_items ?? [];
}

for (const kind of testBackends()) {
  describe(`#9652 stale generated concepts retirement (${kind})`, () => {
    test('retires generated concepts whose live atoms drop below 2, preserves active and human-authored concepts, and restores via generations repair', async () => {
      const { engine, close } = await openBackend(kind);
      try {
        await importFromContent(engine, 'atoms/keep-1', atomMd('Keep 1', ['keep-theme'], 'Keep detail one.'), { noEmbed: true });
        await importFromContent(engine, 'atoms/keep-2', atomMd('Keep 2', ['keep-theme'], 'Keep detail two.'), { noEmbed: true });
        await importFromContent(engine, 'atoms/one-1', atomMd('One 1', ['drop-to-one'], 'Single surviving atom.'), { noEmbed: true });
        await importFromContent(engine, 'atoms/one-2', atomMd('One 2', ['drop-to-one'], 'Atom that will retire.'), { noEmbed: true });
        await importFromContent(engine, 'atoms/zero-1', atomMd('Zero 1', ['drop-to-zero'], 'First retiring atom.'), { noEmbed: true });
        await importFromContent(engine, 'atoms/zero-2', atomMd('Zero 2', ['drop-to-zero'], 'Second retiring atom.'), { noEmbed: true });
        await importFromContent(engine, 'concepts/human-authored', humanConceptMd('Human Authored', 'Hand-written concept.'), { noEmbed: true });

        const first = await runPhaseSynthesizeConcepts(engine);
        expect(first.status).toBe('ok');
        for (const slug of ['concepts/keep-theme', 'concepts/drop-to-one', 'concepts/drop-to-zero', 'concepts/human-authored']) {
          expect(await engine.getPage(slug)).not.toBeNull();
        }

        await retireDerivedPages(engine, 'default', ['atoms/one-2', 'atoms/zero-1', 'atoms/zero-2'], 'extract-atoms');

        const second = await runPhaseSynthesizeConcepts(engine);
        expect(second.status).toBe('ok');
        expect((second.details?.concepts_retired as string[] | undefined)?.slice().sort()).toEqual([
          'concepts/drop-to-one',
          'concepts/drop-to-zero',
        ]);

        expect(await engine.getPage('concepts/keep-theme')).not.toBeNull();
        expect(await engine.getPage('concepts/human-authored')).not.toBeNull();
        expect(await engine.getPage('concepts/drop-to-one')).toBeNull();
        expect(await engine.getPage('concepts/drop-to-zero')).toBeNull();

        const retiredRows = await engine.executeRaw<{ slug: string; deleted_at: unknown; retired_by: string | null }>(
          `SELECT slug, deleted_at, frontmatter->>'retired_by' AS retired_by FROM pages
            WHERE source_id = 'default' AND slug IN ('concepts/drop-to-one', 'concepts/drop-to-zero') ORDER BY slug`,
        );
        expect(retiredRows).toHaveLength(2);
        for (const row of retiredRows) {
          expect(row.deleted_at).not.toBeNull();
          expect(row.retired_by).toBe('synthesis-cleanup');
        }

        const items = await restoreConceptGeneration(engine);
        expect(items.length).toBeGreaterThan(0);
        expect(await engine.getPage('concepts/drop-to-one')).not.toBeNull();
        expect(await engine.getPage('concepts/drop-to-zero')).not.toBeNull();
      } finally {
        await close();
      }
    }, 60_000);

    test('retires all stale generated concepts even when 0 live atoms remain, and protects concepts with curated sections', async () => {
      const { engine, close } = await openBackend(kind);
      try {
        await importFromContent(engine, 'atoms/a-1', atomMd('A 1', ['last-concept', 'curated-concept', 'fenced-concept'], 'Alpha one.'), { noEmbed: true });
        await importFromContent(engine, 'atoms/a-2', atomMd('A 2', ['last-concept', 'curated-concept', 'fenced-concept'], 'Alpha two.'), { noEmbed: true });
        const first = await runPhaseSynthesizeConcepts(engine);
        expect(first.status).toBe('ok');

        const curated = (await engine.getPage('concepts/curated-concept'))!;
        await importFromContent(
          engine,
          'concepts/curated-concept',
          `---\ntype: concept\ntitle: ${curated.title}\nsynthesized_by: synthesize_concepts-v0.41\nvisibility: world\n---\n\n${curated.compiled_truth}\n\n## Facets\n\n- Human curated facet\n`,
          { noEmbed: true },
        );
        const fenced = (await engine.getPage('concepts/fenced-concept'))!;
        await importFromContent(
          engine,
          'concepts/fenced-concept',
          `---\ntype: concept\ntitle: ${fenced.title}\nsynthesized_by: synthesize_concepts-v0.41\nvisibility: world\n---\n\n${fenced.compiled_truth}\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | Curated fact | fact | 1.0 | world | high | 2026-01-01 | | manual | |\n<!--- gbrain:facts:end -->\n`,
          { noEmbed: true },
        );

        await retireDerivedPages(engine, 'default', ['atoms/a-1', 'atoms/a-2'], 'extract-atoms');

        const second = await runPhaseSynthesizeConcepts(engine);
        expect(second.status).toBe('ok');
        expect(second.details?.concepts_retired).toEqual(['concepts/last-concept']);
        expect(await engine.getPage('concepts/last-concept')).toBeNull();
        expect(await engine.getPage('concepts/curated-concept')).not.toBeNull();
        expect(await engine.getPage('concepts/fenced-concept')).not.toBeNull();
      } finally {
        await close();
      }
    }, 60_000);

    test('removes write-through markdown files of retired concepts on unmanaged brains', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-concept-retire-wt-'));
      try {
        await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
          const { engine, close } = await openBackend(kind);
          try {
            const repoDir = join(dir, 'repo');
            mkdirSync(repoDir, { recursive: true });
            await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [repoDir]);
            await engine.setConfig('sync.repo_path', repoDir);
            await engine.setConfig('cycle.synthesize_concepts.write_through', 'true');
            await importFromContent(engine, 'atoms/wt-1', atomMd('WT 1', ['wt-theme'], 'Body 1.'), { noEmbed: true });
            await importFromContent(engine, 'atoms/wt-2', atomMd('WT 2', ['wt-theme'], 'Body 2.'), { noEmbed: true });
            await runPhaseSynthesizeConcepts(engine);
            const filePath = join(repoDir, 'concepts', 'wt-theme.md');
            expect(existsSync(filePath)).toBe(true);

            await retireDerivedPages(engine, 'default', ['atoms/wt-1', 'atoms/wt-2'], 'extract-atoms');
            const second = await runPhaseSynthesizeConcepts(engine);
            expect(second.details?.concepts_retired).toEqual(['concepts/wt-theme']);
            expect(existsSync(filePath)).toBe(false);
          } finally {
            await close();
          }
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);

    test('managed brain retires stale generated concepts through generation activation', async () => {
      await managedBrain(async ({ engine, ctx }) => {
        await operationsByName.put_page.handler(ctx, { slug: 'atoms/m-1', content: atomMd('M 1', ['managed-stale'], 'Managed body 1.'), request_id: randomUUID() });
        await operationsByName.put_page.handler(ctx, { slug: 'atoms/m-2', content: atomMd('M 2', ['managed-stale'], 'Managed body 2.'), request_id: randomUUID() });
        const first = await runPhaseSynthesizeConcepts(engine);
        expect(first.status).toBe('ok');
        expect(await engine.getPage('concepts/managed-stale')).not.toBeNull();

        await operationsByName.delete_page.handler(ctx, { slug: 'atoms/m-1', force: true, request_id: randomUUID() });
        await operationsByName.delete_page.handler(ctx, { slug: 'atoms/m-2', force: true, request_id: randomUUID() });
        const second = await runPhaseSynthesizeConcepts(engine);
        expect(second.status).toBe('ok');
        expect(second.details?.concepts_retired).toEqual(['concepts/managed-stale']);
        expect(await engine.getPage('concepts/managed-stale')).toBeNull();
      }, { databaseUrl: kind === 'postgres' ? process.env.DATABASE_URL : undefined });
    }, 90_000);

    test('MCP remote=true put_page/delete_page respect generated vs human concept boundaries', async () => {
      const { engine, close } = await openBackend(kind);
      try {
        const remoteCtx = { engine, remote: true, sourceId: 'default' } as never;
        await operationsByName.put_page.handler(remoteCtx, {
          slug: 'atoms/r-1',
          content: atomMd('Remote 1', ['remote-retire', 'remote-human'], 'First remote atom.'),
        });
        await operationsByName.put_page.handler(remoteCtx, {
          slug: 'atoms/r-2',
          content: atomMd('Remote 2', ['remote-retire', 'remote-human'], 'Second remote atom.'),
        });
        await operationsByName.put_page.handler(remoteCtx, {
          slug: 'concepts/remote-human',
          content: '---\ntype: concept\ntitle: Remote Human\n---\n\nAuthored via MCP remote call.\n',
        });

        const first = await runPhaseSynthesizeConcepts(engine);
        expect(first.status).toBe('ok');
        expect(await engine.getPage('concepts/remote-retire')).not.toBeNull();

        const r1Snap = await engine.readPageSnapshot('atoms/r-1', { sourceId: 'default' });
        await operationsByName.delete_page.handler(remoteCtx, { slug: 'atoms/r-1', expected_revision: r1Snap!.revision });
        const second = await runPhaseSynthesizeConcepts(engine);
        expect(second.status).toBe('ok');
        expect(second.details?.concepts_retired).toEqual(['concepts/remote-retire']);
        expect(await engine.getPage('concepts/remote-retire')).toBeNull();
        expect(await engine.getPage('concepts/remote-human')).not.toBeNull();
      } finally {
        await close();
      }
    }, 60_000);
  });
}
