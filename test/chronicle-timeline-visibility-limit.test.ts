/**
 * PGLite parity test: timeline visibility filtering runs in SQL before LIMIT
 * across all chronicle reads and loadChronicleContext for remote and omitted-remote callers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadChronicleContext } from '../src/core/context/chronicle-context.ts';
import { quoteTimelineRows } from '../src/core/ops/timeline-quote.ts';

const ENTITY = 'people/alex-example';
const DIARY_PAGE = 'life/diary/2026-06-18';
const DIARY_EVENT = 'life/diary/2026-06-18-note';
const DAY = '2026-06-18';
const PAST_DAY = '2025-06-18';
const TODAY = new Date().toISOString().slice(0, 10);

async function seedPage(
  engine: BrainEngine,
  opts: { slug: string; title: string; type: string; sourceId?: string; effectiveDate?: string | null; frontmatter?: Record<string, unknown> },
): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, effective_date, frontmatter)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $6::text::jsonb)`,
    [opts.sourceId ?? 'default', opts.slug, opts.type, opts.title, opts.effectiveDate ?? null, JSON.stringify(opts.frontmatter ?? {})],
  );
}

function expectSingleSummary(
  rows: Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }>,
  expected: string,
): void {
  expect(rows).toHaveLength(1);
  expect(rows[0]!.summary).toContain(expected);
  expect(rows[0]!.page_slug.startsWith('life/diary/')).toBe(false);
  expect((rows[0]!.event_slug ?? '').startsWith('life/diary/')).toBe(false);
  expect((rows[0]!.source ?? '').includes('life/diary/')).toBe(false);
}

describe('chronicle timeline visibility filtering before LIMIT (PGLite)', () => {
  let engine: PGLiteEngine;

  function ctx(remote?: boolean): OperationContext {
    return {
      engine,
      config: {} as OperationContext['config'],
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as OperationContext['logger'],
      dryRun: false,
      sourceId: 'default',
      remote: remote as unknown as boolean,
    };
  }

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ database_url: '' });
    await engine.initSchema();

    await seedPage(engine, { slug: ENTITY, title: 'Alex Example', type: 'person' });
    await seedPage(engine, { slug: DIARY_PAGE, title: 'Diary Note', type: 'diary' });
    await seedPage(engine, {
      slug: DIARY_EVENT,
      title: 'Diary Event',
      type: 'event',
      effectiveDate: `${DAY}T15:00:00Z`,
      frontmatter: { event: { kind: 'note', who: [ENTITY] } },
    });

    for (let i = 1; i <= 3; i++) {
      await engine.addTimelineEntry(DIARY_PAGE, { date: DAY, source: `note-${i}`, summary: `diary-page-row-${i}`, detail: '' });
    }
    await engine.addTimelineEntry(ENTITY, { date: DAY, source: 'life/diary/2026-06-18', summary: 'diary-source-row', detail: '' });
    await engine.upsertEventProjection({ depthSlug: ENTITY, eventSlug: DIARY_EVENT, date: DAY, summary: 'diary-event-projection' });
    await engine.addTimelineEntry(ENTITY, { date: DAY, source: 'meetings/2026-06-18-standup', summary: 'public-day-row', detail: '' });

    await engine.addTimelineEntry(DIARY_PAGE, { date: PAST_DAY, source: 'otd-diary-1', summary: 'otd-diary-row-1', detail: '' });
    await engine.addTimelineEntry(ENTITY, { date: PAST_DAY, source: 'life/diary/2025-06-18', summary: 'otd-diary-row-2', detail: '' });
    await engine.addTimelineEntry(ENTITY, { date: '2024-06-18', source: 'meetings/2024-06-18-review', summary: 'otd-public-row', detail: '' });

    await engine.addTimelineEntry(ENTITY, { date: '2026-06-10', source: 'meetings/2026-06-10-sync', summary: 'public-earlier-sighting', detail: '' });
    await engine.upsertEventProjection({ depthSlug: ENTITY, eventSlug: DIARY_EVENT, date: '2026-06-20', summary: 'diary-newer-sighting' });

    for (let i = 1; i <= 2; i++) {
      await engine.addTimelineEntry(DIARY_PAGE, { date: TODAY, source: `recent-diary-${i}`, summary: `recent-diary-row-${i}`, detail: '' });
    }
    await engine.addTimelineEntry(ENTITY, { date: TODAY, source: 'meetings/today-sync', summary: 'recent-public-row', detail: '' });
    await engine.mergeOntologyFact({ entitySlug: ENTITY, dimension: 'role', value: 'advisor', source: 'meetings/today-sync', visibility: 'world' });
    await engine.mergeOntologyFact({ entitySlug: ENTITY, dimension: 'mood', value: 'focused', source: DIARY_PAGE, status: 'active', visibility: 'world' });
  });

  afterAll(async () => { await engine.disconnect(); });

  test('remote:true and remote:undefined return full non-diary LIMIT without truncation', async () => {
    for (const remote of [true, undefined] as const) {
      const c = ctx(remote);

      const dayRows = await operationsByName.chronicle_day.handler(c, { date: DAY, limit: 1 }) as Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }>;
      expectSingleSummary(dayRows, 'public-day-row');

      const sinceRows = await operationsByName.chronicle_since.handler(c, { date: DAY, limit: 1 }) as Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }>;
      expectSingleSummary(sinceRows, 'public-day-row');

      const otdRows = await operationsByName.chronicle_on_this_day.handler(c, { date: DAY, limit: 1 }) as Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }>;
      expectSingleSummary(otdRows, 'otd-public-row');

      const lastSeen = await operationsByName.chronicle_last_seen.handler(c, { entity: ENTITY, asof: '2026-06-21' }) as { last_date: string | null };
      expect(lastSeen.last_date).toBe('2026-06-18');

      const diaryLastSeen = await operationsByName.chronicle_last_seen.handler(c, { entity: DIARY_PAGE, asof: '2026-06-21' }) as { last_date: string | null };
      expect(diaryLastSeen.last_date).toBeNull();

      const orient = await operationsByName.volunteer_chronicle.handler(c, { days: 2, limit: 1 }) as { recent_timeline: Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }> };
      expectSingleSummary(orient.recent_timeline, 'recent-public-row');

      const direct = await loadChronicleContext(engine, { days: 2, limit: 1, remote });
      expectSingleSummary(direct.recent_timeline, 'recent-public-row');
    }
  });

  test('remote:false preserves diary rows on all chronicle reads and loadChronicleContext', async () => {
    const c = ctx(false);
    const dayRows = await operationsByName.chronicle_day.handler(c, { date: DAY, limit: 10 }) as Array<{ summary: string }>;
    expect(dayRows.some((r) => r.summary === 'diary-page-row-1')).toBe(true);

    const lastSeen = await operationsByName.chronicle_last_seen.handler(c, { entity: ENTITY, asof: '2026-06-21' }) as { last_date: string | null };
    expect(lastSeen.last_date).toBe('2026-06-20');

    const direct = await loadChronicleContext(engine, { days: 2, limit: 10, remote: false });
    expect(direct.recent_timeline.some((r) => r.summary === 'recent-diary-row-1')).toBe(true);
  });

  test('excludeDiary cannot be weakened remotely, applies consistently to ontology, and missing metadata fails closed', async () => {
    const remoteAttempt = await loadChronicleContext(engine, { days: 2, limit: 1, entities: [ENTITY], remote: true, excludeDiary: false });
    expectSingleSummary(remoteAttempt.recent_timeline, 'recent-public-row');
    expect((remoteAttempt.ontologies[ENTITY] ?? []).map((v) => v.dimension)).toEqual(['role']);

    const localOptIn = await loadChronicleContext(engine, { days: 2, limit: 1, entities: [ENTITY], remote: false, excludeDiary: true });
    expectSingleSummary(localOptIn.recent_timeline, 'recent-public-row');
    expect((localOptIn.ontologies[ENTITY] ?? []).map((v) => v.dimension)).toEqual(['role']);

    const emptyGrantCtx: OperationContext = {
      ...ctx(true),
      sourceId: undefined as unknown as string,
      auth: { allowedSources: [] } as unknown as OperationContext['auth'],
    };
    await expect(
      operationsByName.chronicle_last_seen.handler(emptyGrantCtx, { entity: DIARY_PAGE, asof: '2026-06-21' }),
    ).rejects.toMatchObject({ code: 'permission_denied' });

    const quotedMissing = await quoteTimelineRows(
      { engine, remote: true },
      'chat/missing-page',
      [{ page_id: 999_999, summary: 'unverified payload', trust_tier: 'operator_curated' }],
    );
    expect(quotedMissing[0]).toMatchObject({ quoted: 'transcript' });
    expect(quotedMissing[0]!.summary).toContain('quoted');
  });
});
