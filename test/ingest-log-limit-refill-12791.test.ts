/**
 * Red-first PGLite + contract regression tests for Workstream 1B:
 * - #12791: remote get_ingest_log refills past dropped rows (bounded to 1,000) and scopes remotePageAccess under RLS.
 * - Sibling diary-filter callers: entity-card.ts (buildEntityCard), entity-views.ts (entity_timeline / find_conflicts),
 *   and case-insensitive NOT ILIKE on getOntology / findOntologyConflicts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
import { withEnv } from './helpers/with-env.ts';

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

function makeCtx(engine: BrainEngine, overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine,
    config: {},
    logger: noopLogger,
    dryRun: false,
    ...overrides,
  } as unknown as OperationContext;
}

async function seedPage(
  engine: BrainEngine,
  opts: {
    slug: string;
    title: string;
    type: string;
    sourceId?: string;
    compiledTruth?: string;
    effectiveDate?: string | null;
    frontmatter?: Record<string, unknown>;
  },
): Promise<number> {
  const rows = await engine.executeRaw<{ id: number }>(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, effective_date, frontmatter)
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::text::jsonb)
     RETURNING id`,
    [
      opts.sourceId ?? 'default',
      opts.slug,
      opts.type,
      opts.title,
      opts.compiledTruth ?? `# ${opts.title}`,
      opts.effectiveDate ?? null,
      JSON.stringify(opts.frontmatter ?? {}),
    ],
  );
  return Number(rows[0]!.id);
}

describe('Workstream 1B: #12791 get_ingest_log refill & sibling diary visibility (PGLite)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ database_url: '' });
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  test('#12791: remote get_ingest_log refills past 25 dropped rows and interleaved dropped rows', async () => {
    await seedPage(engine, { slug: 'notes/meeting-1', title: 'Meeting 1', type: 'meeting' });
    await seedPage(engine, { slug: 'notes/meeting-2', title: 'Meeting 2', type: 'meeting' });
    // Deleted inbox page is absent from live pages, so rows naming it are dropped for remote readers.
    await engine.logIngest({
      source_id: 'default',
      source_type: 'git_sync',
      source_ref: '/tmp/repo @ 0000001',
      pages_updated: ['notes/meeting-1'],
      summary: 'Sync: meeting-1 visible',
    });
    for (let i = 0; i < 25; i++) {
      await engine.logIngest({
        source_id: 'default',
        source_type: 'git_sync',
        source_ref: `/tmp/repo @ ${String(i + 2).padStart(7, '0')}`,
        pages_updated: ['notes/deleted-inbox'],
        summary: `Sync: inbox edit ${i}`,
      });
    }

    const remoteCtx = makeCtx(engine, { remote: true, sourceId: 'default' });
    const localCtx = makeCtx(engine, { remote: false });

    const remoteDefault = await operationsByName.get_ingest_log.handler(remoteCtx, {}) as Array<{ summary: string; source_ref: string }>;
    expect(remoteDefault.map(r => r.summary)).toEqual(['Sync: meeting-1 visible']);
    expect(remoteDefault[0]!.source_ref).toBe('<local path> @ 0000001');

    const remoteLimit5 = await operationsByName.get_ingest_log.handler(remoteCtx, { limit: 5 }) as Array<{ summary: string }>;
    expect(remoteLimit5.map(r => r.summary)).toEqual(['Sync: meeting-1 visible']);

    const localDefault = await operationsByName.get_ingest_log.handler(localCtx, { limit: 50 }) as Array<{ summary: string }>;
    expect(localDefault.length).toBe(26);

    // Interleaved 30 visible + 30 dropped rows: default limit (20) must return full 20 visible rows.
    for (let i = 0; i < 30; i++) {
      await engine.logIngest({
        source_id: 'default',
        source_type: 'meeting',
        source_ref: `vis-${i}`,
        pages_updated: ['notes/meeting-2'],
        summary: `Visible row ${i}`,
      });
      await engine.logIngest({
        source_id: 'default',
        source_type: 'meeting',
        source_ref: `drop-${i}`,
        pages_updated: ['notes/deleted-inbox'],
        summary: `Dropped row ${i}`,
      });
    }
    const interleaved = await operationsByName.get_ingest_log.handler(remoteCtx, {}) as Array<{ summary: string }>;
    expect(interleaved).toHaveLength(20);
    expect(interleaved[0]!.summary).toBe('Visible row 29');
    expect(interleaved[19]!.summary).toBe('Visible row 10');

    // Bounded cap (1,000 rows): an older visible row buried behind >1,000 dropped rows stops cleanly at the cap.
    await engine.executeRaw(
      `INSERT INTO ingest_log (source_id, source_type, source_ref, pages_updated, summary)
       SELECT 'default', 'git_sync', 'cap-drop-' || g, '["notes/deleted-inbox"]'::jsonb, 'Cap drop ' || g
       FROM generate_series(1, 1005) AS g`,
    );
    const capped = await operationsByName.get_ingest_log.handler(remoteCtx, { limit: 5 }) as Array<{ summary: string }>;
    expect(capped).toEqual([]);
  });

  test('#12791: remote get_ingest_log wraps remotePageAccess in scoped Postgres transaction when RLS binding is on', async () => {
    await withEnv({ GBRAIN_RLS_SCOPE_BINDING: '1' }, async () => {
      let txCount = 0;
      let boundScope = '';
      const fakePg = {
        kind: 'postgres',
        capabilities: new Set(['raw_sql']),
        getConfig: async () => null,
        getIngestLog: async () => [{
          id: 1,
          source_id: 'src-a',
          source_type: 'meeting',
          source_ref: 'meeting-a',
          pages_updated: ['notes/a'],
          summary: 'Scoped ingest row',
          created_at: new Date('2026-06-20T00:00:00Z'),
        }],
        transaction: async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
          txCount += 1;
          const tx = {
            kind: 'postgres',
            capabilities: new Set(['raw_sql']),
            getConfig: async () => null,
            executeRaw: async (sqlText: string, params?: unknown[]) => {
              if (sqlText.includes("set_config('app.scopes'")) {
                boundScope = String(params?.[0] ?? '');
                return [];
              }
              if (sqlText.includes('FROM pages p')) {
                return [{ source_id: 'src-a', slug: 'notes/a', readable: true, accessible: true }];
              }
              return [];
            },
          } as unknown as BrainEngine;
          return fn(tx);
        },
      } as unknown as BrainEngine;

      const rows = await operationsByName.get_ingest_log.handler(
        makeCtx(fakePg, { remote: true, sourceId: 'src-a' }),
        { limit: 5 },
      ) as Array<{ summary: string }>;
      expect(rows.map(r => r.summary)).toEqual(['Scoped ingest row']);
      expect(txCount).toBe(1);
      expect(boundScope).toBe('src-a');
    });
  });

  test('entity-card.ts: remote buildEntityCard excludes mixed-case life/diary timeline rows before LIMIT 5', async () => {
    const dayAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const pubDate = dayAgo(20);
    await seedPage(engine, { slug: 'people/alice-card', title: 'Alice Card', type: 'person', compiledTruth: 'Alice Card is an engineer.' });
    await seedPage(engine, { slug: 'Life/Diary/2026-12-20-note', title: 'Mixed Diary', type: 'diary', compiledTruth: 'Private reflection about Alice Card.' });
    // Seed 1 older public timeline row and 5 newer diary-sourced/diary-event rows so LIMIT 5 fills with diary rows without SQL filtering.
    await engine.addTimelineEntry('people/alice-card', { date: pubDate, source: 'meetings/kickoff', summary: 'public-card-event', detail: '' });
    for (let i = 1; i <= 5; i++) {
      await engine.addTimelineEntry('people/alice-card', {
        date: dayAgo(10 - i),
        source: `Life/Diary/2026-12-1${i}`,
        summary: `diary-card-event-${i}`,
        detail: '',
      });
    }
    await engine.upsertEventProjection({
      depthSlug: 'people/alice-card',
      eventSlug: 'Life/Diary/2026-12-20-note',
      date: dayAgo(1),
      summary: 'diary-card-event-page',
    });

    const remoteCard = await buildEntityCard(engine, 'default', 'people/alice-card', { remote: true });
    expect(remoteCard.found).toBe(true);
    expect(remoteCard.card!.open_threads.map(t => t.text)).toEqual(['public-card-event']);
    expect(remoteCard.card!.last_touched.last_timeline_date?.slice(0, 10)).toBe(pubDate);

    const untrustedCard = await buildEntityCard(engine, 'default', 'people/alice-card', { remote: false, readerRemote: true });
    expect(untrustedCard.found).toBe(true);
    expect(untrustedCard.card!.open_threads.map(t => t.text)).toEqual(['public-card-event']);
    expect(untrustedCard.card!.last_touched.last_timeline_date?.slice(0, 10)).toBe(pubDate);

    const localCard = await buildEntityCard(engine, 'default', 'people/alice-card', { remote: false });
    expect(localCard.found).toBe(true);
    expect(localCard.card!.open_threads.some(t => t.text.includes('diary-card-event'))).toBe(true);
  });

  test('entity-views.ts: remote entity_timeline and find_conflicts exclude mixed-case life/diary before LIMIT', async () => {
    await seedPage(engine, {
      slug: 'people/alice-views',
      title: 'Alice Views',
      type: 'person',
      compiledTruth: 'Alice Views is CEO of Acme Example.',
    });
    await seedPage(engine, {
      slug: 'Life/Diary/2026-06-22',
      title: 'Diary Entry',
      type: 'diary',
      compiledTruth: 'Alice Views moved to Tokyo. Alice Views is CTO of Beta Example.',
    });
    await seedPage(engine, {
      slug: 'meetings/alice-public',
      title: 'Public Meeting',
      type: 'meeting',
      compiledTruth: 'Alice Views works in Austin.',
    });
    await engine.addTimelineEntry('people/alice-views', { date: '2026-06-02', source: 'meetings/alice-public', summary: 'public-view-event', detail: '' });
    await engine.addTimelineEntry('people/alice-views', { date: '2026-06-22', source: 'Life/Diary/2026-06-22', summary: 'diary-view-source-event', detail: '' });
    await engine.addTimelineEntry('Life/Diary/2026-06-22', { date: '2026-06-23', source: 'Life/Diary/2026-06-22', summary: 'Alice Views diary page event', detail: '' });
    await engine.upsertEventProjection({
      depthSlug: 'people/alice-views',
      eventSlug: 'Life/Diary/2026-06-22',
      date: '2026-06-24',
      summary: 'diary-view-event-page',
    });

    await engine.mergeOntologyFact({
      entitySlug: 'people/alice-views',
      dimension: 'city',
      value: 'Austin',
      source: 'meetings/alice-public',
      visibility: 'world',
      validFrom: '2026-06-01T00:00:00Z',
    });
    await engine.mergeOntologyFact({
      entitySlug: 'people/alice-views',
      dimension: 'city',
      value: 'Tokyo',
      source: 'Life/Diary/2026-06-22',
      visibility: 'world',
      validFrom: '2026-06-25T00:00:00Z',
    });

    const remoteCtx = makeCtx(engine, { remote: true, sourceId: 'default' });
    const localCtx = makeCtx(engine, { remote: false });

    // Tight limit: 1 must NOT be filled by newer diary events or diary facts; it must return the public event!
    const remoteTl = await operationsByName.entity_timeline.handler(remoteCtx, { slug: 'people/alice-views', limit: 1 }) as {
      found: boolean;
      events: Array<{ text: string; citation: { page_slug: string | null } }>;
    };
    expect(remoteTl.found).toBe(true);
    expect(remoteTl.events).toHaveLength(1);
    expect(remoteTl.events[0]!.text).toBe('public-view-event');
    expect((remoteTl.events[0]!.citation.page_slug ?? '').toLowerCase().startsWith('life/diary/')).toBe(false);

    // Remote find_conflicts must not report a city conflict whose second value came from Life/Diary/...
    const remoteConf = await operationsByName.find_conflicts.handler(remoteCtx, { slug: 'people/alice-views' }) as {
      found: boolean;
      conflicts: Array<{ attribute: string; values: Array<{ value: string }> }>;
    };
    expect(remoteConf.found).toBe(true);
    expect(remoteConf.conflicts.find(c => c.attribute === 'dimension:city')).toBeUndefined();

    // Direct lookup of a diary page via entity_timeline remotely returns found: false.
    const remoteDiary = await operationsByName.entity_timeline.handler(remoteCtx, { slug: 'Life/Diary/2026-06-22' }) as { found: boolean };
    expect(remoteDiary.found).toBe(false);

    // Local caller preserves diary rows and sees the diary conflict.
    const localConf = await operationsByName.find_conflicts.handler(localCtx, { slug: 'people/alice-views' }) as {
      found: boolean;
      conflicts: Array<{ attribute: string }>;
    };
    expect(localConf.found).toBe(true);
    expect(localConf.conflicts.find(c => c.attribute === 'dimension:city')).toBeDefined();
  });

  test('getOntology & findOntologyConflicts exclude mixed-case Life/Diary/ via case-insensitive SQL NOT ILIKE', async () => {
    await seedPage(engine, { slug: 'people/alice-onto', title: 'Alice Onto', type: 'person' });
    await seedPage(engine, { slug: 'notes/public-review', title: 'Public Review', type: 'note' });
    await seedPage(engine, { slug: 'Life/Diary/2026-06-26', title: 'Diary Onto', type: 'diary' });
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status, confidence, source, source_markdown_slug, valid_from)
       VALUES
         ('default', 'people/alice-onto', 'role: Founder', 'fact', 'world', 'role', 'Founder', 'vh-founder', 'active', 0.7, 'notes/public-review', 'notes/public-review', '2026-06-01T00:00:00Z'),
         ('default', 'people/alice-onto', 'role: Stealth Advisor', 'fact', 'world', 'role', 'Stealth Advisor', 'vh-stealth', 'active', 0.95, 'Life/Diary/2026-06-26', 'Life/Diary/2026-06-26', '2026-06-26T00:00:00Z')`,
    );

    const remoteCtx = makeCtx(engine, { remote: true, sourceId: 'default' });
    const localCtx = makeCtx(engine, { remote: false });

    const remoteOnt = await operationsByName.ontology_get.handler(remoteCtx, { entity: 'people/alice-onto' }) as Array<{ dimension: string; value: string; source: string | null }>;
    expect(remoteOnt).toHaveLength(1);
    expect(remoteOnt[0]!.value).toContain('Founder');
    expect(remoteOnt[0]!.source).toBe('notes/public-review');

    const remoteConflicts = await operationsByName.ontology_conflicts.handler(remoteCtx, {}) as Array<{ entity_slug: string; dimension: string }>;
    expect(remoteConflicts.find(c => c.entity_slug === 'people/alice-onto' && c.dimension === 'role')).toBeUndefined();

    const localOnt = await operationsByName.ontology_get.handler(localCtx, { entity: 'people/alice-onto' }) as Array<{ dimension: string; value: string }>;
    expect(localOnt[0]!.value).toBe('Stealth Advisor');
  });

  test('entity-views factGate excludes page-extracted facts whose diary provenance lives only in context', async () => {
    await seedPage(engine, { slug: 'people/alice-ctx-diary', title: 'Alice Ctx Diary', type: 'person', compiledTruth: 'Alice Ctx Diary profile.' });
    await seedPage(engine, { slug: 'meetings/ctx-pub', title: 'Public Ctx Meeting', type: 'meeting', compiledTruth: 'Alice Ctx Diary lives in Seattle.' });
    await engine.addTimelineEntry('people/alice-ctx-diary', { date: '2026-06-01', source: 'meetings/ctx-pub', summary: 'public-ctx-event', detail: '' });
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status, confidence, source, source_markdown_slug, context, valid_from)
       VALUES
         ('default', 'people/alice-ctx-diary', 'base: Seattle', 'fact', 'world', 'base', 'Seattle', 'vh-sea', 'active', 0.8, 'meetings/ctx-pub', 'meetings/ctx-pub', 'meetings/ctx-pub: settled in Seattle', '2026-06-01T00:00:00Z'),
         ('default', 'people/alice-ctx-diary', 'base: Secret Island', 'fact', 'world', 'base', 'Secret Island', 'vh-isl', 'active', 0.9, 'mcp:put_page', NULL, 'Life/Diary/2026-06-28 — moved to Secret Island', '2026-06-28T00:00:00Z')`,
    );

    const remoteCtx = makeCtx(engine, { remote: true, sourceId: 'default' });
    const tl = await operationsByName.entity_timeline.handler(remoteCtx, { slug: 'people/alice-ctx-diary', limit: 1 }) as {
      found: boolean;
      events: Array<{ text: string }>;
    };
    expect(tl.found).toBe(true);
    expect(tl.events).toHaveLength(1);
    expect(tl.events[0]!.text).not.toContain('Secret Island');

    const conf = await operationsByName.find_conflicts.handler(remoteCtx, { slug: 'people/alice-ctx-diary' }) as {
      found: boolean;
      conflicts: Array<{ attribute: string }>;
    };
    expect(conf.found).toBe(true);
    expect(conf.conflicts.find(c => c.attribute === 'dimension:base')).toBeUndefined();
  });

  test('ontology_dimensions, ontology_get, and ontology_conflicts exclude mixed-case Life/Diary/ entities and dimensions remotely', async () => {
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status, confidence, source, source_markdown_slug, valid_from)
       VALUES
         ('default', 'people/alice-onto', 'diary_only_dim: Secret', 'fact', 'world', 'diary_only_dim', 'Secret', 'vh-dd1', 'active', 0.9, 'Life/Diary/2026-06-26', 'Life/Diary/2026-06-26', '2026-06-26T00:00:00Z'),
         ('default', 'Life/Diary/2026-06-26', 'mood: Grumpy', 'fact', 'world', 'mood', 'Grumpy', 'vh-m1', 'active', 0.8, 'manual', NULL, '2026-06-25T00:00:00Z'),
         ('default', 'Life/Diary/2026-06-26', 'mood: Calm', 'fact', 'world', 'mood', 'Calm', 'vh-m2', 'active', 0.8, 'manual2', NULL, '2026-06-26T00:00:00Z')`,
    );
    const remoteCtx = makeCtx(engine, { remote: true, sourceId: 'default' });
    const dims = await operationsByName.ontology_dimensions.handler(remoteCtx, {}) as Array<{ dimension: string }>;
    expect(dims.find(d => d.dimension === 'diary_only_dim')).toBeUndefined();
    expect(dims.find(d => d.dimension === 'mood')).toBeUndefined();

    const diaryOnt = await operationsByName.ontology_get.handler(remoteCtx, { entity: 'Life/Diary/2026-06-26' }) as Array<unknown>;
    expect(diaryOnt).toEqual([]);

    const confs = await operationsByName.ontology_conflicts.handler(remoteCtx, {}) as Array<{ entity_slug: string }>;
    expect(confs.find(c => c.entity_slug.toLowerCase().startsWith('life/diary/'))).toBeUndefined();
  });
});
