import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  copyMigrationEventTimeline,
  copyMigrationPages,
  copyPageLinksToTarget,
  copyPageToTarget,
  type MigrateManifest,
} from '../src/commands/migrate-engine.ts';
import { copyMigrationNeedsRederive } from '../src/commands/migrate-needs-rederive.ts';
import { withStoredSlug } from '../src/core/utils.ts';
import { writeManualTransitions } from '../src/core/link-temporal-apply.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { Page } from '../src/core/types.ts';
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
  test('copyPageToTarget and copyPageLinksToTarget migrate uppercase and NFD slugs end-to-end on PGLite', async () => {
    const upperSlug = 'notes/Acme-B2-Biz';
    const upperTarget = 'notes/Alice-Ref';
    const upperOrigin = 'notes/Origin-Doc';
    const nfdSlug = 'notes/Cafe\u0301-Guide';
    const nfcTarget = 'notes/caf\u00e9-guide';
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

    await source.addLink(upperSlug, upperTarget, 'works with', 'works_at', 'markdown', upperOrigin, 'team', {
      fromSourceId: 'default',
      toSourceId: 'default',
      originSourceId: 'default',
    });
    await source.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id)
       SELECT f.id, t.id, 'mentions', 'raw legacy link', NULL, o.id
         FROM pages f, pages t, pages o
        WHERE f.slug = $1 AND t.slug = $2 AND o.slug = $3`,
      [upperSlug, nfdSlug, upperOrigin],
    );
    await writeManualTransitions(source, {
      from: upperSlug,
      to: upperTarget,
      linkType: 'works_at',
      sourceId: 'default',
    }, { validFrom: '2024-04-01' });

    const allRefs = await source.listAllPageRefs();
    for (const ref of allRefs) {
      const page = await source.getPage(ref.slug, { sourceId: ref.source_id });
      expect(page).not.toBeNull();
      await copyPageToTarget(source, target, page!);
    }

    let totalLinks = 0;
    for (const ref of allRefs) {
      totalLinks += await copyPageLinksToTarget(source, target, ref);
    }
    expect(totalLinks).toBeGreaterThanOrEqual(2);

    const copiedPage = await target.getPage('notes/acme-b2-biz', { sourceId: 'default' });
    expect(copiedPage).not.toBeNull();
    expect(copiedPage!.slug).toBe('notes/acme-b2-biz');
    expect(new Date(copiedPage!.created_at).toISOString()).toBe(historicalCreated.toISOString());
    expect(new Date(copiedPage!.updated_at).toISOString()).toBe(historicalUpdated.toISOString());

    const copiedChunks = await target.getChunksWithEmbeddings('notes/acme-b2-biz', { sourceId: 'default', includeUnsealed: true });
    expect(copiedChunks).toHaveLength(1);
    expect(copiedChunks[0].chunk_text).toBe('Main body for Acme B2 Biz.');

    expect(await target.getTags('notes/acme-b2-biz', { sourceId: 'default' })).toEqual(['biz-tag']);
    const copiedTimeline = await target.getTimeline('notes/acme-b2-biz', { sourceId: 'default' });
    expect(copiedTimeline.map(t => t.summary)).toContain('Quarterly sync');

    const copiedRaw = await target.getRawData('notes/acme-b2-biz', 'meta', { sourceId: 'default' });
    expect(copiedRaw).toHaveLength(1);
    expect(copiedRaw[0].data).toEqual({ ok: true });

    const aliases = await target.executeRaw<{ slug: string; alias_norm: string }>(
      "SELECT slug, alias_norm FROM page_aliases WHERE source_id = 'default' AND slug = 'notes/acme-b2-biz'",
    );
    expect(aliases.map(a => a.alias_norm)).toContain('b2 alias');

    const projJobs = await target.executeRaw<{ slug: string }>(
      "SELECT j.slug FROM page_projection_jobs j JOIN sources s ON s.incarnation = j.source_incarnation WHERE s.id = 'default' AND j.slug = 'notes/acme-b2-biz'",
    );
    expect(projJobs).toHaveLength(1);

    const copiedNfc = await target.getPage(nfcTarget, { sourceId: 'default' });
    expect(copiedNfc).not.toBeNull();
    expect(copiedNfc!.slug).toBe(nfcTarget);

    const targetLinks = await target.executeRaw<{ from_slug: string; to_slug: string; origin_slug: string | null; link_source: string | null }>(
      `SELECT f.slug AS from_slug, t.slug AS to_slug, o.slug AS origin_slug, l.link_source
         FROM links l
         JOIN pages f ON f.id = l.from_page_id
         JOIN pages t ON t.id = l.to_page_id
         LEFT JOIN pages o ON o.id = l.origin_page_id
        ORDER BY l.id`,
    );
    expect(targetLinks).toEqual([
      { from_slug: 'notes/acme-b2-biz', to_slug: 'notes/alice-ref', origin_slug: 'notes/origin-doc', link_source: 'markdown' },
      { from_slug: 'notes/acme-b2-biz', to_slug: nfcTarget, origin_slug: 'notes/origin-doc', link_source: null },
    ]);

    const manualTransitions = await target.executeRaw<{ from_slug: string; to_slug: string; producer: string }>(
      `SELECT f.slug AS from_slug, t.slug AS to_slug, lt.producer
         FROM link_transitions lt
         JOIN pages f ON f.id = lt.from_page_id
         JOIN pages t ON t.id = lt.to_page_id`,
    );
    expect(manualTransitions).toEqual([
      { from_slug: 'notes/acme-b2-biz', to_slug: 'notes/alice-ref', producer: 'manual' },
    ]);
  });

  test('source reads stay on stored spelling while every target write uses normalized slug', async () => {
    const sourceReads: string[] = [];
    const targetWrites: string[] = [];
    const page: Page = {
      id: 1,
      slug: 'notes/B2-Biz',
      type: 'note',
      title: 'B2 Biz',
      compiled_truth: 'body',
      timeline: '',
      frontmatter: { aliases: ['B2'] },
      source_id: 'default',
      created_at: new Date('2025-01-01T00:00:00Z'),
      updated_at: new Date('2025-01-02T00:00:00Z'),
    };
    const fakeSource = {
      executeRaw: async (_sql: string, params?: unknown[]) => {
        if (typeof params?.[0] === 'string') sourceReads.push(params[0]);
        return [];
      },
      getChunksWithEmbeddings: async (slug: string) => {
        sourceReads.push(slug);
        return [{ chunk_index: 0, chunk_text: 'x', chunk_source: 'compiled_truth', embedding: null, model: 'm', token_count: 1 }];
      },
      getTags: async (slug: string) => { sourceReads.push(slug); return ['tag-a']; },
      getTimeline: async (slug: string) => { sourceReads.push(slug); return [{ date: '2025-01-01', source: 's', summary: 'sum', detail: 'det' }]; },
      getRawData: async (slug: string) => { sourceReads.push(slug); return [{ source: 'raw', data: { a: 1 } }]; },
    } as unknown as BrainEngine;

    const fakeTarget = {
      putPage: async (slug: string) => { targetWrites.push(`putPage:${slug}`); return page; },
      setPageAliases: async (slug: string) => { targetWrites.push(`aliases:${slug}`); },
      executeRaw: async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE pages')) targetWrites.push(`timestamps:${params?.[2]}`);
        if (sql.includes('DELETE FROM timeline_entries')) targetWrites.push(`delTimeline:${params?.[0]}`);
        return [];
      },
      upsertChunks: async (slug: string) => { targetWrites.push(`chunks:${slug}`); },
      addTag: async (slug: string) => { targetWrites.push(`tag:${slug}`); },
      addTimelineEntry: async (slug: string) => { targetWrites.push(`timeline:${slug}`); return true; },
      putRawData: async (slug: string) => { targetWrites.push(`raw:${slug}`); },
      queuePageProjectionJob: async (_src: string, slug: string) => { targetWrites.push(`proj:${slug}`); },
    } as unknown as BrainEngine;

    await copyPageToTarget(fakeSource, fakeTarget, page);

    expect(sourceReads.every(s => s === 'notes/B2-Biz')).toBe(true);
    expect(targetWrites).toEqual([
      'putPage:notes/b2-biz',
      'aliases:notes/b2-biz',
      'timestamps:notes/b2-biz',
      'chunks:notes/b2-biz',
      'tag:notes/b2-biz',
      'delTimeline:notes/b2-biz',
      'timeline:notes/b2-biz',
      'raw:notes/b2-biz',
      'proj:notes/b2-biz',
    ]);
  });

  test('copyMigrationPages detects case-colliding source slugs in the same source without silent overwrite', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-migrate-collision-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await withStoredSlug('notes/Foo', () =>
          source.putPage('notes/Foo', { type: 'note', title: 'Upper Foo', compiled_truth: 'Upper body', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
        );
        await source.putPage('notes/foo', { type: 'note', title: 'Lower Foo', compiled_truth: 'Lower body', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await source.putPage('notes/safe', { type: 'note', title: 'Safe', compiled_truth: 'Safe body', timeline: '', frontmatter: {} }, { sourceId: 'default' });

        const refs = await source.listAllPageRefs();
        const manifest: MigrateManifest = { completed_slugs: [], target_engine: 'pglite', started_at: new Date().toISOString() };
        const rowCounts = { chunks: 0, tags: 0, timeline_entries: 0, raw_data: 0 };

        const result = await copyMigrationPages(source, target, refs, manifest, rowCounts, noopProgress);

        expect(result.migrated).toBe(1);
        expect(result.failures.map(f => f.slug).sort()).toEqual(['notes/Foo', 'notes/foo']);
        for (const f of result.failures) {
          expect(f.reason).toContain('notes/foo');
          expect(f.reason.toLowerCase()).toContain('collision');
        }
        expect(await target.getPage('notes/foo', { sourceId: 'default' })).toBeNull();
        expect(await target.getPage('notes/safe', { sourceId: 'default' })).not.toBeNull();
        expect(manifest.completed_slugs).toEqual(['notes/safe']);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('same normalized slug in different sources does not collide', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-migrate-multi-source-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await source.executeRaw("INSERT INTO sources (id, name) VALUES ('source-b', 'Source B') ON CONFLICT (id) DO NOTHING");
        await target.executeRaw("INSERT INTO sources (id, name) VALUES ('source-b', 'Source B') ON CONFLICT (id) DO NOTHING");

        await withStoredSlug('notes/Foo', () =>
          source.putPage('notes/Foo', { type: 'note', title: 'Default Foo', compiled_truth: 'Default body', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
        );
        await source.putPage('notes/foo', { type: 'note', title: 'Source B Foo', compiled_truth: 'Source B body', timeline: '', frontmatter: {} }, { sourceId: 'source-b' });

        const refs = await source.listAllPageRefs();
        const manifest: MigrateManifest = { completed_slugs: [], target_engine: 'pglite', started_at: new Date().toISOString() };
        const rowCounts = { chunks: 0, tags: 0, timeline_entries: 0, raw_data: 0 };

        const result = await copyMigrationPages(source, target, refs, manifest, rowCounts, noopProgress);

        expect(result.failures).toEqual([]);
        expect(result.migrated).toBe(2);
        expect((await target.getPage('notes/foo', { sourceId: 'default' }))?.title).toBe('Default Foo');
        expect((await target.getPage('notes/foo', { sourceId: 'source-b' }))?.title).toBe('Source B Foo');
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('copyMigrationPages detects collision against an already-completed spelling via allRefs on resume', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-migrate-resume-collision-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await withStoredSlug('notes/Foo', () =>
          source.putPage('notes/Foo', { type: 'note', title: 'Upper Foo', compiled_truth: 'Upper body', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
        );
        await source.putPage('notes/foo', { type: 'note', title: 'Lower Foo', compiled_truth: 'Lower body', timeline: '', frontmatter: {} }, { sourceId: 'default' });
        await target.putPage('notes/foo', { type: 'note', title: 'Upper Foo', compiled_truth: 'Upper body', timeline: '', frontmatter: {} }, { sourceId: 'default' });

        const allRefs = await source.listAllPageRefs();
        const remaining = allRefs.filter(r => r.slug === 'notes/foo');
        const manifest: MigrateManifest = { completed_slugs: ['notes/Foo'], target_engine: 'pglite', started_at: new Date().toISOString() };
        const rowCounts = { chunks: 0, tags: 0, timeline_entries: 0, raw_data: 0 };

        const result = await copyMigrationPages(source, target, remaining, manifest, rowCounts, noopProgress, allRefs);
        expect(result.migrated).toBe(0);
        expect(result.failures).toHaveLength(1);
        expect(result.failures[0].slug).toBe('notes/foo');
        expect((await target.getPage('notes/foo', { sourceId: 'default' }))?.title).toBe('Upper Foo');
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('copyMigrationEventTimeline and copyMigrationNeedsRederive resolve uppercase source slugs on normalized target', async () => {
    const entitySlug = 'people/Alice-Example';
    const eventSlug = 'events/2025-Launch-Day';

    await withStoredSlug(entitySlug, () =>
      source.putPage(entitySlug, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice notes.', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
    );
    await withStoredSlug(eventSlug, () =>
      source.putPage(eventSlug, { type: 'event', title: 'Launch Day', compiled_truth: 'Launched v1.', timeline: '', frontmatter: {} }, { sourceId: 'default' }),
    );
    await source.executeRaw(
      `INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id)
       SELECT p.id, '2025-05-01'::date, 'life-chronicle:event:1', 'Shipped v1', 'All green', ep.id
         FROM pages p, pages ep
        WHERE p.slug = $1 AND ep.slug = $2`,
      [entitySlug, eventSlug],
    );
    await source.executeRaw(
      `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason)
       SELECT 'pages', id::text, 'default', 'test-rederive'
         FROM pages WHERE slug = $1`,
      [entitySlug],
    );

    for (const ref of await source.listAllPageRefs()) {
      const page = await source.getPage(ref.slug, { sourceId: ref.source_id });
      await copyPageToTarget(source, target, page!);
    }

    const copiedEvents = await copyMigrationEventTimeline(source, target);
    expect(copiedEvents).toBe(1);

    const copiedMarks = await copyMigrationNeedsRederive(source, target);
    expect(copiedMarks).toBe(1);

    const targetMarks = await target.executeRaw<{ slug: string; reason: string }>(
      `SELECT p.slug, nr.reason FROM needs_rederive nr JOIN pages p ON p.id::text = nr.derived_id WHERE nr.derived_table = 'pages'`,
    );
    expect(targetMarks).toEqual([{ slug: 'people/alice-example', reason: 'test-rederive' }]);
  });
});
