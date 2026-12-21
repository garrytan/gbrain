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
import { withScopedEngineRead } from '../src/core/ops/scoped-raw-read.ts';
import { quoteTimelineRows } from '../src/core/ops/timeline-quote.ts';
import { withEnv } from './helpers/with-env.ts';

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

  test('get_timeline and get_page(include_timeline_entries:true) enforce excludeDiary before LIMIT across mixed-case refs and federated sources', async () => {
    for (const src of ['src-a', 'src-b'] as const) {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [src]);
    }
    const MIXED_DIARY_PAGE = 'Life/Diary/2026-07-01';
    const MIXED_DIARY_EVENT = 'LIFE/DIARY/2026-07-01-event';
    const SHARED_SLUG = 'people/shared-b2';
    await seedPage(engine, { slug: MIXED_DIARY_PAGE, title: 'Mixed Diary Page', type: 'diary', sourceId: 'src-a' });
    await seedPage(engine, {
      slug: MIXED_DIARY_EVENT,
      title: 'Mixed Diary Event',
      type: 'event',
      sourceId: 'src-a',
      effectiveDate: '2026-07-05T12:00:00Z',
      frontmatter: { event: { kind: 'note', who: [SHARED_SLUG] } },
    });
    await seedPage(engine, { slug: SHARED_SLUG, title: 'Shared B2 A', type: 'person', sourceId: 'src-a' });
    await seedPage(engine, { slug: SHARED_SLUG, title: 'Shared B2 B', type: 'person', sourceId: 'src-b' });

    // Newer mixed-case diary rows sit ahead of older legitimate rows under DESC ordering.
    await engine.addTimelineEntry(MIXED_DIARY_PAGE, { date: '2026-07-06', source: 'plain-note', summary: 'mixed-diary-page-row', detail: '' }, { sourceId: 'src-a' });
    await engine.addTimelineEntry(SHARED_SLUG, { date: '2026-07-06', source: 'LIFE/DIARY/2026-07-06', summary: 'mixed-diary-source-row', detail: '' }, { sourceId: 'src-a' });
    await engine.upsertEventProjection({ depthSlug: SHARED_SLUG, eventSlug: MIXED_DIARY_EVENT, date: '2026-07-05', summary: 'mixed-diary-event-row', sourceId: 'src-a' });
    await engine.addTimelineEntry(SHARED_SLUG, { date: '2026-07-02', source: 'meetings/src-a-sync', summary: 'shared-visible-a', detail: '' }, { sourceId: 'src-a' });
    await engine.addTimelineEntry(SHARED_SLUG, { date: '2026-07-01', source: 'meetings/src-b-sync', summary: 'shared-visible-b', detail: '' }, { sourceId: 'src-b' });

    // (1)+(2)+(4): Direct get_timeline on mixed-case diary page returns [] remotely, retains locally.
    for (const remote of [true, undefined] as const) {
      const restrictedA: OperationContext = { ...ctx(remote), sourceId: 'src-a' };
      const diaryTl = await operationsByName.get_timeline.handler(restrictedA, { slug: MIXED_DIARY_PAGE, limit: 5 }) as Array<{ summary: string }>;
      expect(diaryTl).toEqual([]);

      // (1)+(2)+(3)+(4): Restricted caller on src-a gets full LIMIT=1 visible row without truncation by newer diary rows.
      const tlA = await operationsByName.get_timeline.handler(restrictedA, { slug: SHARED_SLUG, limit: 1 }) as Array<{ summary: string }>;
      expect(tlA).toHaveLength(1);
      expect(tlA[0]!.summary).toContain('shared-visible-a');

      // (3)+(4): Federated caller across src-a + src-b gets both visible rows at LIMIT=2, zero diary rows.
      const fedCtx: OperationContext = {
        ...ctx(remote),
        sourceId: 'src-a',
        auth: { allowedSources: ['src-a', 'src-b'] } as unknown as OperationContext['auth'],
      };
      const tlFed = await operationsByName.get_timeline.handler(fedCtx, { slug: SHARED_SLUG, limit: 2 }) as Array<{ summary: string }>;
      expect(tlFed).toHaveLength(2);
      expect(tlFed[0]!.summary).toContain('shared-visible-a');
      expect(tlFed[1]!.summary).toContain('shared-visible-b');

      // Embedded get_page(include_timeline_entries:true) filters diary-sourced and diary-event-linked rows.
      const pageRes = await operationsByName.get_page.handler(restrictedA, { slug: SHARED_SLUG, include_timeline_entries: true }) as { timeline_entries?: Array<{ summary: string }> };
      expect(pageRes.timeline_entries).toHaveLength(1);
      expect(pageRes.timeline_entries![0]!.summary).toContain('shared-visible-a');

      // Mixed-case diary references also filtered on chronicle_day.
      const mixedChronDay = await operationsByName.chronicle_day.handler(restrictedA, { date: '2026-07-06', limit: 5 }) as Array<{ summary: string }>;
      expect(mixedChronDay).toEqual([]);
    }

    // (4) Authorized local control retains diary rows on both get_timeline and get_page(include_timeline_entries:true).
    const localA: OperationContext = { ...ctx(false), sourceId: 'src-a' };
    const localDiary = await operationsByName.get_timeline.handler(localA, { slug: MIXED_DIARY_PAGE, limit: 5 }) as Array<{ summary: string }>;
    expect(localDiary.map((r) => r.summary)).toEqual(['mixed-diary-page-row']);
    const localShared = await operationsByName.get_timeline.handler(localA, { slug: SHARED_SLUG, limit: 5 }) as Array<{ summary: string }>;
    expect(localShared.map((r) => r.summary)).toEqual(['mixed-diary-source-row', 'mixed-diary-event-row', 'shared-visible-a']);
    const localPage = await operationsByName.get_page.handler(localA, { slug: SHARED_SLUG, include_timeline_entries: true }) as { timeline_entries?: Array<{ summary: string }> };
    expect(localPage.timeline_entries?.map((r) => r.summary)).toEqual(['mixed-diary-source-row', 'mixed-diary-event-row', 'shared-visible-a']);
  });

  test('withScopedEngineRead skips non-Postgres engines, skips empty get_timeline, and isolates fail-closed transaction errors', async () => {
    await withEnv({ GBRAIN_RLS_SCOPE_BINDING: '1' }, async () => {
      // Non-Postgres engines (rust, pglite, or missing raw_sql capability) must bypass transaction/executeRaw.
      for (const fake of [
        { kind: 'rust', transaction: () => { throw new Error('rust must not open tx'); }, executeRaw: () => { throw new Error('raw_sql_missing'); } },
        { kind: 'pglite', transaction: () => { throw new Error('pglite must not open tx'); }, executeRaw: () => { throw new Error('should not run'); } },
        { kind: 'postgres', capabilities: new Set<string>(), transaction: () => { throw new Error('no raw_sql must not open tx'); } },
      ]) {
        const res = await withScopedEngineRead(fake as unknown as BrainEngine, { sourceId: 'src-a' }, async (t) => (t as unknown) === fake);
        expect(res).toBe(true);
      }

      const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };
      // Empty get_timeline short-circuits without opening a Postgres read transaction.
      let emptyTxCalls = 0;
      const emptyPg = {
        kind: 'postgres',
        capabilities: new Set(['raw_sql']),
        getTimeline: async () => [],
        getConfig: async () => null,
        transaction: async () => { emptyTxCalls += 1; return []; },
      };
      const emptyRes = await operationsByName.get_timeline.handler(
        { engine: emptyPg, config: {}, logger: noopLogger, dryRun: false, remote: true, sourceId: 'src-a' } as unknown as OperationContext,
        { slug: 'people/nobody' },
      );
      expect(emptyRes).toEqual([]);
      expect(emptyTxCalls).toBe(0);

      // Postgres-like transaction that rethrows caught inner SQL errors (mirroring postgres.js uncaughtError)
      // must still let get_timeline degrade fail-closed when write_gate_receipts/guest_sources are denied (42501).
      const pgDenied = {
        kind: 'postgres',
        capabilities: new Set(['raw_sql']),
        getConfig: async () => null,
        getTimeline: async () => [{ id: 11, page_id: 99, date: '2026-07-01', source: 'meetings/sync', summary: 'meeting-note', detail: '' }],
        transaction: async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
          let uncaughtError: unknown;
          const tx = {
            executeRaw: async () => [],
            readRowTrustRows: async () => {
              const err = Object.assign(new Error('permission denied for table write_gate_receipts'), { code: '42501' });
              uncaughtError ??= err;
              throw err;
            },
            listPageRefsByIds: async () => [{ id: 99, slug: 'meetings/sync', source_id: 'src-a', type: 'meeting' }],
            readPageTrustRows: async () => {
              const err = Object.assign(new Error('permission denied for table guest_sources'), { code: '42501' });
              uncaughtError ??= err;
              throw err;
            },
          } as unknown as BrainEngine;
          const out = await fn(tx);
          if (uncaughtError) throw uncaughtError;
          return out;
        },
      };
      const degraded = await operationsByName.get_timeline.handler(
        { engine: pgDenied, config: {}, logger: noopLogger, dryRun: false, remote: true, sourceId: 'src-a' } as unknown as OperationContext,
        { slug: 'meetings/sync' },
      ) as Array<{ trust_tier: string; origin: string; quoted?: string; summary: string }>;
      expect(degraded).toHaveLength(1);
      expect(degraded[0]!.trust_tier).toBe('unknown');
      expect(degraded[0]!.origin).toBe('unrecorded');
      expect(degraded[0]!.quoted).toBe('transcript');
      expect(degraded[0]!.summary).toContain('quoted');
    });
  });
});
