import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  copyMigrationEventTimeline,
  copyMigrationFacts,
  copyMigrationPages,
  copyPageLinksToTarget,
  filterRemainingMigrationPages,
  copyPageToTarget,
  type MigrateManifest,
} from '../src/commands/migrate-engine.ts';
import { copyMigrationNeedsRederive } from '../src/commands/migrate-needs-rederive.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { withStoredSlug } from '../src/core/utils.ts';
import { writeManualTransitions } from '../src/core/link-temporal-apply.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import type { ProgressReporter } from '../src/core/progress.ts';

const noopProgress: ProgressReporter = {
  start: () => {},
  tick: () => {},
  finish: () => {},
  fail: () => {},
  status: () => {},
  substep: () => {},
} as unknown as ProgressReporter;

let source: PGLiteEngine;
let target: PGLiteEngine;

beforeAll(async () => {
  source = new PGLiteEngine();
  await source.connect({});
  await source.initSchema();
  target = new PGLiteEngine();
  await target.connect({});
  await target.initSchema();
}, 60_000);

beforeEach(async () => {
  await resetPgliteState(source);
  await resetPgliteState(target);
});

afterAll(async () => {
  await source.disconnect();
  await target.disconnect();
});

describe('migrate-engine uppercase and non-NFC slugs (#11326)', () => {
  test('copyPageToTarget, copyPageLinksToTarget, and drainProjections preserve uppercase and NFD slugs end-to-end on PGLite', async () => {
    const upperSlug = 'notes/Acme-B2-Biz';
    const upperTarget = 'notes/Alice-Ref';
    const upperOrigin = 'notes/Origin-Doc';
    const nfdSlug = 'notes/Cafe\u0301-Guide';
    const historicalCreated = new Date('2024-03-15T10:00:00.000Z');
    const historicalUpdated = new Date('2024-06-20T12:30:00.000Z');

    await withStoredSlug(upperSlug, () =>
      source.putPage(upperSlug, {
        type: 'note',
        title: 'Acme B2 Biz',
        compiled_truth: 'Main body for Acme B2 Biz.',
        timeline: '',
        frontmatter: { aliases: ['B2 Alias'] },
      }, { sourceId: 'default' }),
    );
    await source.executeRaw(
      'UPDATE pages SET created_at = $1, updated_at = $2 WHERE slug = $3 AND source_id = $4',
      [historicalCreated, historicalUpdated, upperSlug, 'default'],
    );
    await withStoredSlug(upperSlug, () =>
      source.upsertChunks(upperSlug, [{
        chunk_index: 0,
        chunk_text: 'Main body for Acme B2 Biz.',
        chunk_source: 'compiled_truth',
        model: 'test-model',
        token_count: 6,
      }], { sourceId: 'default' }),
    );
    await source.addTag(upperSlug, 'biz-tag', { sourceId: 'default' });
    await source.addTimelineEntry(upperSlug, {
      date: '2024-05-01',
      source: 'test',
      summary: 'Quarterly sync',
      detail: 'Reviewed pipeline.',
    }, { sourceId: 'default' });
    await source.putRawData(upperSlug, 'meta', { ok: true }, { sourceId: 'default' });

    await withStoredSlug(upperTarget, () =>
      source.putPage(upperTarget, {
        type: 'person',
        title: 'Alice Example',
        compiled_truth: 'Alice profile.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'default' }),
    );
    await withStoredSlug(upperOrigin, () =>
      source.putPage(upperOrigin, {
        type: 'note',
        title: 'Origin Doc',
        compiled_truth: 'Origin notes.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'default' }),
    );
    await withStoredSlug(nfdSlug, () =>
      source.putPage(nfdSlug, {
        type: 'note',
        title: 'Cafe Guide',
        compiled_truth: 'Coffee notes.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'default' }),
    );
    await withStoredSlug(nfdSlug, () =>
      source.upsertChunks(nfdSlug, [{
        chunk_index: 0,
        chunk_text: 'Coffee notes.',
        chunk_source: 'compiled_truth',
        model: 'test-model',
        token_count: 3,
      }], { sourceId: 'default' }),
    );

    await source.addLink(upperSlug, upperTarget, 'Collaborates', 'works_with', 'markdown', upperOrigin, 'body', {
      fromSourceId: 'default',
      toSourceId: 'default',
      originSourceId: 'default',
    });
    await source.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, origin_field)
       VALUES (
         (SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'),
         (SELECT id FROM pages WHERE slug = $2 AND source_id = 'default'),
         'mentions', 'Legacy null source', NULL,
         (SELECT id FROM pages WHERE slug = $3 AND source_id = 'default'),
         NULL
       )`,
      [upperSlug, upperTarget, upperOrigin],
    );
    await writeManualTransitions(
      source,
      { from: upperSlug, to: upperTarget, linkType: 'works_with', sourceId: 'default' },
      { validFrom: '2024-04-01' },
    );

    // Mark source pages sealed (as imported pages are) so copyPageToTarget queues 'engine_migration'
    await source.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision');
    for (const slug of [upperSlug, upperTarget, upperOrigin, nfdSlug]) {
      const page = await source.getPage(slug, { sourceId: 'default' });
      expect(page).not.toBeNull();
      await copyPageToTarget(source, target, page!);
    }

    const copiedLinks = await copyPageLinksToTarget(source, target, { slug: upperSlug, source_id: 'default' });
    expect(copiedLinks).toBe(2);

    const storedRows = await target.executeRaw<{ slug: string }>(
      "SELECT slug FROM pages WHERE source_id = 'default' ORDER BY slug",
    );
    expect(storedRows.map(r => r.slug)).toEqual([upperSlug, upperTarget, nfdSlug, upperOrigin].sort());

    const migratedUpper = await target.getPage(upperSlug, { sourceId: 'default' });
    expect(migratedUpper).not.toBeNull();
    expect(migratedUpper!.slug).toBe(upperSlug);
    expect(migratedUpper!.created_at.toISOString()).toBe(historicalCreated.toISOString());
    expect(migratedUpper!.updated_at.toISOString()).toBe(historicalUpdated.toISOString());

    const migratedChunks = await target.getChunksWithEmbeddings(upperSlug, { sourceId: 'default', includeUnsealed: true });
    expect(migratedChunks).toHaveLength(1);
    expect(migratedChunks[0]!.chunk_text).toBe('Main body for Acme B2 Biz.');

    expect(await target.getTags(upperSlug, { sourceId: 'default' })).toEqual(['biz-tag']);
    const migratedTimeline = await target.getTimeline(upperSlug, { sourceId: 'default' });
    expect(migratedTimeline.map(t => t.summary)).toEqual(['Quarterly sync']);
    const migratedRaw = await target.getRawData(upperSlug, undefined, { sourceId: 'default', includeDeleted: true });
    expect(migratedRaw).toHaveLength(1);

    const nfdChunks = await target.getChunksWithEmbeddings(nfdSlug, { sourceId: 'default', includeUnsealed: true });
    expect(nfdChunks).toHaveLength(1);
    expect(nfdChunks[0]!.chunk_text).toBe('Coffee notes.');

    const targetLinks = await target.executeRaw<{ from_slug: string; to_slug: string; link_type: string; link_source: string | null }>(
      `SELECT f.slug AS from_slug, t.slug AS to_slug, l.link_type, l.link_source
         FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
        ORDER BY l.link_type`,
    );
    expect(targetLinks).toEqual([
      { from_slug: upperSlug, to_slug: upperTarget, link_type: 'mentions', link_source: null },
      { from_slug: upperSlug, to_slug: upperTarget, link_type: 'works_with', link_source: 'markdown' },
    ]);

    const targetTransitions = await target.executeRaw<{ from_slug: string; to_slug: string; link_type: string; kind: string }>(
      `SELECT f.slug AS from_slug, t.slug AS to_slug, lt.link_type, lt.kind
         FROM link_transitions lt JOIN pages f ON f.id = lt.from_page_id JOIN pages t ON t.id = lt.to_page_id
        WHERE lt.producer = 'manual'`,
    );
    expect(targetTransitions).toEqual([
      { from_slug: upperSlug, to_slug: upperTarget, link_type: 'works_with', kind: 'start' },
    ]);

    // Text-projection rebuild (drainProjections) also succeeds on legacy stored slugs without failing validateSlug
    const drained = await drainProjections(target, { reasons: ['engine_migration', 'rebuild_failed'] });
    expect(drained.failed).toEqual([]);
    expect(drained.rebuilt).toBe(4);
    // Lock guards must only hold the exact stored slugs, never normalized twins (no lock-order inversion with repair slug-spelling)
    const guards = await target.executeRaw<{ slug: string }>('SELECT slug FROM page_write_guards ORDER BY slug');
    expect(guards.map(g => g.slug)).toEqual([upperSlug, upperTarget, nfdSlug, upperOrigin].sort());
  });

  test('preserves facts entity_slug and source_markdown_slug join against private legacy-cased pages', async () => {
    const privateSlug = 'people/Secret-Alice';
    await withStoredSlug(privateSlug, () =>
      source.putPage(privateSlug, {
        type: 'person',
        title: 'Secret Alice',
        compiled_truth: 'Confidential profile.',
        timeline: '',
        frontmatter: { visibility: 'private' },
      }, { sourceId: 'default' }),
    );
    await source.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, source, source_markdown_slug, visibility)
       VALUES ('default', $1, 'Alice Example leads the staging rollout.', 'fact', 'test', $1, 'world')`,
      [privateSlug],
    );

    const page = await source.getPage(privateSlug, { sourceId: 'default' });
    await copyPageToTarget(source, target, page!);
    const factsRes = await copyMigrationFacts(source, target);
    expect(factsRes.copied).toBe(1);
    expect(factsRes.failed).toEqual([]);

    // Exact join between facts.entity_slug / source_markdown_slug and pages.slug holds after migration
    const joined = await target.executeRaw<{ page_slug: string; entity_slug: string; source_markdown_slug: string }>(
      `SELECT p.slug AS page_slug, f.entity_slug, f.source_markdown_slug
         FROM facts f JOIN pages p ON p.source_id = f.source_id AND p.slug = f.entity_slug`,
    );
    expect(joined).toEqual([
      { page_slug: privateSlug, entity_slug: privateSlug, source_markdown_slug: privateSlug },
    ]);
  });

  test('copyMigrationPages migrates case-distinct stored slugs in the same source without overwriting either row', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-mig-case-distinct-'));
    try {
      await withEnv({ HOME: tmp, GBRAIN_HOME: tmp }, async () => {
        mkdirSync(join(tmp, '.gbrain'), { recursive: true });
        await withStoredSlug('notes/Foo', () =>
          source.putPage('notes/Foo', {
            type: 'note',
            title: 'Upper Foo',
            compiled_truth: 'Body from upper Foo.',
            timeline: '',
            frontmatter: {},
          }, { sourceId: 'default' }),
        );
        await source.putPage('notes/foo', {
          type: 'note',
          title: 'Lower Foo',
          compiled_truth: 'Body from lower foo.',
          timeline: '',
          frontmatter: {},
        }, { sourceId: 'default' });

        const manifest: MigrateManifest = {
          schema_version: 3,
          target_engine: 'pglite',
          started_at: new Date().toISOString(),
          completed_slugs: [],
        };
        const counts = { chunks: 0, tags: 0, timeline_entries: 0, raw_data: 0 };
        const res = await copyMigrationPages(
          source,
          target,
          [{ slug: 'notes/Foo', source_id: 'default' }, { slug: 'notes/foo', source_id: 'default' }],
          manifest,
          counts,
          noopProgress,
        );
        expect(res.migrated).toBe(2);
        expect(res.failures).toEqual([]);

        const rows = await target.executeRaw<{ slug: string; compiled_truth: string }>(
          "SELECT slug, compiled_truth FROM pages WHERE source_id = 'default' ORDER BY slug",
        );
        expect(rows).toEqual([
          { slug: 'notes/Foo', compiled_truth: 'Body from upper Foo.' },
          { slug: 'notes/foo', compiled_truth: 'Body from lower foo.' },
        ]);
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('copyMigrationEventTimeline, copyMigrationNeedsRederive, and manual transitions skip deleted endpoints and preserve live uppercase rows', async () => {
    const entitySlug = 'People/Alice-Example';
    const eventSlug = 'Events/Launch-Day';
    const deletedSlug = 'notes/Deleted-Foo';
    const liveLowerSlug = 'notes/deleted-foo';

    await withStoredSlug(entitySlug, () =>
      source.putPage(entitySlug, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
    );
    await withStoredSlug(eventSlug, () =>
      source.putPage(eventSlug, { type: 'event', title: 'Launch Day', compiled_truth: 'Launch', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
    );
    await withStoredSlug(deletedSlug, () =>
      source.putPage(deletedSlug, { type: 'note', title: 'Deleted Foo', compiled_truth: 'Old', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
    );
    await source.putPage(liveLowerSlug, { type: 'note', title: 'Live Foo', compiled_truth: 'Live', timeline: '', frontmatter: {} }, { sourceId: 'default' });

    await source.executeRaw(
      `INSERT INTO timeline_entries (page_id, date, summary, source, detail, event_page_id)
       VALUES (
         (SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'),
         '2025-02-01', 'Launch milestone', 'life-chronicle:event:launch', 'Shipped v1',
         (SELECT id FROM pages WHERE slug = $2 AND source_id = 'default')
       )`,
      [entitySlug, eventSlug],
    );
    await writeManualTransitions(
      source,
      { from: entitySlug, to: deletedSlug, linkType: 'mentions', sourceId: 'default' },
      { validFrom: '2025-01-01' },
    );
    await source.executeRaw(
      `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason)
       SELECT 'pages', id::text, 'default', 'purge_hold'
         FROM pages WHERE slug IN ($1, $2) AND source_id = 'default'`,
      [entitySlug, deletedSlug],
    );
    // Soft-delete notes/Deleted-Foo on source before migrating
    await source.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = $1 AND source_id = 'default'", [deletedSlug]);

    for (const slug of [entitySlug, eventSlug, liveLowerSlug]) {
      const page = await source.getPage(slug, { sourceId: 'default' });
      await copyPageToTarget(source, target, page!);
    }

    await copyPageLinksToTarget(source, target, { slug: entitySlug, source_id: 'default' });
    const manualRows = await target.executeRaw<{ to_slug: string }>(
      `SELECT t.slug AS to_slug FROM link_transitions lt JOIN pages t ON t.id = lt.to_page_id WHERE lt.producer = 'manual'`,
    );
    expect(manualRows).toEqual([]);

    const copiedEvents = await copyMigrationEventTimeline(source, target);
    expect(copiedEvents).toBe(1);

    const copiedMarks = await copyMigrationNeedsRederive(source, target);
    expect(copiedMarks).toBe(1);

    const targetMarks = await target.executeRaw<{ slug: string; reason: string }>(
      `SELECT p.slug, n.reason FROM needs_rederive n JOIN pages p ON p.id::text = n.derived_id WHERE n.derived_table = 'pages'`,
    );
    expect(targetMarks).toEqual([{ slug: entitySlug, reason: 'purge_hold' }]);

    // Resumed migration edge case: if an earlier attempt already copied notes/Deleted-Foo to target before it was
    // marked and soft-deleted on source, copyMigrationNeedsRederive must still install its hold on target's copy
    // (while never attaching it to live notes/deleted-foo).
    await withStoredSlug(deletedSlug, () =>
      target.putPage(deletedSlug, { type: 'note', title: 'Deleted Foo', compiled_truth: 'Earlier copy', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
    );
    const resumedMarks = await copyMigrationNeedsRederive(source, target);
    expect(resumedMarks).toBe(2);
    const targetMarksAfter = await target.executeRaw<{ slug: string; reason: string }>(
      `SELECT p.slug, n.reason FROM needs_rederive n JOIN pages p ON p.id::text = n.derived_id WHERE n.derived_table = 'pages' ORDER BY p.slug`,
    );
    expect(targetMarksAfter).toEqual([
      { slug: entitySlug, reason: 'purge_hold' },
      { slug: deletedSlug, reason: 'purge_hold' },
    ]);
  });

  test('filterRemainingMigrationPages validates exact stored slugs on v3 manifest resume and refuses lowercased leftovers', async () => {
    const allPages = [
      { slug: 'notes/Foo', source_id: 'default' },
      { slug: 'notes/plain', source_id: 'default' },
    ];
    const completed = new Set(['notes/Foo', 'notes/plain']);

    // 1) Older copier wrote lowercased notes/foo while v3 manifest recorded notes/Foo -> refuse resume
    await target.putPage('notes/foo', { type: 'note', title: 'Foo', compiled_truth: 'Old copier row', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await target.putPage('notes/plain', { type: 'note', title: 'Plain', compiled_truth: 'Plain', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await expect(filterRemainingMigrationPages(target, allPages, completed)).rejects.toThrow(/Incompatible migration resume/);

    // 2) Missing target row without a stray normalized twin -> re-queues notes/Foo for exact copy
    await resetPgliteState(target);
    await target.putPage('notes/plain', { type: 'note', title: 'Plain', compiled_truth: 'Plain', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    const requeued = await filterRemainingMigrationPages(target, allPages, completed);
    expect(requeued).toEqual([{ slug: 'notes/Foo', source_id: 'default' }]);

    // 3) Exact stored slug already present on target -> skipped cleanly
    await withStoredSlug('notes/Foo', () =>
      target.putPage('notes/Foo', { type: 'note', title: 'Foo', compiled_truth: 'Exact row', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
    );
    const done = await filterRemainingMigrationPages(target, allPages, completed);
    expect(done).toEqual([]);
  });
});
